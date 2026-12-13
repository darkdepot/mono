#!/usr/bin/env node

// Keeps the wiki in docs/ honest against the repository it describes.
//
// Hard failures (deterministic, fixed by an edit or by --write / --stamp):
//   - a page without the required frontmatter, or naming a source that is gone;
//   - a repo count in the text that no longer matches the repository;
//   - a skill, reference or template missing from, or extra in, its reference page;
//   - a relative link that points nowhere;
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
      .filter((entry) => entry.isDirectory())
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

const COUNT_MARK = /<!--\s*count:([a-z-]+)\s*-->([\s\S]*?)<!--\s*\/count\s*-->/g;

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

const LINK = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const ONE_LINE_COUNT_MARK = /<!--\s*count:[a-z-]+\s*-->([^<]*)<!--\s*\/count\s*-->/g;
const TABLE_DELIMITER_CELL = /^\s*:?-+:?\s*$/;

// Body lines with code blanked in place, so line numbers survive: a fenced
// block becomes empty lines and inline code a run of filler letters. Also
// returns the body line of a fence that is never closed.
function maskCode(body) {
  let fence = null;
  const lines = body.split(/\r?\n/).map((line, index) => {
    const delimiter = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1][0] === fence.char && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = null;
      return "";
    }
    if (delimiter) {
      fence = { char: delimiter[1][0], length: delimiter[1].length, index };
      return "";
    }
    return line.replace(/(`+)(.+?)\1(?!`)/g, (span) => "c".repeat(span.length));
  });
  return { lines, unclosed: fence ? fence.index : null };
}

function links(maskedLines) {
  return maskedLines.flatMap((line, index) => [...line.matchAll(LINK)]
    .filter((match) => !match[1])
    .map((match) => ({ index, target: match[3] })));
}

function tableCells(line) {
  return line.trim().replace(/\\\|/g, "c").replace(/^\|/, "").replace(/\|$/, "").split("|");
}

// The wiki site shows a fixed set of Markdown: level 2 and 3 headings,
// paragraphs, flat lists, tables, fenced code, bold, inline code, links and
// count marks. Anything else in a page body is an error here, before the sync
// program meets it. `page` is the repo path (links are judged from it), `body`
// the text after the frontmatter and `firstLine` its line number in the file.
// Text inside fenced and inline code is not judged.
export function markupErrors(page, body, firstLine = 1) {
  const errors = [];
  const { lines, unclosed } = maskCode(body);
  const fail = (index, message) => errors.push(`${page}:${firstLine + index}: ${message}`);
  if (unclosed !== null) fail(unclosed, "code block is never closed");

  lines.forEach((line, index) => {
    const heading = /^\s{0,3}(#{1,6})(?:\s|$)/.exec(line);
    if (heading && heading[1].length !== 2 && heading[1].length !== 3) fail(index, `heading of level ${heading[1].length}; the site shows levels 2 and 3 only`);
    if (/^\s{0,3}>/.test(line)) fail(index, "block quote is not in the wiki markup set");
    if (/^(?:\t| {2,})\s*(?:[-*+]|\d+[.)])\s/.test(line)) fail(index, "nested list; lists must be flat");
    if (/!\[[^\]]*\]\(/.test(line)) fail(index, "image is not in the wiki markup set");
    if (/<!--|<\/?[A-Za-z][^>]*>/.test(line.replace(ONE_LINE_COUNT_MARK, "$1"))) fail(index, "HTML outside code; only the count mark <!-- count:name -->N<!-- /count --> is allowed");

    // Link addresses are not prose: drop them before looking for emphasis.
    const prose = line.replace(LINK, "$1[$2]()").replace(/^\s*[*+-]\s/, "");
    const withoutBold = prose.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1");
    if (/(?<![\\*])\*(?=[^\s*])[^*]*?(?<=[^\s*])\*(?!\*)/.test(withoutBold)) fail(index, "italic with * is not in the wiki markup set; bold is **text**");
    if (/(?<![\p{L}\p{N}\\_])_{1,2}(?=[^\s_])[^_]*?(?<=[^\s_])_{1,2}(?![\p{L}\p{N}_])/u.test(prose)) fail(index, "emphasis with _ is not in the wiki markup set; bold is **text**");
  });

  for (const { index, target } of links(lines)) {
    if (target.startsWith("#")) fail(index, `link ${target} points to a section of this page; the site has no section addresses`);
    else if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) {
      if (!target.startsWith("https://")) fail(index, `link ${target} must be relative or start with https://`);
    } else if (target.includes("#")) {
      const file = path.posix.normalize(path.posix.join(path.posix.dirname(page), target.split("#")[0]));
      if (file.startsWith("docs/") && file.endsWith(".md")) fail(index, `link ${target} points to a section of a wiki page; link to the page itself`);
    }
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
    if (page !== "docs/README.md" && !SECTIONS.includes(meta.section)) errors.push(`${page}: section must be one of ${SECTIONS.join(", ")}`);
    if (meta.order && !Array.isArray(meta.order)) {
      if (!/^\d+$/.test(meta.order)) errors.push(`${page}: order must be a whole number`);
      else if (orders.has(meta.order)) errors.push(`${page}: order ${meta.order} is already used by ${orders.get(meta.order)}`);
      else orders.set(meta.order, page);
    }
    const sources = Array.isArray(meta.sources) ? meta.sources : [];
    if (sources.length === 0) errors.push(`${page}: frontmatter needs at least one entry in sources`);
    for (const source of sources) {
      if (sourceText(root, source) === null) errors.push(`${page}: source ${source} does not exist`);
    }

    for (const [, key, value] of text.matchAll(COUNT_MARK)) {
      if (!(key in facts.counts)) errors.push(`${page}: unknown count "${key}"`);
      else if (value.trim() !== String(facts.counts[key])) errors.push(`${page}: count ${key} says ${value.trim()}, the repository has ${facts.counts[key]}; run node scripts/docs-check.mjs --write`);
    }

    const firstLine = text.slice(0, text.length - body.length).split("\n").length;
    errors.push(...markupErrors(page, body, firstLine));

    const base = path.dirname(path.join(root, page));
    const resolved = [];
    for (const { index, target } of links(maskCode(body).lines)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
      const file = path.resolve(base, decodeURIComponent(target.split("#")[0]));
      if (!fs.existsSync(file)) errors.push(`${page}:${firstLine + index}: link ${target} points to a missing file`);
      else resolved.push(posix(path.relative(root, file)));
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
    const next = text.replace(COUNT_MARK, (whole, key) => (key in counts ? `<!-- count:${key} -->${counts[key]}<!-- /count -->` : whole));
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
  const [mode, ...rest] = argv;
  if (mode === "--help" || mode === "-h") {
    console.log("Usage: node scripts/docs-check.mjs [--write | --stamp [page ...]]");
    console.log("  (no option)  check docs/ against the repository");
    console.log("  --write      rewrite repo counts in the pages");
    console.log("  --stamp      record that pages were read against their current sources");
    return 0;
  }
  if (mode === "--write") {
    const changed = writeCounts();
    console.log(changed.length ? `Docs: counts updated in ${changed.join(", ")}` : "Docs: counts already match");
    return 0;
  }
  if (mode === "--stamp") {
    const done = stamp(DEFAULT_ROOT, rest);
    console.log(`Docs: recorded sources for ${done.length} page(s)`);
    return 0;
  }
  if (mode) {
    console.error(`Unknown argument: ${mode}`);
    return 2;
  }
  const { errors, stale, pages } = checkDocs();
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

import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { envWithoutPackRoot, resolveNativeBin } from "./mono-parity.mjs";

const LOCK_FILE = "docs/sources.lock.json";
const nativeEnv = resolveNativeBin({ label: "wiki-sync" });

function parsePage(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { meta: null, body: text };
  const meta = {};
  let list = null;
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && list) { meta[list].push(item[1].trim()); continue; }
    const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!pair) continue;
    const value = pair[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value === "") { meta[pair[1]] = []; list = pair[1]; } else { meta[pair[1]] = value; list = null; }
  }
  return { meta, body: text.slice(match[0].length) };
}

function createDocsCheckScratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wiki-sync-check-"));
  const w = (rel, text) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  const readmeSha = sha256("readme\n");
  w("VERSION", "1.2.3\n");
  w("README.md", "readme\n");
  w("HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n");
  w("skills/idea/SKILL.md", "idea\n");
  w("skills/research/SKILL.md", "research\n");
  w("references/lifecycle.md", "lifecycle\n");
  w("templates/prd.md", "prd\n");
  w("docs/README.md", page({ section: "", order: 0, body: "В Mono <!-- count:skills -->2<!-- /count --> скилла." }));
  w("docs/workflow.md", page({ order: 5, body: "## Подготовка\n\nТекст." }));
  w("docs/reference/skills.md", page({ section: "Справка", order: 1, body: "[`idea`](../../skills/idea/SKILL.md) [`research`](../../skills/research/SKILL.md)" }));
  w("docs/reference/references.md", page({ section: "Справка", order: 2, body: "[`lifecycle.md`](../../references/lifecycle.md)" }));
  w("docs/reference/templates.md", page({ section: "Справка", order: 3, body: "[`prd.md`](../../templates/prd.md)" }));
  const baseLock = {
    "docs/README.md": { version: "1.2.3", sources: { "README.md": readmeSha } },
    "docs/workflow.md": { version: "1.2.3", sources: { "README.md": readmeSha } },
    "docs/reference/skills.md": { version: "1.2.3", sources: { "README.md": readmeSha } },
    "docs/reference/references.md": { version: "1.2.3", sources: { "README.md": readmeSha } },
    "docs/reference/templates.md": { version: "1.2.3", sources: { "README.md": readmeSha } },
  };
  const checkBatch = (bodiesByFile, { reuseLock = false } = {}) => {
    const files = Object.keys(bodiesByFile);
    const pagesLock = reuseLock ? null : { ...baseLock };
    files.forEach((file, idx) => {
      w(file, page({ order: 10 + idx, body: bodiesByFile[file] }));
      if (pagesLock) pagesLock[file] = { version: "1.2.3", sources: { "README.md": readmeSha } };
    });
    if (pagesLock) w(LOCK_FILE, `${JSON.stringify({ pages: pagesLock }, null, 2)}\n`);
    const res = spawnSync(nativeEnv.bin, ["docs-check", "--root", dir], { env: envWithoutPackRoot(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.ok(res.status === 0 || res.status === 1, `docs-check unexpected status=${res.status}: ${res.stderr}`);
    const byFile = new Map(files.map((f) => [f, []]));
    if (res.status === 0) {
      assert.equal(res.stderr, "", "docs-check exited 0 with non-empty stderr");
      return byFile;
    }
    const unexpected = [];
    for (const line of res.stderr.split("\n")) {
      if (!line || /^Docs: \d+ problem\(s\) in \d+ page\(s\); FAIL$/.test(line)) continue;
      const m = /^(docs\/[^:]+):/.exec(line);
      if (m && byFile.has(m[1])) byFile.get(m[1]).push(line);
      else unexpected.push(line);
    }
    assert.deepEqual(unexpected, [], `docs-check reported errors outside batch files: ${JSON.stringify(unexpected)}`);
    return byFile;
  };
  return { dir, checkBatch, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// The wiki sync program is one file an agent carries from this repository into
// Framer, which runs the file text as a function body. The tests take the
// function out of that text without changing a character and call it two ways:
// in its transfer-only mode, page texts in and the transfer of every page out,
// and as a whole run against a stand-in Framer and a stand-in network.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const program = read("scripts/wiki-sync/program.js");
const recordedFile = read("scripts/wiki-sync/program.sha256");
const MARKUP_FIXTURES = "scripts/fixtures/wiki-markup";

const OPEN = "return (";
const CLOSE = ")()\n";
const functionText = program.slice(OPEN.length, -CLOSE.length);
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const AsyncFunction = (async () => {}).constructor;
const OTHER_RUN = "идёт другой запуск";

// What the function may read from outside itself: the language's own names
// and, by the package record, the Framer API, the network and crypto.
const LANGUAGE_NAMES = ["Array", "Date", "Error", "JSON", "Map", "Number", "Object", "Promise", "Set", "String", "Uint8Array", "undefined"];
const OUTSIDE_NAMES = ["api", "crypto", "fetch"];

// The function built from its own text inside a scope that records every
// outside name it reads. A name that is not the language's own resolves here,
// so nothing of Node (process, Buffer, require) can reach the function.
function build(given = {}, text = functionText) {
  const seen = new Set();
  const scope = new Proxy({ crypto: globalThis.crypto, ...given }, {
    has(_, name) {
      if (typeof name !== "string") return false;
      seen.add(name);
      return !LANGUAGE_NAMES.includes(name);
    },
    get: (target, name) => (typeof name === "string" ? target[name] : undefined),
  });
  const fn = new Function("scope", `with (scope) { return (${text}) }`)(scope);
  return { fn, seen };
}

const wikiSync = build().fn;
async function convert(pages) {
  const result = await wikiSync({ mode: "convert", pages });
  assert.equal(result.mode, "convert");
  assert.deepEqual(result.pages.map((entry) => entry.page), Object.keys(pages));
  return Object.fromEntries(result.pages.map((entry) => [entry.page, entry]));
}

const page = ({ title = "Страница", section = "Начало", order = 6, summary = "Одно предложение.", tagline, body = "" }) => [
  "---",
  `title: ${title}`,
  ...(section ? [`section: ${section}`] : []),
  `order: ${order}`,
  `summary: ${summary}`,
  ...(tagline ? [`tagline: ${tagline}`] : []),
  "sources:",
  "  - README.md",
  "---",
  "",
  body,
  "",
].join("\n");
// The frontmatter takes 8 lines and page() adds an empty one, so line N of a
// body is line N + 9 of the page, as in the page check's own test.
const BODY_OFFSET = 9;

// One page next to the pages the markup samples link to.
async function one(body, { file = "docs/sample.md", ...head } = {}) {
  const pages = {
    "docs/README.md": page({ section: "", order: 0 }),
    "docs/workflow.md": page({ order: 5, body: "## Подготовка\n\nТекст." }),
    [file]: page({ ...head, body }),
  };
  return (await convert(pages))[file];
}
async function ok(body, head) {
  const result = await one(body, head);
  assert.equal(result.ok, true, result.error);
  return result;
}
async function refused(body, head) {
  const result = await one(body, head);
  assert.equal(result.ok, false, `the program carried: ${JSON.stringify(body)}`);
  return result.error;
}

const wikiPages = () => Object.keys(JSON.parse(read(LOCK_FILE)).pages);
const wikiTexts = () => Object.fromEntries(wikiPages().map((file) => [file, read(file)]));
// Every text of an outline: headings, paragraphs, list items and table cells.
const texts = (outline) => outline.flatMap((block) => (block.kind === "list" ? block.items
  : block.kind === "table" ? [...(block.header ?? []), ...block.rows.flat()]
    : block.kind === "code" ? [] : [block]));
const hrefs = (outline) => texts(outline).flatMap((entry) => entry.marks.filter((mark) => mark.mark === "link").map((mark) => mark.href));

test("the program file is one return statement around a named async function", () => {
  assert.ok(program.startsWith(`${OPEN}async function wikiSync(testing) {\n`));
  assert.ok(program.endsWith(`}${CLOSE}`));
  // The slice is the whole function and nothing else: the engine gives the same text back.
  const rebuilt = new Function(`return (${functionText})`)();
  assert.equal(rebuilt.name, "wikiSync");
  assert.equal(rebuilt.toString(), functionText);
  assert.equal(wikiSync.toString(), functionText);
});

test("settings open the function, name the main branch and no forced failure, and the text is plain ASCII", () => {
  assert.match(functionText, /^async function wikiSync\(testing\) \{\n  \/\/ [^\n]+\n  const SETTINGS = \{\n    repo: "darkdepot\/mono",\n    branch: "main",\n    docsDir: "docs",\n    collection: "Wiki",\n    failReplaceOf: "",\n  \}\n/);
  // The delivery probe has proven plain ASCII, one character per byte.
  assert.doesNotMatch(program, /[^\x09\x0a\x20-\x7e]/);
  assert.equal(Buffer.byteLength(functionText, "utf8"), functionText.length);
});

test("the recorded fingerprint is the fingerprint of the function text", () => {
  assert.match(recordedFile, /^[a-f0-9]{64}\n$/);
  assert.equal(sha256(functionText), recordedFile.trim());
});

test("the program has no imports, no Node API and no way to build code from text", () => {
  assert.doesNotMatch(program, /\b(?:import|require|globalThis|process|Buffer|eval|Function|window|self|document|localStorage|console|module|exports|__dirname)\b/);
  // The one timer: the pause between the readings of the live site, in Framer only.
  assert.deepEqual(program.match(/.*\bsetTimeout\b.*/g).map((line) => line.trim()), ["const pause = testing === undefined ? ms => new Promise(done => setTimeout(done, ms)) : typeof testing.pause === \"function\" ? testing.pause : () => Promise.resolve()"]);
  assert.doesNotMatch(program, /\bnode:/);
  // The outside names `api` and `fetch` are read in one place each: the two lines that
  // choose between the real Framer and network and the stand-ins of a test.
  const code = functionText.replace(/^\s*\/\/.*$/gm, "");
  assert.deepEqual(code.match(/^.*\bapi\b.*$/gm).filter((line) => !/^\s*const TREE = /.test(line)).map((line) => line.trim().replace(/ return stop\(.*$/, "")), [
    'if (typeof api !== "undefined")',
    'const stand = plainObject(testing) && testing.mode === "run" && testing.api !== null && typeof testing.api === "object" && typeof testing.fetch === "function"',
    "const framer = testing === undefined ? api : testing.api",
  ]);
  assert.deepEqual(code.match(/^.*\bfetch\b.*$/gm).map((line) => line.trim()).slice(1), ["const net = testing === undefined ? fetch : testing.fetch"]);
  // Framer is reached through these documented calls and no others.
  assert.deepEqual([...new Set(code.match(/\bframer\.[\w.]+/g))].sort(), ["framer.publishing.publish", "framer.publishing.status", "framer.tree"]);
  assert.deepEqual([...new Set(code.match(/\btree\.\w+/g))].filter((name) => name !== "tree.map" && name !== "tree.some").sort(), ["tree.duplicate", "tree.get", "tree.getDescendantsOfTypes", "tree.getNodesOfTypes", "tree.insert", "tree.patch", "tree.remove", "tree.serialize"]);
});

test("a test argument next to the real Framer API stops the program, and an unknown argument is refused", async () => {
  const calls = [];
  const api = new Proxy({}, { get: (_, group) => { calls.push(String(group)); throw new Error("unexpected Framer call"); } });
  const inFramer = await build({ api }).fn({ mode: "convert", pages: wikiTexts() });
  assert.equal(inFramer.status, "test-argument-in-framer");
  assert.equal(inFramer.pages, undefined);
  assert.equal(inFramer.failures.length, 1);
  assert.equal(inFramer.writes, 0);
  assert.deepEqual(calls, []);
  for (const argument of [null, {}, { mode: "write", pages: {} }, { mode: "convert" }, { mode: "convert", pages: "docs" }, { mode: "run" }, { mode: "run", api: {} }, { mode: "run", api: null, fetch: async () => null }, { mode: "run", fetch: async () => null }]) {
    const report = await wikiSync(argument);
    assert.equal(report.status, "unknown-test-argument", JSON.stringify(argument));
    assert.equal(report.pages, undefined);
    assert.equal(report.failures.length, 1);
  }
});

test("all twenty wiki pages are carried without errors", async () => {
  const pages = wikiPages();
  assert.equal(pages.length, 20);
  const results = await convert(wikiTexts());
  assert.deepEqual(Object.values(results).filter((result) => !result.ok).map((result) => result.error), []);
  for (const file of pages) {
    const result = results[file];
    const { meta, body } = parsePage(read(file));
    // The fields are what the page check reads from the same frontmatter, count marks cut out.
    const plain = (value) => value.replace(/<!--\s*count:[a-z-]+\s*-->(\d+)<!--\s*\/count\s*-->/g, "$1");
    assert.deepEqual(result.fields, {
      title: plain(meta.title),
      slug: path.posix.basename(file, ".md"),
      section: file === "docs/README.md" ? "" : meta.section,
      order: Number(meta.order),
      summary: plain(meta.summary),
      tagline: meta.tagline === undefined ? "" : plain(meta.tagline),
    }, file);
    assert.doesNotMatch(JSON.stringify(result), /\bcount:|<!--/, file);

    // The counts against a plain reading of the same file.
    const lines = body.split("\n");
    const fences = lines.filter((line) => line.startsWith("```")).length;
    assert.equal(fences % 2, 0, file);
    assert.equal(result.counts.codeBlocks, fences / 2, file);
    assert.equal(result.codeBlocks.length, fences / 2, file);
    // Code is the file's own lines between the fences, character for character.
    const code = body.split(/^```[a-z]*\n/m).slice(1).filter((_, index) => index % 2 === 0).map((chunk) => chunk.replace(/\n$/, ""));
    assert.deepEqual(result.counts.codeTexts, code, file);
    assert.deepEqual(result.codeBlocks.map((block) => block.code), code, file);
    assert.equal(result.counts.headings, lines.filter((line) => /^#{2,3} /.test(line)).length, file);
    assert.equal(result.counts.tables, lines.filter((line) => /^\| --- /.test(line)).length, file);
    const emptyHeaders = lines.filter((line, index) => /^\|(?: \|)+$/.test(line) && /^\| --- /.test(lines[index + 1] ?? "")).length;
    assert.equal(result.counts.tableRows, lines.filter((line) => line.startsWith("|")).length - result.counts.tables - emptyHeaders, file);
    const tags = (pattern) => (result.html.match(pattern) ?? []).length;
    assert.equal(result.outline.length, tags(/<(?:h2|h3|p|ul|ol|table)>/g) - tags(/<li><p>/g) + result.codeBlocks.length, file);
    assert.equal((result.html.match(/<table>/g) ?? []).length, result.counts.tables, file);
    assert.equal((result.html.match(/<tr>/g) ?? []).length, result.counts.tableRows, file);
    assert.equal((result.html.match(/<t[hd]>/g) ?? []).length, result.counts.cellTexts.length, file);
    assert.equal((result.html.match(/<a href="/g) ?? []).length, hrefs(result.outline).length, file);
    assert.doesNotMatch(result.html, /<th><\/th>|<thead><\/thead>|```/, file);
  }
  const references = results["docs/reference/references.md"];
  assert.equal(references.fields.title, "Референсы");
  assert.equal(references.counts.tables, 6);
  assert.match(references.fields.summary, /^В папке references\/ леж(?:ит|ат) \d+ файл(?:а|ов)? с правилами/);
  assert.equal(results["docs/README.md"].fields.section, "");
  assert.equal(results["docs/README.md"].fields.slug, "README");
});

test("every link of the wiki pages lands where its kind says", async () => {
  const results = await convert(wikiTexts());
  const slugs = wikiPages().map((file) => path.posix.basename(file, ".md"));
  const kinds = { wiki: 0, home: 0, file: 0, folder: 0, external: 0 };
  for (const result of Object.values(results)) {
    for (const href of hrefs(result.outline)) {
      const pack = /^https:\/\/github\.com\/darkdepot\/mono\/(blob|tree)\/main\/([^#]+)(#.+)?$/.exec(href);
      if (href === "/") kinds.home += 1;
      else if (href.startsWith("/wiki/")) {
        assert.ok(slugs.includes(href.slice("/wiki/".length)), `${result.page}: ${href}`);
        kinds.wiki += 1;
      } else if (pack) {
        // blob is a file of this repository, tree is a folder.
        const stat = fs.statSync(path.join(ROOT, pack[2]));
        assert.equal(pack[1] === "tree" ? stat.isDirectory() : stat.isFile(), true, `${result.page}: ${href}`);
        kinds[pack[1] === "tree" ? "folder" : "file"] += 1;
      } else {
        assert.match(href, /^https:\/\/(?!github\.com\/darkdepot\/mono\/)/, `${result.page}: ${href}`);
        kinds.external += 1;
      }
    }
  }
  assert.ok(kinds.wiki > 0 && kinds.file > 0 && kinds.folder > 0, JSON.stringify(kinds));
});

// The markup set, written out here on purpose, as in scripts/docs-check.test.mjs:
// the samples in scripts/fixtures/wiki-markup/ are shared with the page check,
// so a sample that is deleted, renamed or added without this list fails the test.
// Case -> the exact record text of the sample.
const ALLOWED_MARKUP = {
  "heading-2": "<h2>Раздел</h2><p>Текст раздела.</p>",
  "heading-3": "<h2>Раздел</h2><h3>Подраздел</h3><p>Текст подраздела.</p>",
  paragraph: "<p>Первый абзац из двух предложений. Он занимает одну строку.</p><p>Второй абзац.</p>",
  "bullet-list": "<p>Перед списком.</p><ul><li><p>Первый пункт.</p></li><li><p>Второй пункт.</p></li></ul>",
  "numbered-list": "<p>Перед списком.</p><ol><li><p>Первый шаг.</p></li><li><p>Второй шаг.</p></li></ol>",
  table: "<table><thead><tr><th>Запись</th><th>Что в ней</th></tr></thead><tbody><tr><td>Бриф</td><td>Решения и их причины.</td></tr><tr><td>Задача</td><td>Границы одного изменения.</td></tr></tbody></table>",
  "table-empty-header": "<table><tbody><tr><td>На входе</td><td>Идея владельца</td></tr><tr><td>На выходе</td><td>Утверждённое описание</td></tr></tbody></table>",
  "code-block": "<p>Запуск проверки.</p>",
  bold: "<p>Перед слиянием нужен <strong>зелёный итог</strong> всех проверок.</p>",
  "inline-code": "<p>Подставьте номер вместо <code>&lt;VERSION&gt;</code> и не трогайте <code>*.md</code> и <code>_tmp_</code>.</p>",
  "wiki-link": '<p>Дальше читайте <a href="/wiki/workflow">Путь работы</a>.</p>',
  "pack-file-link": '<p>Коротко о паке написано в <a href="https://github.com/darkdepot/mono/blob/main/README.md">README</a>.</p>',
  "pack-folder-link": '<p>Скиллы лежат в папке <a href="https://github.com/darkdepot/mono/tree/main/skills">skills</a>.</p>',
  "pack-file-anchor-link": '<p>Команды проверки перечислены в <a href="https://github.com/darkdepot/mono/blob/main/HANDBOOK.md#validation">справочнике</a>.</p>',
  "external-link": '<p>Задачи хранятся в <a href="https://linear.app/">Linear</a>.</p>',
  "count-mark": "<p>В паке 2 скилла.</p>",
};
// Case -> the line of the sample that is wrong and what the error says about it.
// The lines are the ones the page check reports for the same sample.
const FORBIDDEN_MARKUP = {
  "heading-1": [1, /heading of level 1/],
  "heading-4": [3, /heading of level 4/],
  "italic-asterisk": [1, /italic or a stray \*/],
  "italic-underscore": [1, /emphasis with _/],
  "nested-list": [2, /nested lists/],
  blockquote: [3, /block quote/],
  image: [3, /image/],
  html: [1, /HTML outside code/],
  "section-link": [3, /#раздел points to a section of this page/],
  "wiki-section-link": [1, /workflow\.md#подготовка points to a section of a wiki page/],
  "table-no-delimiter": [1, /no delimiter row/],
  "table-ragged-row": [3, /row has 3 cell\(s\), the first row has 2/],
  "unclosed-code-block": [3, /never closed/],
};
const sample = (kind, name) => read(`${MARKUP_FIXTURES}/${kind}/${name}.md`).trimEnd();

test("the markup sample folder holds exactly the cases this test runs", () => {
  const names = (kind) => fs.readdirSync(path.join(ROOT, MARKUP_FIXTURES, kind)).map((name) => name.replace(/\.md$/, "")).sort();
  assert.deepEqual(names("allowed"), Object.keys(ALLOWED_MARKUP).sort());
  assert.deepEqual(names("forbidden"), Object.keys(FORBIDDEN_MARKUP).sort());
});

test("allowed and forbidden markup samples agree with docs-check and the program", async (t) => {
  const scratch = nativeEnv.bin ? createDocsCheckScratch() : null;
  if (scratch) t.after(scratch.cleanup);
  const sampleBodies = {};
  for (const name of Object.keys(ALLOWED_MARKUP)) sampleBodies[`docs/allow-${name}.md`] = sample("allowed", name);
  for (const name of Object.keys(FORBIDDEN_MARKUP)) sampleBodies[`docs/forbid-${name}.md`] = sample("forbidden", name);
  const checked = scratch ? scratch.checkBatch(sampleBodies) : null;

  for (const [name, html] of Object.entries(ALLOWED_MARKUP)) {
    const body = sample("allowed", name);
    if (checked) assert.deepEqual(checked.get(`docs/allow-${name}.md`), [], `allowed/${name}`);
    assert.equal((await ok(body)).html, html, `allowed/${name}`);
  }
  for (const [name, [line, message]] of Object.entries(FORBIDDEN_MARKUP)) {
    const body = sample("forbidden", name);
    if (checked) assert.notDeepEqual(checked.get(`docs/forbid-${name}.md`), [], `forbidden/${name}`);
    const error = await refused(body);
    assert.ok(error.startsWith(`docs/sample.md:${line + BODY_OFFSET}: `), `${name}: ${error}`);
    assert.match(error, message, name);
  }
});

// One body per rejection of the page check outside the sample list. The
// program must refuse whatever the page check refuses.
const REFUSED_BY_BOTH = {
  "setext heading": "Заголовок\n===",
  "setext heading with dashes": "Заголовок\n---",
  "horizontal rule": "Текст.\n\n***\n\nТекст.",
  "heading of level 5": "##### Глубоко",
  "block quote in a list": "- > цитата",
  "nested list by indent": "- Пункт.\n    - Вложенный.",
  "nested list in one line": "- - Пункт.",
  "indented code": "Текст.\n\n    код",
  "task list": "- [ ] Дело.",
  "heading in a list item": "- ## Заголовок",
  "table without leading pipe": "Запись | Что в ней\n--- | ---\nБриф | Решения",
  strikethrough: "Это ~~лишнее~~ слово.",
  footnote: "Текст со сноской[^1].",
  "link definition": "[ref]: https://example.com",
  "reference-style link": "Смотрите [текст][ref].",
  "image with a site address": "![Схема](https://example.com/a.png)",
  "link with a title": 'Смотрите [текст](workflow.md "Заголовок").',
  "link with brackets in the text": "Смотрите [текст [в скобках]](workflow.md).",
  "link over two lines": "Смотрите [текст\nдальше](workflow.md).",
  "mail link": "Пишите на [почту](mailto:a@example.com).",
  "http link": "Смотрите [сайт](http://example.com).",
  "protocol-relative link": "Смотрите [сайт](//example.com/a).",
  "absolute link": "Смотрите [файл](/README.md).",
  "link out of the repository": "Смотрите [файл](../../README.md).",
  "html comment": "Текст.\n\n<!-- заметка -->",
  "html tag over two lines": "Текст <span\nclass=\"a\">внутри</span>.",
  "closing tag": "Текст </div> дальше.",
  "half of a count mark": "В паке <!-- count:skills -->2 скилла.",
  "count mark without a number": "В паке <!-- count:skills -->два<!-- /count --> скилла.",
  "count mark over two lines": "В паке <!-- count:skills -->2\n<!-- /count --> скилла.",
  "italic over two lines": "Это *важное\nслово* здесь.",
  "bold with italic inside": "Это ***очень важное*** слово.",
  "double underscore": "Это __важное__ слово.",
  "italic in a heading": "## Это *важный* раздел",
  "italic in a list item": "- Это *важный* пункт.",
  "italic in a table cell": "| Запись | Что в ней |\n| --- | --- |\n| Бриф | Это *важная* запись. |",
  "table with a row of one cell": "| Запись | Что в ней |\n| --- | --- |\n| Бриф |",
  "footnote mark as the text of a link": "Текст [^1](workflow.md).",
  "strikethrough marks in a site address": "[x](https://example.com/a~~b)",
  "strikethrough marks in an anchor": "[x](../README.md#a~~b)",
  "brackets in a site address": "[x](https://e.com/a][b])",
  "code between angle brackets": "Формат <`имя`> здесь.",
  "angle brackets around code over two lines": "Формат <`имя`\nи> здесь.",
  "backquote in a link address": "[x](https://e.com/a`b) и `код`.",
};
// Case -> the line of the body both must name. Where the two name different
// lines of one construct, the page check's line comes second.
const REFUSED_LINE = {
  "setext heading": 2,
  "setext heading with dashes": 2,
  "horizontal rule": 3,
  "heading of level 5": 1,
  "block quote in a list": 1,
  "nested list by indent": 2,
  "nested list in one line": 1,
  "indented code": 3,
  "task list": 1,
  "heading in a list item": 1,
  "table without leading pipe": 2,
  strikethrough: 1,
  footnote: 1,
  "link definition": 1,
  "reference-style link": 1,
  "image with a site address": 1,
  "link with a title": 1,
  "link with brackets in the text": 1,
  "link over two lines": [1, 2],
  "mail link": 1,
  "http link": 1,
  "protocol-relative link": 1,
  "absolute link": 1,
  "link out of the repository": 1,
  "html comment": 3,
  "html tag over two lines": 1,
  "closing tag": 1,
  "half of a count mark": 1,
  "count mark without a number": 1,
  "count mark over two lines": 1,
  "italic over two lines": 1,
  "bold with italic inside": 1,
  "double underscore": 1,
  "italic in a heading": 1,
  "italic in a list item": 1,
  "italic in a table cell": 3,
  "table with a row of one cell": 3,
  "footnote mark as the text of a link": 1,
  "strikethrough marks in a site address": 1,
  "strikethrough marks in an anchor": 1,
  "brackets in a site address": 1,
  "code between angle brackets": 1,
  "angle brackets around code over two lines": 1,
  "backquote in a link address": 1,
};

test("what the page check refuses the program refuses too", async (t) => {
  const entries = Object.entries(REFUSED_BY_BOTH);
  const scratch = nativeEnv.bin ? createDocsCheckScratch() : null;
  if (scratch) t.after(scratch.cleanup);
  const batch = {};
  entries.forEach(([, body], idx) => { batch[`docs/ref-${idx}.md`] = body; });
  const checkedMap = scratch ? scratch.checkBatch(batch) : null;

  for (let idx = 0; idx < entries.length; idx += 1) {
    const [name, body] = entries[idx];
    const [line, checkLine = line] = [REFUSED_LINE[name]].flat();
    if (checkedMap) {
      const file = `docs/ref-${idx}.md`;
      const checked = checkedMap.get(file);
      assert.ok(checked.some((error) => error.startsWith(`${file}:${checkLine + BODY_OFFSET}: `)), `${name}: the page check said: ${JSON.stringify(checked)}`);
    }
    const error = await refused(body);
    assert.ok(error.startsWith(`docs/sample.md:${line + BODY_OFFSET}: `), `${name}: ${error}`);
  }
});

test("the program never carries a page the page check refuses, over forty thousand random bodies", async (t) => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  // Pieces of allowed and forbidden markup glued at random, the same bodies on
  // every run. A body the program carries must be clean for the page check.
  const pieces = ["Текст", "слово", "a", "б", "1", " ", " ", " ", "\n", "\n", "\n\n", "*", "**", "**ж**", "_", "__", "`", "`", "``", "`к`", "`a b`", "```", "```sh", "~~~", "~~", "#", "## ", "### ", "#### ", "- ", "* ", "+ ", "1. ", "2. ", "1) ", "> ", "|", "| ", " | ", " |", "| --- | --- |", "| а | б |\n| --- | --- |\n| в | г |", "---", "===", "***", "[", "]", "(", ")", "[^", "^", "][", "[x](workflow.md)", "[x](#a)", "[x](../README.md#a)", "[x](workflow.md#a)", "[x](https://e.com)", "[x](http://e.com)", "](https://x.io/a~~b)", "](https://x.io/a][b])", "](../README.md#", "](workflow.md)", "[т](", "![x](y.png)", "<br>", "<b>", "</b>", "<", ">", "<", ">", "<!-- count:skills -->2<!-- /count -->", "<!--", "-->", "&", "&amp;", "\\", "\\|", "\\*", "  ", "    ", "\t", "[x]: y", "[^1]", "[x][y]", "[ ] ", "a_b", "2 * 3", ":--", "--- | ---", "<https://e.com>", "https://e.com", "workflow.md", "/", "../", "#a", ".", "=", "+", "!", ":", "'", "\""];
  let seed = 20261213;
  const next = (below) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * below); };
  const scratch = createDocsCheckScratch();
  t.after(scratch.cleanup);
  let carried = 0;
  let refusedByBoth = 0;
  for (let batch = 0; batch < 20; batch += 1) {
    const bodies = Array.from({ length: 2000 }, () => Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join(""));
    const pages = { "docs/README.md": page({ section: "", order: 0 }), "docs/workflow.md": page({ order: 5 }) };
    const batchBodies = {};
    bodies.forEach((body, index) => {
      const file = `docs/s${index}.md`;
      pages[file] = page({ body });
      batchBodies[file] = body;
    });
    const results = await convert(pages);
    const checkedMap = scratch.checkBatch(batchBodies, { reuseLock: batch > 0 });
    bodies.forEach((body, index) => {
      const file = `docs/s${index}.md`;
      const errors = checkedMap.get(file);
      if (results[file].ok) {
        carried += 1;
        assert.deepEqual(errors, [], `the program carried what the page check refuses: ${JSON.stringify(body)}`);
      } else if (errors.length) refusedByBoth += 1;
    });
  }
  assert.ok(carried > 1000 && refusedByBoth > 20000, JSON.stringify({ carried, refusedByBoth }));
});

test("the program never carries a page the page check refuses, over cuts and joins of every sample", async (t) => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  // Every forbidden sample put before and after every allowed one, and every
  // allowed pair glued with one line break: whatever the program carries the
  // page check must have let through.
  const allowed = Object.keys(ALLOWED_MARKUP).map((name) => sample("allowed", name));
  const forbidden = Object.keys(FORBIDDEN_MARKUP).map((name) => sample("forbidden", name));
  const bodies = [];
  for (const good of allowed) {
    for (const bad of forbidden) bodies.push(`${good}\n\n${bad}`, `${bad}\n\n${good}`, `${good}\n${bad}`, `${bad}\n${good}`);
    for (const other of allowed) bodies.push(`${good}\n${other}`, `${good}\n\n${other}`, `${good} ${other}`);
  }
  const carriedBodies = {};
  let carried = 0;
  for (const body of bodies) {
    const result = await one(body);
    if (!result.ok) continue;
    carriedBodies[`docs/cj-${carried}.md`] = body;
    carried += 1;
  }
  const scratch = createDocsCheckScratch();
  t.after(scratch.cleanup);
  const checkedMap = scratch.checkBatch(carriedBodies);
  for (const [file, body] of Object.entries(carriedBodies)) {
    assert.deepEqual(checkedMap.get(file), [], `the program carried what the page check refuses: ${JSON.stringify(body)}`);
  }
  assert.ok(carried > allowed.length, `only ${carried} of ${bodies.length} bodies were carried`);
});

test("a table with an empty header row is carried without the header", async () => {
  const result = await ok("| | |\n| --- | --- |\n| На входе | Идея **владельца** |\n| На выходе | `описание` |");
  assert.equal(result.html, "<table><tbody><tr><td>На входе</td><td>Идея <strong>владельца</strong></td></tr><tr><td>На выходе</td><td><code>описание</code></td></tr></tbody></table>");
  assert.deepEqual(result.outline, [{
    kind: "table",
    header: null,
    rows: [
      [{ text: "На входе", marks: [] }, { text: "Идея владельца", marks: [{ mark: "bold", text: "владельца" }] }],
      [{ text: "На выходе", marks: [] }, { text: "описание", marks: [{ mark: "code", text: "описание" }] }],
    ],
  }]);
  assert.deepEqual(result.counts, { headings: 0, tables: 1, tableRows: 2, codeBlocks: 0, firstParagraph: null, cellTexts: ["На входе", "Идея владельца", "На выходе", "описание"], codeTexts: [] });

  // A header with text in one cell stays, its empty cell with it.
  const partial = await ok("| | Что |\n| --- | --- |\n| Бриф | Решения |");
  assert.equal(partial.html, "<table><thead><tr><th></th><th>Что</th></tr></thead><tbody><tr><td>Бриф</td><td>Решения</td></tr></tbody></table>");
  assert.equal(partial.counts.tableRows, 2);
  assert.deepEqual(partial.counts.cellTexts, ["", "Что", "Бриф", "Решения"]);
  assert.match(await refused("| | |\n| --- | --- |"), /neither a header nor rows/);
});

test("a table cell keeps an escaped pipe, in text and in code, and refuses a bare one in code", async () => {
  const result = await ok("| Знак | Пример |\n| --- | --- |\n| черта \\| | `a \\| b` |");
  assert.equal(result.html, "<table><thead><tr><th>Знак</th><th>Пример</th></tr></thead><tbody><tr><td>черта |</td><td><code>a | b</code></td></tr></tbody></table>");
  assert.deepEqual(result.counts.cellTexts, ["Знак", "Пример", "черта |", "a | b"]);
  assert.match(await refused("| Знак | Пример |\n| --- | --- |\n| черта | `a | b` |"), /docs\/sample\.md:12: \| inside code in a table row/);
  assert.match(await refused("| Знак | Пример |\n| --- | --- |\n| черта | пример"), /docs\/sample\.md:12: table row must end with \|/);
  assert.match(await refused("| Знак | Пример |\n| :--- | ---: |\n| черта | пример |"), /docs\/sample\.md:11: column alignment/);
});

test("a code block leaves the record text and keeps its lines, empty ones and < & as they are", async () => {
  const code = ["if (a < b && c > d) {", "", "  echo \"<b>&amp;</b>\"   ", "", "", "# не заголовок, *не курсив*, [не ссылка](#x)", "~~~", "}"];
  const result = await ok(["Перед кодом.", "", "```sh", ...code, "```", "", "После кода с a < b & c."].join("\n"));
  assert.equal(result.html, "<p>Перед кодом.</p><p>После кода с a &lt; b &amp; c.</p>");
  assert.deepEqual(result.codeBlocks, [{ index: 1, language: "Shell", code: code.join("\n") }]);
  assert.deepEqual(result.outline.map((block) => block.kind), ["paragraph", "code", "paragraph"]);
  assert.deepEqual(result.outline[1], { kind: "code", language: "Shell", code: code.join("\n") });
  assert.deepEqual(result.counts.codeTexts, [code.join("\n")]);
  assert.equal(result.counts.codeBlocks, 1);
  assert.equal(result.counts.firstParagraph, "Перед кодом.");
  // The sample of the shared list, exactly.
  const shared = await ok(sample("allowed", "code-block"));
  assert.deepEqual(shared.codeBlocks, [{ index: 1, language: "Shell", code: "# это комментарий, а не заголовок\nnode scripts/verify.mjs > *out* <log> _tmp_" }]);
  // An empty block is still a block.
  assert.deepEqual((await ok("```sh\n```")).codeBlocks, [{ index: 0, language: "Shell", code: "" }]);
});

test("a code block the program cannot read strictly is an error", async () => {
  assert.match(await refused("```\nnode scripts/verify.mjs\n```"), /docs\/sample\.md:10: code block needs a language/);
  assert.match(await refused("```cobol\nMOVE A TO B.\n```"), /code language cobol is not known to the site/);
  assert.match(await refused("~~~sh\nnode scripts/verify.mjs\n~~~"), /code block opens with ```/);
  assert.match(await refused("````sh\nnode scripts/verify.mjs\n````"), /code block opens with ```/);
  assert.match(await refused("```sh title\nnode scripts/verify.mjs\n```"), /code block opens with ```/);
  assert.match(await refused("```sh\nnode scripts/verify.mjs\n````\n```"), /docs\/sample\.md:12: a line of backquotes inside a code block/);
  assert.match(await refused("```sh\nnode scripts/verify.mjs\n```\nТекст."), /docs\/sample\.md:13: leave an empty line after a code block/);
  assert.match(await refused("Текст.\n```sh\nnode scripts/verify.mjs\n```"), /docs\/sample\.md:11: two kinds of block/);
});

test("links of the three kinds get their site, GitHub and outside addresses", async () => {
  const body = [
    "[Вики](workflow.md), [старт](README.md), [файл](../scripts/verify.mjs), [якорь](../HANDBOOK.md#validation),",
    "[папка](../skills/), [корень папки](.), [сайт](https://example.com/a?b=1&c=2#d) и [`код` в **ссылке**](../README.md).",
  ].join("\n");
  const result = await ok(body);
  const blob = "https://github.com/darkdepot/mono/blob/main/";
  const tree = "https://github.com/darkdepot/mono/tree/main/";
  assert.equal(result.html, [
    '<p><a href="/wiki/workflow">Вики</a>, <a href="/">старт</a>, ',
    `<a href="${blob}scripts/verify.mjs">файл</a>, <a href="${blob}HANDBOOK.md#validation">якорь</a>, `,
    `<a href="${tree}skills">папка</a>, <a href="${tree}docs">корень папки</a>, `,
    '<a href="https://example.com/a?b=1&amp;c=2#d">сайт</a> и ',
    `<a href="${blob}README.md"><code>код</code> в <strong>ссылке</strong></a>.</p>`,
  ].join(""));
  assert.deepEqual(hrefs(result.outline), ["/wiki/workflow", "/", `${blob}scripts/verify.mjs`, `${blob}HANDBOOK.md#validation`, `${tree}skills`, `${tree}docs`, "https://example.com/a?b=1&c=2#d", `${blob}README.md`]);
  assert.deepEqual(result.outline[0].marks.slice(-3), [
    { mark: "link", text: "код в ссылке", href: `${blob}README.md` },
    { mark: "code", text: "код" },
    { mark: "bold", text: "ссылке" },
  ]);

  // The same targets from a page one folder down, and a page of the wiki that is not a wiki link.
  const deep = await ok("[Вики](../workflow.md), [старт](../README.md), [файл](../../scripts/verify.mjs), [соседняя папка](./), [данные](../sources.lock.json).", { file: "docs/stages/idea.md" });
  assert.deepEqual(hrefs(deep.outline), ["/wiki/workflow", "/", `${blob}scripts/verify.mjs`, `${tree}docs/stages`, `${blob}docs/sources.lock.json`]);
  assert.equal(deep.fields.slug, "idea");
});

test("a link the site cannot carry is an error", async () => {
  assert.match(await refused("[Нет](missing.md)."), /missing\.md points to docs\/missing\.md, which is not a page of the wiki/);
  assert.match(await refused("[Папка](../skills/#раздел)."), /puts an anchor on a folder/);
  assert.match(await refused("[Якорь](../README.md#)."), /empty anchor/);
  assert.match(await refused("[Корень](../)."), /points to the repository root/);
  assert.match(await refused("[Пробел](../READ%20ME.md)."), /characters outside letters/);
  assert.match(await refused("[Запрос](../README.md?plain=1)."), /characters outside letters/);
  assert.match(await refused("[Вне](../../README.md)."), /points outside the repository/);
  assert.match(await refused("[Ссылка в [ссылке](workflow.md)](workflow.md)."), /link does not parse/);
  assert.match(await refused("Смотрите [](workflow.md)."), /link does not parse/);
  assert.match(await refused("Смотрите [текст] в скобках."), /link does not parse/);
  assert.match(await refused("Смотрите текст] в скобках."), /stray \]/);
  assert.match(await refused("Смотрите https://example.com в тексте."), /bare address/);
});

test("count marks are cut out of the summary, the title and the text, and stay in code", async () => {
  const result = await ok("## В паке <!-- count:skills -->2<!-- /count --> скилла\n\nИх **<!--count:skills-->2<!--/count-->**, а в коде `<!-- count:skills -->2<!-- /count -->`.", {
    title: "Скиллы: <!-- count:skills -->2<!-- /count -->",
    summary: "В паке <!-- count:skills -->2<!-- /count --> скилла и <!-- count:stages -->11<!-- /count --> этапов.",
  });
  assert.deepEqual(result.fields, { title: "Скиллы: 2", slug: "sample", section: "Начало", order: 6, summary: "В паке 2 скилла и 11 этапов.", tagline: "" });
  assert.equal(result.html, "<h2>В паке 2 скилла</h2><p>Их <strong>2</strong>, а в коде <code>&lt;!-- count:skills --&gt;2&lt;!-- /count --&gt;</code>.</p>");
  assert.equal(result.counts.firstParagraph, "Их 2, а в коде <!-- count:skills -->2<!-- /count -->.");
  assert.match(await refused("Текст.", { summary: "В паке <!-- count:skills -->два<!-- /count --> скилла." }), /^docs\/sample\.md:5: summary holds a count mark that is not/);
});

test("the outline names every block in order with its kind, level, list kind, marks and link addresses", async () => {
  const result = await ok([
    "## Раздел с `кодом`",
    "",
    "Первый абзац: a < b, snake_case_name, 2 + 2",
    "и вторая строка с **жирным `кодом`**.",
    "",
    "### Подраздел",
    "",
    "- Пункт с [ссылкой](https://example.com/).",
    "- Второй пункт.",
    "",
    "1. Шаг.",
    "2. Шаг с **жирным**.",
    "",
    "```sh",
    "ls",
    "```",
    "",
    "| Что | Где |",
    "| --- | --- |",
    "| `a` | [b](workflow.md) |",
    "",
    "Второй абзац.",
  ].join("\n"));
  assert.deepEqual(result.outline, [
    { kind: "heading", level: 2, text: "Раздел с кодом", marks: [{ mark: "code", text: "кодом" }] },
    { kind: "paragraph", text: "Первый абзац: a < b, snake_case_name, 2 + 2 и вторая строка с жирным кодом.", marks: [{ mark: "bold", text: "жирным кодом" }, { mark: "code", text: "кодом" }] },
    { kind: "heading", level: 3, text: "Подраздел", marks: [] },
    { kind: "list", ordered: false, items: [{ text: "Пункт с ссылкой.", marks: [{ mark: "link", text: "ссылкой", href: "https://example.com/" }] }, { text: "Второй пункт.", marks: [] }] },
    { kind: "list", ordered: true, items: [{ text: "Шаг.", marks: [] }, { text: "Шаг с жирным.", marks: [{ mark: "bold", text: "жирным" }] }] },
    { kind: "code", language: "Shell", code: "ls" },
    { kind: "table", header: [{ text: "Что", marks: [] }, { text: "Где", marks: [] }], rows: [[{ text: "a", marks: [{ mark: "code", text: "a" }] }, { text: "b", marks: [{ mark: "link", text: "b", href: "/wiki/workflow" }] }]] },
    { kind: "paragraph", text: "Второй абзац.", marks: [] },
  ]);
  assert.equal(result.html, [
    "<h2>Раздел с <code>кодом</code></h2>",
    "<p>Первый абзац: a &lt; b, snake_case_name, 2 + 2 и вторая строка с <strong>жирным <code>кодом</code></strong>.</p>",
    "<h3>Подраздел</h3>",
    '<ul><li><p>Пункт с <a href="https://example.com/">ссылкой</a>.</p></li><li><p>Второй пункт.</p></li></ul>',
    "<ol><li><p>Шаг.</p></li><li><p>Шаг с <strong>жирным</strong>.</p></li></ol>",
    '<table><thead><tr><th>Что</th><th>Где</th></tr></thead><tbody><tr><td><code>a</code></td><td><a href="/wiki/workflow">b</a></td></tr></tbody></table>',
    "<p>Второй абзац.</p>",
  ].join(""));
  assert.deepEqual(result.codeBlocks, [{ index: 5, language: "Shell", code: "ls" }]);
  assert.deepEqual(result.counts, {
    headings: 2,
    tables: 1,
    tableRows: 2,
    codeBlocks: 1,
    firstParagraph: "Первый абзац: a < b, snake_case_name, 2 + 2 и вторая строка с жирным кодом.",
    cellTexts: ["Что", "Где", "a", "b"],
    codeTexts: ["ls"],
  });
});

test("what Markdown would read differently from the program is an error, not a guess", async () => {
  const cases = {
    "Текст.\n- Пункт.": /docs\/sample\.md:11: two kinds of block/,
    "- Пункт.\nпродолжение": /docs\/sample\.md:11: two kinds of block/,
    "- Пункт.\n1. Шаг.": /docs\/sample\.md:11: two kinds of block/,
    "- Пункт.\n\n- Ещё пункт.": /docs\/sample\.md:12: two lists of one kind in a row/,
    "1. Шаг.\n\n1. Шаг.": /two lists of one kind in a row/,
    "1. Шаг.\n3. Шаг.": /docs\/sample\.md:11: numbered list counts 1, 2, 3; this item should be 2/,
    "2. Шаг.": /numbered list counts 1, 2, 3/,
    "* Пункт.": /a list item is written as '- text'/,
    "+ Пункт.": /a list item is written as '- text'/,
    "-  Пункт.": /a list item is written as '- text'/,
    "1) Шаг.": /a numbered list item is written as '1\. text'/,
    "## Раздел\nТекст.": /docs\/sample\.md:11: two kinds of block/,
    "## Раздел ##": /heading ends with #/,
    "##Раздел": /heading is written as/,
    "##": /heading is written as/,
    "| а | б |\n| --- | --- |\nтекст": /docs\/sample\.md:12: two kinds of block/,
    "Текст с  пробелом в конце. ": /line ends with a space/,
    "\tТекст.": /line starts with a space or a tab/,
    "Это ``код`` в строке.": /single backquotes/,
    "Это `код без конца.": /never closed/,
    "Это ` код ` с пробелами.": /starts or ends with a space/,
    "Это **жирный без конца.": /bold is never closed/,
    "Это ** жирный ** с пробелами.": /bold must wrap text/,
    "Это 2 * 3 в тексте.": /italic or a stray \*/,
    "Имя _file.md в тексте.": /emphasis with _/,
    "Звёздочка \\* в тексте.": /backslash escape/,
    "Знак &amp; в тексте.": /HTML entity/,
    "Адрес <https://example.com> в тексте.": /HTML outside code/,
  };
  for (const [body, message] of Object.entries(cases)) assert.match(await refused(body), message, JSON.stringify(body));
});

test("frontmatter is read strictly and the fields follow the collection", async () => {
  const text = (lines) => ["---", ...lines, "---", "", "Текст.", ""].join("\n");
  const head = ["title: Страница", "section: Начало", "order: 6", "summary: Одно предложение.", "sources:", "  - README.md"];
  const run = async (lines, file = "docs/sample.md") => (await convert({ [file]: text(lines) }))[file];
  assert.deepEqual((await run(head)).fields, { title: "Страница", slug: "sample", section: "Начало", order: 6, summary: "Одно предложение.", tagline: "" });
  // The tagline is optional: a short line for the cards of the start page.
  assert.equal((await run([...head.slice(0, 4), "tagline: Уточняем цель", ...head.slice(4)])).fields.tagline, "Уточняем цель");
  // The start page has no section and keeps its file name as the record address.
  assert.deepEqual((await run(head.filter((line) => !line.startsWith("section")), "docs/README.md")).fields, { title: "Страница", slug: "README", section: "", order: 6, summary: "Одно предложение.", tagline: "" });
  const without = (key) => head.filter((line) => !line.startsWith(key));
  const cases = [
    [without("title"), /docs\/sample\.md:1: frontmatter needs title/],
    [without("section"), /frontmatter needs section/],
    [without("order"), /frontmatter needs order/],
    [without("summary"), /frontmatter needs summary/],
    [[...head.slice(0, 4), "tagline: Коротко *важно*", ...head.slice(4)], /docs\/sample\.md:6: tagline is plain text/],
    [[...head.slice(0, 4), "tagline:", ...head.slice(4)], /frontmatter needs tagline/],
    [[...head.slice(0, 4), "tagline: Раз", "tagline: Два", ...head.slice(4)], /frontmatter repeats tagline/],
    [without("  - "), /at least one entry in sources/],
    [head.map((line) => line.replace("order: 6", "order: шесть")), /order must be a whole number/],
    [head.map((line) => line.replace("title: Страница", "title: \"Страница\"")), /docs\/sample\.md:2: quoted value/],
    [head.map((line) => line.replace("order: 6", "order: 6 # меню")), /docs\/sample\.md:4: comment or trailing space/],
    [[...head, "draft: true"], /docs\/sample\.md:8: frontmatter line is not one of/],
    [[...head, "title: Ещё"], /frontmatter repeats title/],
    [head.map((line) => line.replace("title: Страница", "title:")), /frontmatter needs title/],
    [head.map((line) => line.replace("sources:", "sources: README.md")), /sources is a list/],
  ];
  for (const [lines, message] of cases) {
    const result = await run(lines);
    assert.equal(result.ok, false, JSON.stringify(lines));
    assert.match(result.error, message);
  }
  assert.match((await run(head, "docs/README.md")).error, /docs\/README\.md:3: the start page has no section/);
  assert.match((await convert({ "docs/sample.md": "Текст без шапки.\n" }))["docs/sample.md"].error, /page must open with frontmatter/);
  assert.match((await convert({ "docs/sample.md": "---\ntitle: Страница\n\nТекст.\n" }))["docs/sample.md"].error, /frontmatter is never closed/);
  // Windows line ends are the same page.
  const unix = await run(head);
  assert.deepEqual((await convert({ "docs/sample.md": text(head).replace(/\n/g, "\r\n") }))["docs/sample.md"], unix);
});

test("a page that fails does not stop the others, and the page list is checked", async () => {
  const results = await convert({
    "docs/README.md": page({ section: "", order: 0, body: "[Плохая](bad.md) и [хорошая](good.md)." }),
    "docs/bad.md": page({ order: 1, body: "Это *курсив*." }),
    "docs/good.md": page({ order: 2, body: "Текст." }),
    "docs/stages/good.md": page({ order: 3, body: "Текст." }),
    "docs/Good.md": page({ order: 4, body: "Текст." }),
    "skills/idea/SKILL.md": page({ order: 5, body: "Текст." }),
    "docs/notes.txt": page({ order: 6, body: "Текст." }),
    "docs/empty.md": null,
  });
  assert.equal(results["docs/README.md"].ok, true);
  assert.equal(results["docs/README.md"].html, '<p><a href="/wiki/bad">Плохая</a> и <a href="/wiki/good">хорошая</a>.</p>');
  assert.match(results["docs/bad.md"].error, /^docs\/bad\.md:10: italic or a stray \*/);
  for (const file of ["docs/good.md", "docs/stages/good.md", "docs/Good.md"]) {
    assert.ok(results[file].error.startsWith(`${file}: file name is shared by docs/good.md, docs/stages/good.md, docs/Good.md`), results[file].error);
  }
  assert.match(results["skills/idea/SKILL.md"].error, /^skills\/idea\/SKILL\.md: a wiki page is a \.md file in docs\//);
  assert.match(results["docs/notes.txt"].error, /^docs\/notes\.txt: a wiki page is a \.md file in docs\//);
  assert.match(results["docs/empty.md"].error, /^docs\/empty\.md: page text is missing/);
});

test("a code language is looked up among the known ones only", async () => {
  assert.match(await refused("```constructor\nx\n```"), /docs\/sample\.md:10: code language constructor is not known to the site/);
  assert.match(await refused("```toString\nx\n```"), /code block opens with/);
  assert.match(await refused("```__proto__\nx\n```"), /code block opens with/);
  for (const language of ["sh", "bash", "shell"]) assert.equal((await ok(`\`\`\`${language}\nx\n\`\`\``)).codeBlocks[0].language, "Shell");
});

test("section is one of the four of the collection, order a short whole number, title and summary plain text", async () => {
  for (const section of ["Начало", "Этапы", "Устройство", "Справка"]) assert.equal((await ok("Текст.", { section })).fields.section, section);
  for (const section of ["Прочее", "начало", "Начало.", "Start"]) assert.match(await refused("Текст.", { section }), /^docs\/sample\.md:3: section must be one of/, section);

  for (const order of ["0", "7", "9999"]) assert.equal((await ok("Текст.", { order })).fields.order, Number(order));
  for (const order of ["007", "00", "12345", "-1", "1.5", "1e3", "0x10", "<!-- count:skills -->2<!-- /count -->", "шесть"]) {
    assert.match(await refused("Текст.", { order }), /^docs\/sample\.md:4: order must be a whole number from 0 to 9999/, order);
  }

  const marked = ["Это `код`", "Это *курсив*", "Это **жирный**", "Это _курсив_", "Смотрите [ссылку](workflow.md)", "Скобка ] одна", "Тег <b>", "Больше > меньше", "Знак &amp; тут", "Знак &#38; тут", "|", ">", "|-", ">+"];
  for (const value of marked) {
    assert.match(await refused("Текст.", { title: value }), /^docs\/sample\.md:2: title is plain text/, value);
    assert.match(await refused("Текст.", { summary: value }), /^docs\/sample\.md:5: summary is plain text/, value);
  }
  const plain = await ok("Текст.", { title: "Имя snake_case и AT&T, 50% & \"кавычки\"", summary: "Всего <!-- count:skills -->2<!-- /count --> | две части." });
  assert.equal(plain.fields.title, "Имя snake_case и AT&T, 50% & \"кавычки\"");
  assert.equal(plain.fields.summary, "Всего 2 | две части.");
});

test("a page path outside the plain form is an error, and the page list is a plain object", async () => {
  const good = ["docs/a.md", "docs/stages/a-b_c.1.md", "docs/README.md"];
  const bad = ["docs//a.md", "docs/./a.md", "docs/../a.md", "docs/x/../a.md", "docs/a b.md", "docs/.md", "docs/стр.md", "docs/a.md/", "/docs/a.md", "docs/a.MD", "docs/stages/README.md", "docs/stages/readme.md", "docs/a/.md", "docs\\a.md"];
  for (const file of good) assert.equal((await convert({ [file]: page({ section: file === "docs/README.md" ? "" : "Начало" }) }))[file].ok, true, file);
  for (const file of bad) {
    const result = (await convert({ [file]: page({}) }))[file];
    assert.equal(result.ok, false, file);
    assert.ok(result.error.startsWith(`${file}: `), result.error);
  }
  class Pages { constructor() { this["docs/a.md"] = page({}); } }
  for (const pages of [[page({})], new Map([["docs/a.md", page({})]]), new Pages(), "docs", 1]) {
    const report = await wikiSync({ mode: "convert", pages });
    assert.equal(report.status, "unknown-test-argument");
    assert.equal(report.pages, undefined);
  }
});

test("characters a reader cannot see and loose spacing are errors with the page and the line", async () => {
  const char = (code) => String.fromCharCode(code);
  const hidden = { "no-break space": 0xa0, "zero width space": 0x200b, "zero width non-joiner": 0x200c, "zero width joiner": 0x200d, "line separator": 0x2028, "paragraph separator": 0x2029, "byte order mark": 0xfeff, "carriage return": 13 };
  for (const [name, code] of Object.entries(hidden)) {
    assert.match(await refused(`Первая строка.\n\nСло${char(code)}во.`), new RegExp(`^docs/sample\\.md:12: character U\\+${code.toString(16).toUpperCase().padStart(4, "0")}`), name);
    assert.match(await refused(`\`\`\`sh\nl${char(code)}s\n\`\`\``), /^docs\/sample\.md:11: character U\+/, name);
    assert.match(await refused("Текст.", { summary: `Одно${char(code)}предложение.` }), /^docs\/sample\.md:5: character U\+/, name);
  }
  const bom = await convert({ "docs/sample.md": char(0xfeff) + page({ body: "Текст." }) });
  assert.match(bom["docs/sample.md"].error, /^docs\/sample\.md:1: page starts with a byte order mark/);

  assert.match(await refused("Первая.\n\nСлово\tслово."), /^docs\/sample\.md:12: tab in the text/);
  assert.match(await refused("| а\tб | в |\n| --- | --- |\n| г | д |"), /^docs\/sample\.md:10: tab in the text/);
  assert.match(await refused("Первая.\n\nСлово  слово."), /^docs\/sample\.md:12: two spaces in a row/);
  assert.match(await refused("- Пункт.\n- Слово  слово."), /^docs\/sample\.md:11: two spaces in a row/);
  assert.match(await refused("| а | б |\n| --- | --- |\n| г  д | е |"), /^docs\/sample\.md:12: two spaces in a row/);
  assert.match(await refused("Это `a  b` в коде."), /^docs\/sample\.md:10: two spaces in a row/);
  assert.match(await refused("Это `a\tb` в коде."), /^docs\/sample\.md:10: tab in the text/);
  assert.match(await refused("Текст.", { title: "Два  пробела" }), /^docs\/sample\.md:2: two spaces in a row/);
  assert.match(await refused("Текст.", { summary: "Таб\tтут." }), /^docs\/sample\.md:5: tab in the text/);
  // A code block keeps its tabs and runs of spaces, and table cells may be padded.
  assert.deepEqual((await ok("```sh\nif a;  then\n\tls\nfi\n```")).codeBlocks[0].code, "if a;  then\n\tls\nfi");
  assert.equal((await ok("|  а  |   б |\n| --- | --- |\n| г   | д |")).html, "<table><thead><tr><th>а</th><th>б</th></tr></thead><tbody><tr><td>г</td><td>д</td></tr></tbody></table>");
});

test("a folder link whose name looks like a file is an error", async () => {
  assert.match(await refused("[Страница](workflow.md/)."), /docs\/sample\.md:10: link workflow\.md\/ is written as a folder but names a file: workflow\.md/);
  assert.match(await refused("[Файл](../README.md/)."), /is written as a folder but names a file: README\.md/);
  assert.match(await refused("[Файл](../scripts/verify.mjs/.)."), /is written as a folder but names a file: verify\.mjs/);
  assert.deepEqual(hrefs((await ok("[Папка](../skills/) и [ещё](../scripts/wiki-sync/).")).outline), ["https://github.com/darkdepot/mono/tree/main/skills", "https://github.com/darkdepot/mono/tree/main/scripts/wiki-sync"]);
});

test("bold in bold and a link in a link are refused", async () => {
  assert.match(await refused("Это **a **b** c** тут."), /^docs\/sample\.md:10: bold must wrap text/);
  assert.match(await refused("Это **a**b** тут."), /^docs\/sample\.md:10: /);
  assert.match(await refused("Это [a [b](workflow.md)](workflow.md) тут."), /^docs\/sample\.md:10: link does not parse/);
  assert.match(await refused("Это [a](workflow.md)](workflow.md) тут."), /^docs\/sample\.md:10: stray \]/);
  assert.match(await refused("Это **[a **b** c](workflow.md)** тут."), /^docs\/sample\.md:10: /);
});

test("quotes are escaped in the text and in a link address", async () => {
  const result = await ok("Слово \"в кавычках\", `код \"x\"` и [адрес](https://example.com/a\"b).");
  assert.equal(result.html, '<p>Слово &quot;в кавычках&quot;, <code>код &quot;x&quot;</code> и <a href="https://example.com/a&quot;b">адрес</a>.</p>');
  assert.equal(result.outline[0].text, 'Слово "в кавычках", код "x" и адрес.');
  assert.deepEqual(hrefs(result.outline), ['https://example.com/a"b']);
});

test("a code block keeps its first and last empty lines and its indent", async () => {
  const result = await ok("```sh\n\n  indented\nmiddle\n\n```");
  assert.deepEqual(result.codeBlocks, [{ index: 0, language: "Shell", code: "\n  indented\nmiddle\n" }]);
  assert.deepEqual(result.counts.codeTexts, ["\n  indented\nmiddle\n"]);
  assert.equal((await ok("```sh\n  indented\n```")).codeBlocks[0].code, "  indented");
});

test("an error names the line it is on: a later line of a paragraph, a later list item, a table row", async () => {
  assert.match(await refused("Первая строка.\nВторая строка.\nТретья *строка*."), /^docs\/sample\.md:12: italic/);
  assert.match(await refused("- Первый.\n- Второй.\n- Третий *пункт*."), /^docs\/sample\.md:12: italic/);
  assert.match(await refused("1. Первый.\n2. Второй *шаг*."), /^docs\/sample\.md:11: italic/);
  assert.match(await refused("| а | б |\n| --- | --- |\n| в | г |\n| д | *е* |"), /^docs\/sample\.md:13: italic/);
  assert.match(await refused("| а | б |\n| --- | --- |\n| в | *г* |"), /^docs\/sample\.md:12: italic/);
  assert.match(await refused("| а | *б* |\n| --- | --- |\n| в | г |"), /^docs\/sample\.md:10: italic/);
  assert.match(await refused("## Раздел\n\nТекст.\n\n### Под *раздел*"), /^docs\/sample\.md:14: italic/);
});

// ---- A stand-in Framer and a stand-in network ----
// The stand-in Framer is built from the answers the real Framer gave in the trial
// project (scripts/fixtures/wiki-sync/framer-readback.json): the fields of the
// collection, the nodes a record text reads back as, what a copy looks like, how
// addresses and section values are saved, how unpublished changes are counted.
const RECORDED = JSON.parse(read("scripts/fixtures/wiki-sync/framer-readback.json"));
const CODE_BLOCK = RECORDED.codeBlockComponent;
// The Tagline field came after the recording; it is a plain text field like Summary.
const VARIABLES = [...RECORDED.collection.variables, { type: "string", name: "Tagline", initialValue: "", id: "TgLn0Wiki" }];
const VAR = Object.fromEntries(VARIABLES.map((variable) => [variable.name, variable]));
const control = (name) => `$control__${VAR[name].id}`;
const SECTION_ID = Object.fromEntries(VAR.Section.cases.map((entry) => [entry.name, entry.id]));
const CODE_DEFAULTS = Object.fromEntries(Object.entries(RECORDED.shapeSample.body.find((node) => node.type === "TextComponentInstance")).filter(([name]) => !["id", "$control__code", "$control__language"].includes(name)));
const WORK = /^wiki-sync-(draft|copy)-(.+)-(\d{10,})(?:-\d{1,3})?$/;
const RAW = (branch) => `https://raw.githubusercontent.com/darkdepot/mono/${branch}/`;
const TREE = (branch) => `https://api.github.com/repos/darkdepot/mono/git/trees/${branch}?recursive=1`;
const HASH_FILE = "scripts/wiki-sync/program.sha256";
const MINUTE = 60000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

const ENTITY = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };
const decode = (text) => text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name) => (name[0] === "#"
  ? String.fromCodePoint(name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1)))
  : ENTITY[name] ?? whole));

// HTML in, the nodes Framer keeps out. Only the tags the recorded answers cover.
function parseHtml(html) {
  const root = { tag: "root", children: [] };
  const stack = [root];
  for (const part of html.matchAll(/<(\/?)([a-z0-9]+)((?:\s+[a-z-]+="[^"]*")*)\s*>|([^<]+)/g)) {
    if (part[4] !== undefined) stack.at(-1).children.push(decode(part[4]).replace(/\n/g, " "));
    else if (part[1]) stack.pop();
    else {
      const element = { tag: part[2], attrs: Object.fromEntries([...part[3].matchAll(/([a-z-]+)="([^"]*)"/g)].map((attr) => [attr[1], decode(attr[2])])), children: [] };
      stack.at(-1).children.push(element);
      stack.push(element);
    }
  }
  assert.equal(stack.length, 1, `unbalanced HTML: ${html}`);
  const runs = (nodes, marks) => nodes.flatMap((node) => (typeof node === "string"
    ? [{ type: "TextRun", text: node, bold: marks.bold, italic: marks.italic, inlineCode: marks.inlineCode, ...(marks.link ? { link: marks.link } : {}) }]
    : runs(node.children, {
      ...marks,
      ...(node.tag === "strong" ? { bold: true } : node.tag === "em" ? { italic: true } : node.tag === "code" ? { inlineCode: true }
        : node.tag === "a" ? { link: { href: node.attrs.href, openInNewTab: false, smoothScroll: false, rel: "" } } : assert.fail(`the stand-in Framer does not know <${node.tag}> inside a text`)),
    })));
  // Recorded: an element without text, an empty table cell, keeps one line break.
  const paragraph = (nodes, tag = "p") => ({ type: "TextBlock", tag, children: nodes.length === 0 ? [{ type: "TextLineBreak" }] : runs(nodes, { bold: false, italic: false, inlineCode: false }) });
  const block = (element) => {
    if (["h2", "h3", "p"].includes(element.tag)) return paragraph(element.children, element.tag);
    if (element.tag === "ul" || element.tag === "ol") return { type: element.tag === "ul" ? "TextBulletList" : "TextNumberedList", children: element.children.map((item) => ({ type: "TextListItem", children: item.children.map(block) })) };
    if (element.tag === "table") {
      const rows = element.children.flatMap((part) => (part.tag === "tr" ? [part] : part.children));
      return { type: "TextTable", children: rows.map((row) => ({ type: "TextTableRow", children: row.children.map((cell) => ({ type: "TextTableCell", cellType: cell.tag === "th" ? "header" : "cell", children: [paragraph(cell.children)] })) })) };
    }
    return assert.fail(`the stand-in Framer does not know <${element.tag}>`);
  };
  return root.children.map(block);
}

// The published site of the stand-in: a page the way Framer renders a record, with the
// menu of every record but the start one, the title outside the text, the text in the
// layer named Body and each code block as a component holding its own styles, rendered
// once for each breakpoint.
const LIVE = "https://wiki.example/";
const escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function liveBody(nodes) {
  const run = (node) => {
    if (node.type === "TextLineBreak") return "<br>";
    let html = escapeHtml(node.text);
    if (node.inlineCode) html = `<code class="framer-text">${html}</code>`;
    if (node.bold) html = `<strong class="framer-text">${html}</strong>`;
    if (node.link) html = `<!--$--><a class="framer-text" href="${escapeHtml(node.link.href)}">${html}</a><!--/$-->`;
    return html;
  };
  const block = (node) => {
    if (node.type === "TextBlock") return `<${node.tag} dir="auto" class="framer-text">${node.children.map(run).join("")}</${node.tag}>`;
    if (node.type === "TextBulletList" || node.type === "TextNumberedList") {
      const tag = node.type === "TextBulletList" ? "ul" : "ol";
      return `<${tag} class="framer-text">${node.children.map((item) => `<li class="framer-text">${item.children.map(block).join("")}</li>`).join("")}</${tag}>`;
    }
    if (node.type === "TextTable") {
      return `<table class="framer-text"><tbody>${node.children.map((row) => `<tr>${row.children.map((cell) => { const tag = cell.cellType === "header" ? "th" : "td"; return `<${tag}>${cell.children.map(block).join("")}</${tag}>`; }).join("")}</tr>`).join("")}</tbody></table>`;
    }
    if (node.type === "TextComponentInstance") {
      // Framer renders a code block once per breakpoint, each copy in a wrapper that a
      // style hides on the other breakpoints, so the page holds every block twice.
      const copy = (hidden) => `<div class="ssr-variant ${hidden}"><div class="cb"><div class="sp-wrapper"><pre class="sp-pre-placeholder">${escapeHtml(node.$control__code)}</pre></div><style>.sp{--x:"<b>"}</style></div></div>`;
      return copy("hidden-1nxotrc") + copy("hidden-1uj4v0c");
    }
    return assert.fail(`the stand-in site does not know ${node.type}`);
  };
  return nodes.map(block).join("");
}
function livePage(live, address) {
  if (!live) return null;
  const records = [...live.values()];
  const record = address === "" ? records.find((one) => one.order === 0) : address.startsWith("wiki/") ? live.get(address.slice(5)) : undefined;
  if (!record) return null;
  const menu = records.filter((one) => one.order !== 0).map((one) => `<a href="./wiki/${one.slug}"><p>${escapeHtml(one.title)}</p></a>`).join("");
  return `<!doctype html><html><head><style>div{color:red}</style><script>var a = "<div>";</script></head><body><div id="main"><nav>${menu}</nav><article><div data-framer-name="Title"><h1>${escapeHtml(record.title)}</h1></div><div class="b" data-framer-name="Body" data-framer-component-type="RichTextContainer">${liveBody(record.body)}</div></article><aside><h2>Footer</h2></aside></div></body></html>`;
}

// One stand-in project and one stand-in repository for any number of runs. Every call
// of every run lands in one log. With `held` set, each answer Framer or the network
// gives later (a fetch, a publishing state, a record read back, a publication) waits in
// `queue` until the test lets it go, so the test decides how the steps of two runs mix.
function world({ pages = {}, branch = "main", text = functionText, collection = "Wiki", variables = VARIABLES } = {}) {
  const lock = (files) => `${JSON.stringify({ pages: Object.fromEntries(Object.keys(files).filter((file) => file.startsWith("docs/") && file.endsWith(".md")).map((file) => [file, {}])) })}\n`;
  const w = {
    log: [],
    queue: [],
    onGate: null,
    held: false,
    branch,
    // The repository: path -> text. The page list follows the pages unless a test sets it.
    files: { ...pages, [HASH_FILE]: `${sha256(text)}\n` },
    list: undefined,
    tree: undefined,
    collections: [{ id: "colWiki01", type: "CollectionNode", name: collection, variables: structuredClone(variables) }],
    items: new Map(),
    changes: new Map(),
    otherChanges: 0,
    publishing: { status: "ready", target: "production" },
    publishes: 0,
    // What a visitor gets: slug -> record, set by a publication; `shells` answers come as
    // the empty page Framer first gives after a publication; `liveFault` may change or
    // refuse (null) the page a visitor gets.
    live: null,
    shells: 0,
    liveFault: null,
    liveUrl: undefined,
    fault: null,
    fetchFault: null,
    spoil: null,
    spoilCopy: null,
    readFault: null,
    serial: 0,
  };
  const col = () => w.collections[0];
  const gate = (run, label) => (w.held ? new Promise((release) => { w.queue.push({ run, label, release }); w.onGate?.(); }) : Promise.resolve());
  const variableOf = (name) => col().variables.find((variable) => `$control__${variable.id}` === name);
  const bodyId = () => col().variables.find((variable) => variable.type === "richtext").id;
  const slugId = () => col().variables.find((variable) => variable.type === "slug").id;
  const titleId = () => col().variables.find((variable) => variable.name === "Title").id;
  const freeSlug = (wanted, own) => {
    const taken = (slug) => [...w.items.values()].some((item) => item.id !== own && item.values[slugId()] === slug);
    if (!taken(wanted)) return wanted;
    for (let n = 2; ; n++) if (!taken(`${wanted}-${n}`)) return `${wanted}-${n}`;
  };
  const touch = (item, status) => {
    const before = w.changes.get(item.id);
    // Recorded: a record added and removed before a publication is not counted, an
    // edit of a published record is counted even after the old value is put back.
    if (status === "removed" && before === "added") w.changes.delete(item.id);
    else if (status === "removed") w.changes.set(item.id, "removed:" + item.values[slugId()]);
    else if (before === undefined) w.changes.set(item.id, status);
  };
  const apply = (run, call, item, attrs) => {
    for (const [name, value] of Object.entries(attrs)) {
      if (name === "parent") continue;
      if (name === "draft") { if (value === true) item.draft = true; else delete item.draft; continue; }
      const variable = variableOf(name);
      assert.ok(variable, `the stand-in Framer has no field ${name}`);
      if (variable.type === "slug") item.values[variable.id] = freeSlug(String(value).toLowerCase(), item.id);
      else if (variable.type === "enum") {
        // Recorded: a value that is not a case id is refused without a throw.
        if (value === null) delete item.values[variable.id];
        else if (variable.cases.some((entry) => entry.id === value)) item.values[variable.id] = value;
      } else if (variable.type === "richtext") {
        item.body = parseHtml(w.spoil ? w.spoil({ run, call, item: w.view(item.id), html: value }) : value);
        item.inserts = 0;
      } else item.values[variable.id] = value;
    }
  };
  // The body with the ids Framer gives: blocks are numbered in order, an inserted
  // component has its own count and does not take a number.
  const withIds = (item) => {
    let n = 0;
    const walk = (node, id) => ({ id, ...node, ...(node.children ? { children: node.children.map((child, at) => walk(child, `${id}:${at}`)) } : {}) });
    return item.body.map((node) => {
      const { insert, ...rest } = node;
      return insert === undefined ? walk(rest, `v:${item.id}/${bodyId()}:${n++}`) : { id: `v:${item.id}/${bodyId()}:insert:${insert}`, ...rest };
    });
  };
  w.view = (id) => {
    const item = w.items.get(id);
    if (!item) return null;
    return {
      id: item.id, type: "CollectionItemNode", ...(item.draft ? { draft: true } : {}), name: null, visible: false,
      ...Object.fromEntries(Object.entries(item.values).map(([variable, value]) => [`$control__${variable}`, value])),
      [`$control__${bodyId()}`]: withIds(item),
    };
  };
  const newItem = () => ({ id: `item${String(++w.serial).padStart(4, "0")}`, values: {}, body: [], inserts: 0 });
  // Recorded: a write to a record that is gone throws, in these words.
  const missing = (call, id) => `api.tree.${call} failed with {"nodeId":"${id}"}: The target does not exist. Re-read the project and retry with a current target id.`;
  const tree = (run) => {
    const note = (call, detail, write = false) => { w.log.push({ run, call, write, ...detail }); };
    const guard = (call, detail) => { if (w.fault) w.fault({ run, call, ...detail }); };
    return {
      getNodesOfTypes(type) {
        note("getNodesOfTypes", { type });
        assert.equal(type, "CollectionNode");
        return structuredClone(w.collections);
      },
      getDescendantsOfTypes(node, type) {
        assert.equal(type, "CollectionItemNode");
        assert.equal(node.id, col().id);
        return [...w.items.keys()].map(w.view);
      },
      get(id) { return w.view(id); },
      async serialize(id, options) {
        note("serialize", { id, slug: w.items.get(id)?.values[slugId()] });
        assert.deepEqual(options, { depth: 8 });
        if (w.readFault) w.readFault({ run, id, item: w.view(id) });
        await gate(run, "serialize");
        return w.view(id);
      },
      insert(type, id, attrs) {
        if (type === "TextComponentInstance") {
          const [itemId, variable] = attrs.parent.split("/");
          const item = w.items.get(itemId);
          note("insert", { id: itemId, slug: item?.values[slugId()], code: true }, true);
          guard("insert", { id: itemId, item: w.view(itemId), attrs });
          assert.ok(item, `no record ${itemId}`);
          assert.equal(variable, bodyId());
          assert.equal(attrs.component, CODE_BLOCK);
          item.body.splice(attrs.index, 0, { type: "TextComponentInstance", component: CODE_BLOCK, ...CODE_DEFAULTS, $control__code: attrs.$control__code, $control__language: attrs.$control__language, insert: item.inserts++ });
          touch(item, "updated");
          return { id: `v:${itemId}/${variable}:insert:${item.inserts - 1}` };
        }
        assert.equal(type, "CollectionItemNode");
        assert.equal(typeof id, "string");
        assert.equal(attrs.parent?.id ?? attrs.parent, col().id);
        const item = newItem();
        note("insert", { id: item.id, slug: String(attrs[`$control__${slugId()}`]), draft: attrs.draft === true }, true);
        guard("insert", { id: item.id, item: null, attrs });
        w.items.set(item.id, item);
        apply(run, "insert", item, attrs);
        touch(item, "added");
        return { id: item.id };
      },
      patch(id, attrs) {
        const item = w.items.get(id);
        note("patch", { id, slug: item?.values[slugId()], keys: Object.keys(attrs) }, true);
        guard("patch", { id, item: w.view(id), attrs });
        if (!item) throw new Error(missing("patch", id));
        apply(run, "patch", item, attrs);
        touch(item, "updated");
      },
      remove(id) {
        const item = w.items.get(id);
        note("remove", { id, slug: item?.values[slugId()] }, true);
        guard("remove", { id, item: w.view(id) });
        if (!item) throw new Error(missing("remove", id));
        touch(item, "removed");
        w.items.delete(id);
      },
      duplicate(id, name) {
        const from = w.items.get(id);
        note("duplicate", { id, slug: from?.values[slugId()] }, true);
        guard("duplicate", { id, item: w.view(id) });
        assert.ok(from, `no record ${id}`);
        assert.equal(typeof name, "string");
        // Recorded: the copy is a draft, "<title> Copy" at "<address>-copy", then "Copy 2" at "-copy-2".
        const item = { ...newItem(), values: { ...from.values }, body: structuredClone(from.body), inserts: from.inserts, draft: true };
        const base = `${from.values[slugId()]}-copy`;
        const slug = freeSlug(base, item.id);
        item.values[slugId()] = slug;
        item.values[titleId()] = `${from.values[titleId()]} Copy${slug === base ? "" : ` ${slug.slice(base.length + 1)}`}`;
        if (w.spoilCopy) w.spoilCopy(item);
        w.items.set(item.id, item);
        w.log.at(-1).made = item.id;
        touch(item, "added");
        return { id: item.id };
      },
    };
  };
  w.session = (run) => {
    const strict = (group, target) => new Proxy(target, { get: (_, name) => (name in target || typeof name !== "string" ? target[name] : assert.fail(`unexpected Framer call ${group}.${name}`)) });
    const status = () => ({
      ...w.publishing,
      urls: w.liveUrl === null ? {} : { production: LIVE.slice(0, -1) },
      changesCount: w.changes.size + w.otherChanges,
      changes: [...w.changes].map(([nodeId, state]) => ({ type: "CollectionItem", nodeId, name: `${col().name.toLowerCase()}/${state.startsWith("removed:") ? state.slice(8) : w.items.get(nodeId).values[slugId()]}`, status: state.split(":")[0] })),
      errors: [], warnings: [], stagingEnabled: false,
    });
    const api = strict("api", {
      tree: strict("tree", tree(run)),
      publishing: strict("publishing", {
        async status(...rest) {
          w.log.push({ run, call: "status", write: false });
          assert.deepEqual(rest, []);
          await gate(run, "status");
          return status();
        },
        async publish() {
          w.log.push({ run, call: "publish", write: false });
          await gate(run, "publish");
          if (w.publishing.fails) throw new Error(w.publishing.fails);
          w.publishes++;
          w.changes.clear();
          w.otherChanges = 0;
          // What a visitor sees after this publication: the records that are not drafts.
          w.live = new Map(w.real().map((record) => [record.slug, record]));
        },
      }),
    });
    const fetch = async (url, ...rest) => {
      w.log.push({ run, call: "fetch", write: false, url: String(url) });
      assert.deepEqual(rest, []);
      await gate(run, "fetch");
      const refused = { ok: false, status: 0, text: async () => "", json: async () => { throw new Error("no answer"); } };
      const answer = (body) => ({ ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) });
      if (w.fetchFault) {
        const forced = w.fetchFault({ run, url: String(url) });
        if (forced === null) return refused;
        if (forced !== undefined) return forced;
      }
      if (url === TREE(w.branch)) {
        if (w.tree === null) return refused;
        return answer(JSON.stringify(w.tree ?? { sha: "0", truncated: false, tree: [...Object.keys(w.files), "docs/sources.lock.json"].map((file) => ({ path: file, type: "blob" })) }));
      }
      if (String(url).startsWith(LIVE)) {
        const address = String(url).slice(LIVE.length).split("?")[0];
        if (w.shells > 0) { w.shells--; return answer("<html><body><div id=\"main\"></div></body></html>"); }
        const html = livePage(w.live, address);
        const given = w.liveFault ? w.liveFault({ run, address, html }) : html;
        return typeof given === "string" ? answer(given) : refused;
      }
      if (!String(url).startsWith(RAW(w.branch))) return refused;
      const file = String(url).slice(RAW(w.branch).length);
      const body = file === "docs/sources.lock.json" ? (w.list === undefined ? lock(w.files) : w.list) : w.files[file];
      return typeof body === "string" ? answer(body) : refused;
    };
    return { api, fetch };
  };
  // Seeds a record the way the documented calls would, outside any run and its log.
  w.add = ({ slug, title = "Запись", section, order = 1, summary = "Описание.", tagline = "", html = "<p>Текст.</p>", codeBlocks = [], draft = false, publishedBefore = true }) => {
    const quiet = tree("seed");
    const made = quiet.insert("CollectionItemNode", "seed", {
      parent: col().id, [control("Title")]: title, [control("Slug")]: slug, [control("Order")]: order, [control("Summary")]: summary, [control("Tagline")]: tagline, [control("Body")]: html,
      ...(section ? { [control("Section")]: SECTION_ID[section] ?? section } : {}), ...(draft ? { draft: true } : {}),
    });
    for (const blockOf of codeBlocks) quiet.insert("TextComponentInstance", "seed", { parent: `${made.id}/${VAR.Body.id}`, index: blockOf.index, component: CODE_BLOCK, $control__code: blockOf.code, $control__language: blockOf.language });
    if (publishedBefore) {
      w.changes.delete(made.id);
      if (!draft) (w.live ??= new Map()).set(String(slug).toLowerCase(), w.record(made.id));
    }
    w.log = w.log.filter((entry) => entry.run !== "seed");
    return made.id;
  };
  const strip = (value) => (Array.isArray(value) ? value.map(strip) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([name]) => name !== "id").map(([name, inner]) => [name, strip(inner)])) : value);
  // A record without its ids: what a visitor would get from it.
  w.record = (id) => {
    const view = w.view(id);
    return view && { id, slug: view[control("Slug")], title: view[control("Title")], section: view[control("Section")] ?? null, order: view[control("Order")], summary: view[control("Summary")], tagline: view[control("Tagline")] ?? "", draft: view.draft === true, body: strip(view[control("Body")]) };
  };
  w.records = () => [...w.items.keys()].map(w.record);
  w.real = () => w.records().filter((record) => !WORK.test(record.slug));
  w.work = () => w.records().filter((record) => WORK.test(record.slug));
  w.bySlug = (slug) => w.records().find((record) => record.slug === slug) ?? null;
  w.writes = (run) => w.log.filter((entry) => entry.write && (run === undefined || entry.run === run));
  w.fetched = (run) => w.log.filter((entry) => entry.call === "fetch" && (run === undefined || entry.run === run)).map((entry) => entry.url);
  w.forget = () => { w.log = []; w.publishes = 0; };
  return w;
}

let runs = 0;
// One run of the program in a stand-in world: the stand-ins go in as the argument.
function start(w, { text = functionText, name = `run-${++runs}`, pause } = {}) {
  const session = w.session(name);
  return build({}, text).fn({ mode: "run", api: session.api, fetch: session.fetch, ...(pause ? { pause } : {}) }).then((report) => ({ ...report, run: name }));
}
// Every text a visitor reads in a record: runs and code blocks, in order.
const wordsOf = (body) => body.flatMap((node) => (node.type === "TextRun" ? [node.text] : node.type === "TextComponentInstance" ? [node.$control__code] : wordsOf(node.children ?? []))).join("");
const sameContent = (record) => ({ ...record, id: undefined });
// What the collection must hold for the given page texts: every page carried by the
// program's transfer and written with the documented calls into a fresh stand-in,
// without the comparison of the run.
async function expected(pages) {
  const carried = await convert(pages);
  const fresh = world();
  for (const entry of Object.values(carried)) {
    assert.equal(entry.ok, true, entry.error);
    fresh.add({ ...entry.fields, slug: entry.fields.slug, section: entry.fields.section || undefined, html: entry.html, codeBlocks: entry.codeBlocks });
  }
  return new Map(fresh.records().map((record) => [record.slug, sameContent(record)]));
}
async function assertMatchesFiles(w, pages) {
  const want = await expected(pages);
  assert.deepEqual(w.work().map((record) => record.slug), [], "work records are left");
  assert.deepEqual(new Map(w.records().map((record) => [record.slug, sameContent(record)])), want);
}
function assertNothingWritten(w, report) {
  assert.deepEqual(w.writes(report?.run), [], "the run wrote to Framer");
  assert.equal(w.log.some((entry) => entry.call === "publish" && (!report || entry.run === report.run)), false, "the run published");
  if (report) {
    assert.equal(report.writes, 0);
    assert.equal(report.published, false);
    assert.deepEqual([report.created, report.updated, report.deleted, report.restored, report.cleared], [[], [], [], [], []]);
  }
}
const CLEAN = { created: [], updated: [], deleted: [], restored: [], cleared: [], failures: [] };
const outcome = (report) => ({ created: report.created, updated: report.updated, deleted: report.deleted, restored: report.restored, cleared: report.cleared, failures: report.failures });

const SITE = {
  "docs/README.md": page({ title: "Mono", section: "", order: 0, summary: "Стартовая.", body: "Начало вики. Дальше [этапы](workflow.md)." }),
  "docs/workflow.md": page({ title: "Этапы", section: "Этапы", order: 1, body: "## Подготовка\n\nТекст с **жирным** и `кодом`.\n\n- первый пункт\n- второй пункт\n\n```sh\nnode scripts/verify.mjs\n```\n\nПосле кода." }),
  "docs/stages/alpha.md": page({ title: "Альфа", section: "Устройство", order: 2, tagline: "Коротко об альфе", body: "## Раздел\n\nАбзац альфы со [ссылкой](../workflow.md).\n\n| Этап | Кто |\n| --- | --- |\n| Идея | владелец |\n\n### Подраздел\n\n1. шаг один\n2. шаг два" }),
  "docs/reference/beta.md": page({ title: "Бета", section: "Справка", order: 3, body: "Абзац беты.\n\n```bash\necho one\n\n  echo two\n```" }),
};
const edit = (pages, file, from, to) => {
  assert.ok(pages[file].includes(from), `${file} has no ${from}`);
  return { ...pages, [file]: pages[file].replace(from, to) };
};
// A world whose collection already holds the given pages and is published.
async function synced(pages = SITE, options = {}) {
  const w = world({ pages, ...options });
  const report = await start(w, options);
  assert.deepEqual(outcome(report), { ...CLEAN, created: Object.keys(pages) });
  assert.equal(report.published, true);
  await assertMatchesFiles(w, pages);
  w.forget();
  return w;
}

test("the stand-in Framer gives back the nodes the real Framer gave for the same text", () => {
  const w = world();
  const { written, itemFields, body } = RECORDED.shapeSample;
  const id = w.add({ ...written.fields, html: written.html, codeBlocks: written.codeBlocks });
  const view = w.view(id);
  const realId = itemFields.id;
  assert.deepEqual(view[control("Body")], JSON.parse(JSON.stringify(body).replaceAll(`v:${realId}/`, `v:${id}/`)));
  for (const name of ["Title", "Slug", "Section", "Order", "Summary"]) assert.equal(view[control(name)], itemFields[control(name)], name);
  assert.equal("draft" in view, false);

  // The copy, the return from the copy, the replaced text and the code block places, as recorded.
  const api = w.session("check").api;
  const copy = api.tree.duplicate(id, "copy-a");
  const second = api.tree.duplicate(id, "copy-b");
  for (const [made, fields] of [[copy, RECORDED.duplicate.firstCopyFields], [second, RECORDED.duplicate.secondCopyFields]]) {
    const got = w.view(made.id);
    assert.equal(got.draft, true);
    for (const name of ["Title", "Slug", "Section", "Order", "Summary"]) assert.equal(got[control(name)], fields[control(name)], name);
    assert.deepEqual(w.record(made.id).body, w.record(id).body);
  }
  api.tree.remove(id);
  assert.equal(api.tree.get(id), RECORDED.restoreFromCopy.originalAfterRemove);
  api.tree.patch(copy.id, { [control("Title")]: written.fields.title, [control("Slug")]: written.fields.slug, draft: false });
  const back = w.view(copy.id);
  assert.equal("draft" in back, false);
  for (const name of ["Title", "Slug", "Section", "Order", "Summary"]) assert.equal(back[control(name)], RECORDED.restoreFromCopy.copyAfter[control(name)], name);

  api.tree.patch(copy.id, { [control("Body")]: RECORDED.replaceBody.patchedHtml });
  assert.deepEqual(w.record(copy.id).body, JSON.parse(JSON.stringify(RECORDED.replaceBody.bodyAfter).replace(/"id":"[^"]*",/g, "")));
  api.tree.patch(copy.id, { [control("Body")]: "<p>one</p><p>two</p>" });
  for (const [index, code] of [[0, "first"], [1, "second\n"], [4, ""]]) api.tree.insert("TextComponentInstance", "c", { parent: `${copy.id}/${VAR.Body.id}`, index, component: CODE_BLOCK, $control__code: code, $control__language: "Shell" });
  assert.deepEqual(
    w.view(copy.id)[control("Body")].map((node) => (node.type === "TextComponentInstance" ? { id: node.id.replace(copy.id, realId), code: node.$control__code, language: node.$control__language } : `${node.type}:${node.children[0].text}`)),
    RECORDED.codeBlockIndexes.after,
  );

  // An empty table cell.
  const cells = w.record(w.add({ slug: "cells", html: RECORDED.emptyCell.writtenHtml })).body[0].children.flatMap((row) => row.children);
  assert.deepEqual([cells[3], cells[4]], [RECORDED.emptyCell.emptyCellReadsBackAs, RECORDED.emptyCell.emptyCellReadsBackAs]);

  // Addresses and section values.
  assert.equal(w.record(w.add({ slug: "README" })).slug, RECORDED.slugs.README);
  assert.equal(w.record(w.add({ slug: "A_b.C-d" })).slug, RECORDED.slugs["A_b.C-d"]);
  assert.equal(w.record(w.add({ slug: written.fields.slug })).slug, RECORDED.slugs.takenSlug.saved);
  const plain = w.add({ slug: "enum" });
  api.tree.patch(plain, { [control("Section")]: RECORDED.enum.writtenByName.value });
  assert.equal(control("Section") in w.view(plain), false);
  api.tree.patch(plain, { [control("Section")]: SECTION_ID["Этапы"] });
  assert.equal(w.view(plain)[control("Section")], SECTION_ID["Этапы"]);
  api.tree.patch(plain, { [control("Section")]: null });
  assert.equal(control("Section") in w.view(plain), RECORDED.enum.writtenNull.keyPresentAfter);
});

test("the stand-in Framer counts unpublished changes the way the real one did", async () => {
  const w = world();
  const api = w.session("check").api;
  const count = async () => (await api.publishing.status()).changesCount;
  const published = w.add({ slug: "what-is-mono", title: "Что такое Mono" });
  assert.equal(await count(), RECORDED.publishingStatus.start.changesCount);
  assert.deepEqual(Object.keys(await api.publishing.status()).sort(), Object.keys(RECORDED.publishingStatus.start).sort());
  // A draft record is counted; a record added and removed again is not.
  const draft = w.add({ slug: "draft", draft: true, publishedBefore: false });
  assert.deepEqual((await api.publishing.status()).changes, [{ type: "CollectionItem", nodeId: draft, name: "wiki/draft", status: "added" }]);
  api.tree.remove(draft);
  assert.equal(await count(), 0);
  // An edit of a published record stays counted after the old value is put back.
  api.tree.patch(published, { [control("Title")]: "Что такое Mono!" });
  api.tree.patch(published, { [control("Title")]: "Что такое Mono" });
  assert.equal(RECORDED.publishingStatus.publishedRecordEditedThenSetBack.stillCounted, true);
  assert.deepEqual((await api.publishing.status()).changes, [{ type: "CollectionItem", nodeId: published, name: "wiki/what-is-mono", status: "updated" }]);
  await api.publishing.publish();
  assert.equal(await count(), 0);
});

// ---- The run ----

test("the first run creates every record and publishes; a repeated call writes nothing and publishes nothing", async () => {
  const w = world({ pages: SITE });
  const first = await start(w);
  assert.deepEqual(first, {
    program: "wiki-sync", hash: recordedFile.trim(), length: functionText.length, branch: "main", status: "updated",
    created: Object.keys(SITE), updated: [], deleted: [], restored: [], cleared: [], failures: [],
    published: true, liveCheck: { pages: 4, matched: 4, differences: [], stillInMenu: [], republished: false }, liveUrl: "https://wiki.example", writes: first.writes, run: first.run,
  });
  assert.equal(first.writes, w.writes().length);
  await assertMatchesFiles(w, SITE);
  assert.equal(w.publishes, 1);
  // The records hold the words of the pages, the README record has no section and an address in small letters.
  assert.match(wordsOf(w.bySlug("workflow").body), /^ПодготовкаТекст с жирным и кодом\.первый пунктвторой пунктnode scripts\/verify\.mjsПосле кода\.$/);
  assert.deepEqual([w.bySlug("readme").section, w.bySlug("readme").draft, w.bySlug("stages") ?? null], [null, false, null]);
  assert.equal(w.bySlug("alpha").section, SECTION_ID["Устройство"]);
  // Each page was rehearsed on a draft record that is gone, and the file list of the branch was not asked for.
  assert.equal(w.writes().filter((entry) => entry.call === "insert" && entry.draft).length, 4);
  assert.equal(w.fetched().includes(TREE("main")), false);
  assert.deepEqual(w.fetched().slice(0, 2), [RAW("main") + HASH_FILE, `${RAW("main")}docs/sources.lock.json`]);

  w.forget();
  const second = await start(w);
  assert.equal(second.status, "up-to-date");
  assert.deepEqual(outcome(second), CLEAN);
  assertNothingWritten(w, second);
  assert.equal(w.fetched().includes(TREE("main")), false);
  // Reading is all it did: the list, the pages, the records, the publishing state.
  assert.deepEqual([...new Set(w.log.map((entry) => entry.call))].sort(), ["fetch", "getNodesOfTypes", "serialize", "status"]);
});

test("the file text run the way Framer runs it carries all twenty wiki pages and then finds nothing to change", async () => {
  const pages = wikiTexts();
  const w = world({ pages });
  const session = w.session("as-framer");
  const run = () => new AsyncFunction("api", "fetch", program)(session.api, session.fetch);
  const first = await run();
  // Records are added in reading order, the order of the pages, so the links to the record
  // before and after follow it.
  const orderOf = (file) => Number(/^order: (\d+)$/m.exec(pages[file])[1]);
  const reading = Object.keys(pages).sort((x, y) => orderOf(x) - orderOf(y) || (x < y ? -1 : 1));
  assert.notDeepEqual(reading, Object.keys(pages));
  assert.deepEqual([first.status, first.created, first.failures, first.published], ["updated", reading, [], true]);
  await assertMatchesFiles(w, pages);
  assert.equal(w.records().length, 20);
  assert.deepEqual(w.records().map((record) => record.slug), reading.map((file) => file.split("/").pop().replace(/[.]md$/, "").toLowerCase()));
  w.forget();
  const second = await run();
  assert.deepEqual([second.status, second.writes, second.published, second.failures], ["up-to-date", 0, false, []]);
  assertNothingWritten(w);
  // The file text pasted twice into one call is one run of the first copy, with the recorded fingerprint.
  w.files["docs/workflow.md"] = `${w.files["docs/workflow.md"]}\nЕщё один абзац.\n`;
  const twice = await new AsyncFunction("api", "fetch", program + program)(session.api, session.fetch);
  assert.deepEqual([twice.status, twice.updated, twice.hash, twice.failures], ["updated", ["docs/workflow.md"], recordedFile.trim(), []]);
  assert.equal(w.log.filter((entry) => entry.call === "publish").length, 1);
  assert.equal(w.writes().filter((entry) => entry.call === "duplicate").length, 1);
});

test("a text edit replaces only that record: rehearsal, copy, new text, copy removed, publication", async () => {
  const w = await synced();
  const before = new Map(w.records().map((record) => [record.slug, record]));
  const pages = edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
  w.files = { ...w.files, ...pages };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/stages/alpha.md"] });
  assert.deepEqual([report.status, report.published, w.publishes], ["updated", true, 1]);
  await assertMatchesFiles(w, pages);
  assert.match(wordsOf(w.bySlug("alpha").body), /Новый абзац альфы/);
  // The record is the same record, and no other record was written to.
  const alpha = before.get("alpha").id;
  assert.equal(w.bySlug("alpha").id, alpha);
  for (const slug of ["readme", "workflow", "beta"]) assert.deepEqual(w.bySlug(slug), before.get(slug));
  const steps = w.writes().map((entry) => `${entry.call} ${entry.draft ? "draft" : entry.id === alpha ? "real" : "work"}`);
  assert.deepEqual(steps, ["insert draft", "remove work", "duplicate real", "patch work", "patch real", "remove work"]);
  assert.equal(w.log.findLast((entry) => entry.write).call, "remove");
  assert.ok(w.log.findIndex((entry) => entry.call === "publish") > w.log.findLastIndex((entry) => entry.write));
  // The copy carried the time in its title and address while it lived.
  const copyPatch = w.log.find((entry) => entry.call === "patch" && entry.id !== alpha);
  assert.deepEqual(copyPatch.keys.sort(), [control("Slug"), control("Title")].sort());
});

test("an edit that changes only the formatting is seen and written", async () => {
  const changes = [
    ["a bulleted list became numbered", "docs/workflow.md", "- первый пункт\n- второй пункт", "1. первый пункт\n2. второй пункт"],
    ["a word became bold", "docs/stages/alpha.md", "Абзац альфы", "Абзац **альфы**"],
    ["a word lost its bold", "docs/workflow.md", "**жирным**", "жирным"],
    ["a word became code", "docs/reference/beta.md", "Абзац беты", "Абзац `беты`"],
    ["a link got another address", "docs/stages/alpha.md", "(../workflow.md)", "(../README.md)"],
    ["a heading went one level down", "docs/workflow.md", "## Подготовка", "### Подготовка"],
    ["a heading became a paragraph", "docs/stages/alpha.md", "### Подраздел", "Подраздел"],
    ["a table lost its header", "docs/stages/alpha.md", "| Этап | Кто |\n| --- | --- |", "| | |\n| --- | --- |\n| Этап | Кто |"],
    ["a code block changed inside", "docs/reference/beta.md", "  echo two", "    echo two"],
    ["a table cell became empty", "docs/stages/alpha.md", "| Идея | владелец |", "| Идея | |"],
    ["a code block moved", "docs/workflow.md", "```sh\nnode scripts/verify.mjs\n```\n\nПосле кода.", "После кода.\n\n```sh\nnode scripts/verify.mjs\n```"],
    ["a paragraph grew by a line", "docs/workflow.md", "`кодом`.\n\n", "`кодом`.\nЕщё строка.\n\n"],
    ["a tagline changed", "docs/stages/alpha.md", "tagline: Коротко об альфе", "tagline: Альфа одной строкой"],
    ["a tagline was added", "docs/reference/beta.md", "summary: Одно предложение.\n", "summary: Одно предложение.\ntagline: Бета коротко\n"],
    ["a tagline was removed", "docs/stages/alpha.md", "tagline: Альфа одной строкой\n", ""],
    ["the order changed", "docs/reference/beta.md", "order: 3", "order: 9"],
    ["the section changed", "docs/reference/beta.md", "section: Справка", "section: Этапы"],
    ["the title changed", "docs/reference/beta.md", "title: Бета", "title: Бета два"],
    ["the summary changed", "docs/reference/beta.md", "summary: Одно предложение.", "summary: Другое предложение."],
  ];
  const w = await synced();
  let pages = SITE;
  for (const [what, file, from, to] of changes) {
    const next = edit(pages, file, from, to);
    assert.equal((await convert(next))[file].ok, true, what);
    w.files = { ...w.files, ...next };
    w.forget();
    const report = await start(w);
    assert.deepEqual(outcome(report), { ...CLEAN, updated: [file] }, what);
    assert.equal(report.published, true, what);
    await assertMatchesFiles(w, next);
    // And the written record is equal to its page: a repeated run leaves it alone.
    w.forget();
    assertNothingWritten(w, await start(w));
    if (!what.startsWith("the ")) pages = next;
    else w.files = { ...w.files, ...pages };
  }
});

test("a record changed by hand in Framer goes back to its file", async () => {
  const w = await synced();
  const api = w.session("hand").api;
  api.tree.patch(w.bySlug("beta").id, { [control("Body")]: "<p>Абзац беты.</p><p>Приписка руками.</p>" });
  api.tree.patch(w.bySlug("alpha").id, { draft: true });
  api.tree.patch(w.bySlug("workflow").id, { [control("Section")]: null });
  w.forget();
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/workflow.md", "docs/stages/alpha.md", "docs/reference/beta.md"] });
  await assertMatchesFiles(w, SITE);
  assert.doesNotMatch(wordsOf(w.bySlug("beta").body), /Приписка/);
});

test("a new page gets a record and a vanished page loses its record after the file list of the branch confirms it", async () => {
  const w = await synced();
  const { "docs/reference/beta.md": gone, ...rest } = SITE;
  const pages = { ...rest, "docs/stages/gamma.md": page({ title: "Гамма", section: "Этапы", order: 4, body: "Абзац гаммы." }) };
  w.files = { ...pages, [HASH_FILE]: w.files[HASH_FILE] };
  const beta = w.bySlug("beta").id;
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, created: ["docs/stages/gamma.md"], deleted: ["beta"] });
  assert.deepEqual([report.status, report.published], ["updated", true]);
  await assertMatchesFiles(w, pages);
  assert.equal(w.fetched().filter((url) => url === TREE("main")).length, 1);
  // The removal comes after the file list was read, and it is the last write.
  const asked = w.log.findIndex((entry) => entry.url === TREE("main"));
  const removed = w.log.findIndex((entry) => entry.call === "remove" && entry.id === beta);
  assert.ok(asked >= 0 && removed > asked);
  assert.equal(w.log.findLastIndex((entry) => entry.write), removed);
  assert.equal(gone.length > 0, true);
});

test("without a whole file list from GitHub, or with the file still in it, the record of a vanished page stays", async () => {
  const { "docs/reference/beta.md": gone, ...rest } = SITE;
  const pages = edit(rest, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
  const entry = (file) => ({ path: file, type: "blob" });
  const whole = [...Object.keys(pages), "docs/sources.lock.json"].map(entry);
  const cases = [
    ["not received", null, /file list of the branch was not received whole/],
    ["truncated", { truncated: true, tree: whole }, /not received whole/],
    ["without the truncated mark", { tree: whole }, /not received whole/],
    ["not a list", { truncated: false, tree: "docs" }, /not received whole/],
    ["without the page list file", { truncated: false, tree: Object.keys(pages).map(entry) }, /not received whole/],
    ["with the file still there", { truncated: false, tree: [...whole, entry("docs/reference/beta.md")] }, /the branch has the file docs\/reference\/beta\.md/],
    ["with the file in another folder", { truncated: false, tree: [...whole, entry("docs/stages/Beta.md")] }, /the branch has the file docs\/stages\/Beta\.md/],
  ];
  for (const [what, tree, reason] of cases) {
    const w = await synced();
    const beta = w.bySlug("beta");
    w.files = { ...pages, [HASH_FILE]: w.files[HASH_FILE] };
    w.tree = tree;
    const report = await start(w);
    assert.deepEqual(report.deleted, [], what);
    assert.deepEqual(report.failures.map((failure) => failure.page), [null], what);
    assert.match(report.failures[0].reason, /^record beta: /, what);
    assert.match(report.failures[0].reason, reason, what);
    assert.deepEqual(w.bySlug("beta"), beta, what);
    assert.equal(w.writes().some((write) => write.id === beta.id), false, what);
    // The other page is updated and published all the same.
    assert.deepEqual([report.status, report.updated, report.published], ["failures", ["docs/stages/alpha.md"], true], what);
    assert.match(wordsOf(w.bySlug("alpha").body), /Новый абзац альфы/, what);
  }
  assert.equal(typeof gone, "string");
});

test("an unread, broken or empty page list stops the run before any write and before any page is read", async () => {
  const lists = [["missing", null], ["not JSON", "{ pages"], ["no pages", "{}"], ["empty", '{"pages":{}}'], ["a list instead of a map", '{"pages":["docs/README.md"]}'], ["null", "null"], ["empty text", ""]];
  for (const [what, list] of lists) {
    const w = await synced();
    const before = w.records();
    w.list = list;
    w.otherChanges = 1;
    const report = await start(w);
    assert.equal(report.status, "list-unreadable", what);
    assert.deepEqual(report.failures.map((failure) => failure.page), [null], what);
    assertNothingWritten(w, report);
    assert.deepEqual(w.records(), before, what);
    // Only the fingerprint and the list (three tries when unread), and not one Framer call.
    const listUrl = `${RAW("main")}docs/sources.lock.json`;
    assert.deepEqual(w.log.map((entry) => entry.url), [RAW("main") + HASH_FILE, ...(list === null ? [listUrl, listUrl, listUrl] : [listUrl])], what);
  }
});

test("a page that was not read leaves its record alone while the other pages are updated and published", async () => {
  const w = await synced();
  const pages = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "Абзац беты", "Новый абзац беты");
  w.files = { ...w.files, ...pages };
  delete w.files["docs/reference/beta.md"];
  w.list = `${JSON.stringify({ pages: Object.fromEntries(Object.keys(SITE).map((file) => [file, {}])) })}\n`;
  const beta = w.bySlug("beta");
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/stages/alpha.md"], failures: [{ page: "docs/reference/beta.md", reason: "the page text was not read from GitHub; its record is not touched" }] });
  assert.deepEqual([report.status, report.published], ["failures", true]);
  assert.deepEqual(w.bySlug("beta"), beta);
  assert.equal(w.writes().some((write) => write.id === beta.id), false);
  // The record of an unread page is not a record without a page: the file list is not asked for.
  assert.equal(w.fetched().includes(TREE("main")), false);
  assert.deepEqual(w.work(), []);
});

test("a GitHub read of a page or the branch file list that fails once or twice still goes through on the next attempt", async () => {
  const w = await synced();
  const { "docs/reference/beta.md": gone, ...kept } = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/workflow.md", "После кода.", "После кода и повтора.");
  w.files = { ...kept, [HASH_FILE]: w.files[HASH_FILE] };
  const tries = new Map();
  const alphaUrl = `${RAW("main")}docs/stages/alpha.md`;
  const workflowUrl = `${RAW("main")}docs/workflow.md`;
  const treeUrl = TREE("main");
  w.fetchFault = ({ url }) => {
    const n = (tries.get(url) ?? 0) + 1;
    tries.set(url, n);
    if (url === alphaUrl && n === 1) return null;
    if (url === workflowUrl && n === 1) throw new Error("network reset");
    if (url === workflowUrl && n === 2) return null;
    if (url === treeUrl && n === 1) return { ok: true, status: 200, json: async () => ({ truncated: true, tree: [] }) };
    return undefined;
  };
  const pauses = [];
  const report = await start(w, { pause: async (ms) => { pauses.push(ms); } });
  assert.ok(gone);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/workflow.md", "docs/stages/alpha.md"], deleted: ["beta"] });
  assert.deepEqual([report.status, report.published], ["updated", true]);
  assert.deepEqual([tries.get(alphaUrl), tries.get(workflowUrl), tries.get(treeUrl), tries.get(`${RAW("main")}docs/README.md`)], [2, 3, 2, 1]);
  assert.deepEqual(pauses, [2000, 2000, 5000, 2000]);
  await assertMatchesFiles(w, kept);
});

test("three failed GitHub reads in a row leave the page untouched and nothing deleted, with the same reasons", async () => {
  const w = await synced();
  const { "docs/reference/beta.md": gone, ...kept } = edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
  w.files = { ...kept, [HASH_FILE]: w.files[HASH_FILE] };
  const alpha = w.bySlug("alpha");
  const beta = w.bySlug("beta");
  const tries = new Map();
  const alphaUrl = `${RAW("main")}docs/stages/alpha.md`;
  const treeUrl = TREE("main");
  w.fetchFault = ({ url }) => {
    const n = (tries.get(url) ?? 0) + 1;
    tries.set(url, n);
    if (url === alphaUrl) { if (n === 2) throw new Error("timeout"); return null; }
    if (url === treeUrl) return null;
    return undefined;
  };
  const pauses = [];
  const report = await start(w, { pause: async (ms) => { pauses.push(ms); } });
  assert.ok(gone);
  assert.deepEqual(outcome(report), {
    ...CLEAN,
    failures: [
      { page: "docs/stages/alpha.md", reason: "the page text was not read from GitHub; its record is not touched" },
      { page: null, reason: "record beta: it has no page in the list, and the file list of the branch was not received whole from GitHub; the record stays" },
    ],
  });
  assert.deepEqual([report.status, report.published], ["failures", false]);
  assert.deepEqual([w.bySlug("alpha"), w.bySlug("beta"), w.writes()], [alpha, beta, []]);
  assert.deepEqual([tries.get(alphaUrl), tries.get(treeUrl)], [3, 3]);
  assert.deepEqual(pauses, [2000, 5000, 2000, 5000]);
});

test("a page with markup outside the set leaves its record alone while the other pages are updated and published", async () => {
  const w = await synced();
  const pages = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "Абзац беты", "Абзац *беты*");
  w.files = { ...w.files, ...pages };
  const beta = w.bySlug("beta");
  const report = await start(w);
  assert.deepEqual([report.status, report.updated, report.published], ["failures", ["docs/stages/alpha.md"], true]);
  assert.deepEqual(report.failures.map((failure) => failure.page), ["docs/reference/beta.md"]);
  assert.match(report.failures[0].reason, /^docs\/reference\/beta\.md:\d+: italic/);
  assert.deepEqual(w.bySlug("beta"), beta);
  assert.equal(w.writes().some((write) => write.id === beta.id), false);
  assert.deepEqual(w.work(), []);
});

test("a section that is not among the values of the site field is a failure of that page only", async () => {
  const w = await synced();
  // The value was renamed in Framer: the pages of that section fail, their records keep section and place.
  w.collections[0].variables.find((variable) => variable.name === "Section").cases.find((entry) => entry.name === "Справка").name = "Справочник";
  const pages = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "Абзац беты", "Новый абзац беты");
  w.files = { ...w.files, ...pages };
  const beta = w.bySlug("beta");
  const report = await start(w);
  assert.deepEqual([report.status, report.updated, report.published], ["failures", ["docs/stages/alpha.md"], true]);
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].page, "docs/reference/beta.md");
  assert.match(report.failures[0].reason, /^section Справка is not among the values/);
  assert.deepEqual(w.bySlug("beta"), beta);
  assert.equal(w.writes().some((write) => write.id === beta.id), false);
});

test("a rehearsal that reads back differently stops that page before its real record is touched", async () => {
  const w = await synced();
  const pages = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "Абзац беты", "Новый абзац **беты**");
  w.files = { ...w.files, ...pages, "docs/stages/gamma.md": page({ title: "Гамма", order: 4, body: "Абзац **гаммы**." }) };
  // Framer loses the bold of this text, on any record.
  w.spoil = ({ html }) => (/беты|гаммы/.test(html) ? html.replace(/<\/?strong>/g, "") : html);
  const beta = w.bySlug("beta");
  const report = await start(w);
  assert.deepEqual([report.status, report.updated, report.created, report.published], ["failures", ["docs/stages/alpha.md"], [], true]);
  assert.deepEqual(report.failures.map((failure) => failure.page), ["docs/reference/beta.md", "docs/stages/gamma.md"]);
  for (const failure of report.failures) assert.match(failure.reason, /^the rehearsal on a draft record differs from the page at record\/body\/0\/runs\/0\/text; the real record is not touched$/);
  assert.deepEqual(w.bySlug("beta"), beta);
  assert.equal(w.bySlug("gamma"), null);
  assert.equal(w.writes().some((write) => write.id === beta.id), false);
  assert.deepEqual(w.work(), []);
  // The drafts were unpublished records and are gone: the published site never showed them.
  assert.equal([...w.live.keys()].some((slug) => WORK.test(slug)), false);
});

const variant = (...changes) => changes.reduce((text, [from, to]) => {
  assert.equal(text.split(from).length, 2, `the settings name ${from} once`);
  return text.replace(from, to);
}, functionText);
const TRIAL = [['branch: "main"', 'branch: "wiki-sync-trial"']];

test("the trial build reads its own branch, its own fingerprint and links to its own branch", async () => {
  const text = variant(...TRIAL);
  const pages = edit(SITE, "docs/README.md", "Начало вики.", "Начало вики, [проверка](../scripts/verify.mjs).");
  const w = world({ pages, branch: "wiki-sync-trial", text });
  const report = await start(w, { text });
  assert.deepEqual([report.status, report.branch, report.hash, report.created.length, report.failures], ["updated", "wiki-sync-trial", sha256(text), 4, []]);
  assert.notEqual(report.hash, recordedFile.trim());
  assert.ok(w.fetched().every((url) => url.startsWith(RAW("wiki-sync-trial")) || url.startsWith(LIVE)));
  assert.equal(w.bySlug("readme").body[0].children.find((run) => run.link && run.text === "проверка").link.href, "https://github.com/darkdepot/mono/blob/wiki-sync-trial/scripts/verify.mjs");
  // The same build with the fingerprint of the main build next to it writes nothing.
  const other = world({ pages, branch: "wiki-sync-trial" });
  const refused = await start(other, { text });
  assert.equal(refused.status, "hash-mismatch");
  assertNothingWritten(other, refused);
});

test("a replacement that fails its check is undone from the copy and the other pages are published", async () => {
  const pages = edit(edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "Абзац беты", "Новый абзац беты");
  // Two ways to fail: the trial build with the forced failure of one page, and a Framer that spoils the text.
  const forcedText = variant(...TRIAL, ['failReplaceOf: ""', 'failReplaceOf: "docs/stages/alpha.md"']);
  for (const [what, options, spoil] of [
    ["forced by the settings", { branch: "wiki-sync-trial", text: forcedText }, null],
    ["spoiled by Framer", {}, ({ call, item, html }) => (call === "patch" && item.$control__Dm3prQc13 === "alpha" ? html.replace("Новый абзац альфы", "Новый абзац альф") : html)],
  ]) {
    const first = variant(...TRIAL);
    const w = options.text ? await synced(SITE, { branch: "wiki-sync-trial", text: first }) : await synced();
    if (options.text) w.files[HASH_FILE] = `${sha256(options.text)}\n`;
    w.files = { ...w.files, ...pages };
    w.spoil = spoil;
    const before = w.bySlug("alpha");
    const report = await start(w, options);
    assert.deepEqual([report.status, report.updated, report.restored, report.published], ["failures", ["docs/reference/beta.md"], ["alpha"], true], what);
    assert.deepEqual(report.failures.map((failure) => failure.page), ["docs/stages/alpha.md"], what);
    assert.match(report.failures[0].reason, /^the replacement differs from the page at record\/body\/\d[\w/]*; the record was returned from its copy$/, what);
    // The record holds what it held before the replacement, title and address included; it is the copy now.
    const after = w.bySlug("alpha");
    assert.deepEqual(sameContent(after), sameContent(before), what);
    assert.notEqual(after.id, before.id, what);
    assert.equal(w.items.has(before.id), false, what);
    assert.deepEqual(w.work(), [], what);
    assert.match(wordsOf(w.bySlug("beta").body), /Новый абзац беты/, what);
    // The spoiled text was never published: the visitor sees the old alpha and the new beta.
    assert.deepEqual(sameContent(w.live.get("alpha")), sameContent(before), what);
    const steps = w.writes().filter((entry) => entry.id === before.id || entry.id === after.id).map((entry) => `${entry.call} ${entry.id === before.id ? "real" : "copy"}`);
    assert.deepEqual(steps, ["duplicate real", "patch copy", "patch real", ...(what.startsWith("spoiled") ? [] : []), "remove real", "patch copy"], what);
  }
});

test("the main build has no forced failure: the same edit goes through", async () => {
  const w = await synced();
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
  assert.deepEqual(outcome(await start(w)), { ...CLEAN, updated: ["docs/stages/alpha.md"] });
});

test("a copy that is left in the collection holds the publication until a later run settles it", async () => {
  const w = await synced();
  const pages = edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
  w.files = { ...w.files, ...pages };
  // Framer refuses to remove the copy after the replacement went through.
  w.fault = ({ call, item }) => { if (call === "remove" && /^wiki-sync-copy-/.test(item.$control__Dm3prQc13)) throw new Error("removal refused"); };
  const first = await start(w);
  assert.deepEqual([first.status, first.updated, first.published, w.publishes], ["failures", ["docs/stages/alpha.md"], false, 0]);
  assert.deepEqual(first.failures.map((failure) => failure.page), ["docs/stages/alpha.md", null]);
  assert.match(first.failures[0].reason, /^the write broke off: removal refused$/);
  assert.match(first.failures[1].reason, /^work records are left in the collection: copy of alpha; nothing is published$/);
  assert.equal(w.log.some((entry) => entry.call === "publish"), false);
  const [copy] = w.work();
  assert.match(copy.slug, /^wiki-sync-copy-alpha-\d{13}$/);
  assert.match(copy.title, /^wiki-sync copy \d{13} Альфа$/);
  assert.equal(copy.draft, true);

  // A moment later the copy is fresh: the next run takes it for another run and writes nothing.
  w.fault = null;
  w.forget();
  const second = await start(w);
  assert.deepEqual([second.status, second.failures], ["other-run", [{ page: null, reason: OTHER_RUN }]]);
  assertNothingWritten(w, second);

  // Ten minutes later it is a leftover: the record already holds the page, the copy goes, the site is published.
  const api = w.session("clock").api;
  api.tree.patch(copy.id, { [control("Slug")]: copy.slug.replace(/\d{13}$/, String(Date.now() - 11 * MINUTE)) });
  w.forget();
  const third = await start(w);
  assert.deepEqual(outcome(third), CLEAN);
  assert.deepEqual([third.status, third.published, w.publishes], ["up-to-date", true, 1]);
  assert.deepEqual(w.writes().map((entry) => `${entry.call} ${entry.id === copy.id}`), ["remove true"]);
  await assertMatchesFiles(w, pages);
});

test("equal records with an unpublished change of the site view are published without a write", async () => {
  const w = await synced();
  w.otherChanges = 1;
  const report = await start(w);
  assert.deepEqual(outcome(report), CLEAN);
  assert.deepEqual([report.status, report.writes, report.published, w.publishes], ["up-to-date", 0, true, 1]);
  assert.deepEqual(w.writes(), []);
  w.forget();
  assertNothingWritten(w, await start(w));
});

test("a failed publication is named and the report does not call the site published", async () => {
  const w = await synced();
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
  w.publishing.fails = "publishing is blocked";
  const report = await start(w);
  assert.deepEqual([report.status, report.updated, report.published, w.publishes], ["failures", ["docs/stages/alpha.md"], false, 0]);
  assert.deepEqual(report.failures, [{ page: null, reason: "publication failed: publishing is blocked" }]);
});

const liveFetches = (w, address) => w.fetched().filter((url) => url.startsWith(LIVE) && url.slice(LIVE.length).split("?")[0] === address);
const noTable = (html) => html.replace(/<table[\s\S]*?<\/table>/, "");

test("every page is read on the live site and compared with its file, also in a run with nothing to change", async () => {
  const w = await synced();
  const report = await start(w);
  assert.deepEqual([report.status, report.published, report.failures], ["up-to-date", false, []]);
  assert.deepEqual(report.liveCheck, { pages: 4, matched: 4, differences: [], stillInMenu: [], republished: false });
  // The start page and each wiki page once, each address with a mark that gets past a cache.
  for (const address of ["", "wiki/workflow", "wiki/alpha", "wiki/beta"]) assert.equal(liveFetches(w, address).length, 1, address);
  assert.ok(w.fetched().filter((url) => url.startsWith(LIVE)).every((url) => /[?]wiki-sync=\d+-0$/.test(url)));
  assertNothingWritten(w, report);
});

test("a page that first comes as an empty shell is read again after a pause, and only that page", async () => {
  const w = await synced();
  w.shells = 3;
  const pauses = [];
  const report = await start(w, { pause: async (ms) => { pauses.push(ms); } });
  assert.deepEqual([report.status, report.failures, report.liveCheck.matched, report.liveCheck.republished], ["up-to-date", [], 4, false]);
  assert.deepEqual(pauses, [10000]);
  assert.equal(w.fetched().filter((url) => url.startsWith(LIVE)).length, 7);
});

test("the page of the publication before, served for a few rounds after a publication, is read again without publishing again", async () => {
  const w = await synced();
  const before = livePage(w.live, "wiki/alpha");
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "| Идея | владелец |", "| Идея | автор |") };
  let stale = 2;
  w.liveFault = ({ address, html }) => (address === "wiki/alpha" && stale-- > 0 ? before : html);
  const pauses = [];
  const report = await start(w, { pause: async (ms) => { pauses.push(ms); } });
  assert.deepEqual([report.status, report.updated, report.failures, w.publishes], ["updated", ["docs/stages/alpha.md"], [], 1]);
  assert.deepEqual(report.liveCheck, { pages: 4, matched: 4, differences: [], stillInMenu: [], republished: false });
  assert.deepEqual([liveFetches(w, "wiki/alpha").length, liveFetches(w, "wiki/beta").length, pauses], [3, 1, [10000, 10000]]);
});

test("a start page that still links to a removed record for a few rounds is read again without publishing again", async () => {
  const w = await synced();
  const before = livePage(w.live, "");
  const { "docs/reference/beta.md": gone, ...kept } = SITE;
  w.files = { ...kept, [HASH_FILE]: w.files[HASH_FILE] };
  let stale = 3;
  w.liveFault = ({ address, html }) => (address === "" && stale-- > 0 ? before : html);
  const report = await start(w);
  assert.ok(gone);
  assert.deepEqual([report.deleted, report.failures, w.publishes, report.liveCheck.stillInMenu, report.liveCheck.republished], [["beta"], [], 1, [], false]);
  assert.equal(liveFetches(w, "").length, 4);
});

test("an empty answer after a full page does not hide the full page that was read", async () => {
  const w = await synced();
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "| Идея | владелец |", "| Идея | автор |") };
  const before = livePage(w.live, "wiki/alpha");
  let n = 0;
  w.liveFault = ({ address, html }) => (address !== "wiki/alpha" ? html : ++n === 1 ? before : n === 2 ? "<html><body></body></html>" : html);
  const report = await start(w);
  assert.deepEqual([report.failures, report.liveCheck.republished, liveFetches(w, "wiki/alpha").length], [[], false, 3]);
});

test("a live page that differs is published once more, and a difference that is gone then is no failure", async () => {
  const w = await synced();
  w.liveFault = ({ address, html }) => (w.publishes < 1 && address === "wiki/alpha" ? noTable(html) : html);
  const report = await start(w);
  assert.deepEqual([report.status, report.failures, report.published, w.publishes], ["up-to-date", [], true, 1]);
  assert.deepEqual(report.liveCheck, { pages: 4, matched: 4, differences: [], stillInMenu: [], republished: true });
  assert.deepEqual(w.writes(), []);
});

test("a live difference that stays after one more publication is a failure of that page, naming what differs", async () => {
  const w = await synced();
  w.liveFault = ({ address, html }) => (address === "wiki/alpha" ? noTable(html) : address === "wiki/workflow" ? html.replace("node scripts/verify.mjs", "node old.mjs") : html);
  const report = await start(w);
  assert.equal(report.status, "failures");
  assert.equal(w.publishes, 1);
  assert.deepEqual(report.failures, [
    { page: "docs/workflow.md", reason: "the live page: the text differs from the file at page/codeTexts/0 after one more publication" },
    { page: "docs/stages/alpha.md", reason: "the live page: the text differs from the file at page/tables after one more publication" },
  ]);
  assert.deepEqual([report.liveCheck.pages, report.liveCheck.matched, report.liveCheck.republished], [4, 2, true]);
});

test("a live page that never opens with its text is a failure after every round and one more publication", async () => {
  const w = await synced();
  w.liveFault = ({ address, html }) => (address === "wiki/beta" ? null : html);
  const report = await start(w);
  assert.deepEqual(report.failures, [{ page: "docs/reference/beta.md", reason: "the live page: the page did not open with its text after one more publication" }]);
  // Nine rounds before the publication and nine after it.
  assert.equal(liveFetches(w, "wiki/beta").length, 18);
  assert.equal(liveFetches(w, "wiki/alpha").length, 2);
});

test("a removed record that the start page still links to is a failure; a start page without the link passes", async () => {
  const removed = async (fault) => {
    const w = await synced();
    const { "docs/reference/beta.md": gone, ...rest } = SITE;
    w.files = { ...rest, [HASH_FILE]: w.files[HASH_FILE] };
    w.liveFault = fault;
    return { w, report: await start(w) };
  };
  const ok = await removed(null);
  assert.deepEqual([ok.report.deleted, ok.report.failures, ok.report.liveCheck.stillInMenu, ok.report.liveCheck.pages, ok.w.publishes], [["beta"], [], [], 3, 1]);
  const stale = await removed(({ address, html }) => (address === "" ? html.replace("<nav>", '<nav><a href="./wiki/beta"><p>Бета</p></a>') : html));
  assert.deepEqual(stale.report.failures, [{ page: null, reason: "record beta: the start page still links to it after its removal and one more publication" }]);
  assert.deepEqual([stale.report.liveCheck.stillInMenu, stale.report.liveCheck.republished, stale.w.publishes], [["beta"], true, 2]);
});

test("a style or a script inside a cell or a paragraph of the text does not end what is read", async () => {
  const w = await synced();
  w.liveFault = ({ address, html }) => (address === "wiki/alpha" ? html.replace("<td>", "<td><style>.x{}</style>").replace("<p dir", "<script>var y = 1;</script><p dir") : html);
  const report = await start(w);
  assert.deepEqual([report.failures, report.liveCheck.matched, report.liveCheck.republished], [[], 4, false]);
});

test("a second publication that fails is no republication, and its failure is the one named", async () => {
  const w = await synced();
  w.liveFault = ({ address, html }) => (address === "wiki/alpha" ? noTable(html) : html);
  const publish = w.session;
  w.session = (run) => {
    const session = publish(run);
    const real = session.api.publishing.publish;
    let calls = 0;
    return { ...session, api: new Proxy(session.api, { get: (target, name) => (name === "publishing" ? new Proxy(target.publishing, { get: (pub, key) => (key === "publish" ? async () => { if (++calls >= 1) throw new Error("blocked again"); return real(); } : pub[key]) }) : target[name]) }) };
  };
  w.otherChanges = 0;
  const report = await start(w);
  assert.deepEqual(report.failures, [{ page: null, reason: "publication failed: blocked again" }]);
  assert.equal(report.liveCheck.republished, false);
});

test("a start page that never opens leaves the menu unchecked, which is a failure of the run", async () => {
  const w = await synced();
  const { "docs/reference/beta.md": gone, ...kept } = SITE;
  w.files = { ...kept, [HASH_FILE]: w.files[HASH_FILE] };
  w.liveFault = ({ address, html }) => (address === "" ? null : html);
  assert.ok(gone);
  const report = await start(w);
  assert.deepEqual(report.deleted, ["beta"]);
  assert.deepEqual(report.failures, [
    { page: "docs/README.md", reason: "the live page: the page did not open with its text after one more publication" },
    { page: null, reason: "the live site was not checked after one more publication: the start page did not open, so the menu was not checked" },
  ]);
});

test("without the address of the live site the run publishes and names the live site as not checked", async () => {
  const w = await synced();
  w.liveUrl = null;
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
  const report = await start(w);
  assert.deepEqual([report.liveUrl, report.published, w.publishes, report.updated], [null, true, 1, ["docs/stages/alpha.md"]]);
  assert.equal(report.liveCheck.matched, 0);
  assert.deepEqual(report.failures, [{ page: null, reason: "the live site was not checked: the address of the live site is unknown" }]);
  assert.equal(w.fetched().some((url) => url.startsWith(LIVE)), false);
});

test("with the publication held the live site is only named in the report, and nothing is published again", async () => {
  const w = await synced();
  w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
  w.publishing.fails = "publishing is blocked";
  const report = await start(w);
  assert.deepEqual(report.failures, [{ page: null, reason: "publication failed: publishing is blocked" }]);
  assert.deepEqual(report.liveCheck, { pages: 4, matched: 3, differences: [{ page: "docs/stages/alpha.md", reason: "the text differs from the file at page/firstParagraph" }], stillInMenu: [], republished: false });
});

test("a fingerprint that does not match, or was not read, stops the run before any page is read and before any Framer call", async () => {
  for (const [what, recorded, status] of [["another text", `${sha256(`${functionText} `)}\n`, "hash-mismatch"], ["an empty file", "", "hash-mismatch"], ["not read", undefined, "hash-unreadable"]]) {
    const w = await synced();
    w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), [HASH_FILE]: recorded };
    w.otherChanges = 1;
    const before = w.records();
    const report = await start(w);
    assert.equal(report.status, status, what);
    assert.equal(report.hash, recordedFile.trim(), what);
    assert.deepEqual(report.failures.map((failure) => failure.page), [null], what);
    assertNothingWritten(w, report);
    assert.deepEqual(w.records(), before, what);
    // Only the fingerprint (three tries when unread). No page list, no page, no Framer call.
    const hashEntry = { run: report.run, call: "fetch", write: false, url: RAW("main") + HASH_FILE };
    assert.deepEqual(w.log, recorded === undefined ? [hashEntry, hashEntry, hashEntry] : [hashEntry], what);
  }
});

test("a fresh work record of another run stops the run before its first write", async () => {
  for (const kind of ["draft", "copy"]) {
    for (const age of [0, 1000, 9 * MINUTE]) {
      const w = await synced();
      w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/stages/gamma.md": page({ title: "Гамма", order: 4 }) };
      delete w.files["docs/reference/beta.md"];
      w.otherChanges = 1;
      const foreign = w.add({ slug: `wiki-sync-${kind}-alpha-${Date.now() - age}`, title: `wiki-sync ${kind} ${Date.now() - age} Альфа`, draft: true, publishedBefore: false });
      const before = w.records();
      const report = await start(w);
      assert.deepEqual([report.status, report.failures], ["other-run", [{ page: null, reason: OTHER_RUN }]], `${kind} ${age}`);
      assertNothingWritten(w, report);
      assert.deepEqual(w.records(), before, `${kind} ${age}`);
      assert.ok(w.items.has(foreign));
      assert.equal(w.fetched().includes(TREE("main")), false);
    }
  }
});

test("work records older than ten minutes are leftovers: a draft goes, a copy gives its record back", async () => {
  const old = Date.now() - 11 * MINUTE;
  const pages = edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
  const alphaBefore = (await expected(SITE)).get("alpha");
  const copyOf = (w, time = old) => {
    const made = w.session("broken").api.tree.duplicate(w.bySlug("alpha").id, "copy");
    w.session("broken").api.tree.patch(made.id, { [control("Title")]: `wiki-sync copy ${time} Альфа`, [control("Slug")]: `wiki-sync-copy-alpha-${time}` });
    return made.id;
  };

  // An old draft is removed and the run goes on.
  let w = await synced();
  const draft = w.add({ slug: `wiki-sync-draft-alpha-${old}`, title: `wiki-sync draft ${old} Альфа`, draft: true, publishedBefore: false });
  let report = await start(w);
  assert.deepEqual(outcome(report), CLEAN);
  assert.deepEqual(w.writes().map((entry) => `${entry.call} ${entry.id === draft}`), ["remove true"]);
  await assertMatchesFiles(w, SITE);

  // A run broke off after it spoiled the record: the copy becomes the record again, then the page is written.
  w = await synced();
  let copy = copyOf(w);
  let spoiled = w.bySlug("alpha").id;
  w.session("broken").api.tree.patch(spoiled, { [control("Body")]: "<p>Обрывок за</p>" });
  w.files = { ...w.files, ...pages };
  w.forget();
  // The page of that record fails in this run, so the record must stay as the copy held it.
  w.files["docs/stages/alpha.md"] = edit(pages, "docs/stages/alpha.md", "Новый абзац альфы", "Новый *абзац* альфы")["docs/stages/alpha.md"];
  report = await start(w);
  assert.deepEqual([report.status, report.restored, report.updated, report.published], ["failures", ["alpha"], [], true]);
  assert.deepEqual(report.failures.map((failure) => failure.page), ["docs/stages/alpha.md"]);
  assert.equal(w.items.has(spoiled), false);
  assert.equal(w.bySlug("alpha").id, copy);
  assert.deepEqual(sameContent(w.bySlug("alpha")), alphaBefore);
  assert.deepEqual(w.work(), []);
  assert.doesNotMatch(wordsOf(w.live.get("alpha").body), /Обрывок/);
  // With the page whole again the next run writes it.
  w.files = { ...w.files, ...pages };
  w.forget();
  report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/stages/alpha.md"] });
  await assertMatchesFiles(w, pages);

  // The same broken run, and the page is fine: the copy returns and the page is written in one run.
  w = await synced();
  copy = copyOf(w);
  spoiled = w.bySlug("alpha").id;
  w.session("broken").api.tree.patch(spoiled, { [control("Body")]: "<p>Обрывок за</p>" });
  w.files = { ...w.files, ...pages };
  w.forget();
  report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, restored: ["alpha"], updated: ["docs/stages/alpha.md"] });
  assert.equal(report.published, true);
  await assertMatchesFiles(w, pages);
  // The spoiled record went before anything else was written.
  assert.deepEqual(w.writes().slice(0, 2).map((entry) => `${entry.call} ${entry.id === spoiled ? "spoiled" : entry.id === copy ? "copy" : "other"}`), ["remove spoiled", "patch copy"]);

  // The run broke off after the spoiled record was removed: only the copy is there.
  w = await synced();
  copy = copyOf(w);
  w.session("broken").api.tree.remove(w.bySlug("alpha").id);
  w.forget();
  report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, restored: ["alpha"] });
  assert.equal(w.bySlug("alpha").id, copy);
  await assertMatchesFiles(w, SITE);
  assert.equal(report.published, true);

  // The run broke off right after a good replacement: the record holds the page, the copy goes.
  w = await synced();
  copy = copyOf(w);
  w.forget();
  report = await start(w);
  assert.deepEqual(outcome(report), CLEAN);
  assert.deepEqual(w.writes().map((entry) => `${entry.call} ${entry.id === copy}`), ["remove true"]);
  await assertMatchesFiles(w, SITE);
});

test("a site the run cannot work with stops it before any write", async () => {
  const cases = [
    ["no collection", (w) => { w.collections[0].name = "Wiki Trial"; }, /0 collections named Wiki/],
    ["two collections", (w) => { w.collections.push({ ...structuredClone(w.collections[0]), id: "colWiki02" }); }, /2 collections named Wiki/],
    ["no Summary field", (w) => { w.collections[0].variables = w.collections[0].variables.filter((variable) => variable.name !== "Summary"); }, /lacks the fields: summary/],
    ["no Tagline field", (w) => { w.collections[0].variables = w.collections[0].variables.filter((variable) => variable.name !== "Tagline"); }, /lacks the fields: tagline/],
    ["Tagline is not a text field", (w) => { w.collections[0].variables.find((variable) => variable.name === "Tagline").type = "number"; }, /lacks the fields: tagline/],
    ["Section is a text field", (w) => { w.collections[0].variables.find((variable) => variable.name === "Section").type = "string"; }, /lacks the fields: section/],
    ["the text field holds Markdown", (w) => { w.collections[0].variables.find((variable) => variable.name === "Body").contentType = "markdown"; }, /lacks the fields: body/],
    ["publishing is blocked", (w) => { w.publishing.status = "blocked"; }, /publishing is blocked/],
    ["no right to publish", (w) => { w.publishing.status = "unavailable"; }, /publishing is unavailable/],
    ["the target is staging", (w) => { w.publishing.target = "staging"; }, /target staging/],
  ];
  for (const [what, change, reason] of cases) {
    const w = await synced();
    w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
    change(w);
    const report = await start(w);
    assert.equal(report.status, "site-unreadable", what);
    assert.match(report.failures[0].reason, reason, what);
    assertNothingWritten(w, report);
  }
});

test("a test argument next to the real Framer API stops a run before the first call", async () => {
  const real = await synced();
  const stand = await synced();
  for (const w of [real, stand]) w.files = { ...w.files, ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы") };
  const session = stand.session("stand-in");
  const { api, fetch } = real.session("real");
  for (const given of [{ api }, { api, fetch }]) {
    const report = await build(given).fn({ mode: "run", api: session.api, fetch: session.fetch });
    assert.equal(report.status, "test-argument-in-framer");
    assert.equal(report.failures.length, 1);
    assert.equal(report.writes, 0);
    assert.deepEqual([real.log, stand.log], [[], []]);
  }
  // Without the argument the same names run the real thing.
  const report = await build({ api, fetch }).fn();
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/stages/alpha.md"] });
  assert.deepEqual(stand.log, []);
  // And where neither Framer nor the network is there, the run says so.
  assert.equal((await build().fn()).status, "no-framer");
});

// Lets the held answers go one at a time, in the order `pick` chooses, until every run ends.
async function drive(w, running, pick, eachStep = () => {}) {
  let open = running.length;
  const reports = [];
  let wake = null;
  const ping = () => { if (wake) { const go = wake; wake = null; go(); } };
  w.onGate = ping;
  running.forEach((run, at) => run.then((report) => { reports[at] = report; open--; ping(); }));
  try {
    while (open > 0) {
      await tick();
      if (new Set(w.queue.map((held) => held.run)).size < open) {
        await new Promise((resolve) => { wake = resolve; });
        continue;
      }
      w.queue.splice(pick(w.queue), 1)[0].release();
      await tick();
      eachStep();
    }
  } finally {
    w.onGate = null;
  }
  return reports;
}

test("two runs with mixed steps put no foreign text into a real record, and the next run brings the collection to the files", async () => {
  const before = { ...SITE, "docs/stages/delta.md": page({ title: "Дельта", order: 5, body: "Абзац дельты." }) };
  const { "docs/stages/delta.md": gone, ...kept } = before;
  const after = {
    ...edit(edit(edit(kept, "docs/workflow.md", "- первый пункт\n- второй пункт", "1. первый пункт\n2. второй пункт"), "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/reference/beta.md", "echo one", "echo three"),
    "docs/stages/gamma.md": page({ title: "Гамма", section: "Этапы", order: 4, body: "Абзац гаммы.\n\n```sh\necho gamma\n```" }),
  };
  const old = await expected(before);
  const fresh = await expected(after);
  // Every text a real record may hold at any moment: what its file held before or holds now.
  const allowed = new Set([...old.values(), ...fresh.values()].map((record) => JSON.stringify(record)));

  // The schedules: strict turns, and a number of mixed orders from a fixed seed.
  const turns = () => { let last = "B"; return (queue) => { const next = queue.findIndex((held) => held.run !== last); const at = next < 0 ? 0 : next; last = queue[at].run; return at; }; };
  const seeded = (seed) => { let state = seed; return (queue) => { state = (state * 1103515245 + 12345) % 2147483648; return state % queue.length; }; };
  const schedules = [["strict turns", turns], ...Array.from({ length: 24 }, (_, n) => [`seed ${n + 1}`, () => seeded(n + 1)])];
  let mixedRuns = 0;
  for (const [what, schedule] of schedules) {
    const w = await synced(before);
    w.files = { ...after, [HASH_FILE]: w.files[HASH_FILE] };
    w.held = true;
    const running = [start(w, { name: "A" }), start(w, { name: "B" })];
    // First both runs pass the check for another run: each is let go until it waits for
    // its first record read, which comes after the check and before its first write.
    const passed = new Set();
    const mixed = schedule();
    const pick = (queue) => {
      for (const run of ["A", "B"]) {
        if (passed.has(run)) continue;
        const mine = queue.findIndex((held) => held.run === run);
        if (mine < 0) continue;
        if (queue[mine].label === "serialize") { passed.add(run); continue; }
        return mine;
      }
      return mixed(queue);
    };
    const [a, b] = await drive(w, running, pick, () => {
      for (const record of w.real()) assert.ok(allowed.has(JSON.stringify(sameContent(record))), `${what}: the record ${record.slug} holds a text that is in no file: ${wordsOf(record.body)}`);
    });
    w.held = false;

    // Both passed the check before the first work record of either was written.
    const firstWrite = w.log.findIndex((entry) => entry.write);
    for (const run of ["A", "B"]) {
      const check = w.log.findIndex((entry) => entry.run === run && entry.call === "status");
      assert.ok(check >= 0 && check < firstWrite, `${what}: ${run} passed the check before the first write`);
      assert.ok(w.writes(run).length > 0, `${what}: ${run} wrote`);
    }
    // No run touched a work record of the other: a draft or a copy belongs to the run that made it.
    const owner = new Map(w.writes().filter((entry) => entry.draft || entry.call === "duplicate").map((entry) => [entry.made ?? entry.id, entry.run]));
    for (const entry of w.writes()) if (owner.has(entry.id)) assert.equal(entry.run, owner.get(entry.id), `${what}: ${entry.run} wrote to a work record of ${owner.get(entry.id)}`);
    // The steps were mixed: the writes of one run stand between the writes of the other.
    const order = w.writes().map((entry) => entry.run).join("").replace(/(.)\1+/g, "$1");
    if (order.length > 3) mixedRuns++;
    // Each run ended clean or named its failure.
    for (const report of [a, b]) {
      assert.notEqual(report.status, "other-run", what);
      if (report.failures.length === 0) assert.match(report.status, /^(updated|up-to-date)$/, what);
      else {
        assert.equal(report.status, "failures", what);
        for (const failure of report.failures) assert.ok(typeof failure.reason === "string" && failure.reason.length > 20, what);
        // A run that names a failure about work records did not publish.
        if (report.failures.some((failure) => /work records are left/.test(failure.reason))) assert.equal(report.published, false, what);
      }
    }
    // What was published holds no text that is in no file either.
    for (const record of w.live?.values() ?? []) assert.ok(allowed.has(JSON.stringify(sameContent(record))), `${what}: published ${record.slug}`);

    // The next single run: if a work record is left it is fresh and holds the run, so the
    // runs must have left none; the run brings the collection to the files.
    assert.deepEqual(w.work().map((record) => record.slug), [], what);
    w.forget();
    const next = await start(w);
    assert.deepEqual(next.failures, [], what);
    await assertMatchesFiles(w, after);
    assert.deepEqual(new Map([...w.live].map(([slug, record]) => [slug, sameContent(record)])), fresh, what);
    w.forget();
    const last = await start(w);
    assert.deepEqual([last.status, last.writes, last.published], ["up-to-date", 0, false], what);
    assertNothingWritten(w, last);
  }
  assert.ok(mixedRuns >= 20, `the writes of the two runs were mixed in ${mixedRuns} of ${schedules.length} schedules`);
  assert.equal(typeof gone, "string");
});

test("a second run that starts while the first is at work stops and leaves the first to finish", async () => {
  const w = await synced();
  const pages = { ...edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы"), "docs/stages/gamma.md": page({ title: "Гамма", order: 4 }) };
  w.files = { ...w.files, ...pages };
  w.held = true;
  const running = [start(w, { name: "A" }), start(w, { name: "B" })];
  // A goes alone until its first work record is in the collection, then B gets its turns.
  const firstWork = () => w.log.some((entry) => entry.write);
  const [a, b] = await drive(w, running, (queue) => {
    const want = firstWork() ? "B" : "A";
    const at = queue.findIndex((held) => held.run === want);
    return at < 0 ? 0 : at;
  });
  assert.deepEqual([b.status, b.failures, b.writes, b.published], ["other-run", [{ page: null, reason: OTHER_RUN }], 0, false]);
  assert.deepEqual(w.writes("B"), []);
  assert.deepEqual(outcome(a), { ...CLEAN, updated: ["docs/stages/alpha.md"], created: ["docs/stages/gamma.md"] });
  assert.equal(a.published, true);
  w.held = false;
  await assertMatchesFiles(w, pages);
});

// ---- What a run does when a write breaks off, and the guards around it ----

const S = () => control("Slug");
const NEW_ALPHA = () => edit(SITE, "docs/stages/alpha.md", "Абзац альфы", "Новый абзац альфы");
const NEW_BETA = () => edit(SITE, "docs/reference/beta.md", "Абзац беты", "Новый абзац беты");
const GAMMA = { "docs/stages/gamma.md": page({ title: "Гамма", section: "Этапы", order: 4, body: "Абзац гаммы.\n\n```sh\necho gamma\n```\n\nКонец." }) };
const listOf = (pages) => `${JSON.stringify({ pages: Object.fromEntries(Object.keys(pages).map((file) => [file, {}])) })}\n`;
// Makes every work record look eleven minutes old, as the next run would find it later.
const age = (w, ms = Date.now() - 11 * MINUTE) => {
  for (const item of w.items.values()) {
    const slug = item.values[VAR.Slug.id];
    if (WORK.test(slug)) item.values[VAR.Slug.id] = slug.replace(/\d{13}(?=(-\d{1,3})?$)/, String(ms));
  }
};
const naming = ({ call, attrs, item }) => call === "patch" && Boolean(item) && /^wiki-sync-draft-/.test(item[S()]) && attrs.draft === false;
const staleCopyOf = (w, slug, time = Date.now() - 11 * MINUTE) => {
  const api = w.session("broken").api;
  const made = api.tree.duplicate(w.bySlug(slug).id, "copy");
  api.tree.patch(made.id, { [control("Title")]: `wiki-sync copy ${time} ${w.bySlug(slug).title}`, [control("Slug")]: `wiki-sync-copy-${slug}-${time}` });
  w.log = w.log.filter((entry) => entry.run !== "broken");
  return made.id;
};

test("the stand-in Framer lists records with their fields and refuses a missing record the way the real one did", () => {
  const probe = RECORDED.listedAndMissing;
  const w = world();
  const api = w.session("check").api;
  const id = w.add({ slug: "probe-record", title: "Probe record", section: "Этапы", order: 7, summary: "Probe summary.", html: "<p>Probe <strong>text</strong>.</p>" });
  const [listed] = api.tree.getDescendantsOfTypes(api.tree.getNodesOfTypes("CollectionNode")[0], "CollectionItemNode");
  // Recorded: a listed record carries the address, every field and the text, like tree.get.
  assert.deepEqual(probe.listedRecordEqualsGet, true);
  assert.deepEqual(listed, api.tree.get(id));
  for (const [name, field] of Object.entries({ Title: "title", Slug: "slug", Order: "order", Summary: "summary" })) assert.equal(listed[control(name)], probe.listedRecord[field], name);
  assert.deepEqual(w.record(id).body, JSON.parse(JSON.stringify(probe.listedRecord.body).replace(/"id":"[^"]*",/g, "")));
  api.tree.remove(id);
  assert.equal(api.tree.get(id), probe.getAfterRemove);
  const said = (call) => { try { call(); return "no throw"; } catch (error) { return `throw: ${error.message}`; } };
  assert.equal(said(() => api.tree.remove("goneItem")), probe.removeMissing);
  assert.equal(said(() => api.tree.patch("goneItem", { [control("Title")]: "x" })), probe.patchMissing);
});

test("a new page whose rehearsal or naming breaks off leaves no record behind and the other pages are published", async () => {
  for (const stage of ["code block of the rehearsal", "naming"]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_BETA(), ...GAMMA };
    w.fault = (step) => { if (stage === "naming" ? naming(step) : step.call === "insert" && step.attrs.component && /gamma/.test(step.item[S()])) throw new Error("boom"); };
    const report = await start(w);
    assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/reference/beta.md"], failures: [{ page: "docs/stages/gamma.md", reason: "the write broke off: boom" }] }, stage);
    assert.deepEqual([w.records().filter((record) => /gamma/.test(record.slug)), report.published, w.publishes], [[], true, 1], stage);
    assert.equal(w.live.has("gamma"), false, stage);
    assert.match(wordsOf(w.live.get("beta").body), /Новый абзац беты/, stage);
    // The next run, with Framer well again, creates the page.
    w.fault = null;
    assert.deepEqual(outcome(await start(w)), { ...CLEAN, created: ["docs/stages/gamma.md"] }, stage);
  }
});

test("a new page stands at its address only as the checked rehearsal record, named in one write", async () => {
  const w = await synced();
  w.files = { ...w.files, ...GAMMA };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, created: ["docs/stages/gamma.md"] });
  const made = w.bySlug("gamma").id;
  const steps = w.writes().filter((entry) => entry.id === made).map((entry) => `${entry.call}${entry.code ? " code" : ""}${entry.draft ? " draft" : ""} ${String(entry.slug).replace(/\d{13}/, "T")}`);
  assert.deepEqual(steps, ["insert draft wiki-sync-draft-gamma-T", "insert code wiki-sync-draft-gamma-T", "patch wiki-sync-draft-gamma-T"]);
  assert.deepEqual(w.writes().at(-1).keys.sort(), ["draft", control("Slug"), control("Title")].sort());
  assert.equal(w.writes().some((entry) => entry.call === "insert" && entry.slug === "gamma"), false);
  await assertMatchesFiles(w, { ...SITE, ...GAMMA });
});

test("a rehearsal record that can be neither named nor removed holds the publication, also in the runs after", async () => {
  for (const next of ["unread", "bad markup", "all fine"]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_BETA(), ...GAMMA };
    w.fault = (step) => {
      if (naming(step)) throw new Error("boom");
      if (step.call === "remove" && /^wiki-sync-draft-gamma-/.test(step.item[S()])) throw new Error("refused");
    };
    const report = await start(w);
    assert.deepEqual(report.failures, [
      { page: "docs/stages/gamma.md", reason: "the write broke off: boom" },
      { page: "docs/stages/gamma.md", reason: "the rehearsal record was not removed: refused; nothing is published" },
      { page: null, reason: "work records are left in the collection: draft of gamma; nothing is published" },
    ], next);
    assert.deepEqual([report.created, report.updated, report.published, w.publishes, w.bySlug("gamma")], [[], ["docs/reference/beta.md"], false, 0, null], next);
    // Later the half-made record is a leftover under a work name: no run can publish it as the page.
    w.fault = null;
    age(w);
    if (next === "unread") { w.list = listOf(w.files); delete w.files["docs/stages/gamma.md"]; }
    if (next === "bad markup") w.files["docs/stages/gamma.md"] += "\n![x](y.png)\n";
    const second = await start(w);
    assert.deepEqual([second.published, w.work(), w.live.has("gamma")], [true, [], next === "all fine"], next);
    if (next === "all fine") assert.match(wordsOf(w.live.get("gamma").body), /echo gamma/);
  }
});

test("a new record whose check breaks off after the naming holds the publication", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_BETA(), ...GAMMA };
  w.readFault = ({ item }) => { if (item && item[S()] === "gamma") throw new Error("read failed"); };
  const report = await start(w);
  assert.deepEqual(report.failures, [
    { page: "docs/stages/gamma.md", reason: "the write broke off: read failed" },
    { page: "docs/stages/gamma.md", reason: "the new record got its name and its check broke off; nothing is published" },
  ]);
  assert.deepEqual([report.created, report.published, w.publishes], [[], false, 0]);
  // What stands at the address is the text the rehearsal has checked.
  assert.deepEqual(sameContent(w.bySlug("gamma")), (await expected({ ...SITE, ...GAMMA })).get("gamma"));
  w.readFault = null;
  assert.deepEqual(outcome(await start(w)), CLEAN);
});

test("a page created in a run stays when a later page of the same run breaks off", async () => {
  const w = await synced();
  w.files = { ...w.files, ...GAMMA, "docs/stages/zeta.md": page({ title: "Дзета", section: "Этапы", order: 9, body: "Абзац дзеты." }) };
  w.fault = ({ call, attrs }) => { if (call === "insert" && /zeta/.test(String(attrs[S()]))) throw new Error("boom"); };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, created: ["docs/stages/gamma.md"], failures: [{ page: "docs/stages/zeta.md", reason: "the write broke off: boom" }] });
  assert.deepEqual([Boolean(w.bySlug("gamma")), w.live.has("gamma"), report.published], [true, true, true]);
});

test("a replacement that breaks off is undone from the copy in the same run and the other pages are published", async () => {
  const pages = { ...edit(NEW_ALPHA(), "docs/workflow.md", "первый пункт", "первый пункт новый"), "docs/reference/beta.md": NEW_BETA()["docs/reference/beta.md"] };
  for (const [what, slug, hit] of [
    ["the new text is refused", "alpha", ({ call, attrs }) => call === "patch" && control("Body") in attrs],
    ["a code block is refused", "workflow", ({ call, attrs }) => call === "insert" && Boolean(attrs.component)],
  ]) {
    const w = await synced();
    w.files = { ...w.files, ...pages };
    const before = w.bySlug(slug);
    w.fault = (step) => { if (step.item && step.item[S()] === slug && hit(step)) throw new Error("boom"); };
    const report = await start(w);
    const file = slug === "alpha" ? "docs/stages/alpha.md" : "docs/workflow.md";
    assert.deepEqual(report.failures, [{ page: file, reason: "the write broke off: boom; the record was returned from its copy" }], what);
    assert.deepEqual([report.restored, report.updated.includes(file), report.updated.includes("docs/reference/beta.md"), report.published], [[slug], false, true, true], what);
    assert.deepEqual(sameContent(w.bySlug(slug)), sameContent(before), what);
    assert.notEqual(w.bySlug(slug).id, before.id, what);
    assert.deepEqual(w.work(), [], what);
    assert.deepEqual(sameContent(w.live.get(slug)), sameContent(before), what);
    assert.match(wordsOf(w.live.get("beta").body), /Новый абзац беты/, what);
    w.fault = null;
    await start(w);
    await assertMatchesFiles(w, pages);
  }
});

test("a copy that broke off before it got its work name is taken away, and holds the publication when it cannot be", async () => {
  for (const stuck of [false, true]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_ALPHA(), "docs/reference/beta.md": NEW_BETA()["docs/reference/beta.md"] };
    const before = w.bySlug("alpha");
    w.fault = ({ call, item }) => {
      if (call === "patch" && item[S()] === "alpha-copy") throw new Error("boom");
      if (stuck && call === "remove" && item[S()] === "alpha-copy") throw new Error("refused");
    };
    const report = await start(w);
    assert.deepEqual(w.bySlug("alpha"), before, String(stuck));
    assert.deepEqual([report.updated, report.deleted, report.restored], [["docs/reference/beta.md"], [], []], String(stuck));
    assert.equal(report.failures[0].reason, "the write broke off: boom", String(stuck));
    if (!stuck) {
      assert.deepEqual([report.failures.length, w.bySlug("alpha-copy"), report.published], [1, null, true]);
      assert.equal(w.fetched().includes(TREE("main")), false);
    } else {
      assert.equal(report.failures[1].reason, "the copy this run made was not removed: refused; nothing is published");
      assert.deepEqual([w.bySlug("alpha-copy").draft, report.published, w.publishes], [true, false, 0]);
    }
  }
});

test("a run that finds its copy already put back by another run leaves the record alone", async () => {
  const pages = NEW_ALPHA();
  const w = await synced();
  w.files = { ...w.files, ...pages };
  w.spoil = ({ run, call, item, html }) => (run === "A" && call === "patch" && item[S()] === "alpha" ? html.replace("Новый абзац альфы", "Новый абзац альф") : html);
  w.held = true;
  let done = null;
  start(w, { name: "A" }).then((report) => { done = report; });
  // A goes on until its copy exists and it waits for the read-back of the spoiled record.
  const copied = () => w.work().some((record) => /^wiki-sync-copy-alpha-/.test(record.slug));
  for (let i = 0; i < 5000 && !(copied() && w.queue.length > 0); i++) {
    await tick();
    if (w.queue.length > 0 && !copied()) w.queue.shift().release();
  }
  assert.deepEqual(w.queue.map((step) => `${step.run}:${step.label}`), ["A:serialize"]);
  // Another run whose clock is eleven minutes ahead takes the copy for a leftover, puts it back and writes the page.
  const [copy] = w.work();
  w.session("clock").api.tree.patch(copy.id, { [S()]: copy.slug.replace(/\d{13}$/, String(Date.now() - 11 * MINUTE)) });
  const parked = w.queue.splice(0);
  w.held = false;
  const other = await start(w, { name: "B" });
  assert.deepEqual([other.restored, other.updated, other.published], [["alpha"], ["docs/stages/alpha.md"], true]);
  assert.equal(w.bySlug("alpha").id, copy.id);
  parked.forEach((step) => step.release());
  for (let i = 0; i < 500 && !done; i++) await tick();
  assert.deepEqual([done.restored, done.updated, done.deleted], [[], [], []]);
  assert.deepEqual(done.failures.map((failure) => [failure.page, failure.reason.replace(/^.*; /, "")]), [["docs/stages/alpha.md", "another run has already returned the record from this copy"]]);
  await assertMatchesFiles(w, pages);
  assert.deepEqual(outcome(await start(w)), CLEAN);
});

test("a failed replacement does not put its copy over a record that took the address, and keeps the record while the copy is gone", async () => {
  for (const what of ["address taken", "copy gone", "both gone"]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_ALPHA() };
    w.spoil = ({ call, item, html }) => (call === "patch" && item[S()] === "alpha" ? html.replace("Новый абзац альфы", "Новый абзац альф") : html);
    w.held = true;
    let done = null;
    start(w, { name: "A" }).then((report) => { done = report; });
    const copied = () => w.work().some((record) => /^wiki-sync-copy-alpha-/.test(record.slug));
    for (let i = 0; i < 5000 && !(copied() && w.queue.length > 0); i++) {
      await tick();
      if (w.queue.length > 0 && !copied()) w.queue.shift().release();
    }
    const hand = w.session("hand").api.tree;
    const [copy] = w.work();
    let foreign = null;
    if (what !== "copy gone") hand.remove(w.bySlug("alpha").id);
    if (what === "address taken") foreign = w.add({ slug: "alpha", title: "Чужая альфа", section: "Этапы", order: 2 });
    else hand.remove(copy.id);
    w.forget();
    w.held = false;
    w.queue.splice(0).forEach((step) => step.release());
    for (let i = 0; i < 500 && !done; i++) await tick();
    assert.equal(done.failures.length, 1, what);
    assert.deepEqual([done.failures[0].page, done.restored, done.updated], ["docs/stages/alpha.md", [], []], what);
    const alphas = w.records().filter((record) => /alpha/.test(record.slug));
    if (what === "address taken") {
      assert.equal(done.failures[0].reason, "the replacement differs from the page at record; another record holds the address now, the copy was removed");
      assert.deepEqual(alphas.map((record) => [record.id, record.slug, record.title]), [[foreign, "alpha", "Чужая альфа"]]);
    } else if (what === "copy gone") {
      // The spoiled record is not removed while nothing can take its place, and nothing is published.
      assert.match(done.failures[0].reason, /^the replacement differs from the page at record\/body[\w/]*; the copy is gone and the record keeps what the failed write left; nothing is published$/);
      assert.deepEqual([alphas.map((record) => record.slug), done.published, w.publishes], [["alpha"], false, 0]);
      assert.equal(w.writes("A").some((entry) => entry.call === "remove"), false);
    } else {
      assert.equal(done.failures[0].reason, "the replacement differs from the page at record; the copy is gone; the page has no record now; nothing is published");
      assert.deepEqual([alphas, done.published, w.publishes], [[], false, 0]);
    }
  }
});

test("a record without an address is named, stays, and switches the deletion off for the run while the rest goes on", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_ALPHA() };
  delete w.files["docs/reference/beta.md"];
  staleCopyOf(w, "workflow");
  w.session("broken").api.tree.patch(w.bySlug("workflow").id, { [control("Body")]: "<p>Обрывок.</p>" });
  const blank = w.add({ slug: "", title: "Без адреса", draft: true });
  w.forget();
  assert.equal(w.record(blank).slug, "");
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/stages/alpha.md"], restored: ["workflow"], failures: [{ page: null, reason: `record ${blank} (Без адреса) has no address; it stays and no record is deleted in this run` }] });
  assert.deepEqual([w.items.has(blank), Boolean(w.bySlug("beta")), w.fetched().includes(TREE("main")), report.published], [true, true, false, true]);
  // Once the record has an address the vanished page goes.
  w.session("hand").api.tree.remove(blank);
  assert.deepEqual(outcome(await start(w)), { ...CLEAN, deleted: ["beta"] });
});

test("a work record stamped less than ten minutes ahead is another run, one further ahead is a leftover", async () => {
  for (const [minutes, status] of [[1, "other-run"], [9, "other-run"], [11, "up-to-date"]]) {
    const w = await synced();
    w.add({ slug: `wiki-sync-draft-alpha-${Date.now() + minutes * MINUTE}`, title: "wiki-sync draft Альфа", draft: true, publishedBefore: false });
    const report = await start(w);
    assert.equal(report.status, status, String(minutes));
    assert.equal(w.work().length, status === "other-run" ? 1 : 0, String(minutes));
    if (status === "other-run") assertNothingWritten(w, report);
  }
});

test("a leftover that cannot be cleared does not end the run", async () => {
  const old = Date.now() - 11 * MINUTE;
  const w = await synced();
  w.files = { ...w.files, ...NEW_BETA() };
  const stuck = w.add({ slug: `wiki-sync-draft-alpha-${old}`, draft: true, publishedBefore: false });
  w.add({ slug: `wiki-sync-draft-workflow-${old - MINUTE}`, draft: true, publishedBefore: false });
  w.fault = ({ call, id }) => { if (call === "remove" && id === stuck) throw new Error("refused"); };
  const report = await start(w);
  assert.deepEqual(report.failures, [
    { page: null, reason: "record alpha: the draft left by a broken run was not cleared: refused" },
    { page: null, reason: "work records are left in the collection: draft of alpha; nothing is published" },
  ]);
  assert.deepEqual([report.updated, report.published, w.publishes, w.work().map((record) => record.id)], [["docs/reference/beta.md"], false, 0, [stuck]]);
  assert.match(wordsOf(w.bySlug("beta").body), /Новый абзац беты/);
});

test("two runs over two leftover copies: what one run has put back the other leaves alone", async () => {
  const w = await synced();
  staleCopyOf(w, "alpha", Date.now() - 12 * MINUTE);
  staleCopyOf(w, "beta", Date.now() - 11 * MINUTE);
  w.add({ slug: `wiki-sync-draft-workflow-${Date.now() - 13 * MINUTE}`, draft: true, publishedBefore: false });
  for (const slug of ["alpha", "beta"]) w.session("broken").api.tree.patch(w.bySlug(slug).id, { [control("Body")]: "<p>Обрывок.</p>" });
  w.forget();
  w.list = listOf(SITE);
  delete w.files["docs/stages/alpha.md"];
  w.held = true;
  let a = null;
  let b = null;
  start(w, { name: "A" }).then((report) => { a = report; });
  start(w, { name: "B" }).then((report) => { b = report; });
  // Both go on until each waits for the first record read of the leftover step.
  for (let i = 0; i < 5000; i++) {
    await tick();
    const at = w.queue.findIndex((step) => step.label !== "serialize");
    if (at >= 0) w.queue.splice(at, 1)[0].release();
    else if (w.queue.length === 2) break;
  }
  assert.deepEqual(w.queue.map((step) => `${step.run}:${step.label}`).sort(), ["A:serialize", "B:serialize"]);
  for (let i = 0; i < 5000 && !a; i++) {
    await tick();
    const at = w.queue.findIndex((step) => step.run === "A");
    if (at >= 0) w.queue.splice(at, 1)[0].release();
  }
  assert.deepEqual([a.restored.sort(), a.published], [["alpha", "beta"], true]);
  w.held = false;
  w.queue.splice(0).forEach((step) => step.release());
  for (let i = 0; i < 5000 && !b; i++) await tick();
  // The second run finds the copies gone from under it: it removes nothing and breaks nothing.
  assert.deepEqual([w.writes("B").filter((entry) => entry.call === "remove"), b.restored, b.deleted], [[], [], []]);
  assert.deepEqual(b.failures, [{ page: "docs/stages/alpha.md", reason: "the page text was not read from GitHub; its record is not touched" }]);
  const want = await expected(SITE);
  assert.deepEqual(new Map(w.records().map((record) => [record.slug, sameContent(record)])), want);
  assert.deepEqual(new Map([...w.live].map(([slug, record]) => [slug, sameContent(record)])), want);
});

test("a leftover copy that another run removed during the read is not touched again", async () => {
  const w = await synced();
  const copy = staleCopyOf(w, "beta");
  w.held = true;
  let a = null;
  let b = null;
  start(w, { name: "A" }).then((report) => { a = report; });
  start(w, { name: "B" }).then((report) => { b = report; });
  for (let i = 0; i < 5000; i++) {
    await tick();
    const at = w.queue.findIndex((step) => step.label !== "serialize");
    if (at >= 0) w.queue.splice(at, 1)[0].release();
    else if (w.queue.length === 2) break;
  }
  for (let i = 0; i < 5000 && !a; i++) {
    await tick();
    const at = w.queue.findIndex((step) => step.run === "A");
    if (at >= 0) w.queue.splice(at, 1)[0].release();
  }
  assert.equal(w.items.has(copy), false);
  w.held = false;
  w.queue.splice(0).forEach((step) => step.release());
  for (let i = 0; i < 5000 && !b; i++) await tick();
  assert.deepEqual([outcome(a), outcome(b), w.writes("B")], [CLEAN, CLEAN, []]);
  await assertMatchesFiles(w, SITE);
});

test("a leftover copy whose record was replaced during the read waits for the next run", async () => {
  const w = await synced();
  const copy = staleCopyOf(w, "beta");
  w.session("broken").api.tree.patch(w.bySlug("beta").id, { [control("Body")]: "<p>Обрывок.</p>" });
  w.forget();
  w.held = true;
  let done = null;
  start(w, { name: "A" }).then((report) => { done = report; });
  for (let i = 0; i < 5000 && !w.queue.some((step) => step.label === "serialize"); i++) {
    await tick();
    if (w.queue.length > 0 && w.queue[0].label !== "serialize") w.queue.shift().release();
  }
  assert.deepEqual(w.queue.map((step) => step.label), ["serialize"]);
  // While the run reads the record, the record goes and another one takes its address.
  w.session("hand").api.tree.remove(w.bySlug("beta").id);
  const foreign = w.add({ slug: "beta", title: "Чужая бета", section: "Справка", order: 3 });
  w.forget();
  w.held = false;
  w.queue.splice(0).forEach((step) => step.release());
  for (let i = 0; i < 5000 && !done; i++) await tick();
  // The copy is neither removed nor put over the new record; it holds the publication.
  assert.deepEqual([done.restored, done.updated, done.published, w.items.has(copy), w.bySlug("beta").id], [[], ["docs/reference/beta.md"], false, true, foreign]);
  assert.deepEqual(done.failures, [{ page: null, reason: "work records are left in the collection: copy of beta; nothing is published" }]);
  assert.equal(w.writes("A").some((entry) => entry.call === "remove" && (entry.id === foreign || entry.id === copy)), false);
});

test("a return from the copy that breaks off keeps its reason and says what became of the record", async () => {
  const pages = { ...NEW_ALPHA(), "docs/reference/beta.md": NEW_BETA()["docs/reference/beta.md"] };
  const spoil = ({ call, item, html }) => (call === "patch" && item[S()] === "alpha" ? html.replace("Новый абзац альфы", "Новый абзац альф") : html);
  const differsAt = "the replacement differs from the page at record/body/[\\w/]*";
  for (const [what, setUp, reasons, restored, published, alphaLeft] of [
    ["check failed, the spoiled record cannot be removed", (w) => { w.spoil = spoil; w.fault = ({ call, item }) => { if (call === "remove" && item[S()] === "alpha") throw new Error("refused"); }; },
      [`^${differsAt}; the return from the copy broke off: refused$`, "^work records are left in the collection: copy of alpha; nothing is published$"], [], false, true],
    ["check failed, the copy cannot be named back", (w) => { w.spoil = spoil; w.fault = ({ call, item, attrs }) => { if (call === "patch" && /^wiki-sync-copy-alpha/.test(item[S()]) && attrs.draft !== undefined) throw new Error("refused"); }; },
      [`^${differsAt}; the return from the copy broke off: refused; the page has no record now; nothing is published$`, "^work records are left in the collection: copy of alpha; nothing is published$"], [], false, false],
    ["write broke off, the spoiled record cannot be removed", (w) => { w.fault = ({ call, item, attrs }) => { if (call === "patch" && item[S()] === "alpha" && control("Body") in attrs) throw new Error("boom"); if (call === "remove" && item[S()] === "alpha") throw new Error("refused"); }; },
      ["^the write broke off: boom; the return from the copy broke off: refused$", "^work records are left in the collection: copy of alpha; nothing is published$"], [], false, true],
    ["check failed, the read of the returned record breaks off", (w) => { w.spoil = spoil; let copy = null; w.fault = ({ call, item, id }) => { if (call === "patch" && /^wiki-sync-copy-alpha/.test(item[S()])) copy = id; }; w.readFault = ({ id, item }) => { if (id === copy && item[S()] === "alpha") throw new Error("read failed"); }; },
      [`^${differsAt}; the record was returned from its copy and its check broke off: read failed; nothing is published$`], ["alpha"], false, true],
    ["check failed, the returned record is not what it was", (w) => { w.spoil = spoil; w.fault = ({ call, item, attrs }) => { if (call === "patch" && /^wiki-sync-copy-alpha/.test(item[S()]) && attrs.draft !== undefined) attrs[control("Title")] = "Иное имя"; }; },
      [`^${differsAt}; the returned copy differs from the record before the replacement at record/title; nothing is published$`], [], false, true],
  ]) {
    const w = await synced();
    w.files = { ...w.files, ...pages };
    setUp(w);
    const report = await start(w);
    assert.equal(report.failures.length, reasons.length, what);
    reasons.forEach((reason, at) => assert.match(report.failures[at].reason, new RegExp(reason), what));
    assert.deepEqual([report.failures[0].page, report.restored, report.updated, report.published, w.publishes > 0, Boolean(w.bySlug("alpha"))], ["docs/stages/alpha.md", restored, ["docs/reference/beta.md"], published, published, alphaLeft], what);
    // With Framer well again a later run brings the collection to the files.
    w.fault = null; w.spoil = null; w.readFault = null;
    age(w);
    await start(w);
    await start(w);
    await assertMatchesFiles(w, { ...SITE, ...pages });
  }
});

test("a copy that is already gone when a broken write is cleaned up is not a second failure", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_ALPHA() };
  w.fault = ({ call, item, id }) => { if (call === "patch" && item[S()] === "alpha-copy") { w.session("hand").api.tree.remove(id); throw new Error("boom"); } };
  const report = await start(w);
  assert.deepEqual(report.failures, [{ page: "docs/stages/alpha.md", reason: "the write broke off: boom" }]);
  assert.deepEqual([report.published, w.bySlug("alpha-copy")], [false, null]);
});

test("a copy left without its work name by a run that died is cleared as a leftover, not deleted as a page", async () => {
  for (const stuck of [false, true]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_ALPHA() };
    let dead = false;
    w.fault = ({ call, item }) => { if (dead || (call === "patch" && item && item[S()] === "alpha-copy")) { dead = true; w.publishing.fails = "dead"; throw new Error("dead"); } };
    await start(w);
    assert.deepEqual([w.bySlug("alpha-copy").draft, w.work()], [true, []]);
    delete w.publishing.fails;
    w.forget();
    w.tree = null;
    w.fault = stuck ? ({ call, item }) => { if (call === "remove" && item[S()] === "alpha-copy") throw new Error("refused"); } : null;
    const report = await start(w);
    assert.deepEqual([report.updated, report.deleted, w.fetched().includes(TREE("main"))], [["docs/stages/alpha.md"], [], false], String(stuck));
    if (!stuck) assert.deepEqual([report.failures, report.cleared, w.bySlug("alpha-copy"), report.published], [[], ["alpha-copy"], null, true]);
    else {
      assert.deepEqual(report.failures, [
        { page: null, reason: "record alpha: the unnamed copy left by a broken run was not cleared: refused" },
        { page: null, reason: "work records are left in the collection: unnamed copy of alpha; nothing is published" },
      ]);
      assert.deepEqual([report.published, report.cleared, w.publishes], [false, [], 0]);
    }
  }
});

test("a record returned from a leftover copy while its page fails in this run is reported as returned", async () => {
  const before = (await expected(SITE)).get("alpha");
  for (const [what, breakIt, reason] of [
    ["page not read", (w) => { w.list = `${JSON.stringify({ pages: Object.fromEntries(Object.keys(SITE).map((file) => [file, {}])) })}\n`; delete w.files["docs/stages/alpha.md"]; }, "the page text was not read from GitHub; its record was returned from the copy a broken run left"],
    ["page with bad markup", (w) => { w.files["docs/stages/alpha.md"] = `${SITE["docs/stages/alpha.md"]}\n![x](y.png)\n`; }, /; its record was returned from the copy a broken run left$/],
  ]) {
    const w = await synced();
    staleCopyOf(w, "alpha");
    w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Новый текст, уже записанный.</p>" });
    w.forget();
    breakIt(w);
    const report = await start(w);
    assert.deepEqual([report.restored, report.failures.length, report.failures[0].page], [["alpha"], 1, "docs/stages/alpha.md"], what);
    if (typeof reason === "string") assert.equal(report.failures[0].reason, reason, what); else assert.match(report.failures[0].reason, reason, what);
    assert.doesNotMatch(report.failures[0].reason, /not touched/, what);
    assert.deepEqual(sameContent(w.bySlug("alpha")), before, what);
  }
});

test("a record put back from a leftover copy is a change of the run even when no page was written", async () => {
  const w = await synced();
  staleCopyOf(w, "alpha");
  w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Обрывок.</p>" });
  w.forget();
  const report = await start(w);
  assert.deepEqual([report.status, outcome(report), report.published], ["updated", { ...CLEAN, restored: ["alpha"] }, true]);
  await assertMatchesFiles(w, SITE);
});

test("only a draft next to the record of a listed page is taken for an unnamed copy", async () => {
  const COPY_PAGE = { "docs/alpha-copy.md": page({ title: "Копия альфы", order: 7, body: "Своя страница." }) };
  // A page of that name is a page: it is created, updated when someone made it a draft, and deleted when its file goes.
  const w = await synced({ ...SITE, ...COPY_PAGE });
  w.session("hand").api.tree.patch(w.bySlug("alpha-copy").id, { draft: true });
  w.forget();
  assert.deepEqual(outcome(await start(w)), { ...CLEAN, updated: ["docs/alpha-copy.md"] });
  delete w.files["docs/alpha-copy.md"];
  assert.deepEqual(outcome(await start(w)), { ...CLEAN, deleted: ["alpha-copy"] });
  // A draft copy next to a record whose page is not in the list is no leftover of this program: both go the way of a vanished page.
  const gone = await synced({ ...SITE, ...GAMMA });
  delete gone.files["docs/stages/gamma.md"];
  gone.add({ slug: "gamma-copy", title: "Гамма Copy", draft: true, publishedBefore: false });
  gone.forget();
  const report = await start(gone);
  assert.deepEqual([report.deleted.sort(), report.failures, gone.fetched().includes(TREE("main"))], [["gamma", "gamma-copy"], [], true]);

  // A draft copy whose record is not there yet is left alone until the record stands; then it holds the publication and the next run clears it.
  const later = await synced();
  later.files = { ...later.files, ...GAMMA };
  const stray = later.add({ slug: "gamma-copy", title: "Гамма Copy", draft: true, publishedBefore: false });
  later.tree = null;
  const first = await start(later);
  assert.deepEqual([first.created, first.deleted, first.published, later.items.has(stray)], [["docs/stages/gamma.md"], [], false, true]);
  assert.deepEqual(first.failures, [{ page: null, reason: "work records are left in the collection: unnamed copy of gamma; nothing is published" }]);
  const second = await start(later);
  assert.deepEqual([second.status, outcome(second), second.published, later.items.has(stray)], ["updated", { ...CLEAN, cleared: ["gamma-copy"] }, true, false]);
});

test("the start page must have the order 0 and no other page may: the run stops before any Framer call", async () => {
  for (const [what, file, from, to, reason] of [
    ["start page with another order", "docs/README.md", "order: 0", "order: 5", "docs/README.md: the start page must have the order 0 and has 5; nothing was written"],
    ["another page with the order 0", "docs/stages/alpha.md", "order: 2", "order: 0", "docs/stages/alpha.md: the order 0 belongs to the start page docs/README.md alone; nothing was written"],
  ]) {
    const w = await synced();
    w.files = { ...w.files, ...edit(NEW_BETA(), file, from, to) };
    const report = await start(w);
    assert.deepEqual([report.status, report.failures], ["start-page-order", [{ page: null, reason }]], what);
    assertNothingWritten(w, report);
    assert.deepEqual(w.log.filter((entry) => entry.call !== "fetch"), [], what);
  }
});

test("a link to a wiki page whose file name has capital letters leads to the address the record gets", async () => {
  const pages = {
    "docs/README.md": page({ title: "Mono", section: "", order: 0, body: "Смотри [страницу](reference/Upper_Name.v2.md)." }),
    "docs/reference/Upper_Name.v2.md": page({ title: "Имя", section: "Справка", order: 1, body: "Назад на [старт](../README.md)." }),
  };
  const carried = await convert(pages);
  assert.match(carried["docs/README.md"].html, /<a href="\/wiki\/upper_name\.v2">/);
  const w = world({ pages });
  await start(w);
  assert.equal(w.bySlug("upper_name.v2").title, "Имя");
  assert.equal(w.bySlug("readme").body[0].children[1].link.href, "/wiki/upper_name.v2");
});

test("a record whose file is gone from docs/ is removed even when a file of that name lives elsewhere in the repository", async () => {
  const w = await synced({ ...SITE, ...GAMMA });
  delete w.files["docs/stages/gamma.md"];
  w.files["references/gamma.md"] = "# Not a wiki page\n";
  w.files["gamma.md"] = "# Not a wiki page\n";
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, deleted: ["gamma"] });
  assert.equal(w.bySlug("gamma"), null);
});

test("a new record that reads back differently after its naming is removed again", async () => {
  const w = await synced();
  w.files = { ...w.files, ...GAMMA };
  w.fault = (step) => { if (naming(step)) step.attrs[control("Title")] = "Иное имя"; };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, failures: [{ page: "docs/stages/gamma.md", reason: "the new record differs from the page at record/title; it was removed" }] });
  assert.deepEqual([w.records().filter((record) => /gamma/.test(record.slug)), report.published], [[], false]);
});

test("a copy that differs from its record stops the replacement before the record is touched", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_ALPHA() };
  const before = w.bySlug("alpha");
  w.spoilCopy = (item) => { item.values[VAR.Summary.id] = "Другое описание."; };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, failures: [{ page: "docs/stages/alpha.md", reason: "the copy made before the replacement differs from the record at record/summary; the real record is not touched" }] });
  assert.deepEqual([w.bySlug("alpha"), w.work(), w.records().length], [before, [], Object.keys(SITE).length]);
  // The copy that differs never got the work name: it was made and removed, nothing else.
  const calls = w.writes(report.run).map((entry) => entry.call);
  assert.deepEqual(calls.slice(calls.indexOf("duplicate")), ["duplicate", "remove"]);
});

test("a copy that was not saved under its work name stops the replacement before the record is touched", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_ALPHA() };
  const before = w.bySlug("alpha");
  w.fault = ({ call, item, attrs }) => { if (call === "patch" && item[S()] === "alpha-copy") attrs[S()] = "alpha-kopie"; };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, failures: [{ page: "docs/stages/alpha.md", reason: "the copy made before the replacement did not get its work name; the real record is not touched" }] });
  assert.deepEqual([w.bySlug("alpha"), w.bySlug("alpha-kopie"), w.records().length], [before, null, Object.keys(SITE).length]);
});

test("a copy that differs and cannot be removed stays without the work name and is only ever removed", async () => {
  const w = await synced();
  w.files = { ...w.files, ...NEW_ALPHA() };
  const before = sameContent(w.bySlug("alpha"));
  w.spoilCopy = (item) => { item.body = parseHtml("<p>Порченая копия.</p>"); };
  w.fault = ({ call, item }) => { if (call === "remove" && item[S()] === "alpha-copy") throw new Error("refused"); };
  const first = await start(w);
  assert.deepEqual([first.updated, first.restored, first.published, w.work(), w.bySlug("alpha-copy").draft], [[], [], false, [], true]);
  assert.deepEqual(sameContent(w.bySlug("alpha")), before);
  assert.equal(first.failures.at(-1).reason, "work records are left in the collection: unnamed copy of alpha; nothing is published");
  // The next run, whose page cannot be read, clears the copy and leaves the record as it was.
  w.fault = null; w.spoilCopy = null;
  w.list = listOf(Object.fromEntries(Object.keys(SITE).map((file) => [file, 1])));
  delete w.files["docs/stages/alpha.md"];
  const second = await start(w);
  assert.deepEqual([second.cleared, second.restored, second.published, w.bySlug("alpha-copy")], [["alpha-copy"], [], true, null]);
  assert.deepEqual(sameContent(w.bySlug("alpha")), before);
  assert.deepEqual(sameContent(w.live.get("alpha")), before);
});

test("a page named like a work record of the program is a failure of that page and gets no record", async () => {
  const name = `docs/wiki-sync-copy-alpha-${Date.now() - 11 * MINUTE}.md`;
  const w = await synced();
  w.files = { ...w.files, [name]: page({ title: "Странная", order: 8, body: "Текст." }) };
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, failures: [{ page: name, reason: "the file name is the address of a work record of this program" }] });
  assertNothingWritten(w, report);
  await assertMatchesFiles(w, SITE);
});

test("a section put on the start record by hand is cleared by the replacement", async () => {
  const w = await synced();
  w.session("hand").api.tree.patch(w.bySlug("readme").id, { [control("Section")]: SECTION_ID["Этапы"] });
  w.forget();
  const report = await start(w);
  assert.deepEqual(outcome(report), { ...CLEAN, updated: ["docs/README.md"] });
  assert.equal(w.bySlug("readme").section, null);
  await assertMatchesFiles(w, SITE);
});

test("a rehearsal whose section, order, summary or tagline reads back differently stops the page", async () => {
  for (const [name, value, at] of [["Summary", "Другое описание.", "summary"], ["Tagline", "Другая подпись.", "tagline"], ["Order", 77, "order"], ["Section", SECTION_ID["Справка"], "section"]]) {
    const w = await synced();
    w.files = { ...w.files, ...NEW_ALPHA() };
    const before = w.bySlug("alpha");
    w.fault = ({ call, attrs }) => { if (call === "insert" && attrs.draft === true) attrs[control(name)] = value; };
    const report = await start(w);
    assert.deepEqual(outcome(report), { ...CLEAN, failures: [{ page: "docs/stages/alpha.md", reason: `the rehearsal on a draft record differs from the page at record/${at}; the real record is not touched` }] }, name);
    assert.deepEqual([w.bySlug("alpha"), w.work()], [before, []], name);
  }
});

test("the function reads no outside name beyond the language, the Framer API, the network and crypto", async () => {
  const pages = { ...wikiTexts() };
  for (const name of Object.keys(ALLOWED_MARKUP)) pages[`docs/allowed/a-${name}.md`] = page({ body: sample("allowed", name).replace(/\]\((?!https:)/g, "](../") });
  for (const name of Object.keys(FORBIDDEN_MARKUP)) pages[`docs/forbidden/f-${name}.md`] = page({ body: sample("forbidden", name) });
  // The transfer alone needs crypto for the fingerprint and asks whether the Framer API is there.
  const alone = build();
  const result = await alone.fn({ mode: "convert", pages });
  assert.equal(result.pages.filter((entry) => entry.ok).length, 20 + Object.keys(ALLOWED_MARKUP).length);
  assert.equal(result.pages.filter((entry) => !entry.ok).length, Object.keys(FORBIDDEN_MARKUP).length);
  assert.deepEqual([...alone.seen].filter((name) => !LANGUAGE_NAMES.includes(name)).sort(), ["api", "crypto"]);

  // A whole run: every page created, one edited, one replaced with a forced return from the
  // copy, one removed, and nothing but the Framer API, the network and crypto was read.
  const w = world({ pages });
  const session = w.session("names");
  const whole = build({ api: session.api, fetch: session.fetch });
  const first = await whole.fn();
  assert.equal(first.created.length, 20 + Object.keys(ALLOWED_MARKUP).length);
  assert.equal(first.failures.length, Object.keys(FORBIDDEN_MARKUP).length);
  delete w.files["docs/glossary.md"];
  w.files["docs/workflow.md"] = `${w.files["docs/workflow.md"]}\nЕщё один абзац.\n`;
  w.spoil = ({ call, html }) => (call === "patch" ? html.replace("Ещё один абзац.", "Ещё один.") : html);
  const second = await whole.fn();
  assert.deepEqual([second.restored, second.failures.length > Object.keys(FORBIDDEN_MARKUP).length], [["workflow"], true]);
  assert.deepEqual([...whole.seen].filter((name) => !LANGUAGE_NAMES.includes(name)).sort(), OUTSIDE_NAMES);
  // Every language name on the list is one the function really reads.
  assert.deepEqual(LANGUAGE_NAMES.filter((name) => !whole.seen.has(name) && !alone.seen.has(name)), []);
});

// ---- Third reading ----

test("the text of the program holds no escape that a layer on the way into Framer could decode", () => {
  assert.doesNotMatch(program, /\\u[0-9a-fA-F{]/);
  assert.doesNotMatch(program, /\\x/);
  assert.doesNotMatch(program, /[^\x00-\x7f]/);
  // Only the escapes that went through the real path unchanged are in the text: no \/ \b \f among them.
  const passed = ["\\\"", "\\\\", "\\n", "\\r", "\\t", "\\d", "\\s", "\\S", "\\p", "\\1", "\\.", "\\(", "\\)", "\\[", "\\]", "\\|", "\\^"];
  assert.deepEqual([...new Set(program.match(/\\[\s\S]/g))].filter((escape) => !passed.includes(escape)), []);
});

test("only the copy Framer names itself is an unnamed copy; a cleared one is told and makes the run a change", async () => {
  // The first and the second copy of the record, named the way Framer names them.
  const w = await synced();
  const api = w.session("broken").api;
  const one = api.tree.duplicate(w.bySlug("alpha").id, "copy").id;
  const two = api.tree.duplicate(w.bySlug("alpha").id, "copy").id;
  assert.deepEqual([w.record(one).slug, w.record(one).title, w.record(two).slug, w.record(two).title], ["alpha-copy", "Альфа Copy", "alpha-copy-2", "Альфа Copy 2"]);
  w.forget();
  w.tree = null;
  const report = await start(w);
  assert.deepEqual([report.status, outcome(report), report.published, w.publishes], ["updated", { ...CLEAN, cleared: ["alpha-copy", "alpha-copy-2"] }, true, 1]);
  assert.deepEqual([w.items.has(one), w.items.has(two), w.fetched().includes(TREE("main"))], [false, false, false]);
  await assertMatchesFiles(w, SITE);
  const again = await start(w);
  assert.deepEqual([again.status, outcome(again)], ["up-to-date", CLEAN]);

  // A draft at such an address with any other title is an ordinary record: it goes only by the file list of the branch.
  // The last one has the name of a copy and is no draft.
  for (const [slug, title] of [["alpha-copy", "Черновик владельца"], ["alpha-copy", "Альфа Copy 2"], ["alpha-copy-2", "Альфа Copy"], ["alpha-copy-2", "Альфа Copy 3"], ["alpha-copy-3", "Альфа Copy 2"], ["alpha-copy", "Альфа copy"], ["beta-copy", "Альфа Copy"], ["alpha-copy", "Альфа Copy"]]) {
    const hand = await synced();
    const own = hand.add({ slug, title, draft: title !== "Альфа Copy" || slug !== "alpha-copy", html: "<p>Работа человека.</p>", publishedBefore: false });
    hand.forget();
    hand.tree = null;
    const kept = await start(hand);
    assert.deepEqual([kept.cleared, kept.deleted, hand.items.has(own), hand.writes(kept.run)], [[], [], true, []], `${slug} ${title}`);
    assert.match(kept.failures[0].reason, new RegExp(`^record ${slug}: `), `${slug} ${title}`);
    hand.tree = undefined;
    const gone = await start(hand);
    assert.deepEqual([gone.cleared, gone.deleted, hand.items.has(own), gone.failures], [[], [slug], false, []], `${slug} ${title}`);
  }
});

test("a listed page whose record looks like the copy of another record is a page", async () => {
  const COPY_PAGE = { "docs/alpha-copy.md": page({ title: "Альфа Copy", order: 7, body: "Своя страница." }) };
  const w = await synced({ ...SITE, ...COPY_PAGE });
  w.session("hand").api.tree.patch(w.bySlug("alpha-copy").id, { draft: true });
  w.forget();
  const report = await start(w);
  assert.deepEqual([outcome(report), report.published], [{ ...CLEAN, updated: ["docs/alpha-copy.md"] }, true]);
  await assertMatchesFiles(w, { ...SITE, ...COPY_PAGE });
});

test("a work record that appears while the publishing state is read holds the publication", async () => {
  for (const kind of ["copy", "unnamed copy", "none"]) {
    const w = await synced();
    w.otherChanges = 1;
    w.held = true;
    let done = null;
    start(w, { name: "A" }).then((report) => { done = report; });
    // The run goes on until it waits for the publishing state before the publication.
    let statuses = 0;
    for (let i = 0; i < 5000; i++) {
      await tick();
      if (w.queue.length === 0) continue;
      if (w.queue[0].label === "status" && ++statuses === 2) break;
      w.queue.shift().release();
    }
    assert.deepEqual(w.queue.map((step) => step.label), ["status"], kind);
    // Meanwhile another run has copied a record and is in the middle of its replacement.
    if (kind === "copy") staleCopyOf(w, "alpha", Date.now());
    if (kind === "unnamed copy") w.session("broken").api.tree.duplicate(w.bySlug("alpha").id, "copy");
    if (kind !== "none") w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Обрывок чужого запуска.</p>" });
    w.held = false;
    w.queue.splice(0).forEach((step) => step.release());
    for (let i = 0; i < 5000 && !done; i++) await tick();
    if (kind === "none") {
      assert.deepEqual([done.published, done.failures, w.publishes], [true, [], 1]);
      continue;
    }
    assert.deepEqual([done.published, w.publishes, w.writes("A")], [false, 0, []], kind);
    assert.deepEqual(done.failures, [{ page: null, reason: `work records appeared in the collection before the publication: ${kind} of alpha; nothing is published` }], kind);
    assert.doesNotMatch(wordsOf(w.live.get("alpha").body), /Обрывок/, kind);
  }
});

test("a leftover copy that does not stand as the record after its return holds the publication", async () => {
  const before = (await expected(SITE)).get("alpha");
  for (const [what, inject, reason, restored] of [
    ["saved at another address", (attrs) => { attrs[S()] = "alpha-2"; }, "record alpha: the copy left by a broken run did not become the real record again; nothing is published", []],
    ["saved as a draft", (attrs) => { attrs.draft = true; }, "record alpha: the copy left by a broken run did not become the real record again; nothing is published", []],
    ["saved under another title", (attrs) => { attrs[control("Title")] = "Иное имя"; }, "record alpha: the copy left by a broken run did not become the real record again; nothing is published", []],
    ["its read breaks off", null, "record alpha: the copy left by a broken run was put in place and its check broke off: read failed; nothing is published", ["alpha"]],
    ["its read breaks off and it stands elsewhere", (attrs) => { attrs[S()] = "alpha-2"; }, "record alpha: the copy left by a broken run was put in place and its check broke off: read failed; nothing is published", []],
  ]) {
    const w = await synced();
    const copy = staleCopyOf(w, "alpha");
    w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Обрывок.</p>" });
    w.forget();
    w.list = listOf(Object.fromEntries(Object.keys(SITE).map((file) => [file, 1])));
    delete w.files["docs/stages/alpha.md"];
    let named = false;
    w.fault = ({ call, id, attrs }) => { if (call === "patch" && id === copy) { named = true; if (inject) inject(attrs); } };
    if (/read breaks off/.test(what)) w.readFault = ({ id }) => { if (named && id === copy) throw new Error("read failed"); };
    const report = await start(w);
    assert.deepEqual([report.restored, report.published, w.publishes], [restored, false, 0], what);
    assert.deepEqual(report.failures.map((failure) => failure.reason).filter((text) => /^record /.test(text)), [reason], what);
    assert.equal(report.failures.some((failure) => /was not cleared/.test(failure.reason)), false, what);
    assert.equal(report.failures.some((failure) => /its record was returned from the copy a broken run left$/.test(failure.reason)), restored.length > 0, what);
    assert.deepEqual(sameContent(w.live.get("alpha")), before, what);
  }
});

test("of two leftover copies of one record the older one, the text before both broken runs, ends as the record", async () => {
  const w = await synced();
  const before = sameContent(w.bySlug("alpha"));
  staleCopyOf(w, "alpha", Date.now() - 30 * MINUTE);
  w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Обрывок первого запуска.</p>" });
  staleCopyOf(w, "alpha", Date.now() - 15 * MINUTE);
  w.session("broken").api.tree.patch(w.bySlug("alpha").id, { [control("Body")]: "<p>Обрывок второго запуска.</p>" });
  w.forget();
  w.list = listOf(Object.fromEntries(Object.keys(SITE).map((file) => [file, 1])));
  delete w.files["docs/stages/alpha.md"];
  const report = await start(w);
  assert.deepEqual([report.restored, report.published, w.work()], [["alpha"], true, []]);
  assert.deepEqual(report.failures, [{ page: "docs/stages/alpha.md", reason: "the page text was not read from GitHub; its record was returned from the copy a broken run left" }]);
  assert.deepEqual([sameContent(w.bySlug("alpha")), sameContent(w.live.get("alpha"))], [before, before]);
});

test("a return from the copy looks at who holds the address, keeps the draft state and names only what stands there", async () => {
  // The spoiled record is already gone when the return starts: the copy takes the free address.
  const gone = await synced();
  gone.files = { ...gone.files, ...NEW_ALPHA() };
  const before = sameContent(gone.bySlug("alpha"));
  gone.fault = ({ call, item, id, attrs }) => { if (call === "patch" && item[S()] === "alpha" && control("Body") in attrs) { gone.session("hand").api.tree.remove(id); throw new Error("boom"); } };
  const first = await start(gone);
  assert.deepEqual([first.restored, first.published, gone.work()], [["alpha"], true, []]);
  assert.deepEqual(first.failures, [{ page: "docs/stages/alpha.md", reason: "the write broke off: boom; the record was returned from its copy" }]);
  assert.deepEqual(sameContent(gone.bySlug("alpha")), before);

  // A record that was a draft before the replacement is a draft again after the return.
  const draft = await synced();
  draft.session("hand").api.tree.patch(draft.bySlug("alpha").id, { draft: true });
  draft.forget();
  draft.files = { ...draft.files, ...NEW_ALPHA() };
  draft.spoil = ({ call, item, html }) => (call === "patch" && item[S()] === "alpha" ? html.replace("Новый абзац альфы", "Новый абзац альф") : html);
  const second = await start(draft);
  assert.deepEqual([second.restored, draft.bySlug("alpha").draft, draft.work()], [["alpha"], true, []]);
  assert.match(second.failures[0].reason, /; the record was returned from its copy$/);

  // A copy that was saved at another address and could not be read is not called returned.
  const lost = await synced();
  lost.files = { ...lost.files, ...NEW_ALPHA() };
  lost.spoil = draft.spoil;
  let copy = null;
  lost.fault = ({ call, item, id, attrs }) => { if (call === "patch" && /^wiki-sync-copy-alpha/.test(item[S()]) && attrs.draft !== undefined) { copy = id; attrs[S()] = "alpha-2"; } };
  lost.readFault = ({ id }) => { if (id === copy) throw new Error("read failed"); };
  const third = await start(lost);
  assert.deepEqual([third.restored, third.published, lost.publishes, lost.bySlug("alpha")], [[], false, 0, null]);
  assert.match(third.failures[0].reason, /; the record was returned from its copy and its check broke off: read failed; the page has no record now; nothing is published$/);
});

test("a copy that stays under the name of a listed page holds the publication of the run", async () => {
  const COPY_PAGE = page({ title: "Копия альфы", order: 7, body: "Своя страница." });
  const w = await synced();
  // Both alpha.md and alpha-copy.md are pages; the second has no record yet, its text is refused.
  w.files = { ...w.files, ...NEW_ALPHA(), "docs/alpha-copy.md": `${COPY_PAGE}\n![x](y.png)\n` };
  w.fault = ({ call, item }) => { if ((call === "patch" || call === "remove") && item && item[S()] === "alpha-copy") throw new Error("refused"); };
  const report = await start(w);
  assert.deepEqual([report.published, w.publishes, w.bySlug("alpha-copy").draft, w.work()], [false, 0, true, []]);
  assert.deepEqual(report.failures.filter((failure) => failure.page === "docs/stages/alpha.md").map((failure) => failure.reason), ["the write broke off: refused", "the copy this run made was not removed: refused; nothing is published"]);
});

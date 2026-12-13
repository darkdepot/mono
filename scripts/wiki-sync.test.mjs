import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LOCK_FILE, markupErrors, parsePage } from "./docs-check.mjs";

// The wiki sync program is one file an agent carries from this repository into
// Framer, which runs the file text as a function body. The tests take the
// function out of that text without changing a character and call it in its
// test-only mode: page texts in, the transfer of every page out.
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
const NOT_CONNECTED = "сверка ещё не подключена";

// What the function may read from outside itself: the language's own names
// and, by the package record, the Framer API, the network and crypto.
const LANGUAGE_NAMES = ["Array", "Error", "Map", "Number", "Object", "Set", "String", "Uint8Array", "undefined"];
const OUTSIDE_NAMES = ["api", "crypto", "fetch"];

// The function built from its own text inside a scope that records every
// outside name it reads. A name that is not the language's own resolves here,
// so nothing of Node (process, Buffer, require) can reach the function.
function build(given = {}) {
  const seen = new Set();
  const scope = new Proxy({ crypto: globalThis.crypto, ...given }, {
    has(_, name) {
      if (typeof name !== "string") return false;
      seen.add(name);
      return !LANGUAGE_NAMES.includes(name);
    },
    get: (target, name) => (typeof name === "string" ? target[name] : undefined),
  });
  const fn = new Function("scope", `with (scope) { return (${functionText}) }`)(scope);
  return { fn, seen };
}

const wikiSync = build().fn;
async function convert(pages) {
  const result = await wikiSync({ mode: "convert", pages });
  assert.equal(result.mode, "convert");
  assert.deepEqual(result.pages.map((entry) => entry.page), Object.keys(pages));
  return Object.fromEntries(result.pages.map((entry) => [entry.page, entry]));
}

const page = ({ title = "Страница", section = "Начало", order = 6, summary = "Одно предложение.", body = "" }) => [
  "---",
  `title: ${title}`,
  ...(section ? [`section: ${section}`] : []),
  `order: ${order}`,
  `summary: ${summary}`,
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
  assert.doesNotMatch(program, /\b(?:import|require|globalThis|process|Buffer|eval|Function|window|self|document|localStorage|console|setTimeout|module|exports|__dirname)\b/);
  assert.doesNotMatch(program, /\bnode:/);
  // Framer is reached through `api` only, and this part does not reach it at all.
  assert.deepEqual(functionText.match(/\bapi\s*[.[(]/g), null);
  assert.deepEqual(functionText.match(/\bfetch\b/g), null);
  assert.deepEqual([...new Set(functionText.match(/\btypeof api\b/g))], ["typeof api"]);
});

test("called without an argument the program says the comparison is not connected and touches nothing", async () => {
  const calls = [];
  const api = new Proxy({}, { get: (_, group) => new Proxy({}, { get: (__, name) => () => { calls.push(`${String(group)}.${String(name)}`); throw new Error("unexpected Framer call"); } }) });
  const fetchStub = async (url) => { calls.push(String(url)); throw new Error("unexpected request"); };
  // The file text as Framer runs it: a function body that returns the report.
  const report = await new AsyncFunction("api", "fetch", program)(api, fetchStub);
  assert.deepEqual(calls, []);
  assert.deepEqual(report, {
    program: "wiki-sync",
    hash: recordedFile.trim(),
    length: functionText.length,
    branch: "main",
    status: "reconcile-not-connected",
    created: [],
    updated: [],
    deleted: [],
    failures: [{ page: null, reason: NOT_CONNECTED }],
    published: false,
    liveCheck: null,
    liveUrl: null,
    writes: 0,
  });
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
  for (const argument of [null, {}, { mode: "write", pages: {} }, { mode: "convert" }, { mode: "convert", pages: "docs" }]) {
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
    }, file);
    assert.doesNotMatch(JSON.stringify(result), /count:|<!--/, file);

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
  assert.equal(references.counts.tables, 8);
  assert.match(references.fields.summary, /^В папке references\/ лежат \d+ файла с правилами/);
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

for (const [name, html] of Object.entries(ALLOWED_MARKUP)) {
  test(`allowed markup is carried: ${name}`, async () => {
    const body = sample("allowed", name);
    assert.deepEqual(markupErrors("docs/sample.md", body), []);
    assert.equal((await ok(body)).html, html);
  });
}

for (const [name, [line, message]] of Object.entries(FORBIDDEN_MARKUP)) {
  test(`forbidden markup is an error that names the page: ${name}`, async () => {
    const body = sample("forbidden", name);
    assert.notDeepEqual(markupErrors("docs/sample.md", body), []);
    const error = await refused(body);
    assert.ok(error.startsWith(`docs/sample.md:${line + BODY_OFFSET}: `), error);
    assert.match(error, message);
  });
}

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

for (const [name, body] of Object.entries(REFUSED_BY_BOTH)) {
  test(`what the page check refuses the program refuses too: ${name}`, async () => {
    const [line, checkLine = line] = [REFUSED_LINE[name]].flat();
    const checked = markupErrors("docs/sample.md", body, BODY_OFFSET + 1);
    assert.ok(checked.some((error) => error.startsWith(`docs/sample.md:${checkLine + BODY_OFFSET}: `)), `the page check said: ${JSON.stringify(checked)}`);
    const error = await refused(body);
    assert.ok(error.startsWith(`docs/sample.md:${line + BODY_OFFSET}: `), error);
  });
}

test("the program never carries a page the page check refuses, over forty thousand random bodies", async () => {
  // Pieces of allowed and forbidden markup glued at random, the same bodies on
  // every run. A body the program carries must be clean for the page check.
  const pieces = ["Текст", "слово", "a", "б", "1", " ", " ", " ", "\n", "\n", "\n\n", "*", "**", "**ж**", "_", "__", "`", "`", "``", "`к`", "`a b`", "```", "```sh", "~~~", "~~", "#", "## ", "### ", "#### ", "- ", "* ", "+ ", "1. ", "2. ", "1) ", "> ", "|", "| ", " | ", " |", "| --- | --- |", "| а | б |\n| --- | --- |\n| в | г |", "---", "===", "***", "[", "]", "(", ")", "[^", "^", "][", "[x](workflow.md)", "[x](#a)", "[x](../README.md#a)", "[x](workflow.md#a)", "[x](https://e.com)", "[x](http://e.com)", "](https://x.io/a~~b)", "](https://x.io/a][b])", "](../README.md#", "](workflow.md)", "[т](", "![x](y.png)", "<br>", "<b>", "</b>", "<", ">", "<", ">", "<!-- count:skills -->2<!-- /count -->", "<!--", "-->", "&", "&amp;", "\\", "\\|", "\\*", "  ", "    ", "\t", "[x]: y", "[^1]", "[x][y]", "[ ] ", "a_b", "2 * 3", ":--", "--- | ---", "<https://e.com>", "https://e.com", "workflow.md", "/", "../", "#a", ".", "=", "+", "!", ":", "'", "\""];
  let seed = 20261213;
  const next = (below) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * below); };
  let carried = 0;
  let refusedByBoth = 0;
  for (let batch = 0; batch < 80; batch += 1) {
    const bodies = Array.from({ length: 500 }, () => Array.from({ length: 1 + next(9) }, () => pieces[next(pieces.length)]).join(""));
    const pages = { "docs/README.md": page({ section: "", order: 0 }), "docs/workflow.md": page({ order: 5 }) };
    bodies.forEach((body, index) => { pages[`docs/s${index}.md`] = page({ body }); });
    const results = await convert(pages);
    bodies.forEach((body, index) => {
      const errors = markupErrors("docs/sample.md", body);
      if (results[`docs/s${index}.md`].ok) {
        carried += 1;
        assert.deepEqual(errors, [], `the program carried what the page check refuses: ${JSON.stringify(body)}`);
      } else if (errors.length) refusedByBoth += 1;
    });
  }
  assert.ok(carried > 1000 && refusedByBoth > 20000, JSON.stringify({ carried, refusedByBoth }));
});

test("the program never carries a page the page check refuses, over cuts and joins of every sample", async () => {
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
  let carried = 0;
  for (const body of bodies) {
    const result = await one(body);
    if (!result.ok) continue;
    carried += 1;
    assert.deepEqual(markupErrors("docs/sample.md", body), [], `the program carried what the page check refuses: ${JSON.stringify(body)}`);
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
  assert.deepEqual(result.fields, { title: "Скиллы: 2", slug: "sample", section: "Начало", order: 6, summary: "В паке 2 скилла и 11 этапов." });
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
  assert.deepEqual((await run(head)).fields, { title: "Страница", slug: "sample", section: "Начало", order: 6, summary: "Одно предложение." });
  // The start page has no section and keeps its file name as the record address.
  assert.deepEqual((await run(head.filter((line) => !line.startsWith("section")), "docs/README.md")).fields, { title: "Страница", slug: "README", section: "", order: 6, summary: "Одно предложение." });
  const without = (key) => head.filter((line) => !line.startsWith(key));
  const cases = [
    [without("title"), /docs\/sample\.md:1: frontmatter needs title/],
    [without("section"), /frontmatter needs section/],
    [without("order"), /frontmatter needs order/],
    [without("summary"), /frontmatter needs summary/],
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
    assert.match(results[file].error, new RegExp(`^${file.replace(/[./]/g, "\\$&")}: file name is shared by docs/good\\.md, docs/stages/good\\.md, docs/Good\\.md`));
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

test("the function reads no outside name beyond the language, the Framer API, the network and crypto", async () => {
  const { fn, seen } = build();
  const report = await fn();
  assert.equal(report.status, "reconcile-not-connected");
  const pages = { ...wikiTexts() };
  for (const name of Object.keys(ALLOWED_MARKUP)) pages[`docs/allowed/a-${name}.md`] = page({ body: sample("allowed", name).replace(/\]\((?!https:)/g, "](../") });
  for (const name of Object.keys(FORBIDDEN_MARKUP)) pages[`docs/forbidden/f-${name}.md`] = page({ body: sample("forbidden", name) });
  const result = await fn({ mode: "convert", pages });
  assert.equal(result.pages.filter((entry) => entry.ok).length, 20 + Object.keys(ALLOWED_MARKUP).length);
  assert.equal(result.pages.filter((entry) => !entry.ok).length, Object.keys(FORBIDDEN_MARKUP).length);
  assert.deepEqual([...seen].filter((name) => !LANGUAGE_NAMES.includes(name) && !OUTSIDE_NAMES.includes(name)), []);
  // This part needs crypto for its own fingerprint and asks whether the Framer API is there.
  assert.deepEqual([...seen].filter((name) => OUTSIDE_NAMES.includes(name)).sort(), ["api", "crypto"]);
});

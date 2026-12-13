import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkDocs, headingSlug, markupErrors, parsePage, stamp, writeCounts } from "./docs-check.mjs";

const MARKUP_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "wiki-markup");

function write(root, file, text) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

const page = ({ title = "Страница", section = "Начало", order, sources, body = "" }) => [
  "---",
  `title: ${title}`,
  ...(section ? [`section: ${section}`] : []),
  `order: ${order}`,
  "summary: Одно предложение.",
  "sources:",
  ...sources.map((source) => `  - ${source}`),
  "---",
  "",
  body,
  "",
].join("\n");

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, "VERSION", "1.2.3\n");
  write(root, "README.md", "readme\n");
  write(root, "skills/idea/SKILL.md", "idea\n");
  write(root, "skills/research/SKILL.md", "research\n");
  write(root, "references/lifecycle.md", "lifecycle\n");
  write(root, "references/contracts/prd.md", "prd\n");
  write(root, "templates/prd.md", "prd\n");
  write(root, "templates/hook.sh", "hook\n");
  write(root, "docs/README.md", page({ section: "", order: 0, sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  write(root, "docs/reference/skills.md", page({ section: "Справка", order: 1, sources: ["README.md"], body: "[`idea`](../../skills/idea/SKILL.md) [`research`](../../skills/research/SKILL.md)" }));
  write(root, "docs/reference/references.md", page({ section: "Справка", order: 2, sources: ["README.md"], body: "[`lifecycle.md`](../../references/lifecycle.md) [`contracts/prd.md`](../../references/contracts/prd.md)" }));
  write(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, sources: ["README.md"], body: "[`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  stamp(root);
  return root;
}

test("frontmatter keeps values, lists and ignores trailing comments", () => {
  const { meta, body } = parsePage("---\ntitle: Ресёрч\norder: 4   # sidebar\nsources:\n  - a.md\n  - b/c.md\n---\n\nТекст\n");
  assert.deepEqual(meta, { title: "Ресёрч", order: "4", sources: ["a.md", "b/c.md"] });
  assert.equal(body.trim(), "Текст");
});

test("a consistent wiki passes with nothing to re-read", (t) => {
  const result = checkDocs(scratch(t));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.stale, []);
});

test("a new skill fails on the count and on the missing row, and --write fixes only the count", (t) => {
  const root = scratch(t);
  write(root, "skills/deploy/SKILL.md", "deploy\n");
  const before = checkDocs(root).errors;
  assert.ok(before.some((error) => error.includes("count skills says 2, the repository has 3")));
  assert.ok(before.some((error) => error.includes("skills/deploy/SKILL.md has no row")));
  assert.deepEqual(writeCounts(root), ["docs/README.md"]);
  const after = checkDocs(root).errors;
  assert.equal(after.length, 1);
  assert.match(after[0], /skills\/deploy\/SKILL\.md has no row/);
});

test("a nested reference and a non-markdown template each need a row", (t) => {
  const root = scratch(t);
  write(root, "references/rationale/review.md", "why\n");
  write(root, "templates/extra.mjs", "x\n");
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("references/rationale/review.md has no row")));
  assert.ok(errors.some((error) => error.includes("templates/extra.mjs has no row")));
});

test("a missing source, a dead link and a duplicate row fail", (t) => {
  const root = scratch(t);
  write(root, "docs/what-is-mono.md", page({ order: 4, sources: ["references/gone.md"], body: "[нет](missing.md) [есть](README.md) [сайт](https://example.com)" }));
  write(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, sources: ["README.md"], body: "[`prd.md`](../../templates/prd.md) [`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("source references/gone.md does not exist")));
  assert.ok(errors.some((error) => error.includes("link missing.md points to a missing file")));
  assert.ok(errors.some((error) => error.includes("templates/prd.md is listed 2 times")));
  assert.ok(!errors.some((error) => error.includes("example.com")));
});

test("a changed source is reported for re-reading without failing, and a stamp clears it", (t) => {
  const root = scratch(t);
  write(root, "README.md", "readme, rewritten\n");
  const changed = checkDocs(root);
  assert.deepEqual(changed.errors, []);
  assert.equal(changed.stale.length, 4);
  assert.deepEqual(changed.stale[0], { page: "docs/README.md", version: "1.2.3", changed: ["README.md"] });
  stamp(root, ["docs/README.md"]);
  assert.deepEqual(checkDocs(root).stale.map((entry) => entry.page), ["docs/reference/references.md", "docs/reference/skills.md", "docs/reference/templates.md"]);
});

test("a page with unrecorded sources fails until it is stamped", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["references/lifecycle.md"] }));
  assert.ok(checkDocs(root).errors.some((error) => error.includes("docs/workflow.md: sources are not recorded")));
  stamp(root, ["docs/workflow.md"]);
  assert.deepEqual(checkDocs(root).errors, []);
});

test("duplicate order and an unknown section fail", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ section: "Прочее", order: 1, sources: ["README.md"] }));
  stamp(root);
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("section must be one of")));
  assert.ok(errors.some((error) => error.includes("order 1 is already used")));
});

test("a section source ignores edits elsewhere in the file and fails when the heading is gone", (t) => {
  const root = scratch(t);
  assert.equal(headingSlug("QA перед вливанием"), "qa-перед-вливанием");
  assert.equal(headingSlug("Roles and Decisions"), "roles-and-decisions");
  const book = (roles, other) => `# Книга\n\n## Roles and Decisions\n\n${roles}\n\n### Detail\n\nвнутри\n\n## Other\n\n${other}\n`;
  write(root, "HANDBOOK.md", book("кто решает", "прочее"));
  write(root, "docs/workflow.md", page({ order: 5, sources: ["HANDBOOK.md#roles-and-decisions"] }));
  stamp(root, ["docs/workflow.md"]);
  assert.deepEqual(checkDocs(root).errors, []);
  write(root, "HANDBOOK.md", book("кто решает", "переписано"));
  assert.deepEqual(checkDocs(root).stale, []);
  write(root, "HANDBOOK.md", book("решает владелец", "переписано"));
  assert.deepEqual(checkDocs(root).stale.map((entry) => entry.changed), [["HANDBOOK.md#roles-and-decisions"]]);
  write(root, "HANDBOOK.md", "# Книга\n\n## Other\n");
  assert.ok(checkDocs(root).errors.some((error) => error.includes("source HANDBOOK.md#roles-and-decisions does not exist")));
});

// The markup set, written out here on purpose: the samples in
// scripts/fixtures/wiki-markup/ are shared with the wiki sync program, so a
// sample that is deleted, renamed or added without this list fails the test.
const ALLOWED_MARKUP = [
  "heading-2", "heading-3", "paragraph", "bullet-list", "numbered-list", "table", "table-empty-header", "code-block",
  "bold", "inline-code", "wiki-link", "pack-file-link", "pack-folder-link", "pack-file-anchor-link", "external-link", "count-mark",
];
// Case → the line of the sample that is wrong (counted by hand in the sample
// file) and what the message must say about it.
const FORBIDDEN_MARKUP = {
  "heading-1": [1, /heading of level 1/],
  "heading-4": [3, /heading of level 4/],
  "italic-asterisk": [1, /italic with \*/],
  "italic-underscore": [1, /emphasis with _/],
  "nested-list": [2, /nested list/],
  blockquote: [3, /block quote/],
  image: [3, /image/],
  html: [1, /HTML outside code/],
  "section-link": [3, /#раздел points to a section of this page/],
  "wiki-section-link": [1, /workflow\.md#подготовка points to a section of a wiki page/],
  "table-no-delimiter": [1, /no delimiter row/],
  "table-ragged-row": [3, /row has 3 cell\(s\), the first row has 2/],
  "unclosed-code-block": [3, /never closed/],
};

const sample = (kind, name) => fs.readFileSync(path.join(MARKUP_FIXTURES, kind, `${name}.md`), "utf8");

// The scratch wiki plus what the samples link to, with the sample as the body
// of docs/sample.md. Its frontmatter takes 8 lines and page() adds an empty
// one, so line N of a sample is line N + 9 of the page.
const SAMPLE_OFFSET = 9;
function withSample(t, body) {
  const root = scratch(t);
  write(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n");
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "## Подготовка\n\nТекст." }));
  write(root, "docs/sample.md", page({ order: 6, sources: ["README.md"], body: body.trimEnd() }));
  stamp(root);
  return root;
}

test("the markup sample folder holds exactly the agreed cases", () => {
  const names = (kind) => fs.readdirSync(path.join(MARKUP_FIXTURES, kind)).map((name) => name.replace(/\.md$/, "")).sort();
  assert.deepEqual(names("allowed"), [...ALLOWED_MARKUP].sort());
  assert.deepEqual(names("forbidden"), Object.keys(FORBIDDEN_MARKUP).sort());
});

for (const name of ALLOWED_MARKUP) {
  test(`allowed markup passes: ${name}`, (t) => {
    assert.deepEqual(checkDocs(withSample(t, sample("allowed", name))).errors, []);
  });
}

for (const [name, [line, message]] of Object.entries(FORBIDDEN_MARKUP)) {
  test(`forbidden markup fails with the page and the line: ${name}`, (t) => {
    const { errors } = checkDocs(withSample(t, sample("forbidden", name)));
    assert.equal(errors.length, 1, `expected one problem, got: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].startsWith(`docs/sample.md:${line + SAMPLE_OFFSET}: `), errors[0]);
    assert.match(errors[0], message);
  });
}

test("forbidden constructs inside fenced and inline code are not judged", () => {
  const body = [
    "Строка с `*курсивом*`, `_курсивом_`, `<br>`, `![x](y.png)` и `[x](#раздел)` в коде.",
    "",
    "```md",
    "# Заголовок",
    "#### Глубокий заголовок",
    "> цитата",
    "- пункт",
    "  - вложенный пункт",
    "*курсив* и _курсив_ и <br> и ![x](y.png) и [x](#раздел)",
    "| без | разделителя |",
    "```",
    "",
    "~~~text",
    "``` это не конец блока",
    "# всё ещё код",
    "~~~",
    "",
    "````md",
    "```",
    "# короткий забор не закрывает длинный",
    "````",
  ].join("\n");
  assert.deepEqual(markupErrors("docs/sample.md", body), []);
});

test("ordinary prose is not mistaken for emphasis, HTML or a broken table", () => {
  const body = [
    "* Пункт со звёздочкой, **жирным** и ещё **одним жирным**.",
    "- Имя файла snake_case_name.mjs, 2 * 3 * 4 и a < b > c.",
    "",
    "| Скилл | Что делает |",
    "| :--- | ---: |",
    "| [`mono:check`](../skills/check/SKILL.md) | Пишет `a | b` и \\| в ячейке. |",
  ].join("\n");
  assert.deepEqual(markupErrors("docs/sample.md", body), []);
});

test("the reported line counts from the top of the file, frontmatter included", (t) => {
  const root = scratch(t);
  // Lines: 1 ---, 2 title, 3 order, 4 summary, 5 sources:, 6 the source, 7 ---, 8 text, 9 empty, 10 the quote.
  write(root, "docs/README.md", "---\ntitle: Вики\norder: 0\nsummary: Одно предложение.\nsources:\n  - README.md\n---\nТекст.\n\n> Цитата.\n");
  assert.deepEqual(checkDocs(root).errors.filter((error) => error.includes("block quote")).map((error) => error.split(": ")[0]), ["docs/README.md:10"]);
});

test("one line with several problems names each, and a page link from a subfolder is judged by where it lands", () => {
  const errors = markupErrors("docs/stages/idea.md", [
    "##### Пятый уровень с __подчёркнутым__ словом",
    "[вики](../workflow.md#подготовка) [пак](../../HANDBOOK.md#validation) [почта](mailto:a@example.com) [сайт](http://example.com)",
    "<!-- заметка -->",
  ].join("\n"), 20);
  assert.deepEqual(errors.map((error) => error.replace(/^(docs\/stages\/idea\.md:\d+): .*$/, "$1")).sort(), [
    "docs/stages/idea.md:20", "docs/stages/idea.md:20", "docs/stages/idea.md:21", "docs/stages/idea.md:21", "docs/stages/idea.md:21", "docs/stages/idea.md:22",
  ]);
  assert.ok(errors.some((error) => /heading of level 5/.test(error)));
  assert.ok(errors.some((error) => /emphasis with _/.test(error)));
  assert.ok(errors.some((error) => /HTML outside code/.test(error)));
  assert.ok(errors.some((error) => error.includes("../workflow.md#подготовка points to a section of a wiki page")));
  assert.ok(errors.some((error) => error.includes("mailto:a@example.com must be relative or start with https://")));
  assert.ok(errors.some((error) => error.includes("http://example.com must be relative or start with https://")));
  assert.ok(!errors.some((error) => error.includes("HANDBOOK.md")));
});

test("two pages with the same file name fail, whatever their folders", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"] }));
  write(root, "docs/stages/Workflow.md", page({ section: "Этапы", order: 6, sources: ["README.md"] }));
  stamp(root);
  const { errors } = checkDocs(root);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0], /^docs\/workflow\.md: file name "workflow" is already used by docs\/stages\/Workflow\.md/);
});

test("a dead link is reported with its line", (t) => {
  const root = withSample(t, "Текст.\n\n[нет](missing.md)\n");
  assert.deepEqual(checkDocs(root).errors, [`docs/sample.md:${3 + SAMPLE_OFFSET}: link missing.md points to a missing file`]);
});

test("an empty skill folder already needs its count and its row", (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, "skills/deploy"));
  const { errors } = checkDocs(root);
  assert.ok(errors.some((error) => error.startsWith("docs/README.md: count skills says 2, the repository has 3")), JSON.stringify(errors));
  assert.ok(errors.some((error) => error.startsWith("docs/reference/skills.md: skills/deploy/SKILL.md has no row")), JSON.stringify(errors));
});

import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { envWithoutPackRoot, resolveNativeBin } from "./mono-parity.mjs";

const MARKUP_FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "wiki-markup");
const nativeEnv = resolveNativeBin({ label: "docs-check" });

const cli = (root, ...args) =>
  spawnSync(nativeEnv.bin, ["docs-check", "--root", root, ...args], { env: envWithoutPackRoot(), encoding: "utf8" });

const nativeTest = (name, fn) => test(name, (t) => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  return fn(t);
});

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

function parseCheckOutput(res) {
  const errors = res.stderr
    .split("\n")
    .filter((line) => line && !/^Docs: \d+ problem\(s\) in \d+ page\(s\); FAIL$/.test(line));
  const stale = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^Docs: ([^ ]+) may be out of date, changed since ([^:]+): (.+)$/.exec(line);
    if (m) stale.push({ page: m[1], version: m[2] === "last check" ? "" : m[2], changed: m[3].split(", ") });
  }
  return { status: res.status, errors, stale, stdout: res.stdout, stderr: res.stderr };
}

function checkDocs(root) {
  return parseCheckOutput(cli(root));
}

function writeCounts(root) {
  const res = cli(root, "--write");
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const m = /^Docs: counts updated in (.+)$/m.exec(res.stdout);
  return m ? m[1].split(", ") : [];
}

function stamp(root, only = []) {
  const res = cli(root, "--stamp", ...only);
  assert.equal(res.status, 0, res.stderr + res.stdout);
}

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, "VERSION", "1.2.3\n");
  write(root, "README.md", "readme\n");
  write(root, "skills/idea/SKILL.md", "idea\n");
  write(root, "skills/research/SKILL.md", "research\n");
  write(root, "references/lifecycle.md", "lifecycle\n");
  write(root, "references/nested/guide.md", "guide\n");
  write(root, "templates/prd.md", "prd\n");
  write(root, "templates/hook.sh", "hook\n");
  write(root, "docs/README.md", page({ section: "", order: 0, sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  write(root, "docs/reference/skills.md", page({ section: "Справка", order: 1, sources: ["README.md"], body: "[`idea`](../../skills/idea/SKILL.md) [`research`](../../skills/research/SKILL.md)" }));
  write(root, "docs/reference/references.md", page({ section: "Справка", order: 2, sources: ["README.md"], body: "[`lifecycle.md`](../../references/lifecycle.md) [`nested/guide.md`](../../references/nested/guide.md)" }));
  write(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, sources: ["README.md"], body: "[`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  stamp(root);
  return root;
}

// The scratch wiki plus what the samples link to, with the sample as the body
// of docs/sample.md. Its frontmatter takes 8 lines and page() adds an empty
// one, so line N of a sample is line N + 9 of the page.
const SAMPLE_OFFSET = 9;
function withSample(t, body, file = "docs/sample.md") {
  const root = scratch(t);
  write(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n");
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "## Подготовка\n\nТекст." }));
  write(root, file, page({ order: 6, sources: ["README.md"], body: body.trimEnd() }));
  stamp(root);
  return root;
}

nativeTest("frontmatter keeps values, lists and ignores trailing comments", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", "---\ntitle: \"Ресёрч\"\nsection: Начало\norder: 4   # sidebar\nsummary: Одно предложение.\nsources:\n  - README.md\n  - references/lifecycle.md\n---\n\nТекст.\n");
  stamp(root, ["docs/workflow.md"]);
  assert.deepEqual(checkDocs(root).errors, []);
});

nativeTest("a consistent wiki passes with nothing to re-read", (t) => {
  const result = checkDocs(scratch(t));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.stale, []);
});

nativeTest("a new skill fails on the count and on the missing row, and --write fixes only the count", (t) => {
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

nativeTest("a nested reference and a non-markdown template each need a row", (t) => {
  const root = scratch(t);
  write(root, "references/rationale/review.md", "why\n");
  write(root, "templates/extra.mjs", "x\n");
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("references/rationale/review.md has no row")));
  assert.ok(errors.some((error) => error.includes("templates/extra.mjs has no row")));
});

nativeTest("a missing source, a dead link and a duplicate row fail", (t) => {
  const root = scratch(t);
  write(root, "docs/what-is-mono.md", page({ order: 4, sources: ["references/gone.md"], body: "[нет](missing.md) [есть](README.md) [сайт](https://example.com)" }));
  write(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, sources: ["README.md"], body: "[`prd.md`](../../templates/prd.md) [`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("source references/gone.md does not exist")));
  assert.ok(errors.some((error) => error.includes("link missing.md points to a missing file")));
  assert.ok(errors.some((error) => error.includes("templates/prd.md is listed 2 times")));
  assert.ok(!errors.some((error) => /link https:/.test(error)));
});

nativeTest("a changed source is reported for re-reading without failing, and a stamp clears it", (t) => {
  const root = scratch(t);
  write(root, "README.md", "readme, rewritten\n");
  const changed = checkDocs(root);
  assert.deepEqual(changed.errors, []);
  assert.equal(changed.stale.length, 4);
  assert.deepEqual(changed.stale[0], { page: "docs/README.md", version: "1.2.3", changed: ["README.md"] });
  stamp(root, ["docs/README.md"]);
  assert.deepEqual(checkDocs(root).stale.map((entry) => entry.page), ["docs/reference/references.md", "docs/reference/skills.md", "docs/reference/templates.md"]);
});

nativeTest("a page with unrecorded sources fails until it is stamped", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["references/lifecycle.md"] }));
  assert.ok(checkDocs(root).errors.some((error) => error.includes("docs/workflow.md: sources are not recorded")));
  stamp(root, ["docs/workflow.md"]);
  assert.deepEqual(checkDocs(root).errors, []);
});

nativeTest("the start page must have order 0 and no other page may", (t) => {
  const moved = scratch(t);
  write(moved, "docs/README.md", page({ section: "", order: 7, sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  stamp(moved);
  assert.deepEqual(checkDocs(moved).errors, ["docs/README.md: the start page must have order 0, it has 7"]);

  const zeros = scratch(t);
  write(zeros, "docs/README.md", page({ section: "", order: "00", sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  stamp(zeros);
  assert.deepEqual(checkDocs(zeros).errors, ["docs/README.md: the start page must have order 0, it has 00"]);

  const second = scratch(t);
  fs.rmSync(path.join(second, "docs/README.md"));
  write(second, "docs/workflow.md", page({ order: 0, sources: ["README.md"] }));
  write(second, "docs/README.md", page({ section: "", order: 4, sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  stamp(second);
  assert.deepEqual(checkDocs(second).errors.filter((error) => /order/.test(error)).sort(), [
    "docs/README.md: the start page must have order 0, it has 4",
    "docs/workflow.md: order 0 belongs to the start page docs/README.md alone",
  ]);
});

nativeTest("duplicate order and an unknown section fail", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ section: "Прочее", order: 1, sources: ["README.md"] }));
  stamp(root);
  const errors = checkDocs(root).errors;
  assert.ok(errors.some((error) => error.includes("section must be one of")));
  assert.ok(errors.some((error) => error.includes("order 1 is already used")));
});

nativeTest("a section source ignores edits elsewhere in the file and fails when the heading is gone", (t) => {
  const root = scratch(t);
  const book = (roles, qa, other) => `# Книга\n\n## Roles and Decisions\n\n${roles}\n\n### Detail\n\nвнутри\n\n## QA перед вливанием\n\n${qa}\n\n## Other\n\n${other}\n`;
  write(root, "HANDBOOK.md", book("кто решает", "проверка", "прочее"));
  write(root, "docs/workflow.md", page({ order: 5, sources: ["HANDBOOK.md#roles-and-decisions", "HANDBOOK.md#qa-перед-вливанием"] }));
  stamp(root, ["docs/workflow.md"]);
  assert.deepEqual(checkDocs(root).errors, []);
  write(root, "HANDBOOK.md", book("кто решает", "проверка", "переписано"));
  assert.deepEqual(checkDocs(root).stale, []);
  write(root, "HANDBOOK.md", book("решает владелец", "проверка", "переписано"));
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

test("the markup sample folder holds exactly the agreed cases", () => {
  const names = (kind) => fs.readdirSync(path.join(MARKUP_FIXTURES, kind)).map((name) => name.replace(/\.md$/, "")).sort();
  assert.deepEqual(names("allowed"), [...ALLOWED_MARKUP].sort());
  assert.deepEqual(names("forbidden"), Object.keys(FORBIDDEN_MARKUP).sort());
});

nativeTest("all allowed markup samples pass and all forbidden markup samples fail with exact page and line", (t) => {
  const allowedRoot = scratch(t);
  write(allowedRoot, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n");
  write(allowedRoot, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "## Подготовка\n\nТекст." }));
  ALLOWED_MARKUP.forEach((name, i) => {
    write(allowedRoot, `docs/a-${name}.md`, page({ order: 10 + i, sources: ["README.md"], body: sample("allowed", name).trimEnd() }));
  });
  stamp(allowedRoot);
  assert.deepEqual(checkDocs(allowedRoot).errors, []);

  const forbiddenRoot = scratch(t);
  write(forbiddenRoot, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n");
  write(forbiddenRoot, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "## Подготовка\n\nТекст." }));
  const entries = Object.entries(FORBIDDEN_MARKUP);
  entries.forEach(([name], i) => {
    write(forbiddenRoot, `docs/f-${name}.md`, page({ order: 10 + i, sources: ["README.md"], body: sample("forbidden", name).trimEnd() }));
  });
  stamp(forbiddenRoot);
  const allErrors = checkDocs(forbiddenRoot).errors;
  for (const [name, [line, message]] of entries) {
    const file = `docs/f-${name}.md`;
    const pageErrors = allErrors.filter((e) => e.startsWith(`${file}:`));
    assert.equal(pageErrors.length, 1, `${name}: expected one problem, got: ${JSON.stringify(pageErrors)}`);
    assert.ok(pageErrors[0].startsWith(`${file}:${line + SAMPLE_OFFSET}: `), pageErrors[0]);
    assert.match(pageErrors[0], message);
  }
});

nativeTest("forbidden constructs inside fenced and inline code are not judged", (t) => {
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
  assert.deepEqual(checkDocs(withSample(t, body)).errors, []);
});

nativeTest("ordinary prose is not mistaken for emphasis, HTML or a broken table", (t) => {
  const body = [
    "* Пункт со звёздочкой, **жирным** и ещё **одним жирным**.",
    "- Имя файла snake_case_name.mjs, 2 * 3 * 4 и a < b > c.",
    "",
    "| Скилл | Что делает |",
    "| :--- | ---: |",
    "| [`mono:idea`](../skills/idea/SKILL.md) | Пишет `a | b` и \\| в ячейке. |",
  ].join("\n");
  assert.deepEqual(checkDocs(withSample(t, body)).errors, []);
});

nativeTest("the reported line counts from the top of the file, frontmatter included", (t) => {
  const root = scratch(t);
  write(root, "docs/README.md", "---\ntitle: Вики\norder: 0\nsummary: Одно предложение.\nsources:\n  - README.md\n---\nТекст.\n\n> Цитата.\n");
  assert.deepEqual(checkDocs(root).errors.filter((error) => error.includes("block quote")).map((error) => error.split(": ")[0]), ["docs/README.md:10"]);
});

nativeTest("one line with several problems names each, and a page link from a subfolder is judged by where it lands", (t) => {
  const body = [
    "##### Пятый уровень с __подчёркнутым__ словом",
    "[вики](../workflow.md#подготовка) [пак](../../HANDBOOK.md#validation) [почта](mailto:a@example.com) [сайт](http://example.com)",
    "<!-- заметка -->",
  ].join("\n");
  const errors = checkDocs(withSample(t, body, "docs/stages/idea.md")).errors;
  assert.deepEqual(errors.map((error) => error.replace(/^(docs\/stages\/idea\.md:\d+): .*$/, "$1")).sort(), [
    "docs/stages/idea.md:10", "docs/stages/idea.md:10", "docs/stages/idea.md:11", "docs/stages/idea.md:11", "docs/stages/idea.md:11", "docs/stages/idea.md:12",
  ]);
  assert.ok(errors.some((error) => /heading of level 5/.test(error)));
  assert.ok(errors.some((error) => /emphasis with _/.test(error)));
  assert.ok(errors.some((error) => /HTML outside code/.test(error)));
  assert.ok(errors.some((error) => error.includes("../workflow.md#подготовка points to a section of a wiki page")));
  assert.ok(errors.some((error) => error.includes("mailto:a@example.com must be relative or start with https://")));
  assert.ok(errors.some((error) => error.includes("http://example.com must be relative or start with https://")));
  assert.ok(!errors.some((error) => error.includes("HANDBOOK.md")));
});

nativeTest("two pages with the same file name fail, whatever their folders", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"] }));
  write(root, "docs/stages/Workflow.md", page({ section: "Этапы", order: 6, sources: ["README.md"] }));
  stamp(root);
  const { errors } = checkDocs(root);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0], /^docs\/workflow\.md: file name "workflow" is already used by docs\/stages\/Workflow\.md/);
});

nativeTest("a dead link, trailing-slash file link, %2F, and dangling symlink are reported with their line", (t) => {
  const root = withSample(t, "Текст.\n\n[нет](missing.md)\n");
  assert.deepEqual(checkDocs(root).errors, [`docs/sample.md:${3 + SAMPLE_OFFSET}: link missing.md points to a missing file`]);

  fs.symlinkSync(path.join(root, "does-not-exist.md"), path.join(root, "dangling.txt"));
  write(root, "docs/sample.md", page({ order: 6, sources: ["README.md"], body: "[a](workflow.md/)\n[b](workflow.md%2F)\n[c](../dangling.txt)" }));
  const broken = checkDocs(root).errors;
  assert.equal(broken.length, 3, JSON.stringify(broken));
  assert.ok(broken.every((e) => e.includes("points to a missing file")));
});

nativeTest("an empty skill folder already needs its count and its row", (t) => {
  const root = scratch(t);
  fs.mkdirSync(path.join(root, "skills/deploy"));
  const { errors } = checkDocs(root);
  assert.ok(errors.some((error) => error.startsWith("docs/README.md:9: count skills says 2, the repository has 3")), JSON.stringify(errors));
  assert.ok(errors.some((error) => error.startsWith("docs/reference/skills.md: skills/deploy/SKILL.md has no row")), JSON.stringify(errors));
});

const UNSUPPORTED_MARKUP = {
  "setext heading with =": ["Заголовок\n===\n\nТекст.", 2, /setext heading/],
  "setext heading with -": ["Заголовок\n---", 2, /setext heading/],
  "horizontal rule ---": ["Текст.\n\n---\n\nТекст.", 3, /horizontal rule/],
  "horizontal rule ***": ["Текст.\n\n***", 3, /horizontal rule/],
  "horizontal rule ___": ["Текст.\n\n___", 3, /horizontal rule/],
  "horizontal rule * * *": ["Текст.\n\n* * *", 3, /horizontal rule/],
  "reference-style link": ["Смотрите [путь][r].", 1, /reference-style/],
  "reference-style image": ["![схема][r]", 1, /reference-style/],
  "link definition": ["Текст.\n\n[r]: workflow.md", 3, /link definition/],
  footnote: ["Текст[^1].", 1, /footnote/],
  "footnote definition": ["Текст.\n\n[^1]: Сноска.", 3, /footnote/],
  strikethrough: ["Это ~~старое~~ слово.", 1, /strikethrough/],
  "open task item": ["- [ ] Сделать.", 1, /task list item/],
  "done task item": ["- [x] Готово.", 1, /task list item/],
  "numbered task item": ["1. [ ] Сделать.", 1, /task list item/],
  "code block indented with spaces": ["Текст.\n\n    node scripts/verify.mjs", 3, /indented code block/],
  "code block indented with a tab": ["\tnode scripts/verify.mjs", 1, /indented code block/],
  "table without leading pipes": ["Запись | Что в ней\n--- | ---\nБриф | Решения", 2, /must start with \|/],
  "heading inside a list item": ["- # Заголовок", 1, /inside a list item/],
  "quote inside a bulleted item": ["- > Цитата.", 1, /inside a list item/],
  "quote inside a numbered item": ["1. > Цитата.", 1, /inside a list item/],
  "list inside a list item": ["- - Вложенный пункт.", 1, /nested list/],
  "italic with * across two lines": ["Это *важное\nслово* здесь.", 1, /italic with \*/],
  "emphasis with _ across two lines": ["Текст.\n\nЭто _важное\nслово_ здесь.", 3, /emphasis with _/],
  "section link with a title": ["[x](#раздел 'т')", 1, /does not parse/],
  "section link in angle brackets": ["[x](<#раздел>)", 1, /does not parse/],
  "page link with a title": ['[x](workflow.md "т")', 1, /does not parse/],
  "link text split across lines": ["Смотрите [раздел\nвыше](#раздел).", 2, /does not parse/],
  "link address on the next line": ["Смотрите [раздел](\n#раздел).", 1, /does not parse/],
  "nested brackets in link text": ["[a [b] c](workflow.md#a)", 1, /does not parse/],
  "HTML tag split across lines": ['Текст <span\nclass="x">слово.', 1, /HTML outside code/],
  "HTML comment split across lines": ["<!-- заметка\nконец -->", 1, /HTML outside code/],
  "count mark that is never closed": ["Скиллов <!-- count:skills -->2.", 1, /count mark/],
  "count mark without a number": ["Скиллов <!-- count:skills -->два<!-- /count -->.", 1, /count mark/],
  "link with an absolute path": ["[x](/README.md)", 1, /must be relative/],
  "link out of the repository": ["[x](../../other/README.md)", 1, /outside the repository/],
};

nativeTest("every unsupported markup construct fails with the exact page and line", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "## Подготовка\n\nТекст." }));
  const entries = Object.entries(UNSUPPORTED_MARKUP);
  entries.forEach(([, [body]], i) => {
    write(root, `docs/u-${i}.md`, page({ order: 10 + i, sources: ["README.md"], body }));
  });
  stamp(root);
  const allErrors = checkDocs(root).errors;
  entries.forEach(([name, [, line, message]], i) => {
    const file = `docs/u-${i}.md`;
    const errors = allErrors.filter((e) => e.startsWith(`${file}:`));
    const onLine = errors.filter((error) => error.startsWith(`${file}:${line + SAMPLE_OFFSET}: `) && message.test(error));
    assert.equal(onLine.length, 1, `${name}: ${JSON.stringify(errors)}`);
    assert.equal(errors.length, 1, `${name}: expected one problem, got: ${JSON.stringify(errors)}`);
  });
});

nativeTest("a count mark split across lines fails on both of its lines", (t) => {
  const errors = checkDocs(withSample(t, "Скиллов <!-- count:skills -->2\n<!-- /count -->.")).errors;
  assert.deepEqual(errors.map((error) => error.replace(/^(\S+: count mark).*$/, "$1")), ["docs/sample.md:10: count mark", "docs/sample.md:11: count mark"]);
});

nativeTest("plain pages are not mistaken for the unsupported constructs", (t) => {
  const body = [
    "## Раздел",
    "",
    "Абзац из двух строк,",
    "вторая строка абзаца с [ссылкой](workflow.md) и a[0] в тексте.",
    "",
    "- Пункт [x] со скобками в тексте.",
    "  Продолжение пункта.",
    "- 2 * 3",
    "- 4 * 5",
    "",
    "1. Шаг.",
    "2. Шаг с **жирным",
    "   на две строки**.",
    "",
    "| | |",
    "| --- | --- |",
    "| a - b | c ~ d |",
    "",
    "Скиллов <!-- count:skills -->2<!-- /count -->, и `<!-- count:skills -->` в коде.",
  ].join("\n");
  assert.deepEqual(checkDocs(withSample(t, body)).errors, []);
});

nativeTest("--write changes only the number of a well-formed count mark outside code", (t) => {
  const root = scratch(t);
  const body = (number) => [
    "Всего `<!-- count:skills -->` это начало метки.",
    "",
    "Абзац между ними остаётся как был.",
    "",
    "```md",
    "<!-- count:skills -->99<!-- /count -->",
    "```",
    "",
    `Скиллов <!-- count:skills -->${number}<!-- /count -->.`,
  ].join("\n");
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: body(18) }));
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, ["docs/workflow.md:18: count skills says 18, the repository has 2; run bin/mono docs-check --write"]);
  assert.deepEqual(writeCounts(root), ["docs/workflow.md"]);
  assert.equal(fs.readFileSync(path.join(root, "docs/workflow.md"), "utf8"), page({ order: 5, sources: ["README.md"], body: body(2) }));
  assert.deepEqual(checkDocs(root).errors, []);
});

nativeTest("a malformed count mark is an error with its line and --write leaves the page alone", (t) => {
  const root = scratch(t);
  const text = page({ order: 5, sources: ["README.md"], body: "Скиллов <!-- count:skills -->18.\n\nДальше текст, который нельзя потерять.\n\nИ ещё <!-- count:skills --> 18 <!-- /count -->." });
  write(root, "docs/workflow.md", text);
  stamp(root);
  assert.deepEqual(checkDocs(root).errors.map((error) => error.replace(/^(\S+: count mark).*$/, "$1")), ["docs/workflow.md:10: count mark", "docs/workflow.md:14: count mark"]);
  assert.deepEqual(writeCounts(root), []);
  assert.equal(fs.readFileSync(path.join(root, "docs/workflow.md"), "utf8"), text);
});

nativeTest("a count in the frontmatter is checked and rewritten like one in the body", (t) => {
  const root = scratch(t);
  const text = (number) => `---\ntitle: Путь\nsection: Начало\norder: 5\nsummary: У проекта <!-- count:skills -->${number}<!-- /count --> скилла.\nsources:\n  - README.md\n---\n\nТекст.\n`;
  write(root, "docs/workflow.md", text(7));
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, ["docs/workflow.md:5: count skills says 7, the repository has 2; run bin/mono docs-check --write"]);
  writeCounts(root);
  assert.equal(fs.readFileSync(path.join(root, "docs/workflow.md"), "utf8"), text(2));
});

nativeTest("an unknown count name fails with its line", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"], body: "Всего <!-- count:agents -->3<!-- /count -->." }));
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, ['docs/workflow.md:10: unknown count "agents"']);
});

nativeTest("a malformed % in a link is a problem on its line, not a crash", (t) => {
  const root = withSample(t, "Текст.\n\n[x](work%ZZflow.md)\n");
  assert.deepEqual(checkDocs(root).errors, [`docs/sample.md:${3 + SAMPLE_OFFSET}: link work%ZZflow.md has a malformed % escape`]);
});

nativeTest("dotfiles in skills, references and templates are not repository content", (t) => {
  const root = scratch(t);
  write(root, "skills/.DS_Store", "x");
  write(root, "skills/.cache/SKILL.md", "x");
  write(root, "references/.hidden.md", "x");
  write(root, "references/.cache/note.md", "x");
  write(root, "templates/.DS_Store", "x");
  assert.deepEqual(checkDocs(root).errors, []);
});

nativeTest("a page without frontmatter fails", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", "## Раздел\n\nТекст.\n");
  assert.ok(checkDocs(root).errors.includes("docs/workflow.md: no frontmatter"));
});

for (const key of ["title", "order", "summary"]) {
  nativeTest(`a page without ${key} fails`, (t) => {
    const root = scratch(t);
    const text = page({ order: 5, sources: ["README.md"] }).split("\n").filter((line) => !line.startsWith(`${key}:`)).join("\n");
    write(root, "docs/workflow.md", text);
    stamp(root);
    assert.deepEqual(checkDocs(root).errors, [`docs/workflow.md: frontmatter needs ${key}`]);
  });
}

nativeTest("a page with no sources fails", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: [] }));
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, ["docs/workflow.md: frontmatter needs at least one entry in sources"]);
});

nativeTest("an optional tagline passes when non-empty and fails when empty or a list", (t) => {
  const root = scratch(t);
  const withTagline = (line) => `---\ntitle: Workflow\nsection: Начало\norder: 5\nsummary: Одно предложение.\n${line}\nsources:\n  - README.md\n---\n\nТекст.\n`;
  write(root, "docs/workflow.md", withTagline("tagline: От первой формулировки до проверки"));
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, []);
  write(root, "docs/workflow.md", withTagline("tagline:"));
  assert.deepEqual(checkDocs(root).errors, ["docs/workflow.md: frontmatter needs tagline"]);
  write(root, "docs/workflow.md", withTagline("tagline:\n  - строка"));
  assert.deepEqual(checkDocs(root).errors, ["docs/workflow.md: frontmatter needs tagline"]);
});

nativeTest("a lock entry for a deleted page fails until the lock is stamped again", (t) => {
  const root = scratch(t);
  write(root, "docs/workflow.md", page({ order: 5, sources: ["README.md"] }));
  stamp(root);
  fs.rmSync(path.join(root, "docs/workflow.md"));
  assert.deepEqual(checkDocs(root).errors, ["docs/sources.lock.json: docs/workflow.md is recorded but the page is gone; run bin/mono docs-check --stamp"]);
  stamp(root);
  assert.deepEqual(checkDocs(root).errors, []);
});

nativeTest("the command exits 0 on a clean wiki and 1 with the problems on stderr", (t) => {
  const root = scratch(t);
  const clean = cli(root);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^Docs: 4 pages; 0 to re-read; PASS$/m);
  assert.equal(clean.stderr, "");

  write(root, "docs/README.md", page({ section: "", order: 0, sources: ["README.md"], body: "Это *курсив*. [Скиллы](reference/skills.md)" }));
  const broken = cli(root);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /^docs\/README\.md:9: italic with \*/m);
  assert.match(broken.stderr, /^Docs: 1 problem\(s\) in 4 page\(s\); FAIL$/m);
  assert.doesNotMatch(broken.stdout, /PASS/);
});

nativeTest("the command stays green and names the page when only a source changed", (t) => {
  const root = scratch(t);
  write(root, "references/lifecycle.md", "lifecycle\n");
  write(root, "docs/workflow.md", page({ order: 5, sources: ["references/lifecycle.md"] }));
  assert.equal(cli(root, "--stamp").status, 0);
  write(root, "references/lifecycle.md", "lifecycle, rewritten\n");
  const run = cli(root);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^Docs: docs\/workflow\.md may be out of date, changed since 1\.2\.3: references\/lifecycle\.md$/m);
  assert.match(run.stdout, /^Docs: 5 pages; 1 to re-read; PASS$/m);
});

nativeTest("the command rewrites counts with --write, refuses unknown options, and refuses outside a repo", (t) => {
  const root = scratch(t);
  write(root, "skills/deploy/SKILL.md", "deploy\n");
  const written = cli(root, "--write");
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /^Docs: counts updated in docs\/README\.md$/m);
  assert.match(fs.readFileSync(path.join(root, "docs/README.md"), "utf8"), /<!-- count:skills -->3<!-- \/count -->/);
  assert.equal(cli(root, "--frobnicate").status, 2);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-norepo-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  if (process.env.MONO_BIN) {
    const cleanEnv = envWithoutPackRoot();
    for (const args of [[], ["--write"], ["--stamp"]]) {
      const res = spawnSync(nativeEnv.bin, ["docs-check", ...args], { cwd: empty, env: cleanEnv, encoding: "utf8" });
      assert.equal(res.status, 2, `outside repo ${args.join(" ")} should exit 2`);
      assert.ok(res.stderr.length > 0);
      assert.deepEqual(fs.readdirSync(empty), []);
    }
  }
});

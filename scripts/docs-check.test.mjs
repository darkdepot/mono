import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDocs, headingSlug, parsePage, stamp, writeCounts } from "./docs-check.mjs";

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

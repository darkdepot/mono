import './test-fixtures/orphan-guard.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { test } from "node:test";

const script = path.resolve("scripts/release-notes.mjs");

function fixture(t, { version = "1.2.3", claude = version, codex = version, changelog } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-release-notes-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--quiet");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Release fixture");
  fs.writeFileSync(path.join(root, "VERSION"), `${version}\n`);
  fs.writeFileSync(path.join(root, "CHANGELOG.md"), changelog ?? "## [Unreleased]\n\nUnreleased work.\n\n## [1.2.3] - 2026-10-13\n\n### Added\n\n- Release content.\n\n[1.2.3]: https://example.invalid/release\n\n## [1.2.2]\n\nOlder content.\n");
  for (const [dir, value] of [[".claude-plugin", claude], [".codex-plugin", codex]]) {
    if (value === null) continue;
    fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, dir, "plugin.json"), JSON.stringify({ version: value }));
  }
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(path.join(root, "scripts/release-notes.mjs"), "throw new Error('tag code executed');\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "release data");
  git("tag", "v1.2.3");
  const run = (tag = "v1.2.3") => spawnSync(process.execPath,
    [script, "--repo", root, "--tag", tag], { encoding: "utf8" });
  return { root, git, run };
}

test("release notes: section found, links removed, subheadings retained", t => {
  const f = fixture(t), result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "## Коротко\n\n- Release content.\n\n## Полный список\n\n### Added\n\n- Release content.\n");
});

test("release notes: bracketed content headings do not end the version section", t => {
  const f = fixture(t, { changelog: "## [1.2.3]\n\nFirst notes.\n\n## [Context]\n\nMore release notes.\n\n## [1.2.2]\nOld notes.\n" });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "First notes.\n\n## [Context]\n\nMore release notes.\n");
});

for (const [name, changelog, expected] of [
  ["Unreleased heading inside task content", "## [1.2.3]\n\nFirst notes.\n\n## [Unreleased]\n\nTask example.\n\n## [1.2.2]\nOlder.\n", "First notes.\n\n## [Unreleased]\n\nTask example.\n"],
  ["fenced version and reference examples", "## [1.2.3]\n\n```md\n## [1.2.2]\n[1.2.3]: https://example.invalid\n```\n\nMore notes.\n\n## [1.2.2]\nOlder.\n", "```md\n## [1.2.2]\n[1.2.3]: https://example.invalid\n```\n\nMore notes.\n"],
  ["tilde fences and a shorter closing marker", "## [1.2.3]\n\n~~~~md\n~~~\n## [1.2.2]\n~~~~\n\nMore notes.\n\n## [1.2.2]\nOlder.\n", "~~~~md\n~~~\n## [1.2.2]\n~~~~\n\nMore notes.\n"],
  ["fenced header before the real section", "```md\n## [1.2.3]\nExample only.\n```\n\n## [1.2.3]\n\nReal notes.\n\n## [1.2.2]\nOlder.\n", "Real notes.\n"],
  ["used named reference", "## [1.2.3]\n\nSee [guide][guide].\n\n[guide]: https://example.invalid/guide\n\n## [1.2.2]\nOlder.\n", "See [guide][guide].\n\n[guide]: https://example.invalid/guide\n"],
  ["used multiline named reference", "## [1.2.3]\n\nSee [guide][guide].\n\n[guide]:\n  https://example.invalid/guide\n  \"Guide title\"\n\n## [1.2.2]\nOlder.\n", "See [guide][guide].\n\n[guide]:\n  https://example.invalid/guide\n  \"Guide title\"\n"],
  ["multiline version references removed", "## [1.2.3]\n\nRelease notes.\n\n[1.2.3]:\n  https://example.invalid/release\n  \"Release title\"\n", "Release notes.\n"],
  ["escaped reference titles", "## [1.2.3]\n\nRelease notes.\n\n[1.2.3]: https://example.invalid/release \"Release \\\"title\\\"\"\n", "Release notes.\n"],
  ["version title beginning on destination row", "## [1.2.3]\n\nRelease notes.\n\n[1.2.3]: https://example.invalid/release \"Release\n  title\"\n", "Release notes.\n"],
]) {
  test(`release notes: ${name}`, t => {
    const result = fixture(t, { changelog }).run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected);
  });
}

test("release notes: plugin entrypoint version decoupled from bundle VERSION", t => {
  const result = fixture(t, { version: "1.2.3", claude: "1.0.0", codex: "1.0.0" }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "## Коротко\n\n- Release content.\n\n## Полный список\n\n### Added\n\n- Release content.\n");
});

test("release notes: summary strips issue keys, fragment markers removed outside fences", t => {
  const changelog = [
    "## [1.2.3] - 2026-12-27",
    "",
    "<!-- fragment: MONO-101 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->",
    "- Права записи остались только у публикации. Остальные шаги только читают (MONO-101).",
    "",
    "<!-- fragment: MONO-102 sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 -->",
    "- MONO-102: В политике безопасности дана прямая ссылка (MONO-102, MONO-103).",
    "- **MONO-603**: Проверка выпуска объясняет причину отказа. Вторая фраза.",
    "- **T6 (MONO-993):** Запуск продуктов закрыт до решения.",
    "",
    "```md",
    "<!-- fragment: MONO-999 sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
    "```",
    "",
    "## [1.2.2]",
    "Older.",
    "",
  ].join("\n");
  const result = fixture(t, { changelog }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "## Коротко",
    "",
    "- Права записи остались только у публикации.",
    "- В политике безопасности дана прямая ссылка.",
    "- Проверка выпуска объясняет причину отказа.",
    "- Запуск продуктов закрыт до решения.",
    "",
    "## Полный список",
    "",
    "- Права записи остались только у публикации. Остальные шаги только читают (MONO-101).",
    "",
    "- MONO-102: В политике безопасности дана прямая ссылка (MONO-102, MONO-103).",
    "- **MONO-603**: Проверка выпуска объясняет причину отказа. Вторая фраза.",
    "- **T6 (MONO-993):** Запуск продуктов закрыт до решения.",
    "",
    "```md",
    "<!-- fragment: MONO-999 sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
    "```",
    "",
  ].join("\n"));
});

test("release notes: summary preserves dots in code, links, filenames, versions, quotes, and keeps whole item without clear first sentence", t => {
  const changelog = [
    "## [1.2.3] - 2026-12-27",
    "",
    "- Команда `scripts/release-notes.mjs --tag v1.2.3. Next` готовит заметки. Вторая фраза (MONO-201).",
    "- Ссылка [SECURITY.md](https://github.com/darkdepot/mono/blob/main/SECURITY.md) и адрес https://github.com/darkdepot/mono/security/advisories/new открывают форму. Дальше детали (MONO-202).",
    "- Обновлены release.yml и .codex-plugin/plugin.json для v0.99.0 и 1.2.3-rc.1. Детали ниже (MONO-203).",
    "- У проекта строка «Проект идёт в облаке.» или «Проект идёт на Mac.» без лишнего разрыва (MONO-204)",
    "- Пункт без ясной первой фразы, только запятые и версия v0.99.0 (UTF-8) (MONO-205)",
    "",
  ].join("\n");
  const result = fixture(t, { changelog }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n\n## Полный список\n")[0], [
    "## Коротко",
    "",
    "- Команда `scripts/release-notes.mjs --tag v1.2.3. Next` готовит заметки.",
    "- Ссылка [SECURITY.md](https://github.com/darkdepot/mono/blob/main/SECURITY.md) и адрес https://github.com/darkdepot/mono/security/advisories/new открывают форму.",
    "- Обновлены release.yml и .codex-plugin/plugin.json для v0.99.0 и 1.2.3-rc.1.",
    "- У проекта строка «Проект идёт в облаке.» или «Проект идёт на Mac.» без лишнего разрыва",
    "- Пункт без ясной первой фразы, только запятые и версия v0.99.0 (UTF-8)",
  ].join("\n"));
});

for (const [name, options, message] of [
  ["section absent", { changelog: "## [Unreleased]\nPending.\n## [1.2.2]\nOlder.\n" }, "missing changelog section"],
  ["section empty after links removed", { changelog: "## [1.2.3]\n\n[1.2.3]: https://example.invalid\n\n## [1.2.2]\nOlder.\n" }, "empty changelog section"],
  ["section empty after fragment markers removed", { changelog: "## [1.2.3]\n\n<!-- fragment: MONO-1 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->\n\n## [1.2.2]\nOlder.\n" }, "empty changelog section"],
  ["section empty after named links removed", { changelog: "## [1.2.3]\n\n[Unreleased]: https://example.invalid/compare\n[issue]: https://example.invalid/issue\n\n## [1.2.2]\nOlder.\n" }, "empty changelog section"],
  ["section empty after indented links removed", { changelog: "## [1.2.3]\n\n   [issue]: https://example.invalid/issue\n" }, "empty changelog section"],
  ["section empty after links without colon spacing removed", { changelog: "## [1.2.3]\n\n[issue]:https://example.invalid/issue\n" }, "empty changelog section"],
  ["section contains only a multiline named reference", { changelog: "## [1.2.3]\n\n[guide]:\n  https://example.invalid/guide\n  \"Guide title\"\n" }, "empty changelog section"],
  ["section contains only a reference with indented title", { changelog: "## [1.2.3]\n\n[guide]: https://example.invalid/guide\n    \"Guide title\"\n" }, "empty changelog section"],
  ["section contains only a reference with multiline title", { changelog: "## [1.2.3]\n\n[guide]: https://example.invalid/guide\n  \"Guide\n  title\"\n" }, "empty changelog section"],
  ["section contains only a title beginning on destination row", { changelog: "## [1.2.3]\n\n[guide]: https://example.invalid/guide \"Guide\n  title\"\n" }, "empty changelog section"],
  ["tag differs from VERSION", { version: "1.2.4" }, "tag/version mismatch"],
  ["Claude plugin version invalid", { claude: "invalid" }, ".claude-plugin/plugin.json invalid plugin version"],
  ["Codex plugin version invalid", { codex: "invalid" }, ".codex-plugin/plugin.json invalid plugin version"],
  ["Claude manifest absent", { claude: null }, ".claude-plugin/plugin.json"],
  ["Codex manifest absent", { codex: null }, ".codex-plugin/plugin.json"],
  ["Unreleased never selected", { version: "Unreleased" }, "invalid release version"],
]) {
  test(`release notes refusal: ${name}`, t => {
    const result = fixture(t, options).run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(message), result.stderr);
  });
}

test("release notes: exact existing tag data, not working tree or branch, no tag code", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, "VERSION"), "9.9.9\n");
  f.git("add", "."); f.git("commit", "--quiet", "-m", "unreleased data");
  f.git("branch", "v9.9.9");
  assert.equal(f.run().status, 0);
  for (const tag of ["v9.9.9", "--help", "v1.2.3^{commit}"]) {
    const result = f.run(tag);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
});

test("release notes: manual summary list before first fragment goes to Коротко verbatim and not to Полный список", t => {
  const changelog = [
    "## [1.2.3] - 2026-12-27",
    "",
    "- Страница выпуска показывает короткий список простыми словами. Вторая фраза тоже остаётся на месте.",
    "- Обновление Codex правильно называет версию при трёхзначных номерах.",
    "",
    "<!-- fragment: MONO-1372 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->",
    "- В `scripts/release-notes.mjs` добавлен разбор краткого списка до первой метки (MONO-1372).",
    "",
    "<!-- fragment: MONO-1374 sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 -->",
    "- `inspectCodexLocalState.activeVersion` сортирует кэш через `compareSemver` (MONO-1374).",
    "",
    "## [1.2.2] - 2026-12-26",
    "Older.",
    "",
  ].join("\n");
  const result = fixture(t, { changelog }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "## Коротко",
    "",
    "- Страница выпуска показывает короткий список простыми словами. Вторая фраза тоже остаётся на месте.",
    "- Обновление Codex правильно называет версию при трёхзначных номерах.",
    "",
    "## Полный список",
    "",
    "- В `scripts/release-notes.mjs` добавлен разбор краткого списка до первой метки (MONO-1372).",
    "",
    "- `inspectCodexLocalState.activeVersion` сортирует кэш через `compareSemver` (MONO-1374).",
    "",
  ].join("\n"));
});

test("release notes: prose note without bullets before first fragment keeps legacy behavior", t => {
  const changelog = [
    "## [1.2.3] - 2026-12-27",
    "",
    "Важное примечание к выпуску без списка.",
    "",
    "<!-- fragment: MONO-101 sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef -->",
    "- Первое изменение. Подробности (MONO-101).",
    "",
  ].join("\n");
  const result = fixture(t, { changelog }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "## Коротко",
    "",
    "- Первое изменение.",
    "",
    "## Полный список",
    "",
    "Важное примечание к выпуску без списка.",
    "",
    "- Первое изменение. Подробности (MONO-101).",
    "",
  ].join("\n"));
});

test("release notes: fenced fragment marker does not split manual summary", t => {
  const changelog = [
    "## [1.2.3] - 2026-12-27",
    "",
    "- Обычный пункт старой версии без меток. Детали (MONO-101).",
    "",
    "```md",
    "<!-- fragment: MONO-999 sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
    "```",
    "",
    "- Второй пункт (MONO-102).",
    "",
  ].join("\n");
  const result = fixture(t, { changelog }).run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, [
    "## Коротко",
    "",
    "- Обычный пункт старой версии без меток.",
    "- Второй пункт.",
    "",
    "## Полный список",
    "",
    "- Обычный пункт старой версии без меток. Детали (MONO-101).",
    "",
    "```md",
    "<!-- fragment: MONO-999 sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
    "```",
    "",
    "- Второй пункт (MONO-102).",
    "",
  ].join("\n"));
});

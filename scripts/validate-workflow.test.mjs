import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateWorkflow } from "./validate-workflow.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts/validate-workflow.mjs");

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}

function makeMinimalRepo(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "mono-validate-workflow-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, "repo");
  fs.mkdirSync(root);
  write(root, "VERSION", "0.112.0\n");
  write(root, ".claude-plugin/plugin.json", { name: "mono", version: "0.112.0", skills: "./skills/" });
  write(root, ".codex-plugin/plugin.json", { name: "mono", version: "0.112.0", skills: "./skills/" });
  write(root, ".agents/mono.config.json", {
    schemaVersion: 1,
    projectName: "Fixture",
    linearTeam: "Fixture",
    languages: { linear: "Russian", repo: "English" },
  });
  write(root, "AGENTS.md", "# AGENTS\n\nSee [HANDBOOK](HANDBOOK.md).\n");
  write(root, "HANDBOOK.md", "# Handbook\n\nSee [idea](skills/idea/SKILL.md) and [guide](references/guide.md).\n");
  write(root, "README.md", "# Mono\n\nRead [Handbook](HANDBOOK.md) and [site](https://example.invalid).\n");
  write(root, "references/guide.md", [
    "# Guide",
    "",
    "See [template](../templates/item.md).",
    "",
    "```markdown",
    "[ignored](references/does-not-exist.md)",
    "`<корень>/references/also-ignored.md`",
    "```",
    "",
  ].join("\n"));
  write(root, "templates/item.md", "# Item\n\nPlaceholder `<path>` and [self](#item) stay allowed.\n");
  write(root, "skills/idea/SKILL.md", [
    "---",
    "name: idea",
    "description: Minimal fixture skill description for structural checks.",
    "---",
    "",
    "# mono:idea",
    "",
    "Прочитай сразу: `references/local.md`.",
    "Прочитай, когда:",
    "- `<корень>/references/guide.md`: общая справка.",
    "",
  ].join("\n"));
  write(root, "skills/idea/references/local.md", [
    "# Local",
    "",
    "Прочитай, когда:",
    "- `sibling.md`: соседняя справка.",
    "- `<корень>/templates/item.md`: шаблон.",
    "",
  ].join("\n"));
  write(root, "skills/idea/references/sibling.md", "# Sibling\n");
  return root;
}

const runCli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("validate-workflow passes on the live repository and on a minimal clean repo", (t) => {
  const live = validateWorkflow(REPO_ROOT);
  assert.deepEqual(live.failures, []);
  assert.ok(live.skills.length > 0);

  const root = makeMinimalRepo(t);
  const minimal = validateWorkflow(root);
  assert.deepEqual(minimal.failures, []);
  assert.deepEqual(minimal.skills, ["idea"]);

  const cli = runCli("--root", root);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Mono workflow validation passed \(1 skills checked in /);

  const fastCli = runCli("--root", root, "--fast");
  assert.equal(fastCli.status, 0, fastCli.stderr);
  assert.match(fastCli.stdout, /Mono workflow fast validation passed \(1 skills checked in /);
});

test("validate-workflow fails on broken links between files and escapes outside repo", (t) => {
  const cases = [
    ["broken markdown link in HANDBOOK.md", (root) => write(root, "HANDBOOK.md", "# Handbook\n\nSee [missing](references/missing.md).\n"), /HANDBOOK\.md:3: broken link references\/missing\.md/],
    ["broken markdown link in references/", (root) => write(root, "references/guide.md", "# Guide\n\nSee [missing](../templates/missing.md).\n"), /references\/guide\.md:3: broken link \.\.\/templates\/missing\.md/],
    ["broken markdown link with title", (root) => write(root, "templates/item.md", '# Item\n\nSee [guide](../references/broken.md "Title").\n'), /templates\/item\.md:3: broken link \.\.\/references\/broken\.md/],
    ["broken markdown link inside template markdown fence", (root) => write(root, "templates/item.md", "# Item\n\n```markdown\nSee [guide](../references/broken.md).\n```\n"), /templates\/item\.md:4: broken link \.\.\/references\/broken\.md/],
    ["broken backtick pack path in references/", (root) => write(root, "references/guide.md", "# Guide\n\nUse `templates/missing.md`.\n"), /references\/guide\.md:3: broken pack path templates\/missing\.md/],
    ["broken <корень>/ pack path in skill reference", (root) => write(root, "skills/idea/references/local.md", "See `<корень>/references/deleted.md`.\n"), /skills\/idea\/references\/local\.md:1: broken pack path <корень>\/references\/deleted\.md/],
    ["broken <корень>/ markdown directory link", (root) => write(root, "skills/idea/references/local.md", "See [missing dir](<корень>/absent-dir/).\n"), /skills\/idea\/references\/local\.md:1: broken link <корень>\/absent-dir\//],
    ["broken reading path in skill reference", (root) => write(root, "skills/idea/references/local.md", "Прочитай, когда:\n- `missing-sibling.md`: нет файла.\n"), /skills\/idea\/references\/local\.md: missing reading input missing-sibling\.md/],
    ["broken ./ relative reading path in skill", (root) => write(root, "skills/idea/SKILL.md", "---\nname: idea\ndescription: Valid.\n---\nПрочитай, когда:\n- `./references/dead.md`: нет файла.\n"), /skills\/idea\/SKILL\.md:.*dead\.md/],
    ["broken ../ relative reading path in skill", (root) => write(root, "skills/idea/SKILL.md", "---\nname: idea\ndescription: Valid.\n---\nПрочитай, когда:\n- `../../references/dead.md`: нет файла.\n"), /skills\/idea\/SKILL\.md:.*dead\.md/],
    ["broken link in README.md", (root) => write(root, "README.md", "# Mono\n\n[broken](references/gone.md)\n"), /README\.md:3: broken link references\/gone\.md/],
    ["absolute markdown link", (root) => write(root, "references/guide.md", "# Guide\n\n[abs](/etc/hosts)\n"), /references\/guide\.md:3: link \/etc\/hosts must be relative/],
    ["link escaping repository root", (root) => {
      const outside = path.join(path.dirname(root), "outside.md");
      fs.writeFileSync(outside, "outside\n");
      write(root, "references/guide.md", "# Guide\n\n[escape](../../outside.md)\n");
    }, /references\/guide\.md:3: broken link \.\.\/\.\.\/outside\.md/],
  ];

  for (const [label, mutate, pattern] of cases) {
    const root = makeMinimalRepo(t);
    mutate(root);
    const result = validateWorkflow(root);
    assert.ok(result.failures.some((msg) => pattern.test(msg)), `${label}: expected ${pattern}, got ${JSON.stringify(result.failures)}`);
    const cli = runCli("--root", root);
    assert.equal(cli.status, 1, `${label}: CLI must exit 1`);
  }
});

test("validate-workflow fails on broken plugin manifests and VERSION", (t) => {
  const cases = [
    ["invalid JSON in .claude-plugin/plugin.json", (root) => write(root, ".claude-plugin/plugin.json", "{broken"), /\.claude-plugin\/plugin\.json:/],
    ["wrong name in .codex-plugin/plugin.json", (root) => write(root, ".codex-plugin/plugin.json", { name: "other", version: "0.112.0", skills: "./skills/" }), /\.codex-plugin\/plugin\.json: name must be mono/],
    ["invalid semver in .claude-plugin/plugin.json", (root) => write(root, ".claude-plugin/plugin.json", { name: "mono", version: "not-semver", skills: "./skills/" }), /\.claude-plugin\/plugin\.json: version must be valid semver/],
    ["missing skills dir in .codex-plugin/plugin.json", (root) => write(root, ".codex-plugin/plugin.json", { name: "mono", version: "0.112.0", skills: "./absent/" }), /\.codex-plugin\/plugin\.json: skills must resolve/],
    ["forbidden root plugin.json", (root) => write(root, "plugin.json", "{}"), /root plugin\.json is forbidden/],
    ["invalid VERSION", (root) => write(root, "VERSION", "bad-version\n"), /VERSION: invalid semver/],
  ];

  for (const [label, mutate, pattern] of cases) {
    const root = makeMinimalRepo(t);
    mutate(root);
    const result = validateWorkflow(root);
    assert.ok(result.failures.some((msg) => pattern.test(msg)), `${label}: expected ${pattern}, got ${JSON.stringify(result.failures)}`);
    const cli = runCli("--root", root);
    assert.equal(cli.status, 1, `${label}: CLI must exit 1`);
  }
});

test("validate-workflow fails on invalid .agents/mono.config.json and broken skill frontmatter", (t) => {
  const cases = [
    ["missing .agents/mono.config.json", (root) => fs.unlinkSync(path.join(root, ".agents/mono.config.json")), /Missing project config: \.agents\/mono\.config\.json/],
    ["malformed JSON in .agents/mono.config.json", (root) => write(root, ".agents/mono.config.json", "{not-json"), /\.agents\/mono\.config\.json: invalid JSON/],
    ["wrong schemaVersion in .agents/mono.config.json", (root) => write(root, ".agents/mono.config.json", { schemaVersion: 2, projectName: "Fixture", linearTeam: "Fixture", languages: { linear: "Russian", repo: "English" } }), /schemaVersion must be 1/],
    ["invalid qaAuth in .agents/mono.config.json", (root) => write(root, ".agents/mono.config.json", { schemaVersion: 1, projectName: "Fixture", linearTeam: "Fixture", languages: { linear: "Russian", repo: "English" }, qaAuth: "shared-password" }), /qaAuth/],
    ["unresolved placeholder in .agents/mono.config.json", (root) => write(root, ".agents/mono.config.json", { schemaVersion: 1, projectName: "Fixture", linearTeam: "<set team name>", languages: { linear: "Russian", repo: "English" } }), /placeholder/],
    ["mismatched skill frontmatter name", (root) => write(root, "skills/idea/SKILL.md", "---\nname: wrong\ndescription: Valid description.\n---\n# body\n"), /skills\/idea\/SKILL\.md: frontmatter name must be idea/],
    ["missing skill frontmatter", (root) => write(root, "skills/idea/SKILL.md", "# No frontmatter\n"), /skills\/idea\/SKILL\.md: missing YAML frontmatter/],
    ["empty quoted skill frontmatter description", (root) => write(root, "skills/idea/SKILL.md", '---\nname: idea\ndescription: ""\n---\n# body\n'), /skills\/idea\/SKILL\.md: frontmatter missing description/],
    ["invalid four-dash closing frontmatter delimiter", (root) => write(root, "skills/idea/SKILL.md", "---\nname: idea\ndescription: Valid description.\n----\n# body\n"), /skills\/idea\/SKILL\.md: missing YAML frontmatter/],
  ];

  for (const [label, mutate, pattern] of cases) {
    const root = makeMinimalRepo(t);
    mutate(root);
    const result = validateWorkflow(root);
    assert.ok(result.failures.some((msg) => pattern.test(msg)), `${label}: expected ${pattern}, got ${JSON.stringify(result.failures)}`);
    const cli = runCli("--root", root);
    assert.equal(cli.status, 1, `${label}: CLI must exit 1`);
  }
});

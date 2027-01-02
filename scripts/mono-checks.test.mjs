import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MONO_LAUNCHER, REPO_ROOT, resolveNativeBin } from "./mono-parity.mjs";

const nativeEnv = resolveNativeBin({ label: "mono-checks" });
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const runMono = (args, { cwd = REPO_ROOT, env = process.env, encoding = "utf8" } = {}) =>
  spawnSync(nativeEnv.bin, args, { cwd, env, encoding, maxBuffer: 16 * 1024 * 1024 });

const nativeTest = (name, fn) => test(name, (t) => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  return fn(t);
});

const write = (root, rel, content) => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.isBuffer(content) ? content : (typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`));
};

const page = ({ title = "Страница", section = "Начало", order, sources = ["README.md"], body = "" }) => [
  "---",
  `title: ${title}`,
  ...(section ? [`section: ${section}`] : []),
  `order: ${order}`,
  "summary: Одно предложение.",
  "sources:",
  ...sources.map((s) => `  - ${s}`),
  "---",
  "",
  body,
  "",
].join("\n");

function makeDocsRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-checks-docs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  write(root, "VERSION", "1.2.3\n");
  write(root, "README.md", "readme\n");
  write(root, "skills/idea/SKILL.md", "idea\n");
  write(root, "skills/research/SKILL.md", "research\n");
  write(root, "references/lifecycle.md", "lifecycle\n");
  write(root, "references/nested/guide.md", "guide\n");
  write(root, "templates/prd.md", "prd\n");
  write(root, "templates/hook.sh", "hook\n");
  write(root, "docs/README.md", page({ section: "", order: 0, body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  write(root, "docs/workflow.md", page({ order: 4, body: "## Подготовка\n\nТекст." }));
  write(root, "docs/reference/skills.md", page({ section: "Справка", order: 1, body: "[`idea`](../../skills/idea/SKILL.md) [`research`](../../skills/research/SKILL.md)" }));
  write(root, "docs/reference/references.md", page({ section: "Справка", order: 2, body: "[`lifecycle.md`](../../references/lifecycle.md) [`nested/guide.md`](../../references/nested/guide.md)" }));
  write(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, body: "[`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  assert.equal(runMono(["docs-check", "--root", root, "--stamp"]).status, 0);
  return root;
}

nativeTest("docs-check: invalid UTF-8, partial/full --stamp, repeat --write, CLI args, exact link errors, and all 5 dotfile counts", (t) => {
  // 1. CLI argument table (saved expected codes and streams)
  const root = makeDocsRepo(t);
  for (const [args, code, stream, needle] of [
    [["--help"], 0, "stdout", "Usage: bin/mono docs-check"],
    [["-h"], 0, "stdout", "--stamp"],
    [["--root"], 2, "stderr", "--root needs a directory"],
    [["--root", ""], 2, "stderr", "--root needs a directory"],
    [["--root", root, "--root", root], 2, "stderr", "Unknown argument: --root"],
    [["--root", root, "--unknown"], 2, "stderr", "Unknown argument: --unknown"],
  ]) {
    const res = runMono(["docs-check", ...args]);
    assert.equal(res.status, code, args.join(" "));
    assert.ok(res[stream].includes(needle), `${args.join(" ")}: ${res[stream]}`);
  }

  // 2. Invalid UTF-8 page decoded lossily during --stamp, --write, and check
  const badUtf8 = Buffer.concat([
    Buffer.from("---\ntitle: Битый\nsection: Начало\norder: 9\nsummary: Ок.\nsources:\n  - README.md\n---\n\nБайт ", "utf8"),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(" и <!-- count:skills -->1<!-- /count -->.\n", "utf8"),
  ]);
  write(root, "docs/badutf8.md", badUtf8);
  assert.equal(runMono(["docs-check", "--root", root, "--stamp", "docs/badutf8.md"]).status, 0);
  const wUtf = runMono(["docs-check", "--root", root, "--write"]);
  assert.equal(wUtf.status, 0, wUtf.stderr);
  assert.equal(wUtf.stdout, "Docs: counts updated in docs/badutf8.md\n");
  assert.equal(
    fs.readFileSync(path.join(root, "docs/badutf8.md"), "utf8"),
    "---\ntitle: Битый\nsection: Начало\norder: 9\nsummary: Ок.\nsources:\n  - README.md\n---\n\nБайт \uFFFD\uFFFD и <!-- count:skills -->2<!-- /count -->.\n",
  );
  assert.equal(runMono(["docs-check", "--root", root]).status, 0);
  assert.equal(runMono(["docs-check", "--root", root, "--write"]).stdout, "Docs: counts already match\n");

  // 3. Partial vs full --stamp byte-for-byte lockfile expectations
  const readmeBefore = sha256("readme\n");
  const readmeAfter = sha256("readme v2\n");
  write(root, "README.md", "readme v2\n");
  const partial = runMono(["docs-check", "--root", root, "--stamp", "docs/badutf8.md"]);
  assert.equal(partial.status, 0);
  assert.equal(partial.stdout, "Docs: recorded sources for 1 page(s)\n");
  const partialLock = JSON.parse(fs.readFileSync(path.join(root, "docs/sources.lock.json"), "utf8"));
  assert.equal(partialLock.pages["docs/badutf8.md"].sources["README.md"], readmeAfter);
  assert.equal(partialLock.pages["docs/README.md"].sources["README.md"], readmeBefore);

  const full = runMono(["docs-check", "--root", root, "--stamp"]);
  assert.equal(full.status, 0);
  assert.equal(full.stdout, "Docs: recorded sources for 6 page(s)\n");
  const expectedLock = `${JSON.stringify({
    pages: Object.fromEntries(
      ["docs/README.md", "docs/badutf8.md", "docs/reference/references.md", "docs/reference/skills.md", "docs/reference/templates.md", "docs/workflow.md"]
        .map((p) => [p, { version: "1.2.3", sources: { "README.md": readmeAfter } }]),
    ),
  }, null, 2)}\n`;
  assert.equal(fs.readFileSync(path.join(root, "docs/sources.lock.json"), "utf8"), expectedLock);

  // 4. Exact error lines for trailing-slash file link, %2F, and dangling symlink
  fs.symlinkSync(path.join(root, "does-not-exist.md"), path.join(root, "dangling.txt"));
  write(root, "docs/broken-links.md", page({ order: 10, body: "[a](workflow.md/)\n[b](workflow.md%2F)\n[c](../dangling.txt)" }));
  assert.equal(runMono(["docs-check", "--root", root, "--stamp", "docs/broken-links.md"]).status, 0);
  const broken = runMono(["docs-check", "--root", root]);
  assert.equal(broken.status, 1);
  assert.equal(
    broken.stderr,
    [
      "docs/broken-links.md:10: link workflow.md/ points to a missing file",
      "docs/broken-links.md:11: link workflow.md%2F points to a missing file",
      "docs/broken-links.md:12: link ../dangling.txt points to a missing file",
      "Docs: 3 problem(s) in 7 page(s); FAIL",
      "",
    ].join("\n"),
  );
  fs.rmSync(path.join(root, "docs/broken-links.md"));
  assert.equal(runMono(["docs-check", "--root", root, "--stamp"]).status, 0);

  // 5. All 5 repository counts verified when dotfiles exist in skills/, references/, templates/
  for (const rel of ["skills/.DS_Store", "skills/.cache/SKILL.md", "references/.hidden.md", "references/.cache/note.md", "templates/.DS_Store"]) {
    write(root, rel, "x\n");
  }
  write(
    root,
    "docs/counts5.md",
    page({
      order: 11,
      body: "<!-- count:skills -->2<!-- /count --> <!-- count:references -->2<!-- /count --> <!-- count:templates -->2<!-- /count --> <!-- count:template-docs -->1<!-- /count --> <!-- count:stages -->2<!-- /count -->",
    }),
  );
  assert.equal(runMono(["docs-check", "--root", root, "--stamp", "docs/counts5.md"]).status, 0);
  const c5 = runMono(["docs-check", "--root", root]);
  assert.equal(c5.status, 0, c5.stderr);
});

nativeTest("docs-check: symlink writes preserve symlinks, and unreadable/0444 targets fail without data loss", (t) => {
  // Symlinked page and lockfile: writes go through symlink, links stay symlinks
  const sym = makeDocsRepo(t);
  write(sym, "skills/deploy/SKILL.md", "deploy\n");
  write(sym, "README.md", "changed\n");
  const pageTarget = path.join(sym, "target-readme.md");
  const lockTarget = path.join(sym, "target-lock.json");
  fs.renameSync(path.join(sym, "docs/README.md"), pageTarget);
  fs.symlinkSync(pageTarget, path.join(sym, "docs/README.md"));
  fs.renameSync(path.join(sym, "docs/sources.lock.json"), lockTarget);
  fs.symlinkSync(lockTarget, path.join(sym, "docs/sources.lock.json"));
  assert.equal(runMono(["docs-check", "--root", sym, "--write"]).status, 0);
  assert.equal(runMono(["docs-check", "--root", sym, "--stamp"]).status, 0);
  assert.equal(fs.lstatSync(path.join(sym, "docs/README.md")).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(sym, "docs/sources.lock.json")).isSymbolicLink(), true);
  assert.match(fs.readFileSync(pageTarget, "utf8"), /<!-- count:skills -->3<!-- \/count -->/);
  assert.ok(fs.readFileSync(lockTarget, "utf8").includes(sha256("changed\n")));

  if (process.getuid?.() === 0) return;

  // Unreadable docs/reference/, skills/, docs/workflow.md, and 0444 targets preserve files byte-for-byte
  const permCases = [
    ["unreadable docs/reference --stamp", "docs/reference", 0o000, 0o755, ["--stamp"], "docs/sources.lock.json"],
    ["unreadable skills --write", "skills", 0o000, 0o755, ["--write"], "docs/README.md"],
    ["unreadable docs/workflow.md --stamp", "docs/workflow.md", 0o000, 0o644, ["--stamp"], "docs/sources.lock.json"],
    ["read-only 0444 docs/README.md --write", "docs/README.md", 0o444, 0o644, ["--write"], "docs/README.md"],
    ["read-only 0444 lock --stamp", "docs/sources.lock.json", 0o444, 0o644, ["--stamp"], "docs/sources.lock.json"],
  ];
  for (const [label, targetRel, badMode, goodMode, args, guardRel] of permCases) {
    const r = makeDocsRepo(t);
    write(r, "skills/deploy/SKILL.md", "deploy\n");
    write(r, "README.md", "changed\n");
    const target = path.join(r, targetRel);
    const guard = path.join(r, guardRel);
    const before = fs.readFileSync(guard);
    fs.chmodSync(target, badMode);
    try {
      const res = runMono(["docs-check", "--root", r, ...args]);
      assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status}`);
      assert.deepEqual(fs.readFileSync(guard), before, `${label}: ${guardRel} must stay intact`);
    } finally {
      fs.chmodSync(target, goodMode);
    }
  }
});

nativeTest("read-budget: --mandatory/--json/--advisory, deploy/idea/orchestrator, subdir, no ceiling keys, missing deploy/skill/root, and invalid UTF-8", (t) => {
  // Live repo: default, --mandatory, --json, individual skills, and subdir cwd
  for (const [args, cwd] of [
    [["--advisory"], REPO_ROOT],
    [["--mandatory"], REPO_ROOT],
    [["--advisory"], path.join(REPO_ROOT, "native")],
  ]) {
    const res = runMono(["read-budget", ...args], { cwd });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^Read budget: \d+ bytes \/ ~[\d.]+ tokens; \d+ files$/m);
    assert.match(res.stdout, /^Deploy: \d+ bytes \/ ~[\d.]+ tokens; \d+ files$/m);
    assert.doesNotMatch(res.stdout, /ceiling|WARNING/);
  }
  for (const skill of ["deploy", "idea", "orchestrator"]) {
    for (const extra of [[], ["--mandatory"]]) {
      const res = runMono(["read-budget", "--root", REPO_ROOT, "--skill", skill, ...extra, "--json"]);
      assert.equal(res.status, 0, `${skill}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(Object.hasOwn(parsed, "within_ceiling"), false);
      assert.equal(Object.hasOwn(parsed, "ceiling_bytes"), false);
      assert.ok(parsed.files.some((f) => f.path === `skills/${skill}/SKILL.md`), skill);
      assert.equal(parsed.approximate_tokens, parsed.bytes / 4);
    }
  }

  // Missing deploy preserves primary stdout on both --advisory and --json; missing skill & missing root fail with prefix & empty stdout
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-checks-rb-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pack = path.join(tmp, "pack");
  write(pack, "AGENTS.md", "a".repeat(256));
  write(pack, "skills/delivery/SKILL.md", Buffer.concat([Buffer.from("Read now:\n1. `AGENTS.md`\n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
  write(pack, "skills/deploy/SKILL.md", "Read now:\n1. `AGENTS.md`\n");
  assert.equal(runMono(["read-budget", "--root", pack]).status, 0, "invalid UTF-8 in SKILL.md must succeed like Node");

  fs.unlinkSync(path.join(pack, "skills/deploy/SKILL.md"));
  for (const flag of ["--advisory", "--json"]) {
    const res = runMono(["read-budget", "--root", pack, flag]);
    assert.equal(res.status, 1, flag);
    assert.ok(res.stdout.length > 0, `${flag}: primary report lost`);
    assert.match(res.stderr, /^Read budget: .*skills\/deploy\/SKILL\.md/m);
  }
  for (const [args, needle] of [
    [["--root", pack, "--skill", "absent"], "skills/absent/SKILL.md"],
    [["--root", path.join(tmp, "no-such-root"), "--advisory"], "no-such-root"],
  ]) {
    const res = runMono(["read-budget", ...args]);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, "");
    assert.ok(res.stderr.startsWith("Read budget: ") && res.stderr.includes(needle), res.stderr);
  }
});

nativeTest("validate-plugin: separate stdout/stderr streams and invalid UTF-8 compatibility", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-checks-vp-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const pack = path.join(tmp, "pack");
  write(pack, "VERSION", "0.32.0\n");
  for (const tool of ["claude", "codex"]) write(pack, `.${tool}-plugin/plugin.json`, { name: "mono", version: "1.0.0", skills: "./skills/" });
  write(pack, "skills/idea/SKILL.md", Buffer.concat([Buffer.from("Прочитай `references/ok.md`.\n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]));
  write(pack, "skills/idea/references/ok.md", "# ok\n");

  const ok = runMono(["validate-plugin", "--root", pack]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "Plugin manifests and skill paths verified.\n");
  assert.equal(ok.stderr, "");

  write(pack, "VERSION", "bad-semver\n");
  write(pack, ".claude-plugin/plugin.json", "{broken");
  write(pack, "plugin.json", "{}\n");
  const bad = runMono(["validate-plugin", "--root", pack]);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /^VERSION: invalid semver \(bad-semver\)/m);
  assert.match(bad.stderr, /^\.claude-plugin\/plugin\.json: /m);
  assert.match(bad.stderr, /^root plugin\.json is forbidden$/m);

  const missing = runMono(["validate-plugin", "--root", path.join(tmp, "no-such-root")]);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.ok(missing.stderr.startsWith("validate-plugin: ") && missing.stderr.includes("VERSION"), missing.stderr);
});

nativeTest("pack root priority: B/bin/mono checks B (not cwd pack A) across all 4 commands, and --help --bogus exits 2", (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-checks-packroot-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const packB = path.join(tmp, "packB");
  write(packB, "VERSION", "0.112.0\n");
  write(packB, ".claude-plugin/plugin.json", { name: "mono", version: "0.112.0", skills: "./skills/" });
  write(packB, ".codex-plugin/plugin.json", { name: "mono", version: "0.112.0", skills: "./skills/" });
  write(packB, ".agents/mono.config.json", { schemaVersion: 1, projectName: "B", linearTeam: "B", languages: { linear: "Russian", repo: "English" } });
  write(packB, "HANDBOOK.md", "# B\n\n[broken](references/missing.md)\n");
  write(packB, "skills/idea/SKILL.md", "---\nname: idea\ndescription: B.\n---\n");
  fs.mkdirSync(path.join(packB, "bin"), { recursive: true });
  fs.copyFileSync(MONO_LAUNCHER, path.join(packB, "bin/mono"));
  fs.chmodSync(path.join(packB, "bin/mono"), 0o755);

  // Real launcher invocation B/bin/mono from clean pack A (always tests the actual B/bin/mono -> MONO_PACK_ROOT=B path)
  const directEnv = resolveNativeBin({ label: "mono-checks-direct", direct: true });
  const directBin = directEnv.bin;
  assert.ok(directBin, "direct binary must resolve when native binary is available");
  const viaLauncher = spawnSync(path.join(packB, "bin/mono"), ["validate-workflow", "--fast"], {
    cwd: REPO_ROOT,
    env: { ...process.env, MONO_BIN: directBin },
    encoding: "utf8",
  });
  assert.equal(viaLauncher.status, 1, `B/bin/mono from A must fail on broken B, got stdout=${viaLauncher.stdout}`);
  assert.match(viaLauncher.stderr, /HANDBOOK\.md:3: broken link references\/missing\.md/);

  // Nested copy without skills/ via MONO_PACK_ROOT (and via nested/bin/mono) must fail instead of climbing to parent REPO_ROOT
  const noSkills = path.join(tmp, "no-skills");
  write(noSkills, "VERSION", "0.112.0\n");
  fs.mkdirSync(path.join(noSkills, "bin"), { recursive: true });
  fs.copyFileSync(MONO_LAUNCHER, path.join(noSkills, "bin/mono"));
  fs.chmodSync(path.join(noSkills, "bin/mono"), 0o755);
  for (const cmd of ["validate-workflow", "validate-plugin", "read-budget", "docs-check"]) {
    const r = spawnSync(path.join(noSkills, "bin/mono"), [cmd], {
      cwd: REPO_ROOT,
      env: { ...process.env, MONO_BIN: directBin },
      encoding: "utf8",
    });
    assert.equal(r.status, 1, `${cmd} via no-skills/bin/mono from A must fail (not climb to cwd REPO_ROOT)`);
  }

  // Explicit --root overrides MONO_PACK_ROOT
  const override = spawnSync(path.join(packB, "bin/mono"), ["validate-workflow", "--fast", "--root", REPO_ROOT], {
    cwd: tmp,
    env: { ...process.env, MONO_BIN: directBin },
    encoding: "utf8",
  });
  assert.equal(override.status, 0, override.stderr);

  // Outside any repo without MONO_PACK_ROOT: direct binary exits 2 and creates nothing
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "mono-checks-norepo-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const cleanEnv = { ...process.env };
  delete cleanEnv.MONO_PACK_ROOT;
  for (const args of [["docs-check"], ["docs-check", "--write"], ["docs-check", "--stamp"], ["validate-workflow"], ["read-budget"], ["validate-plugin"]]) {
    const r = spawnSync(directBin, args, { cwd: empty, env: cleanEnv, encoding: "utf8" });
    assert.equal(r.status, 2, `${args.join(" ")} outside repo without MONO_PACK_ROOT should exit 2, got ${r.status}`);
    assert.deepEqual(fs.readdirSync(empty), []);
  }

  // --help --bogus and -h --root exit 2 like original validate-workflow.mjs
  assert.equal(runMono(["validate-workflow", "--help", "--bogus"]).status, 2);
  assert.equal(runMono(["validate-workflow", "-h", "--root"]).status, 2);
});

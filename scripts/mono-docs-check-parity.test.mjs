import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_SCRIPT = path.join(REPO_ROOT, "scripts", "docs-check.mjs");
const MARKUP_FIXTURES = path.join(REPO_ROOT, "scripts", "fixtures", "wiki-markup");

function findBlood() {
  const candidates = ["blood", process.env.HOME ? path.join(process.env.HOME, ".blood", "bin", "blood") : null].filter(Boolean);
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    if (!res.error && res.status === 0) return cmd;
  }
  return null;
}

function resolveMonoBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    if (!fs.existsSync(bin)) throw new Error(`MONO_BIN points to missing file: ${bin}`);
    return { bin, tempDir: null, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== "0" && process.env.CI !== "false") ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === "1",
    );
    if (requireNative) {
      throw new Error("live parity cannot be skipped when MONO_REQUIRE_NATIVE_PARITY=1 or in CI: MONO_BIN is unset and blood compiler is unavailable");
    }
    return {
      bin: null,
      tempDir: null,
      skipReason: "live parity skipped: neither MONO_BIN nor blood is available in this environment",
    };
  }
  const launcher = path.join(REPO_ROOT, "bin", "mono");
  const warm = spawnSync(launcher, ["--version"], { cwd: REPO_ROOT, encoding: "utf8" });
  if (warm.status !== 0) {
    throw new Error(`failed to warm native mono binary via ${launcher}:\n${warm.stdout}\n${warm.stderr}`);
  }
  return { bin: launcher, tempDir: null, skipReason: null };
}

const resolved = resolveMonoBin();
if (resolved.skipReason) console.warn(`[mono-docs-check-parity] ${resolved.skipReason}`);
if (resolved.tempDir) process.on("exit", () => fs.rmSync(resolved.tempDir, { recursive: true, force: true }));

const runNode = (args, cwd = REPO_ROOT) => spawnSync(process.execPath, [NODE_SCRIPT, ...args], { cwd });
const runNative = (args, cwd = REPO_ROOT) => spawnSync(resolved.bin, ["docs-check", ...args], { cwd });

function assertBufEq(actual, expected, label) {
  if (!actual.equals(expected)) {
    assert.fail(`${label}\n--- native ---\n${actual.toString("utf8")}\n--- node ---\n${expected.toString("utf8")}`);
  }
}

function assertParity(args, label, cwd = REPO_ROOT) {
  const ref = runNode(args, cwd);
  const nat = runNative(args, cwd);
  assert.equal(
    nat.status,
    ref.status,
    `${label}: exit mismatch (native=${nat.status}, node=${ref.status})\nnative stderr:\n${nat.stderr.toString("utf8")}\nnode stderr:\n${ref.stderr.toString("utf8")}`,
  );
  assertBufEq(nat.stdout, ref.stdout, `${label}: stdout mismatch`);
  assertBufEq(nat.stderr, ref.stderr, `${label}: stderr mismatch`);
  return { ref, nat };
}

function writeFile(root, rel, data) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
}

const page = ({ title = "Страница", section = "Начало", order, sources, body = "" }) => [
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

function makeScratch(t, baseDir = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(baseDir, "mono-docs-parity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(root, "VERSION", "1.2.3\n");
  writeFile(root, "README.md", "readme\n");
  writeFile(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n\n## QA перед вливанием\n\nТекст.\n\n## Other\n\nRest.\n");
  writeFile(root, "skills/idea/SKILL.md", "idea\n");
  writeFile(root, "skills/research/SKILL.md", "research\n");
  writeFile(root, "references/lifecycle.md", "lifecycle\n");
  writeFile(root, "templates/prd.md", "prd\n");
  writeFile(root, "templates/hook.sh", "hook\n");
  writeFile(root, "docs/README.md", page({ section: "", order: 0, sources: ["README.md"], body: "В Mono <!-- count:skills -->2<!-- /count --> скилла. [Скиллы](reference/skills.md)" }));
  writeFile(root, "docs/workflow.md", page({ order: 4, sources: ["README.md", "HANDBOOK.md#qa-перед-вливанием"], body: "## Подготовка\n\nТекст." }));
  writeFile(root, "docs/reference/skills.md", page({ section: "Справка", order: 1, sources: ["README.md"], body: "[`idea`](../../skills/idea/SKILL.md) [`research`](../../skills/research/SKILL.md)" }));
  writeFile(root, "docs/reference/references.md", page({ section: "Справка", order: 2, sources: ["README.md"], body: "[`lifecycle.md`](../../references/lifecycle.md)" }));
  writeFile(root, "docs/reference/templates.md", page({ section: "Справка", order: 3, sources: ["README.md"], body: "[`prd.md`](../../templates/prd.md) [`hook.sh`](../../templates/hook.sh)" }));
  const stamped = runNode(["--root", root, "--stamp"]);
  assert.equal(stamped.status, 0, stamped.stderr.toString("utf8"));
  return root;
}

function parityTest(name, fn) {
  test(name, (t) => {
    if (resolved.skipReason) {
      t.skip(resolved.skipReason);
      return;
    }
    return fn(t);
  });
}

parityTest("parity on current repository (--root and cwd)", () => {
  assertParity(["--root", REPO_ROOT], "repo --root");
  assertParity([], "repo cwd", REPO_ROOT);
});

parityTest("parity on --help, -h, and exit-2 argument errors", (t) => {
  const root = makeScratch(t);
  assertParity(["--help"], "--help");
  assertParity(["-h"], "-h");
  assertParity(["--root"], "missing --root arg");
  assertParity(["--root", ""], "empty --root arg");
  assertParity(["--root", root, "--frobnicate"], "unknown arg");
  assertParity(["--root", root, "--root", root], "duplicate --root");
});

parityTest("parity on all wiki-markup allowed and forbidden fixtures", (t) => {
  for (const kind of ["allowed", "forbidden"]) {
    const dir = path.join(MARKUP_FIXTURES, kind);
    for (const file of fs.readdirSync(dir).sort()) {
      const root = makeScratch(t);
      const body = fs.readFileSync(path.join(dir, file), "utf8").trimEnd();
      writeFile(root, "docs/sample.md", page({ order: 6, sources: ["README.md"], body }));
      assert.equal(runNode(["--root", root, "--stamp", "docs/sample.md"]).status, 0);
      const { ref } = assertParity(["--root", root], `${kind}/${file}`);
      assert.equal(ref.status, kind === "allowed" ? 0 : 1, `${kind}/${file}`);
    }
  }
});

parityTest("parity on stale sources, section anchors, and multi-error pages", (t) => {
  const root = makeScratch(t);
  writeFile(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n\n## QA перед вливанием\n\nТекст.\n\n## Other\n\nChanged.\n");
  assertParity(["--root", root], "unchanged anchor");

  writeFile(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n\n## QA перед вливанием\n\nОбновлено.\n\n## Other\n\nChanged.\n");
  writeFile(root, "README.md", "readme v2\n");
  const { ref } = assertParity(["--root", root], "stale advisory");
  assert.equal(ref.status, 0);

  writeFile(root, "docs/stages/Workflow.md", page({ section: "Этапы", order: 0, sources: ["missing.md"], body: "Текст *курсив\nстрока* и __подчёркнуто__ и <span\nx=1> и [a](bad%ZZ.md) <!-- count:bad -->1<!-- /count -->" }));
  writeFile(root, "docs/nofm.md", "## Без шапки\n");
  fs.rmSync(path.join(root, "docs/workflow.md"));
  const { ref: bad } = assertParity(["--root", root], "complex errors");
  assert.equal(bad.status, 1);
});

parityTest("parity on --write and --stamp in isolated temp copies", (t) => {
  const a = makeScratch(t);
  const b = makeScratch(t);
  for (const dir of [a, b]) {
    writeFile(dir, "skills/deploy/SKILL.md", "deploy\n");
    writeFile(dir, "docs/counts.md", "---\ntitle: Счёт\nsection: Начало\norder: 9\nsummary: Скиллов <!-- count:skills -->2<!-- /count -->.\nsources:\n  - README.md\n---\n\nКод `кириллица` и <!-- count:skills -->2<!-- /count -->, битая <!-- count:skills -->2.\n");
    writeFile(dir, "README.md", "updated readme\n");
  }

  for (const [label, args] of [
    ["first --write", ["--write"]],
    ["second --write", ["--write"]],
    ["partial --stamp", ["--stamp", "docs/counts.md"]],
    ["full --stamp", ["--stamp"]],
  ]) {
    const rNode = runNode(["--root", a, ...args]);
    const rNat = runNative(["--root", b, ...args]);
    assert.equal(rNat.status, rNode.status, `${label}: exit mismatch`);
    assertBufEq(rNat.stdout, rNode.stdout, `${label}: stdout mismatch`);
    assertBufEq(rNat.stderr, rNode.stderr, `${label}: stderr mismatch`);
  }
  for (const rel of ["docs/README.md", "docs/counts.md", "docs/sources.lock.json"]) {
    assertBufEq(fs.readFileSync(path.join(b, rel)), fs.readFileSync(path.join(a, rel)), `file ${rel}`);
  }
});

parityTest("parity on read errors (chmod 000) and invalid UTF-8 without data loss", (t) => {
  // Invalid UTF-8 page: decoded with U+FFFD like Node, not silently dropped from check/--write/--stamp
  const uNode = makeScratch(t);
  const uNat = makeScratch(t);
  const badUtf8 = Buffer.concat([
    Buffer.from("---\ntitle: Битый\nsection: Начало\norder: 9\nsummary: Ок.\nsources:\n  - README.md\n---\n\nБайт ", "utf8"),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(" и <!-- count:skills -->1<!-- /count -->.\n", "utf8"),
  ]);
  for (const dir of [uNode, uNat]) writeFile(dir, "docs/badutf8.md", badUtf8);
  for (const [label, args] of [
    ["utf8 --stamp", ["--stamp"]],
    ["utf8 --write", ["--write"]],
    ["utf8 check", []],
  ]) {
    const rNode = runNode(["--root", uNode, ...args]);
    const rNat = runNative(["--root", uNat, ...args]);
    assert.equal(rNat.status, rNode.status, `${label}: exit mismatch`);
    assertBufEq(rNat.stdout, rNode.stdout, `${label}: stdout mismatch`);
    assertBufEq(rNat.stderr, rNode.stderr, `${label}: stderr mismatch`);
  }
  assertBufEq(fs.readFileSync(path.join(uNat, "docs/badutf8.md")), fs.readFileSync(path.join(uNode, "docs/badutf8.md")), "utf8 rewritten page");
  assertBufEq(fs.readFileSync(path.join(uNat, "docs/sources.lock.json")), fs.readFileSync(path.join(uNode, "docs/sources.lock.json")), "utf8 lockfile");

  if (process.getuid?.() === 0) return;

  // Unreadable docs/reference/ during --stamp must exit 1 and preserve lockfile
  const rRef = makeScratch(t);
  const lockBefore = fs.readFileSync(path.join(rRef, "docs/sources.lock.json"));
  const refDir = path.join(rRef, "docs/reference");
  fs.chmodSync(refDir, 0o000);
  try {
    assert.equal(runNode(["--root", rRef, "--stamp"]).status, 1);
    const natStamp = runNative(["--root", rRef, "--stamp"]);
    assert.equal(natStamp.status, 1, `unreadable dir --stamp should exit 1, got ${natStamp.status}`);
    assertBufEq(fs.readFileSync(path.join(rRef, "docs/sources.lock.json")), lockBefore, "lockfile preserved on unreadable dir");
  } finally {
    fs.chmodSync(refDir, 0o755);
  }

  // Unreadable skills/ during --write must exit 1 and preserve counts
  const rSkills = makeScratch(t);
  const readmeBefore = fs.readFileSync(path.join(rSkills, "docs/README.md"));
  const skillsDir = path.join(rSkills, "skills");
  fs.chmodSync(skillsDir, 0o000);
  try {
    assert.equal(runNode(["--root", rSkills, "--write"]).status, 1);
    const natWrite = runNative(["--root", rSkills, "--write"]);
    assert.equal(natWrite.status, 1, `unreadable skills/ --write should exit 1, got ${natWrite.status}`);
    assertBufEq(fs.readFileSync(path.join(rSkills, "docs/README.md")), readmeBefore, "README preserved on unreadable skills/");
  } finally {
    fs.chmodSync(skillsDir, 0o755);
  }

  // Unreadable page during --stamp must exit 1 and preserve lockfile
  const rPage = makeScratch(t);
  const pageLockBefore = fs.readFileSync(path.join(rPage, "docs/sources.lock.json"));
  const wfFile = path.join(rPage, "docs/workflow.md");
  fs.chmodSync(wfFile, 0o000);
  try {
    assert.equal(runNode(["--root", rPage, "--stamp"]).status, 1);
    const natPageStamp = runNative(["--root", rPage, "--stamp"]);
    assert.equal(natPageStamp.status, 1, `unreadable page --stamp should exit 1, got ${natPageStamp.status}`);
    assertBufEq(fs.readFileSync(path.join(rPage, "docs/sources.lock.json")), pageLockBefore, "lockfile preserved on unreadable page");
  } finally {
    fs.chmodSync(wfFile, 0o644);
  }
});

parityTest("parity on symlinked writes and read-only (0444) targets", (t) => {
  // Symlinked page and lockfile: write goes to target, symlink stays intact
  const sNode = makeScratch(t);
  const sNat = makeScratch(t);
  for (const dir of [sNode, sNat]) {
    writeFile(dir, "skills/deploy/SKILL.md", "deploy\n");
    writeFile(dir, "README.md", "changed\n");
    const pageTarget = path.join(dir, "target-readme.md");
    const lockTarget = path.join(dir, "target-lock.json");
    fs.renameSync(path.join(dir, "docs/README.md"), pageTarget);
    fs.symlinkSync(pageTarget, path.join(dir, "docs/README.md"));
    fs.renameSync(path.join(dir, "docs/sources.lock.json"), lockTarget);
    fs.symlinkSync(lockTarget, path.join(dir, "docs/sources.lock.json"));
  }
  for (const [label, args] of [["symlink --write", ["--write"]], ["symlink --stamp", ["--stamp"]]]) {
    const rNode = runNode(["--root", sNode, ...args]);
    const rNat = runNative(["--root", sNat, ...args]);
    assert.equal(rNat.status, rNode.status, `${label}: exit mismatch`);
    assertBufEq(rNat.stdout, rNode.stdout, `${label}: stdout mismatch`);
    assertBufEq(rNat.stderr, rNode.stderr, `${label}: stderr mismatch`);
  }
  assert.equal(fs.lstatSync(path.join(sNat, "docs/README.md")).isSymbolicLink(), true, "docs/README.md remains symlink");
  assert.equal(fs.lstatSync(path.join(sNat, "docs/sources.lock.json")).isSymbolicLink(), true, "lockfile remains symlink");
  assertBufEq(fs.readFileSync(path.join(sNat, "target-readme.md")), fs.readFileSync(path.join(sNode, "target-readme.md")), "symlink page target");
  assertBufEq(fs.readFileSync(path.join(sNat, "target-lock.json")), fs.readFileSync(path.join(sNode, "target-lock.json")), "symlink lock target");

  if (process.getuid?.() === 0) return;

  // Read-only (0444) page and lockfile: exit 1, file untouched
  const ro = makeScratch(t);
  writeFile(ro, "skills/deploy/SKILL.md", "deploy\n");
  writeFile(ro, "README.md", "changed\n");
  const roPage = path.join(ro, "docs/README.md");
  const roLock = path.join(ro, "docs/sources.lock.json");
  const roPageBefore = fs.readFileSync(roPage);
  const roLockBefore = fs.readFileSync(roLock);
  fs.chmodSync(roPage, 0o444);
  fs.chmodSync(roLock, 0o444);
  try {
    assert.equal(runNode(["--root", ro, "--write"]).status, 1);
    const natRoWrite = runNative(["--root", ro, "--write"]);
    assert.equal(natRoWrite.status, 1, `0444 page --write should exit 1, got ${natRoWrite.status}`);
    assertBufEq(fs.readFileSync(roPage), roPageBefore, "0444 page untouched");

    assert.equal(runNode(["--root", ro, "--stamp"]).status, 1);
    const natRoStamp = runNative(["--root", ro, "--stamp"]);
    assert.equal(natRoStamp.status, 1, `0444 lock --stamp should exit 1, got ${natRoStamp.status}`);
    assertBufEq(fs.readFileSync(roLock), roLockBefore, "0444 lockfile untouched");
  } finally {
    fs.chmodSync(roPage, 0o644);
    fs.chmodSync(roLock, 0o644);
  }
});

parityTest("parity on trailing-slash file links, %2F, and dangling symlink links", (t) => {
  const root = makeScratch(t);
  fs.symlinkSync(path.join(root, "does-not-exist.md"), path.join(root, "dangling.txt"));
  writeFile(
    root,
    "docs/broken-links.md",
    page({
      order: 7,
      sources: ["README.md"],
      body: "[a](workflow.md/)\n[b](workflow.md%2F)\n[c](../dangling.txt)",
    }),
  );
  assert.equal(runNode(["--root", root, "--stamp", "docs/broken-links.md"]).status, 0);
  const { ref } = assertParity(["--root", root], "broken links");
  assert.equal(ref.status, 1);
});

parityTest("parity on default root from subdirectory, /tmp symlink root --stamp, and refusal outside repo", (t) => {
  // Without --root from docs/ subdirectory: finds repository root and matches Node
  assertParity([], "repo from docs/ subdir", path.join(REPO_ROOT, "docs"));

  // --root /tmp/<copy> with page passed via /tmp/<copy>/docs/README.md (macOS /tmp -> /private/tmp)
  const tmpBase = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  const a = makeScratch(t, tmpBase);
  const b = makeScratch(t, tmpBase);
  for (const dir of [a, b]) writeFile(dir, "README.md", "updated\n");
  const rNode = runNode(["--root", a, "--stamp", path.join(a, "docs/README.md")]);
  const rNat = runNative(["--root", b, "--stamp", path.join(b, "docs/README.md")]);
  assert.equal(rNat.status, rNode.status, "/tmp --stamp exit mismatch");
  assertBufEq(rNat.stdout, rNode.stdout, "/tmp --stamp stdout mismatch");
  assertBufEq(rNat.stderr, rNode.stderr, "/tmp --stamp stderr mismatch");
  assertBufEq(fs.readFileSync(path.join(b, "docs/sources.lock.json")), fs.readFileSync(path.join(a, "docs/sources.lock.json")), "/tmp --stamp lockfile");

  // Outside any repo without --root: exit 2, clear message, nothing created
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-norepo-"));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  for (const args of [[], ["--write"], ["--stamp"]]) {
    const res = runNative(args, empty);
    assert.equal(res.status, 2, `outside repo ${args.join(" ")} should exit 2, got ${res.status}`);
    assert.ok(res.stderr.length > 0, "outside repo writes clear error to stderr");
    assert.deepEqual(fs.readdirSync(empty), [], "outside repo creates nothing");
  }
});

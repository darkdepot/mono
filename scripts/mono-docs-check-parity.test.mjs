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
  const candidates = ["blood", path.join(os.homedir(), ".blood", "bin", "blood")];
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    if (res.status === 0) return cmd;
  }
  return null;
}

function resolveMonoBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    if (!fs.existsSync(bin)) {
      throw new Error(`MONO_BIN points to missing file: ${bin}`);
    }
    return { bin, tempDir: null, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    return {
      bin: null,
      tempDir: null,
      skipReason: "live parity skipped: neither MONO_BIN nor blood is available in this environment",
    };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-parity-bin-"));
  const outBin = path.join(tempDir, "mono");
  const build = spawnSync(blood, ["build", "--release", "--opt", "3", "mono_cli.main", "-o", outBin], {
    cwd: path.join(REPO_ROOT, "native"),
    env: { ...process.env, BLOOD_CPU: "generic" },
    encoding: "utf8",
  });
  if (build.status !== 0) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`failed to build native mono binary with ${blood}:\n${build.stdout}\n${build.stderr}`);
  }
  return { bin: outBin, tempDir, skipReason: null };
}

const resolved = resolveMonoBin();
if (resolved.skipReason) {
  console.warn(`[mono-docs-check-parity] ${resolved.skipReason}`);
}
if (resolved.tempDir) {
  process.on("exit", () => fs.rmSync(resolved.tempDir, { recursive: true, force: true }));
}

function runNode(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [NODE_SCRIPT, ...args], { cwd, encoding: "utf8" });
}

function runNative(args, cwd = REPO_ROOT) {
  return spawnSync(resolved.bin, ["docs-check", ...args], { cwd, encoding: "utf8" });
}

function assertParity(args, label, cwd = REPO_ROOT) {
  const ref = runNode(args, cwd);
  const nat = runNative(args, cwd);
  assert.equal(nat.status, ref.status, `${label}: exit code mismatch (native=${nat.status}, node=${ref.status})\nnative stderr:\n${nat.stderr}\nnode stderr:\n${ref.stderr}`);
  assert.equal(nat.stdout, ref.stdout, `${label}: stdout mismatch`);
  assert.equal(nat.stderr, ref.stderr, `${label}: stderr mismatch`);
  return { ref, nat };
}

function writeFile(root, rel, text) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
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

function makeScratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-docs-parity-"));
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
  assert.equal(stamped.status, 0, stamped.stderr);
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
  // Edit outside anchored section: still 0 stale
  writeFile(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n\n## QA перед вливанием\n\nТекст.\n\n## Other\n\nChanged.\n");
  assertParity(["--root", root], "unchanged anchor");

  // Edit inside anchored section and README.md: advisory stale, exit 0
  writeFile(root, "HANDBOOK.md", "# Handbook\n\n## Validation\n\nChecks.\n\n## QA перед вливанием\n\nОбновлено.\n\n## Other\n\nChanged.\n");
  writeFile(root, "README.md", "readme v2\n");
  const { ref } = assertParity(["--root", root], "stale advisory");
  assert.equal(ref.status, 0);

  // Complex errors: bad frontmatter, duplicate names, malformed escapes, counts, multiline markup, gone lock page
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

  const wNode = runNode(["--root", a, "--write"]);
  const wNat = runNative(["--root", b, "--write"]);
  assert.equal(wNat.status, wNode.status);
  assert.equal(wNat.stdout, wNode.stdout);
  assert.equal(wNat.stderr, wNode.stderr);
  assert.equal(fs.readFileSync(path.join(b, "docs/README.md"), "utf8"), fs.readFileSync(path.join(a, "docs/README.md"), "utf8"));
  assert.equal(fs.readFileSync(path.join(b, "docs/counts.md"), "utf8"), fs.readFileSync(path.join(a, "docs/counts.md"), "utf8"));

  // Second --write: counts already match
  const w2Node = runNode(["--root", a, "--write"]);
  const w2Nat = runNative(["--root", b, "--write"]);
  assert.equal(w2Nat.stdout, w2Node.stdout);
  assert.equal(w2Nat.stderr, w2Node.stderr);

  // Partial --stamp then full --stamp: compare lockfiles byte-for-byte
  const s1Node = runNode(["--root", a, "--stamp", "docs/counts.md"]);
  const s1Nat = runNative(["--root", b, "--stamp", "docs/counts.md"]);
  assert.equal(s1Nat.status, s1Node.status);
  assert.equal(s1Nat.stdout, s1Node.stdout);
  assert.equal(s1Nat.stderr, s1Node.stderr);
  assert.equal(fs.readFileSync(path.join(b, "docs/sources.lock.json"), "utf8"), fs.readFileSync(path.join(a, "docs/sources.lock.json"), "utf8"));

  const s2Node = runNode(["--root", a, "--stamp"]);
  const s2Nat = runNative(["--root", b, "--stamp"]);
  assert.equal(s2Nat.status, s2Node.status);
  assert.equal(s2Nat.stdout, s2Node.stdout);
  assert.equal(s2Nat.stderr, s2Node.stderr);
  assert.equal(fs.readFileSync(path.join(b, "docs/sources.lock.json"), "utf8"), fs.readFileSync(path.join(a, "docs/sources.lock.json"), "utf8"));
});

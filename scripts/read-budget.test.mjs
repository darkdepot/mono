import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { envWithoutPackRoot, resolveNativeBin, REPO_ROOT } from "./mono-parity.mjs";

const DELIVERY_SKILLS = ["delivery"];
const nativeEnv = resolveNativeBin({ label: "read-budget" });

const runReadBudget = (args, cwd = REPO_ROOT) =>
  spawnSync(nativeEnv.bin, ["read-budget", ...args], { cwd, env: envWithoutPackRoot(), encoding: "utf8" });

function measureReadBudget(root, { skills = DELIVERY_SKILLS, includeConditional = true } = {}) {
  const args = ["--root", root, "--json"];
  if (skills !== DELIVERY_SKILLS) args.push("--skill", skills[0]);
  if (!includeConditional) args.push("--mandatory");
  const res = runReadBudget(args);
  assert.equal(res.status, 0, res.stderr + res.stdout);
  return JSON.parse(res.stdout);
}

const nativeTest = (name, fn) => test(name, (t) => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  return fn(t);
});

function makeScratch(t) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-test-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const write = (name, content) => {
    const target = path.join(scratch, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  return { scratch, write };
}

nativeTest("read-budget handles recursive union, shared files, cycles, aliases, evals, and bare entries", (t) => {
  const { scratch, write } = makeScratch(t);
  const base = "Read first:\n\nRead now:\n1. `AGENTS.md`\n2. `<pack-root>/references/shared.md`\n\nRead when:\n- `<pack-root>/references/shared.md` — any condition.\n";
  write("AGENTS.md", "# fixture\n");
  write("references/shared.md", "Read `references/nested.md`.\n");
  write("references/nested.md", "Read `references/shared.md`.\n");
  write("skills/deploy/SKILL.md", "# Deploy fixture\n");
  for (const skill of DELIVERY_SKILLS) write(`skills/${skill}/SKILL.md`, base);

  const budget = measureReadBudget(scratch);
  assert.equal(budget.files.length, DELIVERY_SKILLS.length + 3);
  const sum = budget.files.reduce((value, entry) => value + fs.statSync(path.join(scratch, entry.path)).size, 0);
  assert.equal(budget.bytes, sum);
  assert.equal(budget.approximate_tokens, sum / 4);

  // Relative alias counts shared file once
  write("references/nested.md", "Read `references/./shared.md`.\n");
  assert.equal(measureReadBudget(scratch).files.length, DELIVERY_SKILLS.length + 3);
  write("references/nested.md", "Read `references/shared.md`.\n");

  // Nested conditional addition is included in full mode
  write("references/large.md", "x".repeat(4096));
  write("references/nested.md", "Read when:\n- `references/large.md` — conditional.\n");
  assert.ok(measureReadBudget(scratch).files.some((entry) => entry.path === "references/large.md"));
  write("references/nested.md", "Read `references/shared.md`.\n");

  // Pack-root evals input counts in a manual skill
  write("evals/manual.md", "# Recorded responses\n");
  write("skills/manual/SKILL.md", "Read now:\n1. `AGENTS.md`\n2. `<pack-root>/evals/manual.md`\n");
  assert.ok(measureReadBudget(scratch, { skills: ["manual"] }).files.some((entry) => entry.path === "evals/manual.md"));

  // Bare filename in a reading list is counted
  write("skills/delivery/large.md", "x".repeat(1024));
  write("skills/delivery/SKILL.md", `${base}- \`large.md\` — conditional.\n`);
  assert.ok(measureReadBudget(scratch).files.some((entry) => entry.path === "skills/delivery/large.md"));
  write("skills/delivery/SKILL.md", base);

  // Missing reading input warns without failing
  write("references/nested.md", "Read `references/missing.md`.\n");
  const missing = measureReadBudget(scratch);
  assert.ok(missing.warnings.some((item) => item.includes("missing reading input")));
});

nativeTest("read-budget CLI retains full composition across mandatory, conditional, inline, plain-path, and inline-tier reads", (t) => {
  const { scratch, write } = makeScratch(t);
  const base = "Read first:\n\nRead now:\n1. `AGENTS.md`\n2. `<pack-root>/references/shared.md`\n\nRead when:\n- `<pack-root>/references/shared.md` — any condition.\n";
  write("AGENTS.md", "# fixture\n");
  write("references/shared.md", "# shared\n");
  write("references/large.md", "x".repeat(1024));
  write("skills/deploy/SKILL.md", "# Deploy fixture\n");
  for (const skill of DELIVERY_SKILLS) write(`skills/${skill}/SKILL.md`, base);

  for (const [label, text] of [
    ["mandatory", base.replace("Read when:", "3. `<pack-root>/references/large.md`\n\nRead when:")],
    ["conditional", `${base}- \`<pack-root>/references/large.md\` — even if never true.\n`],
    ["inline", `${base}\nBefore proceeding, read\n[large](../../references/large.md).\n`],
    ["plain-path", `${base}\nFollow <pack-root>/references/large.md.\n`],
    ["inline-tier", `${base}\nRead when: \`<pack-root>/references/large.md\` — condition.\n`],
  ]) {
    write("skills/delivery/SKILL.md", text);
    const result = runReadBudget(["--root", scratch, "--advisory", "--json"]);
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.ok(parsed.files.some((entry) => entry.path === "references/large.md"), `${label}: missing references/large.md`);
  }
});

nativeTest("read-budget handles role links, fenced code blocks, Russian tiers, local references, symlink escapes, and skips ledger.md", (t) => {
  // State file ledger.md is skipped cleanly on the real orchestrator skill, and implicit root works from repo & subdir
  const orch = measureReadBudget(REPO_ROOT, { skills: ["orchestrator"] });
  assert.equal(orch.files.some((entry) => entry.path.endsWith("/ledger.md") || entry.path === "ledger.md"), false);
  assert.equal(orch.warnings.some((item) => item.includes("ledger.md")), false);
  for (const cwd of [REPO_ROOT, path.join(REPO_ROOT, "native")]) {
    const implicit = runReadBudget(["--advisory"], cwd);
    assert.equal(implicit.status, 0, implicit.stderr);
    assert.match(implicit.stdout, /^Read budget: \d+ bytes \/ ~[\d.]+ tokens; \d+ files$/m);
    assert.match(implicit.stdout, /^Deploy: \d+ bytes \/ ~[\d.]+ tokens; \d+ files$/m);
  }

  // Role links, fenced code blocks, Russian tiers, local references, and no fallback from missing local ref to root references/
  const { scratch, write } = makeScratch(t);
  write("skills/role-test/SKILL.md", "Resolve [role:code-review](model-policy.md#roles).\n\n```md\nRead `references/example.md`.\n```\n");
  write("skills/role-test/model-policy.md", "# Policy\n");
  write("references/example.md", "# Ignored\n");
  const roleRes = measureReadBudget(scratch, { skills: ["role-test"] });
  assert.deepEqual(
    roleRes.files.map((e) => e.path).sort(),
    ["skills/role-test/SKILL.md", "skills/role-test/model-policy.md"].sort(),
  );

  write("skills/idea/SKILL.md", "Прочитай сразу: `references/examples.md`.\nПрочитай, когда:\n- `<корень>/references/large.md`: перед записью.\n");
  write("skills/idea/references/examples.md", "# Примеры\n");
  write("references/large.md", "x".repeat(256));

  const all = measureReadBudget(scratch, { skills: ["idea"] });
  assert.ok(all.files.some((entry) => entry.path === "references/large.md"));
  const eager = measureReadBudget(scratch, { skills: ["idea"], includeConditional: false });
  assert.deepEqual(
    eager.files.map((entry) => entry.path).sort(),
    ["skills/idea/SKILL.md", "skills/idea/references/examples.md"].sort(),
  );

  write("references/examples.md", "# Wrong source\n");
  fs.unlinkSync(path.join(scratch, "skills/idea/references/examples.md"));
  const missingLocal = measureReadBudget(scratch, { skills: ["idea"], includeConditional: false });
  assert.ok(missingLocal.warnings.some((item) => item.includes("missing reading input")));
  assert.equal(missingLocal.files.some((entry) => entry.path === "references/examples.md"), false);

  // Symlink escape, corpus escape, missing deploy preserving primary stdout, and CLI errors
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-rb-outside-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outsideDir, "outside.md"), "outside\n");
  write("AGENTS.md", "a".repeat(128));
  write("skills/delivery/SKILL.md", "Read now:\n1. `AGENTS.md`\n\nRead when:\n- `<pack-root>/references/escape.md`\n- `../../../corpus-escape.md`\n");
  fs.symlinkSync(path.join(outsideDir, "outside.md"), path.join(scratch, "references/escape.md"));
  write("skills/deploy/SKILL.md", "# Deploy\n");
  const esc = runReadBudget(["--root", scratch, "--advisory"]);
  assert.equal(esc.status, 0, esc.stderr);
  assert.match(esc.stderr, /reading input escapes root: references\/escape\.md/);
  assert.match(esc.stderr, /reading input escapes corpus: \.\.\/\.\.\/\.\.\/corpus-escape\.md/);

  fs.unlinkSync(path.join(scratch, "skills/deploy/SKILL.md"));
  const noDeploy = runReadBudget(["--root", scratch, "--advisory"]);
  assert.equal(noDeploy.status, 1);
  assert.match(noDeploy.stdout, /^Read budget: /m);
  assert.match(noDeploy.stderr, /^Read budget: .*skills\/deploy\/SKILL\.md/m);

  for (const bad of [["--skill", "INVALID"], ["--root"], ["--unknown"]]) {
    assert.equal(runReadBudget(["--root", scratch, ...bad]).status, 1);
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DELIVERY_SKILLS,
  READ_BUDGET_MAX_BYTES,
  measureReadBudget,
  readingPaths,
} from "./read-budget.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts/read-budget.mjs");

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

test("measureReadBudget handles recursive union, shared files, cycles, aliases, evals, and bare entries", (t) => {
  const { scratch, write } = makeScratch(t);
  const base = "Read first:\n\nRead now:\n1. `AGENTS.md`\n2. `<pack-root>/references/shared.md`\n\nRead when:\n- `<pack-root>/references/shared.md` — any condition.\n";
  write("AGENTS.md", "# fixture\n");
  write("references/shared.md", "Read `references/nested.md`.\n");
  write("references/nested.md", "Read `references/shared.md`.\n");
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
  write("references/large.md", "x".repeat(READ_BUDGET_MAX_BYTES));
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

test("measureReadBudget CLI retains full composition across mandatory, conditional, inline, plain-path, and inline-tier reads", (t) => {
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
    const result = spawnSync(process.execPath, [SCRIPT, "--root", scratch, "--advisory", "--json"], { encoding: "utf8" });
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    assert.ok(parsed.files.some((entry) => entry.path === "references/large.md"), `${label}: missing references/large.md`);
  }
});

test("readingPaths handles role links, fenced code blocks, Russian tiers, local references, and skips ledger.md", (t) => {
  const paths = readingPaths("Resolve [role:code-review](model-policy.md#roles).\n\n```md\nRead `references/example.md`.\n```\n");
  assert.deepEqual(paths, ["model-policy.md"]);

  // State file ledger.md is skipped cleanly on the real orchestrator skill
  const orch = measureReadBudget(REPO_ROOT, { skills: ["orchestrator"] });
  assert.equal(orch.files.some((entry) => entry.path.endsWith("/ledger.md") || entry.path === "ledger.md"), false);
  assert.equal(orch.warnings.some((item) => item.includes("ledger.md")), false);

  // Russian tiers, local references, and no fallback from missing local ref to root references/
  const { scratch, write } = makeScratch(t);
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
});

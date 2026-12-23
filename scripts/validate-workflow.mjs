#!/usr/bin/env node

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHostVerificationTemp } from "./host-verification-sandbox.mjs";
import { recordProductCatalog, verificationMount } from "./decision-storage.mjs";
import { resolveRole, roleDefaults, requiredPairings } from "./runtime.mjs";
import { GREPTILE_MODES, packDefaults } from "./settings.mjs";
import { checkPlugin, resolveSkillPath } from "./validate-plugin.mjs";
import { measureReadBudget, readingPaths, READ_BUDGET_MAX_BYTES, DELIVERY_SKILLS } from "./read-budget.mjs";
import { RUSSIAN_STAGES, isRussianStage } from "./russian-stages.mjs";
import { renderAgentDefinition } from "./agent-launch.mjs";
import { loadCatalog } from './skills-catalog.mjs';
import { shardSections } from './test-fixtures/shard.mjs';
import {
  LOCK_SUFFIX, LOCK_FILENAMES, SNAPSHOT_DIR, SNAPSHOT_SUFFIX,
  GENERATED_MARKER, GENERATED_ATTR, TEST_DIRS, TEST_PATTERNS, TSHIRT_THRESHOLDS,
} from './change-size.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Fixture watchers and roles never read the real Claude login or start the real CLI.
process.env.MONO_CLAUDE_LOGIN_CHECK = "off";
// Only this process records section timings; nested validator runs must not overwrite them.
const SECTION_TIMINGS = process.env.MONO_SECTION_TIMINGS;
delete process.env.MONO_SECTION_TIMINGS;
function fixtureScratchParent() {
  if (process.platform === "darwin" && !verificationMount(fs.realpathSync(process.env.TMPDIR || os.tmpdir()))) {
    const dir = path.join(root, ".worktrees");
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
  }
  return os.tmpdir();
}
const validationStateRoot = fs.mkdtempSync(
  path.join(fixtureScratchParent(), "mono-workflow-validator-state-")
);
process.on("exit", () => {
  fs.rmSync(validationStateRoot, { recursive: true, force: true });
});
const failures = [];
const EXPECTED_SKILLS = [
  "check",
  "code-review",
  "deploy",
  "deliver",
  "design",
  "discovery",
  "handoff",
  "idea",
  "implement",
  "initiative",
  "issue",
  "orchestrate",
  "preflight",
  "qa",
  "research",
  "review",
  "ship",
  "tech-evaluation",
];

function read(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

function exists(relativePath) {
  return fs.existsSync(path.join(root, relativePath));
}

function fail(message) {
  failures.push(message);
}

const ORCHESTRATOR_MAIN_MAX_WORDS = 4000;
const ORCHESTRATOR_TOTAL_MAX_WORDS = 10000;

function countWords(text) {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function validateOrchestratorWordBudget() {
  const orchestrateDir = path.join(root, "skills", "orchestrate");
  const walkMd = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkMd(full);
    return entry.name.endsWith(".md") ? [path.relative(root, full).split(path.sep).join("/")] : [];
  });
  const files = walkMd(orchestrateDir).sort();
  let mainWords = 0;
  let totalWords = 0;
  for (const file of files) {
    const words = countWords(read(file));
    totalWords += words;
    if (file === "skills/orchestrate/SKILL.md") mainWords = words;
  }
  console.log(`Orchestrator word budget: SKILL.md ${mainWords}/${ORCHESTRATOR_MAIN_MAX_WORDS} words; total (${files.length} files) ${totalWords}/${ORCHESTRATOR_TOTAL_MAX_WORDS} words`);
  if (mainWords > ORCHESTRATOR_MAIN_MAX_WORDS) {
    console.warn(`warning: skills/orchestrate/SKILL.md exceeds ${ORCHESTRATOR_MAIN_MAX_WORDS} words (${mainWords})`);
  }
  if (totalWords > ORCHESTRATOR_TOTAL_MAX_WORDS) {
    console.warn(`warning: skills/orchestrate/ total exceeds ${ORCHESTRATOR_TOTAL_MAX_WORDS} words (${totalWords})`);
  }
}

function validateReadBudget() {
  try {
    const budget = measureReadBudget(root);
    for (const entry of budget.files) console.log(`read-budget ${entry.bytes} bytes ${entry.path}`);
    console.log(`Read budget: ${budget.bytes} bytes / ~${budget.approximate_tokens} tokens; ceiling ${READ_BUDGET_MAX_BYTES} bytes`);
    if (!budget.within_ceiling) console.warn("warning: Delivery reading corpus exceeds the byte ceiling");
    const deployBudget = measureReadBudget(root, { skills: ["deploy"] });
    if (!deployBudget.within_ceiling) console.warn("warning: Deploy reading corpus exceeds 13000 bytes");
    if (budget.files.some((entry) => entry.path.startsWith("references/rationale/"))) fail("Rationale entered delivery reading corpus");
    for (const stage of RUSSIAN_STAGES) {
      const budget = measureReadBudget(root, { skills: [stage], includeConditional: false });
      console.log(`${stage} mandatory read budget: ${budget.bytes} bytes`);
      if (budget.bytes > 20_480) console.warn(`warning: ${stage} mandatory reading corpus exceeds 20 KB`);
      if (stage !== "orchestrate" && budget.files.some(entry => /^(?:skills\/orchestrate\/references\/|references\/orchestration(?:-[a-z]+)?\.md$)/.test(entry.path))) fail(`${stage} eagerly reads orchestration policy`);
    }
  } catch (error) { fail(`Read budget: ${error.message}`); }
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) {
    if (/skills\/orchestrate\/references\/|orchestration(?:-[a-z]+)?\.md/.test(read(`skills/${skill}/SKILL.md`))) fail(`${skill}: phase names orchestrator reference`);
  }
  validateOrchestratorWordBudget();
}

function validateReadBudgetFixtures() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-"));
  const write = (name, content) => {
    const target = path.join(scratch, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const base = "Read first:\n\nRead now:\n1. `AGENTS.md`\n2. `<pack-root>/references/shared.md`\n\nRead when:\n- `<pack-root>/references/shared.md` — any condition.\n";
  const fixture = (name, action) => {
    try { action(); console.log(`PASS read-budget fixture: ${name}`); }
    catch (error) { fail(`read-budget fixture ${name}: ${error.message}`); }
  };
  const require = (truth, message) => { if (!truth) throw new Error(message); };
  fixture("Idea actual mandatory inputs and byte total", () => {
    const expected = ["skills/idea/SKILL.md"];
    const budget = measureReadBudget(root, { skills: ["idea"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Idea mandatory file set must stay minimal and keep examples, scout tasks, and initiative context conditional");
    const conditionalFiles = [
      "skills/idea/references/examples.md",
      "skills/idea/references/find-in-linear.md",
      "skills/idea/references/find-in-code.md",
      "skills/idea/references/initiative.md",
    ];
    requireMachineToken("skills/idea/references/initiative.md");
    const fullFiles = measureReadBudget(root, { skills: ["idea"] }).files.map(entry => entry.path);
    for (const conditional of conditionalFiles) {
      require(fullFiles.includes(conditional), `Idea conditional input must remain discoverable: ${conditional}`);
    }
    const total = expected.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    require(budget.bytes === total, "Idea actual mandatory byte total differs");
    const stage = read("skills/idea/SKILL.md");
    const launches = [...stage.matchAll(/```json\n([\s\S]*?)\n```/g)].map(match => JSON.parse(match[1]));
    const definitions = {
      "linear-scout": "<корень>/agents/linear-scout.md",
      "code-scout": "<корень>/agents/code-scout.md",
    };
    for (const token of ["reader", "subagent", "definitions", ...Object.keys(definitions), ...Object.values(definitions)]) requireMachineToken(token);
    require(launches.length === 1 && launches[0].reader === "subagent"
      && JSON.stringify(launches[0].definitions) === JSON.stringify(definitions),
      "Scout definition paths must belong to the subagent launch skeleton");
    const outsideLaunches = expected.map(file => read(file)).join("\n").replace(/```json\n[\s\S]*?\n```/g, "");
    require(!/agents\/[^\s`"<>]*\.md/.test(outsideLaunches)
      && !budget.files.some(entry => entry.path.startsWith("agents/")),
      "Scout definitions must occur only as subagent reads, never as Idea inputs");
  });
  fixture("Initiative actual mandatory inputs and byte total", () => {
    const expected = ["skills/initiative/SKILL.md"];
    const budget = measureReadBudget(root, { skills: ["initiative"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Initiative mandatory file set must exclude the conditional Linear record and project rules");
    const total = expected.reduce((sum, file) => Buffer.byteLength(read(file)) + sum, 0);
    require(budget.bytes === total, "Initiative actual mandatory byte total differs");
  });
  fixture("Research actual mandatory inputs and byte total", () => {
    const expected = ["skills/research/SKILL.md", "skills/research/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["research"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Research mandatory file set differs from the stage and its run reference");
    const total = expected.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    require(budget.bytes === total, "Research actual mandatory byte total differs");
  });
  fixture("Discovery actual mandatory inputs and byte total", () => {
    const expected = ["skills/discovery/SKILL.md", "skills/discovery/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["discovery"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Discovery mandatory file set differs from the stage and its entry reference");
    require(measureReadBudget(root, { skills: ["discovery"] }).files.some(entry => entry.path === "skills/discovery/references/examples.md"),
      "Discovery examples reference must remain a discoverable conditional input");
    const total = expected.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    require(budget.bytes === total, "Discovery actual mandatory byte total differs");
  });
  fixture("Design actual mandatory inputs and byte total", () => {
    const expected = ["skills/design/SKILL.md", "skills/design/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["design"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Design mandatory inputs must exclude conditional drawing, memory and approval references");
    const total = expected.reduce((sum, name) => sum + Buffer.byteLength(read(name)), 0);
    require(budget.bytes === total, "Design actual mandatory byte total differs");
  });
  fixture("Tech Evaluation actual mandatory inputs and byte total", () => {
    const expected = ["skills/tech-evaluation/SKILL.md", "skills/tech-evaluation/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["tech-evaluation"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Tech Evaluation mandatory file set differs from the stage and its entry reference");
    require(measureReadBudget(root, { skills: ["tech-evaluation"] }).files.some(entry => entry.path === "skills/tech-evaluation/references/examples.md"),
      "Tech Evaluation examples reference must remain a discoverable conditional input");
    const total = expected.reduce((sum, name) => sum + Buffer.byteLength(read(name)), 0);
    require(budget.bytes === total, "Tech Evaluation actual mandatory byte total differs");
  });
  fixture("Handoff actual mandatory inputs and byte total", () => {
    const expected = ["skills/handoff/SKILL.md", "skills/handoff/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["handoff"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Handoff mandatory file set differs from the stage and its entry reference");
    require(measureReadBudget(root, { skills: ["handoff"] }).files.some(entry => entry.path === "skills/handoff/references/examples.md"),
      "Handoff examples reference must remain a discoverable conditional input");
    const total = expected.reduce((sum, file) => sum + fs.statSync(path.join(root, file)).size, 0);
    require(budget.bytes === total, "Handoff actual mandatory byte total differs");
  });
  fixture("Issue actual mandatory inputs and byte total", () => {
    const expected = ["skills/issue/SKILL.md", "skills/issue/references/run.md"].sort();
    const budget = measureReadBudget(root, { skills: ["issue"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Issue mandatory file set differs from the stage and its entry reference");
    const total = expected.reduce((sum, file) => sum + Buffer.byteLength(read(file)), 0);
    require(budget.bytes === total, "Issue actual mandatory byte total differs");
  });
  fixture("Implement actual mandatory inputs and byte total", () => {
    const expected = ["skills/implement/SKILL.md", "skills/implement/references/start.md", "references/execution-quality.md"].sort();
    const budget = measureReadBudget(root, { skills: ["implement"], includeConditional: false });
    require(JSON.stringify(budget.files.map(entry => entry.path).sort()) === JSON.stringify(expected),
      "Implement mandatory file set differs from the stage, startup and engineering rules");
    const total = expected.reduce((sum, name) => sum + Buffer.byteLength(read(name)), 0);
    require(budget.bytes === total, "Implement actual mandatory byte total differs");
  });
  try {
    write("AGENTS.md", "# fixture\n");
    write("references/shared.md", "Read `references/nested.md`.\n");
    write("references/nested.md", "Read `references/shared.md`.\n");
    for (const skill of DELIVERY_SKILLS) write(`skills/${skill}/SKILL.md`, base);
    fixture("recursive union, shared once and cycles", () => {
      const budget = measureReadBudget(scratch);
      require(budget.files.length === DELIVERY_SKILLS.length + 3, "union must contain delivery skills plus three shared files");
      const sum = budget.files.reduce((value, entry) => value + fs.statSync(path.join(scratch, entry.path)).size, 0);
      require(sum === budget.bytes && budget.approximate_tokens === sum / 4, "byte/token accounting differs");
      require(budget.within_ceiling, "small corpus must pass");
    });
    write("references/large.md", "x".repeat(READ_BUDGET_MAX_BYTES));
    write("skills/deploy/SKILL.md", "# Deploy fixture\n");
    for (const [label, text] of [
      ["mandatory", base.replace("Read when:", "3. `references/large.md`\n\nRead when:")],
      ["conditional", base + "- `references/large.md` — even if never true.\n"],
      ["inline", base + "\nBefore proceeding, read\n[large](../../references/large.md).\n"],
      ["plain-path", base + "\nFollow references/large.md.\n"],
      ["inline-tier", base + "\nRead when: `references/large.md` — condition.\n"],
    ]) fixture(`${label} overrun succeeds in verification and retains the composition`, () => {
      write("skills/preflight/SKILL.md", text);
      const result = spawnSync(process.execPath, [path.join(root, "scripts/read-budget.mjs"), "--root", scratch, "--advisory", "--json"], { encoding: "utf8" });
      require(result.status === 0, `expected advisory success, got ${result.status}: ${result.stderr}`);
      const budget = JSON.parse(result.stdout);
      require(!budget.within_ceiling && budget.files.some((entry) => entry.path === "references/large.md"), "overrun omitted from the measured composition");
      write("skills/preflight/SKILL.md", base);
    });
    fixture("verification warns on a read-budget overrun and succeeds", () => {
      write("skills/preflight/SKILL.md", base + "- `references/large.md` — even if never true.\n");
      const result = spawnSync(process.execPath, [path.join(root, "scripts/read-budget.mjs"), "--root", scratch, "--advisory"], { encoding: "utf8" });
      write("skills/preflight/SKILL.md", base);
      require(result.status === 0 && /^Read budget: .*WARNING$/m.test(result.stdout), "verification must print the overrun without failing");
    });
    fixture("nested conditional addition is counted in the overrun", () => {
      write("references/nested.md", "Read when:\n- `references/large.md` — conditional.\n");
      require(!measureReadBudget(scratch).within_ceiling, "nested condition omitted");
      write("references/nested.md", "Read `references/shared.md`.\n");
    });
    fixture("relative aliases count a shared file once", () => {
      write("references/nested.md", "Read `references/./shared.md`.\n");
      require(measureReadBudget(scratch).files.length === DELIVERY_SKILLS.length + 3, "alias counted twice");
      write("references/nested.md", "Read `references/shared.md`.\n");
    });
    fixture("pack-root evaluation input counts in a manual skill", () => {
      write("evals/manual.md", "# Recorded responses\n");
      write("skills/manual/SKILL.md", "Read now:\n1. `AGENTS.md`\n2. `<pack-root>/evals/manual.md`\n");
      require(measureReadBudget(scratch, { skills: ["manual"] }).files.some(entry => entry.path === "evals/manual.md"), "evaluation input omitted");
    });
    fixture("bare filename in a reading list is counted", () => {
      write("skills/preflight/large.md", "x".repeat(READ_BUDGET_MAX_BYTES));
      write("skills/preflight/SKILL.md", base + "- `large.md` — conditional.\n");
      require(!measureReadBudget(scratch).within_ceiling, "bare list entry omitted");
      write("skills/preflight/SKILL.md", base);
    });
    fixture("missing reading input fails closed", () => {
      write("references/nested.md", "Read `references/missing.md`.\n");
      let error;
      try { measureReadBudget(scratch); } catch (caught) { error = caught; }
      require(error?.message.includes("missing reading input"), "missing input silently omitted");
      write("references/nested.md", "Read `references/shared.md`.\n");
    });
    fixture("role links, relative paths and code examples", () => {
      const paths = readingPaths("Resolve [role:code-review](model-policy.md#roles).\n\n```md\nRead `references/example.md`.\n```\n");
      require(paths.join() === "model-policy.md", "role or fenced-example parsing differs");
    });

    fixture("Russian tiers, local references and explicit pack root", () => {
      write("skills/idea/SKILL.md", "Прочитай сразу: `references/examples.md`.\nПрочитай, когда:\n- `<корень>/references/large.md`: перед записью.\n");
      write("skills/idea/references/examples.md", "# Примеры\n");
      const all = measureReadBudget(scratch, { skills: ["idea"] });
      require(!all.within_ceiling && all.files.some(entry => entry.path === "references/large.md"), "Russian conditional pack-root path omitted");
      const eager = measureReadBudget(scratch, { skills: ["idea"], includeConditional: false });
      require(eager.files.map(entry => entry.path).sort().join("|") === "skills/idea/references/examples.md|skills/idea/SKILL.md".split("|").sort().join("|"), "mandatory corpus includes conditional reads or misses local input");
      write("references/examples.md", "# Wrong source\n");
      fs.unlinkSync(path.join(scratch, "skills/idea/references/examples.md"));
      let error;
      try { measureReadBudget(scratch, { skills: ["idea"], includeConditional: false }); } catch (caught) { error = caught; }
      require(error?.message.includes("missing reading input"), "missing local input fell back to pack references");
    });
    fixture("unlisted stage rejects Russian read tiers", () => {
      write("skills/preflight/SKILL.md", "Прочитай сразу: `references/large.md`.\nПрочитай, когда:\n- `references/shared.md`: условие.\n");
      let error;
      try { measureReadBudget(scratch); } catch (caught) { error = caught; }
      require(error?.message.includes("Russian read tiers require a listed Russian stage"), "unlisted Russian reads silently omitted");
      write("skills/preflight/SKILL.md", base);
    });
    fixture("unlisted stage rejects Russian pack-root reads", () => {
      write("skills/preflight/SKILL.md", "Read now: `<корень>/references/large.md`.\n");
      let error;
      try { measureReadBudget(scratch); } catch (caught) { error = caught; }
      require(error?.message.includes("Russian pack-root paths require a listed Russian stage"), "unlisted Russian pack-root read silently omitted");
      write("skills/preflight/SKILL.md", base);
    });

  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}


function artifactContractPinError(pin) {
  if (!exists(pin.path)) return `Missing artifact contract adapter: ${pin.path}`;
  if (!read(pin.path).includes(pin.snippet)) {
    return `${pin.path} must apply the complete migrated contract rule range`;
  }
  return null;
}

function listSkillNames() {
  return fs
    .readdirSync(path.join(root, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function parseFrontmatter(text) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return null;
  const fields = {};
  let folded = null;
  for (const line of match[1].split("\n")) {
    if (folded && /^\s+\S/.test(line)) { fields[folded] += (fields[folded] ? " " : "") + line.trim(); continue; }
    folded = null;
    const field = line.match(/^([a-zA-Z0-9_-]+):\s*(.+)$/);
    if (field) {
      fields[field[1]] = /^[>|]-?$/.test(field[2]) ? "" : field[2].trim();
      if (/^[>|]-?$/.test(field[2])) folded = field[1];
    }
  }
  return fields;
}

function extractReadFirstEntries(text, file = "") {
  const now = (isRussianStage(file) ? /^(?:Read now|Прочитай сразу)(?:\s|:|$).*$/m : /^Read now(?:\s|:|$).*$/m).exec(text);
  const first = now ?? /^Read first:.*$/m.exec(text);
  if (!first) return { paths: [], malformedLines: [] };
  const paths = [];
  const malformedLines = [];
  const when = (isRussianStage(file) ? /^(?:Read when|Прочитай, когда)(?:\s|:|$)/m : /^Read when(?:\s|:|$)/m).exec(text.slice(first.index + first[0].length));
  const end = when ? first.index + first[0].length + when.index : text.length;
  const lines = text.slice(first.index, end).split("\n");
  let started = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    if (line === first[0]) {
      paths.push(...[...line.matchAll(/`([^`]+)`/g)].map(match => match[1]));
      continue;
    }
    const match = line.match(/^(?:\d+\.|-)\s+(.+)$/);
    if (!match) {
      if (started) break;
      continue;
    }
    started = true;
    const backtickedPaths = [...match[1].matchAll(/`([^`]+)`/g)].map((pathMatch) => pathMatch[1]);
    if (backtickedPaths.length === 0) malformedLines.push(line.trim());
    paths.push(...backtickedPaths);
  }

  return { paths, malformedLines };
}

function conditionalReadPaths(line, file = "") {
  const entry = (isRussianStage(file) ? /^-((?:\s+`[^`]+`,?)+)\s*(?:—|:)\s+\S/ : /^-((?:\s+`[^`]+`,?)+)\s*—\s+\S/).exec(line);
  return entry ? [...entry[1].matchAll(/`([^`]+)`/g)].map(match => match[1]) : null;
}

function validateReadFirstPath(referencedPath, from = "") {
  if (referencedPath === "AGENTS.md") return exists("AGENTS.md");
  if (/^(https?:|\/)/.test(referencedPath)) return false;
  if (referencedPath.startsWith("<корень>/") && !isRussianStage(from)) return false;
  const named = referencedPath.replace(/^<(?:корень|pack-root)>\//, "");
  if (/[$<>]/.test(named)) return false;
  if (referencedPath.startsWith("./") || referencedPath.startsWith("../")) return false;
  if (/^(skills|references|templates|scripts|evals)\//.test(named)) return fs.existsSync(resolveSkillPath(root, from, referencedPath));
  return false;
}

function runNode(args, options = {}) {
  const { env = {}, ...rest } = options;
  return execFileSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      MONO_WORKFLOW_STATE_ROOT: validationStateRoot,
      ...env,
    },
    ...rest,
  });
}

function expectCommandFailure(label, callback, expectedText) {
  try {
    callback();
    fail(`${label} unexpectedly passed`);
  } catch (error) {
    const output = `${error.stdout?.toString() || ""}\n${error.stderr?.toString() || ""}`;
    if (expectedText && !output.includes(expectedText)) {
      fail(`${label} failed with unexpected output; expected to include "${expectedText}"`);
    }
  }
}

function issueOnlyLaneActivationError(config) {
  const lane = config.issueOnlyLane;
  if (lane === undefined) return null;
  if (!lane || typeof lane !== "object" || Array.isArray(lane)) {
    return "issueOnlyLane must be an object";
  }
  // MONO-547: no switch; `enabled` is ignored, a set ownerPrincipal must be non-empty.
  if ("ownerPrincipal" in lane && (typeof lane.ownerPrincipal !== "string" || lane.ownerPrincipal.trim().length === 0)) {
    return "issueOnlyLane.ownerPrincipal must be a non-empty stable Linear user ID when set";
  }
  return null;
}

const PLUGIN_SCOUTS = ["linear-scout", "code-scout", "web-scout"];
function pluginAgentFaults(text, name, stageTemplate = false) {
  const allowed = ["name", "description", "model", "effort", ...(stageTemplate ? ["hooks"] : [])];
  const header = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!header) return ["missing agent frontmatter"];
  const lines = header[1].split("\n"), keys = lines.map(line => /^([A-Za-z][A-Za-z0-9_-]*):\s*.+$/.exec(line)?.[1]);
  if (keys.some(key => !allowed.includes(key)) || new Set(keys).size !== keys.length) return ["unknown, duplicate or malformed agent field"];
  const fields = parseFrontmatter(text), errors = [];
  if (fields.name !== name || !fields.description || fields.description.length < 20) errors.push("agent name/description invalid");
  if (stageTemplate ? fields.model !== "{{model}}" || fields.effort !== "{{effort}}" :
    fields.model !== undefined || fields.effort !== undefined) errors.push("agent model/effort must come from settings");
  if (!text.slice(header[0].length).trim()) errors.push("agent body missing");
  return errors;
}

// MONO-239: agent rules stay prose/review; only structure, exact names/flags and
// executable hook behavior are pinned. Do not resurrect stage-mode documents.
const STAGE_VOICE_FILES = [
  "skills/research/references/run.md", "skills/discovery/references/helpers.md",
  "skills/tech-evaluation/references/helpers.md", "skills/handoff/references/review.md",
  "skills/orchestrate/references/stages.md",
];
function stageTemplateFaults(text) {
  const faults = pluginAgentFaults(text, "mono-{{product}}-{{stage}}", true);
  const fields = parseFrontmatter(text);
  for (const token of ["hooks", "PreToolUse", "Agent|Task", "command", "type", "{{model}}", "{{effort}}",
    "{{hook_path}}", "{{linear_scout}}", "{{code_scout}}", "{{web_scout}}", "mono-{{product}}-{{stage}}"]) requireMachineToken(token);
  try {
    const hooks = JSON.parse(fields?.hooks);
    const entries = hooks.PreToolUse;
    if (Object.keys(hooks).length !== 1 || !Array.isArray(entries) || entries.length !== 1
      || entries[0].matcher !== "Agent|Task" || entries[0].hooks?.length !== 1
      || entries[0].hooks[0].type !== "command"
      || entries[0].hooks[0].command !== 'node "{{hook_path}}" "{{linear_scout}}" "{{code_scout}}" "{{web_scout}}"') faults.push("stage template helper hook invalid");
  } catch { faults.push("stage template helper hook malformed"); }
  return faults;
}
// The standalone hook reads only argv and stdin. Keep observations private
// to one scratch copy and one AE6 call. A change to the executable, cases,
// or their harness runs the whole CLI matrix again.
function stageHookCases(base, observed = null) {
  const hook = path.join(base, "templates/stage-helper-hook.mjs");
  const cases = [
    ["allowed scout", ["mono-product-discovery-code"], {tool_input:{subagent_type:"mono-product-discovery-code"}}, 0],
    ["foreign scout", ["mono-product-discovery-code"], {tool_input:{subagent_type:"mono-other-code"}}, 2],
    ["Explore denied", ["mono-product-discovery-code"], {tool_input:{subagent_type:"Explore"}}, 2],
    ["general-purpose denied", ["mono-product-discovery-code"], {tool_input:{subagent_type:"general-purpose"}}, 2],
    ["missing type", ["mono-product-discovery-code"], {tool_input:{}}, 2],
    ["empty allowlist", [], {tool_input:{subagent_type:"Explore"}}, 2],
    ["wildcard denied", ["*"], {tool_input:{subagent_type:"Explore"}}, 2],
    ["malformed input", ["mono-product-discovery-code"], "{", 2],
  ];
  const digest = createHash("sha256").update(fs.readFileSync(hook))
    .update(JSON.stringify([hook, process.execPath, cases, stageHookCases.toString()])).digest("hex");
  if (observed?.digest === digest && observed.results?.length === cases.length)
    return { cases, digest, results: observed.results };
  const results = cases.map(([, names, input]) => {
    const { status, stderr } = spawnSync(process.execPath, [hook, ...names], {
      cwd: base, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8",
    });
    return { status, stderr };
  });
  return { cases, digest, results };
}

function validateStageDelegation() {
  const launchReference = "second-voice.md";
  requireMachineToken(launchReference);
  for (const file of STAGE_VOICE_FILES) {
    if (!read(file).includes(launchReference)) fail(`${file}: missing shared Second Voice launch reference`);
  }
  const file = "templates/stage-agent.md", text = read(file);
  for (const fault of stageTemplateFaults(text)) fail(`${file}: ${fault}`);
  for (const [label, altered] of [
    ["fixed model", text.replace("{{model}}", "inherit")],
    ["tool allowlist", text.replace("---\n", "---\ntools: Read\n")],
    ["tool denylist", text.replace("---\n", "---\ndisallowedTools: Bash\n")],
    ["broad helper matcher", text.replace("Agent|Task", "Agent")],
    ["missing hook path", text.replace("{{hook_path}}", "relative-hook")],
    ["unknown field", text.replace("---\n", "---\npermissionMode: bypassPermissions\n")],
  ]) if (!stageTemplateFaults(altered).length) fail(`stage template ${label} fixture passed`);
  // Only AE6's inner document checks receive an observation of this exact
  // hook. Always re-evaluate the assertions, even on an unchanged copy.
  const observed = process.argv.includes("--document-skeleton-only") && process.argv.includes("--ae6-hook-observations")
    ? JSON.parse(fs.readFileSync(0, "utf8")) : null;
  const { cases, results } = stageHookCases(root, observed);
  for (const [index, [label, , , status]] of cases.entries()) {
    const result = results[index];
    if (result.status !== status || (status === 2 && !result.stderr.trim())) fail(`stage helper hook fixture: ${label}`);
  }
  // Skeleton replaces the deleted mode-heading and provenance pins. Meaning
  // (Idea exclusion, owner-session boundary, two start cases) remains in review.
  const section = documentSection(read("references/owner-dialog.md"), "Владелец из задания запуска");
  for (const token of ["Idea", "by=owner", "by=orchestrator"]) {
    requireMachineToken(token);
    if (!section?.join("\n").includes(token)) fail(`owner-dialog launch-context skeleton missing ${token}`);
  }
  console.log("PASS stage delegation: shared Second Voice launch, template and helper-hook fixtures");
}

function validateStageDialogueRules() {
  // Former host-tool presence pins are retired. References route every stage to
  // one dialogue owner; native text fixtures enforce the no-window invariant.
  for (const stage of ["initiative", "idea", "research", "discovery", "design", "tech-evaluation", "handoff", "orchestrate"]) {
    requireMachineToken("owner-dialog.md");
    if (!read(`skills/${stage}/SKILL.md`).includes("owner-dialog.md"))
      fail(`stage dialogue reference missing: ${stage}`);
  }
  requireMachineToken("Вопрос: «");
  for (const error of labeledQuestionErrors(root)) fail(error);
  validateLabeledQuestionFixture();
}
// A stage asks in plain text with its advice; the retired form was a
// «Вопрос: «…»» line followed by a list of option labels «- label: gain / cost».
function labeledQuestionErrors(base) {
  const errors = [], walk = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(path.join(directory, entry.name)) : entry.name.endsWith(".md") ? [path.join(directory, entry.name)] : []);
  for (const stage of RUSSIAN_STAGES) {
    const directory = path.join(base, "skills", stage);
    if (!fs.existsSync(directory)) continue;
    for (const file of walk(directory).sort()) {
      const lines = fs.readFileSync(file, "utf8").split("\n"), name = path.relative(base, file).split(path.sep).join("/");
      lines.forEach((line, index) => {
        if (!/^\s*(?:>\s*)?Вопрос:\s*«/.test(line)) return;
        const next = lines.slice(index + 1).find(candidate => candidate.replace(/^\s*>?\s*/, "").trim());
        if (next && /^\s*(?:>\s*)?[-*] [^:]+: .*\/.*/.test(next)) errors.push(`${name}: stage question uses the retired «Вопрос: «…»» form with option labels`);
      });
    }
  }
  return errors;
}
function validateLabeledQuestionFixture() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-labeled-question-"));
  const file = path.join(scratch, "skills/idea/references/examples.md");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "> Советую дополнить: тема та же. Куда запишем?\n\nВопрос: «Куда?» в прозе без списка.\n");
    if (labeledQuestionErrors(scratch).length) fail("labeled question fixture: a plain question must pass");
    fs.writeFileSync(file, "Вопрос: «Куда запишем?»\n- Дополнить: одна история / шире рамка\n- Новый: своя история / два проекта\n");
    if (!labeledQuestionErrors(scratch).some(error => error.startsWith("skills/idea/references/examples.md:"))) fail("labeled question fixture: the retired form must fail with its file name");
    console.log("PASS labeled question fixtures: plain question passes, retired label form fails");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function validatePluginAgents() {
  for (const name of PLUGIN_SCOUTS) {
    const file = `agents/${name}.md`;
    if (!exists(file)) { fail(`Missing plugin agent: ${file}`); continue; }
    const text = read(file);
    for (const error of pluginAgentFaults(text, name)) fail(`${file}: ${error}`);
    for (const field of ["hooks", "mcpServers", "permissionMode", "tools", "disallowedTools", "unknownField"]) {
      const altered = text.replace("---\n", `---\n${field}: forbidden\n`);
      if (!pluginAgentFaults(altered, name).length) fail(`${file}: forbidden-field fixture ${field} passed`);
    }
    for (const field of ["model", "effort"]) {
      if (!pluginAgentFaults(text.replace("---\n", `---\n${field}: inherit\n`), name).length) fail(`${file}: fixed route fixture passed`);
    }
  }
}

function validateSkills() {
  const skills = listSkillNames();
  const skillSet = new Set(skills);

  for (const expectedSkill of EXPECTED_SKILLS) {
    if (!skillSet.has(expectedSkill)) fail(`Missing expected core skill: ${expectedSkill}`);
  }

  for (const skill of skills) {
    if (!EXPECTED_SKILLS.includes(skill)) fail(`Unexpected linear skill: ${skill}`);
  }

  for (const skill of skills) {
    const relativePath = `skills/${skill}/SKILL.md`;
    if (!exists(relativePath)) {
      fail(`Missing ${relativePath}`);
      continue;
    }

    const text = read(relativePath);
    const frontmatter = parseFrontmatter(text);
    if (!frontmatter) {
      fail(`${relativePath} must start with YAML frontmatter`);
    } else {
      if (frontmatter.name !== skill) fail(`${relativePath} frontmatter name must be ${skill}`);
      if (!frontmatter.description || frontmatter.description.length < 20) {
        fail(`${relativePath} needs a useful frontmatter description`);
      }
    }

    if (!(isRussianStage(relativePath) ? /^(?:Read first:|Прочитай сразу:)/m : /^Read first:/m).test(text)) fail(`${relativePath} missing Read first section`);

    const { paths: readFirstPaths, malformedLines } = extractReadFirstEntries(text, relativePath);
    for (const malformedLine of malformedLines) {
      fail(`${relativePath} has malformed Read first entry: ${malformedLine}`);
    }
    for (const referencedPath of readFirstPaths) {
      if (!validateReadFirstPath(referencedPath, relativePath)) {
        fail(`${relativePath} has broken Read first path: ${referencedPath}`);
      }
    }

    if (text.length < 900) fail(`${relativePath} looks too small to be an executable source skill`);
  }
}

function retiredAdapterReferenceAllowed(relativePath) {
  return (
    relativePath === "CHANGELOG.md" ||
    relativePath === "scripts/validate-workflow.mjs"
  );
}

function hasRetiredAdapterReference(body) {
  // The exact PRD approval marker names a record, not a retired skill.
  return /mono-(?:project|prd|spec)(?:\/SKILL\.md)?/.test(body.replaceAll("mono-prd: approved", ""));
}

function validateRetiredAdapterReferenceAllowlist() {
  for (const [name, body, expected] of [
    ["prd-approval-record", "mono-prd: approved project=<uuid>", false],
    ["prd-approval-reference", "`mono-prd: approved`", false],
    ["retired-prd-adapter", "mono-prd/SKILL.md", true],
    ["retired-project-adapter", "mono-project", true],
    ["retired-spec-adapter", "mono-spec", true],
    ["approval-with-retired-adapter", "mono-prd: approved\nmono-prd/SKILL.md", true],
  ]) {
    if (hasRetiredAdapterReference(body) !== expected) fail(`Retired adapter fixture ${name} failed`);
  }
  if (retiredAdapterReferenceAllowed("README.md")) {
    fail("Retired adapter reference allowlist must reject active documentation");
  }
  if (!retiredAdapterReferenceAllowed("CHANGELOG.md")) {
    fail("Retired adapter reference allowlist must preserve historical changelog entries");
  }

  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
  for (const relativePath of files) {
    if (!exists(relativePath) || retiredAdapterReferenceAllowed(relativePath)) continue;
    // `git ls-files` reports a nested repository — a linked worktree or a
    // submodule — as one directory entry, and `exists` accepts it, so reading
    // it raises EISDIR. Only a regular file carries text to scan.
    if (!fs.statSync(path.join(root, relativePath)).isFile()) continue;
    const body = read(relativePath);
    if (hasRetiredAdapterReference(body)) {
      fail(
        `${relativePath} references a retired Project/PRD/Tech Spec adapter outside the historical migration allowlist`
      );
    }
  }
}

function forEachMarkdownLine(text, visit) {
  let fence = null;
  for (const rawLine of text.split("\n")) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2];
      if (fence === null) {
        // An opening fence may carry an info string, except that a backtick
        // fence's info string may not contain a backtick; such a line is
        // ordinary content and falls through to the parsing below.
        if (marker[0] !== "`" || !info.includes("`")) {
          fence = marker;
          continue;
        }
      } else {
        // A CLOSING fence carries no info string. ```js inside a ``` block is
        // content, not a close — treating it as one would end the block early
        // and expose the example's headings as real map coverage.
        if (marker[0] === fence[0] && marker.length >= fence.length && info.trim() === "") {
          fence = null;
        }
        continue;
      }
    }
    if (fence !== null) continue;
    visit(rawLine);
  }
}

// Handbook validation is document structure and link addressability, never rule semantics.
const README_SECTIONS = ["Workflow", "Gates", "Roles and Decisions", "Cost", "Plugin Installation", "Project Config", "Owner Rules", "Skills", "Documentation Map", "Principles", "Validation"];

function markdownHeadings(text) {
  const headings = [];
  const slugs = new Set();
  forEachMarkdownLine(text.replace(/<!--[\s\S]*?-->/g, ""), (line) => {
    const match = /^(#{1,6}) +(.+?)\s*#*\s*$/.exec(line);
    if (!match) return;
    const title = match[2];
    const base = title.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .toLowerCase().replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, "").replace(/ /g, "-");
    let slug = base, suffix = 0;
    while (slugs.has(slug)) slug = `${base}-${++suffix}`;
    slugs.add(slug);
    headings.push({ level: match[1].length, title, slug });
  });
  return headings;
}

function validateReadme() {
  const headingCommentFixture = markdownHeadings("## Before\n<!--\n## Hidden\n-->\n<!<!-- x -->--\n## After\n");
  if (JSON.stringify(headingCommentFixture.map(({ title, slug }) => [title, slug])) !== JSON.stringify([["Before", "before"], ["After", "after"]])) {
    fail("heading-comment fixture must preserve visible headings without reparsing delimiter punctuation");
  }
  const ownerRuleCommentFixture = "## Owner Rules\n<!--\n- **K-01.** Visible [link](visible.md)\n## Next\n";
  const visibleRuleLines = documentSection(ownerRuleCommentFixture, "Owner Rules");
  if (JSON.stringify(visibleRuleLines?.filter((line) => line.startsWith("- "))) !== JSON.stringify(["- **K-01.** Visible [link](visible.md)"])) {
    fail("owner-rule-comment fixture must keep only the visible rule");
  }
  const text = read("HANDBOOK.md");
  const headings = markdownHeadings(text);
  for (const title of README_SECTIONS) {
    requireMachineToken(title);
    if (headings.filter((h) => h.level === 2 && h.title === title).length !== 1) {
      fail(`HANDBOOK.md: missing or duplicate required section ${title}`);
    }
  }
  const lines = documentSection(text.replace(/<!--[\s\S]*?-->/g, ""), "Owner Rules") || [];
  const seen = new Set();
  const targets = new Map();
  for (const line of lines) {
    if (!line.startsWith("- ")) continue;
    const entry = /^- \*\*(K-\d{2})\.\*\*\s+(.+)$/.exec(line);
    if (!entry) { fail(`HANDBOOK.md: malformed rule entry ${line.slice(0, 40)}`); continue; }
    const [, id, body] = entry;
    if (seen.has(id)) fail(`HANDBOOK.md: duplicate rule ${id}`);
    seen.add(id);
    const links = [...body.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)];
    if (links.length === 0) fail(`HANDBOOK.md ${id}: missing rule link`);
    for (const [, href] of links) {
      try {
        const parts = href.split("#");
        if (parts.length !== 2) throw new Error("link needs a file and section");
        const file = decodeURIComponent(parts[0]), anchor = decodeURIComponent(parts[1]);
        if (!file || !anchor || path.isAbsolute(file) || file.includes("\\") || file.split("/").includes("..") || !file.endsWith(".md")) throw new Error("link must name a repository Markdown file and section");
        const absolute = path.join(root, file);
        if (!fs.lstatSync(absolute).isFile() || !fs.realpathSync(absolute).startsWith(fs.realpathSync(root) + path.sep)) throw new Error("target must be a regular repository file");
        if (!targets.has(file)) targets.set(file, new Set(markdownHeadings(read(file)).map((h) => h.slug)));
        if (!targets.get(file).has(anchor)) throw new Error("no such section");
      } catch (error) { fail(`HANDBOOK.md ${id}: ${href}: ${error.message}`); }
    }
  }
  for (let n = 1; n <= 34; n++) {
    const id = `K-${String(n).padStart(2, "0")}`;
    if (!seen.has(id)) fail(`HANDBOOK.md: missing rule ${id}`);
    seen.delete(id);
  }
  for (const id of seen) fail(`HANDBOOK.md: unexpected rule ${id}`);
}

function validateArtifactContractParity() {
  const indexPath = "references/artifact-contracts.md";
  const missingAdapterFixturePath = "skills/__missing-adapter-fixture__/SKILL.md";
  const missingAdapterFixtureError = artifactContractPinError({
    path: missingAdapterFixturePath,
    snippet: "unused fixture snippet",
  });
  if (missingAdapterFixtureError !== `Missing artifact contract adapter: ${missingAdapterFixturePath}`) {
    fail("Artifact contract adapter missing-file fixture must return a controlled validation failure");
  }
  const artifacts = {
    project: {
      prefix: "PC",
      contractPath: "references/contracts/project.md",
      ledgerSourcePath: "references/contracts/project.md",
      templatePath: "templates/project.md",
      contractFingerprint: "90856509f956e37850eaaac160599ef0b2f4969156c9e2746783296b76cd942c",
      contractConsumers: [
        "skills/initiative/SKILL.md",
        "skills/idea/SKILL.md",
        "skills/research/SKILL.md",
        "skills/handoff/SKILL.md",
      ],
    },
    prd: {
      prefix: "PR",
      contractPath: "references/contracts/prd.md",
      ledgerSourcePath: "references/contracts/prd.md",
      templatePath: "templates/prd.md",
      contractFingerprint: "52199926dc91aa59cf5b2e6a7a857d306cef4674ecac6e928778126a9b0dee91",
      contractConsumers: [
        "skills/discovery/SKILL.md",
        "skills/handoff/SKILL.md",
        "skills/ship/SKILL.md",
      ],
    },
    "tech-spec": {
      prefix: "TS",
      contractPath: "references/contracts/tech-spec.md",
      ledgerSourcePath: "references/contracts/tech-spec.md",
      templatePath: "templates/tech-spec.md",
      contractFingerprint: "613c51ed55647f99e01825bd7ea1db497fda20d749274d59239a3a0d7ecb7f05",
      contractConsumers: [
        "skills/handoff/SKILL.md",
        "skills/ship/SKILL.md",
      ],
    },
    issue: {
      prefix: "IS",
      contractPath: "references/contracts/issue.md",
      ledgerSourcePath: "references/contracts/issue.md",
      templatePath: "templates/issue.md",
      contractFingerprint: "389497cf3ee742337782271888f25f3d7f961bc611c1def6c71529ac37d05948",
      contractConsumers: ["skills/issue/SKILL.md", "skills/handoff/SKILL.md"],
    },
  };

  if (!exists(indexPath)) {
    fail(`Missing artifact contract index: ${indexPath}`);
    return;
  }

  const index = read(indexPath);
  const ledgerRows = new Map();
  const ledgerRuleOwners = new Map();
  const definedIds = new Map();

  for (const [artifact, config] of Object.entries(artifacts)) {
    const contractLink = `[${artifact}](contracts/${artifact}.md)`;
    if (!index.includes(contractLink)) fail(`${indexPath} missing contract link ${contractLink}`);

    if (!exists(config.contractPath)) {
      fail(`Missing artifact contract: ${config.contractPath}`);
      continue;
    }

    const contract = read(config.contractPath);
    if (config.contractFingerprint) {
      const actualContractFingerprint = createHash("sha256").update(contract).digest("hex");
      if (actualContractFingerprint !== config.contractFingerprint) {
        fail(`${config.contractPath} normative contract fingerprint changed; update its migrated pin`);
      }
      for (const consumerPath of config.contractConsumers) {
        if (!exists(consumerPath)) {
          fail(`Missing artifact contract consumer: ${consumerPath}`);
          continue;
        }
        const consumer = read(consumerPath);
        const { paths } = extractReadFirstEntries(consumer, consumerPath);
        if (isRussianStage(consumerPath)) {
          const tier = readTierBounds(consumer, consumerPath);
          if (tier) for (const line of consumer.slice(tier.start, tier.end).split("\n")) {
            paths.push(...(conditionalReadPaths(line, consumerPath) ?? []));
          }
        }
        if (!paths.some(named => resolveSkillPath(root, consumerPath, named) === path.join(root, config.contractPath))) {
          fail(`${consumerPath} must read ${config.contractPath} as its normative artifact source`);
        }
      }
      if (config.adapterContractPin) {
        const pinError = artifactContractPinError(config.adapterContractPin);
        if (pinError) fail(pinError);
      }
    } else {
      if (!exists(config.sourcePath)) {
        fail(`Missing artifact contract source: ${config.sourcePath}`);
        continue;
      }
      const sourceLines = read(config.sourcePath).replace(/\r\n?/g, "\n").split("\n");
      const anchoredSource = [];
      for (const anchor of config.anchors) {
        const [startToken, endToken = startToken] = String(anchor).split("-");
        const start = Number(startToken);
        const end = Number(endToken);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > sourceLines.length) {
          fail(`${config.sourcePath}:${anchor} is not a valid source anchor`);
          continue;
        }
        anchoredSource.push(`${anchor}\n${sourceLines.slice(start - 1, end).join("\n")}`);
      }
      const actualSourceFingerprint = createHash("sha256").update(anchoredSource.join("\n---\n")).digest("hex");
      if (actualSourceFingerprint !== config.sourceFingerprint) {
        fail(`${config.sourcePath} normative source content fingerprint changed; update its contract and parity ledger`);
      }
    }
    const relativeTemplatePath = `../../${config.templatePath}`;
    const templateLink = `[${config.templatePath}](${relativeTemplatePath})`;
    if (!contract.includes(templateLink)) fail(`${config.contractPath} must link ${config.templatePath}`);
    if (contract.includes("```")) fail(`${config.contractPath} must link templates instead of copying fenced template content`);

    const rulePattern = new RegExp(`^## (${config.prefix}-\\d{3}) — .+$`, "gm");
    for (const match of contract.matchAll(rulePattern)) {
      const ruleId = match[1];
      if (definedIds.has(ruleId)) {
        fail(`Duplicate artifact contract rule ID ${ruleId} in ${definedIds.get(ruleId)} and ${config.contractPath}`);
      } else {
        definedIds.set(ruleId, config.contractPath);
      }
    }
  }

  const ledgerPattern = /^\| `([^`]+)` \| `((?:PC|PR|TS|IS)-\d{3})` \| ([^|]+) \|[ \t]*$/gm;
  for (const match of index.matchAll(ledgerPattern)) {
    const [, sourceAnchor, ruleId, consumers] = match;
    if (ledgerRows.has(sourceAnchor)) fail(`Duplicate parity ledger source anchor ${sourceAnchor}`);
    if (ledgerRuleOwners.has(ruleId)) {
      fail(`Duplicate parity ledger rule ID ${ruleId} for ${ledgerRuleOwners.get(ruleId)} and ${sourceAnchor}`);
    } else {
      ledgerRuleOwners.set(ruleId, sourceAnchor);
    }
    ledgerRows.set(sourceAnchor, { ruleId, consumers: consumers.trim() });
  }

  for (const config of Object.values(artifacts)) {
    const ruleIds = [...definedIds.entries()]
      .filter(([ruleId, contractPath]) => contractPath === config.contractPath && ruleId.startsWith(`${config.prefix}-`))
      .map(([ruleId]) => ruleId)
      .sort();
    const sourceAnchors = config.ledgerSourcePath
      ? ruleIds.map((ruleId) => `${config.ledgerSourcePath}#${ruleId}`)
      : config.legacyAnchors.map((anchor) => `${config.legacySourcePath}:${anchor}`);
    for (const [anchorIndex, sourceAnchor] of sourceAnchors.entries()) {
      const expectedRuleId = `${config.prefix}-${String(anchorIndex + 1).padStart(3, "0")}`;
      const row = ledgerRows.get(sourceAnchor);
      if (!row) {
        fail(`${indexPath} missing parity ledger row for ${sourceAnchor}`);
        continue;
      }
      if (!definedIds.has(row.ruleId)) fail(`${sourceAnchor} maps to undefined rule ID ${row.ruleId}`);
      if (row.ruleId !== expectedRuleId) {
        fail(`${sourceAnchor} maps to ${row.ruleId}; expected rule ID ${expectedRuleId}`);
      }
      if (!row.ruleId.startsWith(`${config.prefix}-`)) {
        fail(`${sourceAnchor} must map to a ${config.prefix}-* rule ID, got ${row.ruleId}`);
      }
      if (!/`[^`]+`/.test(row.consumers)) fail(`${sourceAnchor} must name at least one consumer`);
    }
  }

  for (const sourceAnchor of ledgerRows.keys()) {
    const known = Object.values(artifacts).some((config) => {
      if (config.ledgerSourcePath) {
        return sourceAnchor.startsWith(`${config.ledgerSourcePath}#${config.prefix}-`);
      }
      return config.legacyAnchors.some(
        (anchor) => sourceAnchor === `${config.legacySourcePath}:${anchor}`
      );
    });
    if (!known) fail(`${indexPath} has unexpected parity ledger source anchor ${sourceAnchor}`);
  }

  const mappedIds = new Set([...ledgerRows.values()].map((row) => row.ruleId));
  for (const [ruleId, contractPath] of definedIds) {
    if (!mappedIds.has(ruleId)) fail(`${contractPath} defines unmapped rule ID ${ruleId}`);
  }
}

function validateRepairAndRoutingContract() {
  const repairContractPath = "references/repair-machine.md";
  if (!exists(repairContractPath)) {
    fail(`Missing repair-machine contract: ${repairContractPath}`);
    return;
  }

  const repairContract = read(repairContractPath);
  const classificationFixtures = [
    ["typo-or-format", "1"],
    ["how-only", "2"],
    ["requirement", "3"],
    ["acceptance", "3"],
    ["non-goal", "3"],
    ["risk", "3"],
    ["issue-set", "3"],
    ["visible-behavior", "3"],
    ["ambiguous", "3"],
  ];
  for (const [fixture, expectedClass] of classificationFixtures) {
    const rowPattern = new RegExp(
      "^\\| `" + fixture + "` \\| [^\\n]+ \\| `" + expectedClass + "` \\|",
      "m"
    );
    if (!rowPattern.test(repairContract)) {
      fail(`Repair classification fixture ${fixture} must resolve to class ${expectedClass}`);
    }
  }

  const routingOverlapFixtures = [
    ["existing-project-pre-ship-drift", "mono:ship"],
    ["issue-only-body-edit", "mono:issue"],
    ["existing-project-targeted-repair", "mono:handoff repair"],
    ["prd-before-package-approval", "mono:discovery"],
  ];
  for (const [fixture, expectedOwner] of routingOverlapFixtures) {
    const rowPattern = new RegExp(
      "^\\| `" + fixture + "` \\| [^\\n]+ \\| `" + expectedOwner + "` \\|",
      "m"
    );
    if (!rowPattern.test(repairContract)) {
      fail(`Repair routing overlap fixture ${fixture} must resolve to ${expectedOwner}`);
    }
  }

}

function writeLegacyProjectConfig(repo) {
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".agents", "linear-workflow.config.md"),
    `# Linear Workflow Consumer Config

- Consumer: Fixture
- Linear team: Fixture
- Linear-facing Project, PRD, Tech Spec, Issue, and comment language: Russian
- Repo docs and code comments language: English
- Autoreview helper: Required installed \`autoreview\` skill/helper in the agent runtime.
- Artifact roots: docs/discovery, docs/reviews
- Implementation workflow: compound-engineering:ce-work
- Ship workflow: gstack ship
- Documentation workflow: None
- Review feedback workflow: compound-engineering:ce-resolve-pr-feedback
- Deploy workflow: legacy deploy command
`
  );
}

function validateProjectConfigBehavior() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mono-workflow-project-"));
  try {
    fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Fixture Project\n");
    writeLegacyProjectConfig(repo);
    fs.mkdirSync(path.join(repo, ".agents", "skills", "linear-review"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "skills", "linear-review", "SKILL.md"), "legacy\n");
    fs.mkdirSync(path.join(repo, ".claude", "skills", "linear-review"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".claude", "skills", "linear-review", "SKILL.md"), "legacy\n");
    fs.writeFileSync(path.join(repo, ".agents", "linear-workflow-check.mjs"), "legacy\n");
    fs.writeFileSync(path.join(repo, ".agents", "linear-workflow.lock.json"), "{}\n");
    fs.mkdirSync(path.join(repo, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "workflows", "update-linear-workflow.yml"), "legacy\n");
    fs.writeFileSync(path.join(repo, ".github", "workflows", "update-linear-agent-workflow.yml"), "legacy\n");

    runNode(["scripts/project-config.mjs", "--repo", repo, "--write", "--clean"]);

    const configPath = path.join(repo, ".agents", "mono-workflow.config.json");
    if (!fs.existsSync(configPath)) fail("project-config must write JSON config");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (config.projectName !== "Fixture") fail("project-config must preserve legacy Consumer as projectName");
    if (config.linearTeam !== "Fixture") fail("project-config must preserve legacy Linear team");
    if (JSON.stringify(config.artifactRoots) !== JSON.stringify(["docs/discovery", "docs/reviews"])) {
      fail("project-config must migrate legacy Artifact roots");
    }
    if (config.workflows.ship !== "gstack ship") fail("project-config must migrate Ship workflow");
    if (config.workflows.deploy !== "legacy deploy command") fail("project-config must migrate Deploy workflow");

    config.deployApproval = "risky-only";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);

    config.deployApproval = "monthly";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);
    config.deployApproval = "always";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

    config.issueOnlyLane = { enabled: true, ownerPrincipal: "user_abc123" };
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);

    // MONO-547: the lane has no switch. A lane without ownerPrincipal and an old
    // `enabled: false` both pass silently; only a blank set principal fails.
    for (const lane of [{ enabled: true }, { enabled: false }, { enabled: "false" }]) {
      config.issueOnlyLane = lane;
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      const output = runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);
      if (/issueOnlyLane/.test(output)) fail(`project-config --check must accept issueOnlyLane ${JSON.stringify(lane)} silently`);
    }
    config.issueOnlyLane = { enabled: true, ownerPrincipal: "  " };
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    expectCommandFailure(
      "project-config --check issue-only lane with a blank ownerPrincipal fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "ownerPrincipal"
    );
    delete config.issueOnlyLane;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

    config.workflows.qa = "gstack qa-only";
    config.qaAuth = "cookie-import";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);

    config.qaAuth = "shared-password";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    expectCommandFailure(
      "project-config --check invalid qaAuth fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "qaAuth"
    );

    config.qaAuth = "owner-session";
    config.orchestration = { ...(config.orchestration || {}), workerAudience: "gpt-5" };
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    expectCommandFailure(
      "project-config --check invalid orchestration.workerAudience fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "workerAudience"
    );

    config.orchestration.workerAudience = "claude-5";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);
    delete config.orchestration.workerAudience;

    config.workflows.qa = 42;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    expectCommandFailure(
      "project-config --check invalid workflows.qa fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "workflows.qa"
    );

    delete config.workflows.qa;
    delete config.qaAuth;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);

    for (const removed of [
      ".agents/linear-workflow.config.md",
      ".agents/linear-workflow-check.mjs",
      ".agents/linear-workflow.lock.json",
      ".agents/skills/linear-review",
      ".claude/skills/linear-review",
      ".github/workflows/update-linear-workflow.yml",
      ".github/workflows/update-linear-agent-workflow.yml",
    ]) {
      if (fs.existsSync(path.join(repo, removed))) fail(`project-config --clean did not remove ${removed}`);
    }

    runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);

    fs.mkdirSync(path.join(repo, ".agents", "skills", "mono-idea"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "skills", "mono-idea", "SKILL.md"), "legacy\n");
    expectCommandFailure(
      "project-config --check vendored skill fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "Legacy Mono workflow project install file must be removed"
    );
    runNode(["scripts/project-config.mjs", "--repo", repo, "--clean", "--check"]);

    const jsonMigrationRepo = path.join(repo, "previous-json-project");
    fs.mkdirSync(path.join(jsonMigrationRepo, ".agents"), { recursive: true });
    const previousJsonConfig = {
      schemaVersion: 1,
      projectName: "Previous JSON Fixture",
      linearTeam: "Mono",
      languages: { linear: "Russian", repo: "English" },
      artifactRoots: ["plans"],
      workflows: {
        implementation: null,
        ship: "gstack ship",
        documentation: null,
        reviewFeedback: null,
        deploy: "legacy deploy command",
      },
      prerequisites: { autoreviewHelper: true },
      deployApproval: "risky-only",
    };
    fs.writeFileSync(
      path.join(jsonMigrationRepo, ".agents", "linear-workflow.config.json"),
      `${JSON.stringify(previousJsonConfig, null, 2)}\n`
    );
    expectCommandFailure(
      "project-config standalone clean preserves previous-brand JSON fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", jsonMigrationRepo, "--clean", "--check"]),
      "Refusing to clean the only project config"
    );
    if (!fs.existsSync(path.join(jsonMigrationRepo, ".agents", "linear-workflow.config.json"))) {
      fail("project-config standalone clean must preserve the only previous-brand JSON config");
    }
    runNode(["scripts/project-config.mjs", "--repo", jsonMigrationRepo, "--write", "--clean", "--check"]);
    const migratedJsonConfig = JSON.parse(
      fs.readFileSync(path.join(jsonMigrationRepo, ".agents", "mono-workflow.config.json"), "utf8")
    );
    if (migratedJsonConfig.projectName !== previousJsonConfig.projectName) {
      fail("project-config must preserve previous-brand JSON config during migration");
    }
    if (fs.existsSync(path.join(jsonMigrationRepo, ".agents", "linear-workflow.config.json"))) {
      fail("project-config --clean must remove the previous-brand JSON config after migration");
    }

    config.linearTeam = "<set team name>";
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    expectCommandFailure(
      "project-config --check placeholder fixture",
      () => runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]),
      "unresolved"
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

// Agent rules stay prose; only ordered step identities and their machine inputs
// are pinned. Live execution is checked by review and the orchestrator's S5 run.
const ISSUE_DECISION_STEPS = {
  start: ["label", "approval-comment", "linear-readback", "owner-author", "live-fingerprint", "permit-marker", "handoff"],
  edit: ["body-write", "linear-readback", "live-fingerprint", "superseded-marker"],
};
const ISSUE_STEP_INPUTS = {
  "issue-start:label": ["issue-only"],
  "issue-start:linear-readback": ["RetrieveEntities", "<start-issue-response.json>"],
  "issue-start:approval-comment": ["Отпечаток:", "Owner principal:", "--owner-principal"],
  "issue-start:owner-author": ["--verify-owner"],
  "issue-start:live-fingerprint": ["--emit-fingerprint"],
  "issue-edit:linear-readback": ["RetrieveEntities", "<edit-issue-response.json>"],
  "issue-edit:live-fingerprint": ["--emit-fingerprint"],
};


const ISSUE_DESCRIPTION_EXTRACTOR = 'const fs=require("node:fs"); const raw=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); const issue=raw.entities?.[0]??raw; if(typeof issue.description!=="string") throw new Error("Issue description missing"); fs.writeFileSync(process.argv[2],issue.description);';
const ISSUE_STEP_COMMANDS = Object.fromEntries(["start", "edit"].map(lane => [
  `issue-${lane}:live-fingerprint`, [
    `node -e '${ISSUE_DESCRIPTION_EXTRACTOR}' '<${lane}-issue-response.json>' '<${lane}-live-issue.md>'`,
    `node '<pack-root>/scripts/resolve-issue-context.mjs' --issue '<${lane}-live-issue.md>' --emit-fingerprint`,
  ],
]));

function issueDecisionStepErrors(source) {
  const errors = [];
  const steps = [...source.matchAll(/^(\d+)\. `(issue-(start|edit):[^`]+)`([^]*?)(?=^\d+\. `issue-|^## |$(?![^]))/gm)];
  for (const [lane, names] of Object.entries(ISSUE_DECISION_STEPS)) {
    const expected = names.map(name => `issue-${lane}:${name}`);
    const actual = steps.filter(step => step[3] === lane);
    if (JSON.stringify(actual.map(step => step[2])) !== JSON.stringify(expected) || actual.some((step, index) => Number(step[1]) !== index + 1)) {
      errors.push(`issue decision steps ${lane}: missing, duplicate or out-of-order step`);
    }
    for (const id of expected) {
      requireMachineToken(id);
      const step = actual.find(step => step[2] === id);
      for (const token of ISSUE_STEP_INPUTS[id] ?? []) {
        requireMachineToken(token);
        if (!step?.[4].includes(`\`${token}\``)) errors.push(`issue decision steps ${id}: missing ${token}`);
      }
      let previous = -1;
      for (const command of ISSUE_STEP_COMMANDS[id] ?? []) {
        requireMachineToken(command);
        const at = step?.[4].indexOf(command) ?? -1;
        if (at < 0 || at <= previous) errors.push(`issue decision commands ${id}: missing or out-of-order ${command}`);
        previous = at;
      }
    }
  }
  return errors;
}

function validateIssueDecisionSteps() {
  const source = read("skills/issue/references/decisions.md");
  failures.push(...issueDecisionStepErrors(source));
  for (const [lane, names] of Object.entries(ISSUE_DECISION_STEPS)) {
    for (const name of names) {
      const id = `issue-${lane}:${name}`;
      const missing = source.replace(new RegExp(`^\\d+\\. \x60${id}\x60`, "m"), "Removed step");
      if (!issueDecisionStepErrors(missing).some(error => error.startsWith(`issue decision steps ${lane}:`))) fail(`issue decision fixture missing ${id}: accepted`);
    }
    const first = `issue-${lane}:${names[0]}`, last = `issue-${lane}:${names.at(-1)}`;
    const swapped = source.replace(`\`${first}\``, "SWAP_STEP").replace(`\`${last}\``, `\`${first}\``).replace("SWAP_STEP", `\`${last}\``);
    if (!issueDecisionStepErrors(swapped).some(error => error.startsWith(`issue decision steps ${lane}:`))) fail(`issue decision fixture reordered ${lane}: accepted`);
  }
  for (const [id, tokens] of Object.entries(ISSUE_STEP_INPUTS)) {
    for (const token of tokens) {
      const changed = source.replace(new RegExp(`(^\\d+\\. \x60${id}\x60[^]*?)(?=^\\d+\\. \x60issue-|^## |$(?![^]))`, "m"), step => step.replaceAll(`\`${token}\``, "omitted input"));
      if (!issueDecisionStepErrors(changed).some(error => error.startsWith(`issue decision steps ${id}:`))) fail(`issue decision fixture ${id} without ${token}: accepted`);
    }
  }
  for (const [id, commands] of Object.entries(ISSUE_STEP_COMMANDS)) {
    for (const command of commands) {
      const missing = source.replace(command, "omitted command");
      if (!issueDecisionStepErrors(missing).some(error => error.startsWith(`issue decision commands ${id}:`))) fail(`issue decision fixture ${id} missing command: accepted`);
      const wrongFile = source.replace(command, command.replace(/<(?:start|edit)-(?:issue-response\.json|live-issue\.md)>/g, "<old-local-file>"));
      if (!issueDecisionStepErrors(wrongFile).some(error => error.startsWith(`issue decision commands ${id}:`))) fail(`issue decision fixture ${id} stale file: accepted`);
    }
    const reversed = source.replace(commands[0], "SWAP_COMMAND").replace(commands[1], commands[0]).replace("SWAP_COMMAND", commands[1]);
    if (!issueDecisionStepErrors(reversed).some(error => error.startsWith(`issue decision commands ${id}:`))) fail(`issue decision fixture ${id} reversed commands: accepted`);
  }
  // Execute the documented extractor on JSON: preserve every byte of the body,
  // including escapes/newlines; a missing description must not reuse an old file.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-issue-live-body-"));
  try {
    const response = path.join(scratch, "response.json"), bodyFile = path.join(scratch, "body.md");
    const body = JSON.parse(read("scripts/fixtures/issue-recovery.json"))[0].body;
    fs.writeFileSync(response, JSON.stringify({ description: body }));
    const result = spawnSync(process.execPath, ["-e", ISSUE_DESCRIPTION_EXTRACTOR, response, bodyFile], { encoding: "utf8" });
    if (result.status !== 0 || fs.readFileSync(bodyFile, "utf8") !== body) fail("issue live description extractor: body changed");
    const fingerprint = runNode(["scripts/resolve-issue-context.mjs", "--issue", bodyFile, "--emit-fingerprint"]).trim();
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) fail("issue live description extractor: resolver rejected body");
    for (const invalid of [{}, { description: null }]) {
      fs.writeFileSync(response, JSON.stringify(invalid));
      const rejected = spawnSync(process.execPath, ["-e", ISSUE_DESCRIPTION_EXTRACTOR, response, bodyFile], { encoding: "utf8" });
      if (rejected.status !== 1 || !rejected.stderr.includes("Issue description missing")) fail("issue live description extractor: missing body accepted");
    }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  // Semantic wording remains review-owned, not a literal pin.
  const reworded = source.replace(/^(\d+\. `issue-(?:start|edit):[^`]+`)[^]*?(?=^\d+\. `issue-|^## |$(?![^]))/gm,
    (_, heading) => `${heading} — reworded. ${Object.values(ISSUE_STEP_INPUTS).flat().map(token => `\`${token}\``).join(" ")}\n${Object.values(ISSUE_STEP_COMMANDS).flat().join("\n")}\n`);
  if (issueDecisionStepErrors(reworded).length) fail("issue decision fixture free prose: rejected");
  console.log("PASS issue decision step fixtures: required order, missing steps, machine inputs and free prose");
}

// State copies exercise the unchanged resolver, not an agent/recovery implementation.
// Caller-authenticated inputs are explicit in each copy; time/author assertions
// prevent accidentally passing an older, revoked or deferred approval to it.
function validateIssueRecoveryStates() {
  const copies = JSON.parse(read("scripts/fixtures/issue-recovery.json"));
  const rows = read("skills/issue/references/decisions.md").split("\n")
    .filter(line => /^\| `[^`]+` \|/.test(line))
    .map(line => line.split("|").slice(1, -1).map(cell => cell.trim()));
  const names = copies.map(copy => copy.name);
  for (const name of ISSUE_RECOVERY_CASES) {
    requireMachineToken(name);
    if (names.filter(value => value === name).length !== 1) fail(`issue recovery ${name}: missing or duplicate state copy`);
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-issue-recovery-"));
  try {
    const issue = path.join(scratch, "issue.md"), marker = path.join(scratch, "marker.md"), config = path.join(scratch, "config.json");
    fs.writeFileSync(config, JSON.stringify({ issueOnlyLane: { enabled: true, ownerPrincipal: "owner-fixture" } }));
    for (const copy of copies) {
      const before = failures.length;
      const error = message => fail(`issue recovery ${copy.name}: ${message}`);
      if (!ISSUE_RECOVERY_CASES.includes(copy.name)) error("unknown state copy");
      requireMachineToken(copy.action);
      if (!["дописать", "ждать", "старта нет"].includes(copy.action)) error("unknown action");
      const matches = rows.filter(row => row[0] === `\`${copy.name}\``);
      if (matches.length !== 1 || matches[0].length !== 3 || matches[0][2] !== `\`${copy.action}\``) error(`table action differs: expected ${copy.action}`);
      if (!Array.isArray(copy.labels) || copy.labels.some(label => label !== "issue-only")) error("invalid label snapshot");
      const comments = copy.comments;
      for (const [index, comment] of comments.entries()) {
        if (!comment.id || !comment.text || !Number.isFinite(Date.parse(comment.at)) ||
            index && Date.parse(comment.at) <= Date.parse(comments[index - 1].at)) error("comments must retain strict Linear write-time order");
      }
      const markers = comments.filter(comment => comment.kind === "marker");
      const approval = comments.find(comment => comment.id === copy.approvalComment);
      if (copy.approvalComment) {
        const superseded = markers.filter(comment => /Approval: superseded/.test(comment.text)).at(-1);
        const decision = comments.filter(comment => ["approval", "revocation"].includes(comment.kind)).at(-1);
        if (!approval || approval !== decision || approval.kind !== "approval" || approval.start !== "now" ||
            approval.author !== "owner-fixture" || !approval.text.includes(approval.fingerprint) ||
            superseded && Date.parse(approval.at) <= Date.parse(superseded.at)) error("trusted approval must be the latest start decision, owner-authored and newer than superseded");
      }
      fs.writeFileSync(issue, copy.body);
      fs.writeFileSync(marker, markers.at(-1)?.text ?? "");
      const args = [path.join(root, "scripts/resolve-issue-context.mjs"), "--issue", issue, "--marker", marker, "--config", config];
      if (copy.labels.length) args.push("--label", copy.labels.join(","));
      if (approval) args.push("--approval-verified", approval.fingerprint);
      const result = spawnSync(process.execPath, args, { encoding: "utf8" });
      if (["stale marker", "broken marker"].includes(copy.expected)) {
        if (result.status !== 1 || !result.stderr.includes(`issue-only-lane: ${copy.expected}:`)) error(`expected exit 1 ${copy.expected}, got ${result.status}: ${result.stderr}`);
      } else {
        let seam;
        try { seam = JSON.parse(result.stdout); } catch { /* diagnosed below */ }
        const actual = seam?.package_kind === "issue-only" ? seam.approval_status : seam?.package_kind;
        if (result.status !== 0 || actual !== copy.expected) error(`expected ${copy.expected}, got ${result.status} ${actual}: ${result.stderr}`);
      }
      if (failures.length === before) console.log(`PASS issue recovery: ${copy.name} → ${copy.expected} / ${copy.action}`);
    }
    for (const row of rows) if (!names.some(name => row[0] === `\`${name}\``)) fail(`issue recovery ${row[0]}: table row has no state copy`);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

// MONO-547 (U6, AE3): the issue-only lane is open to every product; the owner is
// issueOnlyLane.ownerPrincipal, else the Linear user of the approving session.
// One fixture group per «Как проверить» point; inputs in scripts/fixtures/issue-owner/.
function validateIssueOwnerFixtures() {
  const fixtureDir = path.join(root, "scripts/fixtures/issue-owner");
  const owner = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  const dir = createHostVerificationTemp();
  const decisions = path.join(dir, ".mono-agent-workflow", "decisions");
  fs.mkdirSync(decisions, { recursive: true });
  recordProductCatalog(path.join(dir, ".mono-agent-workflow", "orchestrator"), { home: dir, env: {} });
  const resolver = path.join(root, "scripts/resolve-issue-context.mjs");
  const run = (...args) => spawnSync(process.execPath, [resolver, ...args], { encoding: "utf8", env: { ...process.env, HOME: dir } });
  const writeJson = (name, value) => {
    const file = path.join(decisions, `${name}.json`);
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
    return file;
  };
  const issuePath = path.join(fixtureDir, "issue.md");
  const fingerprint = run("--issue", issuePath, "--emit-fingerprint").stdout.trim();
  // words: true writes the older owner words line, "decision" the owner decision line (MONO-567), false neither.
  const approval = (name, author, ownerLine, { words = true, answer = "да, запускай", extra = "" } = {}) => writeJson(`comment-${name}`, {
    id: `comment-${name}`,
    author: { id: author, name: "fixture" },
    body: [
      "Задача без проекта утверждена владельцем.",
      "",
      `Отпечаток: ${fingerprint}`,
      ...(words === "decision" ? [`Решение владельца: ${answer}`] : words ? [`Владелец: ответил «${answer}»`] : []),
      "Старт: сейчас",
      ...(ownerLine === undefined ? [] : [`Owner principal: ${ownerLine}`]),
      ...(extra ? [extra] : []),
    ].join("\n"),
  });
  const principal = (configPath, sessionUser) => run("--owner-principal", "--config", configPath, ...(sessionUser ? ["--session-user", sessionUser] : []));
  const verify = (commentPath, configPath) => run("--verify-owner", commentPath, "--config", configPath);
  const expectOwner = (label, result, expected) => {
    if (result.status !== 0 || result.stdout.trim() !== expected) fail(`issue owner ${label}: expected ${expected}, got ${result.status} ${result.stdout}${result.stderr}`);
  };
  const expectVerified = (label, result) => {
    if (result.status !== 0) fail(`issue owner ${label}: expected a verified owner, got ${result.status} ${result.stderr}`);
  };
  const expectRefused = (label, result, text = "issue-only-lane: owner mismatch") => {
    if (result.status !== 1 || !result.stderr.includes(text)) fail(`issue owner ${label}: expected exit 1 with "${text}", got ${result.status} ${result.stdout}${result.stderr}`);
  };
  const before = failures.length;
  // MONO-567: both readers and the dispatch reference name the same decision line prefix.
  for (const file of ["scripts/resolve-issue-context.mjs", "scripts/orchestrator/command-state.mjs", "skills/orchestrate/references/dispatch.md"]) assertIncludes(file, "Решение владельца:");
  try {
    const noLane = writeJson("no-lane", { schemaVersion: 1 });
    const pinned = writeJson("pinned", { schemaVersion: 1, issueOnlyLane: { ownerPrincipal: owner } });
    const legacyOff = path.join(fixtureDir, "legacy-enabled-false.json");
    const markerPath = path.join(dir, "marker.md");
    const writeMarker = (...tail) => fs.writeFileSync(markerPath, ["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${fingerprint}`, ...tail, ""].join("\n"));
    const seamFor = configPath => {
      const result = run("--issue", issuePath, "--marker", markerPath, "--config", configPath, "--label", "issue-only", "--approval-verified", fingerprint);
      try { return JSON.parse(result.stdout); } catch { return { error: `${result.status} ${result.stderr}` }; }
    };
    const openLane = seam => seam?.package_kind === "issue-only" && seam.approval_status === "approved-fresh";

    // 1. No issueOnlyLane: the lane is open and the owner is the session's Linear user.
    expectOwner("no issueOnlyLane: owner from session", principal(noLane, owner), owner);
    expectRefused("no issueOnlyLane and no session user", principal(noLane), "issue-only-lane: owner");
    for (const mode of [["--owner-principal", "--session-user", other], ["--verify-owner", approval("no-config", other, other)]]) {
      if (run(...mode).status !== 2) fail(`issue owner ${mode[0]} without --config must be refused (a pinned owner cannot be skipped)`);
    }
    expectVerified("no issueOnlyLane: owner-authored approval", verify(approval("session-owner", owner, owner), noLane));

    // 2. ownerPrincipal set: it is the owner even in another user's session, and
    // that other user's approval gives no start.
    expectOwner("ownerPrincipal beats the session user", principal(pinned, other), owner);
    expectRefused("ownerPrincipal: other user's approval with own line", verify(approval("other-own-line", other, other), pinned));
    expectRefused("ownerPrincipal: other user's approval naming the owner", verify(approval("other-owner-line", other, owner), pinned));
    expectVerified("ownerPrincipal: owner's approval", verify(approval("pinned-owner", owner, owner), pinned));

    // 3. AE3: the orchestrator never approves, even under the owner's Linear login.
    for (const configPath of [noLane, pinned]) {
      expectRefused("orchestrator approval", verify(approval("orchestrator", owner, owner, { extra: "Утвердил: by=orchestrator, причина: делегировано" }), configPath), "orchestrator");
      expectRefused("orchestrator attribution in an HTML comment", verify(approval("orchestrator-hidden", owner, owner, { extra: "<!-- by=orchestrator -->" }), configPath), "orchestrator");
      expectRefused("fenced orchestrator record", verify(approval("orchestrator-fenced", owner, owner, { extra: "```text\nmono-issue: approve by=orchestrator\n```" }), configPath), "orchestrator");
      expectRefused("approval without owner words", verify(approval("no-words", owner, owner, { words: false }), configPath));
      expectRefused("approval comment carrying the marker", verify(approval("with-marker", owner, owner, { extra: `\nmono-issue-only marker\nMarker version: 1` }), configPath), "marker");
    }
    expectVerified("multi-line owner words", verify(approval("multi-line", owner, owner, { answer: "Да.\nЗапускай." }), noLane));
    expectVerified("owner words quoting by=orchestrator", verify(approval("quoted", owner, owner, { answer: "да, и не by=orchestrator" }), noLane));

    // MONO-567: the owner decision line stands for the words line; the other admission conditions stay.
    const decision = { words: "decision", answer: "согласен запустить сейчас." };
    for (const configPath of [noLane, pinned]) expectVerified("owner decision line", verify(approval("decision", owner, owner, decision), configPath));
    expectRefused("owner decision line, other author", verify(approval("decision-other", other, owner, decision), pinned));
    expectRefused("owner decision line, orchestrator", verify(approval("decision-orchestrator", owner, owner, { ...decision, extra: "```text\nmono-issue: approve by=orchestrator\n```" }), noLane), "orchestrator");
    for (const [label, extra] of [
      ["fenced", "```text\nРешение владельца: согласен запустить сейчас.\n```"],
      ["quoted", "> Решение владельца: согласен запустить сейчас."],
      ["HTML comment", "<!-- Решение владельца: согласен запустить сейчас. -->"],
      ["HTML comment before the colon", "Решение владельца<!-- x -->: согласен запустить сейчас."],
      ["space before the colon", "Решение владельца : согласен запустить сейчас."],
      ["empty", "Решение владельца:"],
      ["mid-line", "Заметка: Решение владельца: согласен запустить сейчас."],
      ["plain paraphrase", "Владелец согласен запустить сейчас."],
    ]) expectRefused(`owner decision line ${label}`, verify(approval(`decision-${label.replace(/\W+/g, "-")}`, owner, owner, { words: false, extra }), noLane));
    expectVerified("owner decision line, legacy approval without the owner line", verify(approval("decision-legacy", owner, undefined, decision), pinned));

    // 4. End to end without issueOnlyLane: Idea routes one-PR work to mono:issue
    // (skeleton check of its entry rule), the approval records the owner line,
    // another session's check passes and another author fails; then the resolver
    // and the Idea gate see issue-only.
    if (!/путь открыт у любого продукта без настройки/.test(read("skills/idea/SKILL.md"))) {
      fail("issue owner end to end: Idea must route one-PR work to mono:issue without a config switch");
    }
    const recorded = principal(noLane, owner).stdout.trim();
    const comment = approval("end-to-end", owner, recorded);
    if (!JSON.parse(fs.readFileSync(comment, "utf8")).body.includes(`Owner principal: ${owner}`)) fail("issue owner end to end: approval must carry the owner line");
    expectVerified("end to end: check from another session", verify(comment, noLane));
    expectRefused("end to end: approval by another author", verify(approval("end-to-end-other", other, recorded), noLane));
    const approvedFingerprint = /Отпечаток: ([0-9a-f]{64})/.exec(JSON.parse(fs.readFileSync(comment, "utf8")).body)?.[1];
    if (approvedFingerprint !== fingerprint) fail("issue owner end to end: the verified approval must carry the live body fingerprint");
    writeMarker();
    const seam = seamFor(noLane);
    if (!openLane(seam)) fail(`issue owner end to end: resolver without issueOnlyLane must give issue-only approved-fresh, got ${JSON.stringify(seam)}`);
    const otherApproval = run("--issue", issuePath, "--marker", markerPath, "--config", noLane, "--label", "issue-only", "--approval-verified", "b".repeat(64));
    if (!otherApproval.stdout.includes('"package_kind": "project-first"')) fail("issue owner end to end: an approval of another fingerprint must give no start");
    const ideaGate = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { checkIdea } from ${JSON.stringify(pathToFileURL(path.join(root, "scripts/idea-gate.mjs")).href)}; process.stdout.write(checkIdea({ mode: "approved", since: "2026-10-17", issueOnlySeam: ${JSON.stringify(seam)} }).code);`],
      { encoding: "utf8" });
    if (ideaGate.stdout !== "issue-only") fail(`issue owner end to end: Idea gate must accept the seam as issue-only, got ${ideaGate.stdout}${ideaGate.stderr}`);
    writeMarker(`Owner principal: ${owner}`);
    expectRefused("owner line inside the marker block", run("--issue", issuePath, "--marker", markerPath, "--config", noLane), "broken marker");

    // 5. An approval written before the owner line, with ownerPrincipal set and the
    // right author, still verifies; without ownerPrincipal it gives no start.
    expectVerified("legacy approval, ownerPrincipal author", verify(approval("legacy-owner", owner), pinned));
    expectVerified("legacy approval without the words wrapper", verify(approval("legacy-plain", owner, undefined, { words: false }), pinned));
    expectRefused("legacy approval, other author", verify(approval("legacy-other", other), pinned));
    expectRefused("legacy approval without ownerPrincipal", verify(approval("legacy-no-principal", owner), noLane));
    expectRefused("two owner lines", verify(approval("two-lines", owner, owner, { extra: `Owner principal: ${owner}` }), noLane));

    // 6. An old file with issueOnlyLane.enabled: false passes the check silently and the lane stays open.
    expectOwner("enabled: false keeps the lane open", principal(legacyOff, owner), owner);
    expectVerified("enabled: false: owner approval", verify(approval("legacy-off", owner, owner), legacyOff));
    const repo = fs.mkdtempSync(path.join(dir, "repo-"));
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.copyFileSync(legacyOff, path.join(repo, ".agents/mono-workflow.config.json"));
    const check = spawnSync(process.execPath, [path.join(root, "scripts/project-config.mjs"), "--repo", repo, "--check"], { encoding: "utf8" });
    if (check.status !== 0 || /issueOnlyLane|Warning/.test(check.stdout + check.stderr)) {
      fail(`issue owner enabled: false: project-config --check must pass silently, got ${check.status} ${check.stdout}${check.stderr}`);
    }
    writeMarker();
    if (!openLane(seamFor(legacyOff))) fail("issue owner enabled: false: the lane must stay open");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  if (failures.length === before) console.log("PASS issue owner fixtures: session owner, ownerPrincipal, orchestrator, end to end, legacy approval, enabled: false");
}

function validateIssueOnlyLaneBehavior() {
  const activeProjectConfig = JSON.parse(read(".agents/mono-workflow.config.json"));
  const activeProjectConfigError = issueOnlyLaneActivationError(activeProjectConfig);
  if (activeProjectConfigError) {
    fail(`Upstream project config is invalid: ${activeProjectConfigError}`);
  }

  // MONO-547: a lane without ownerPrincipal is valid (the session user owns it),
  // `enabled` is ignored; a blank set principal and a non-object lane are invalid.
  for (const issueOnlyLane of [{ enabled: true }, { enabled: false }, { enabled: "true" }]) {
    const config = structuredClone(activeProjectConfig);
    config.issueOnlyLane = issueOnlyLane;
    if (issueOnlyLaneActivationError(config)) fail(`issueOnlyLane ${JSON.stringify(issueOnlyLane)} fixture must pass validation`);
  }
  for (const [label, issueOnlyLane] of [
    ["non-object", "invalid"],
    ["blank ownerPrincipal", { ownerPrincipal: " " }],
  ]) {
    const malformedConfig = structuredClone(activeProjectConfig);
    malformedConfig.issueOnlyLane = issueOnlyLane;
    if (!issueOnlyLaneActivationError(malformedConfig)) {
      fail(`${label} issueOnlyLane fixture must fail activation validation`);
    }
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-workflow-issue-only-"));
  try {
    // MONO-547: the lane has no config switch; fixtures still pass a synthetic
    // config naming an owner so the config path stays exercised.
    const enableConfigPath = path.join(dir, "config-enabled.json");
    fs.writeFileSync(
      enableConfigPath,
      `${JSON.stringify({ schemaVersion: 1, issueOnlyLane: { enabled: true, ownerPrincipal: "user_owner_1" } }, null, 2)}\n`
    );

    const issuePath = path.join(dir, "issue.md");
    const markerPath = path.join(dir, "marker.md");
    fs.writeFileSync(
      issuePath,
      [
        "# Fixture Issue",
        "",
        // MONO-561: the template opens with «Коротко» and a non-bug Issue has no
        // current/desired/reproduction sections; every fixture below runs on that shape.
        "## Коротко",
        "",
        "Резолвер читает задачу без проекта. Исполнитель получает проверку из её разделов.",
        "",
        "## Что сделать",
        "",
        "- SCOPE_SENTINEL build the resolver seam",
        "",
        "## Acceptance",
        "",
        "- AC1: resolver prints five fields",
        "- AC2: missing marker yields project-first",
        "",
        "## How to verify",
        "",
        "1. run resolver on a valid marker",
        "2. run resolver with no marker",
        "",
        "## Что не входит",
        "",
        "- NONGOALS_SENTINEL skill wiring",
        "",
        "## Ревью-гейт",
        "",
        "- REVIEWGATE_SENTINEL standard, pre-ship review",
        "",
      ].join("\n")
    );

    const writeMarker = (fields) =>
      fs.writeFileSync(markerPath, `${["mono-issue-only marker", ...fields].join("\n")}\n`);

    // Fixture 1 — legacy-unchanged: a project-first issue (no marker) resolves
    // to project-first. The lane never activates without a marker.
    const legacy = JSON.parse(runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath]));
    if (legacy.package_kind !== "project-first") fail("resolve-issue-context legacy issue must be project-first");
    if (legacy.lifecycle_state_entity !== "project") fail("resolve-issue-context project-first must read the Project lifecycle entity");
    if (legacy.behavioral_oracle !== null) fail("resolve-issue-context project-first must have no behavioral oracle");
    if (legacy.risk_class !== null) fail("resolve-issue-context project-first must not synthesize a risk class");
    if (legacy.approval_status !== "absent") fail("resolve-issue-context project-first approval must be absent");

    // Compute the correct fingerprint via the resolver's own helper so the
    // happy fixture never duplicates the hash.
    const fingerprint = runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--emit-fingerprint"]).trim();

    // The two trusted, caller-verified signals every issue-only resolution needs
    // on top of a valid marker: the verified issue-only label and the owner-
    // approval fingerprint the caller confirmed against the authenticated comment.
    const issueOnlyArgs = ["--label", "issue-only", "--approval-verified", fingerprint];

    // Fixture 2 — happy: a valid marker plus both trusted signals and a synthetic
    // enabled consumer config resolves the five fields correctly. A copy of the real
    // repository config with the lane switched off is checked separately below.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      `Approval: ${fingerprint} (approved by owner)`,
    ]);
    const happy = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, ...issueOnlyArgs])
    );
    if (happy.package_kind !== "issue-only") fail("resolve-issue-context valid marker must be issue-only");
    if (happy.lifecycle_state_entity !== "issue") fail("resolve-issue-context issue-only must read the Issue lifecycle entity");
    if (!happy.behavioral_oracle || happy.behavioral_oracle.kind !== "issue-verification") {
      fail("resolve-issue-context issue-only oracle kind must be issue-verification");
    }
    if (JSON.stringify(happy.behavioral_oracle?.acceptance_ids) !== JSON.stringify(["AC1", "AC2"])) {
      fail("resolve-issue-context issue-only oracle must carry the Issue acceptance IDs");
    }
    if (!Array.isArray(happy.behavioral_oracle?.verify_steps) || happy.behavioral_oracle.verify_steps.length !== 2) {
      fail("resolve-issue-context issue-only oracle must carry the Issue verify steps");
    }
    if (happy.risk_class !== "standard") fail("resolve-issue-context issue-only must read the recorded risk class");
    if (happy.approval_status !== "approved-fresh") {
      fail("resolve-issue-context issue-only approval must be approved-fresh when the fingerprint matches");
    }

    const validMarker = fs.readFileSync(markerPath, "utf8");
    for (const prefix of ["<!<!-- x -->--\n", "<!-- prior line\n--><!<!-- x -->--\n"]) {
      fs.writeFileSync(markerPath, prefix + validMarker);
      const visibleAfterClosedComment = JSON.parse(runNode([
        "scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath,
        "--config", enableConfigPath, ...issueOnlyArgs,
      ]));
      if (JSON.stringify(visibleAfterClosedComment) !== JSON.stringify(happy)) {
        fail("closed comments must not synthesize an opener that hides the next marker");
      }
    }
    fs.writeFileSync(markerPath, validMarker);

    // MONO-547: the real repository config with an old `enabled: false` keeps the
    // lane open; the switch is accepted silently.
    const laneOffConfigPath = path.join(dir, "config-lane-off.json");
    const laneOffConfig = JSON.parse(read(".agents/mono-workflow.config.json"));
    laneOffConfig.issueOnlyLane = { enabled: false };
    fs.writeFileSync(laneOffConfigPath, `${JSON.stringify(laneOffConfig, null, 2)}\n`);
    const upstreamDisabled = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", laneOffConfigPath, ...issueOnlyArgs])
    );
    if (JSON.stringify(upstreamDisabled) !== JSON.stringify(happy)) {
      fail("resolve-issue-context must ignore an old issueOnlyLane.enabled: false (the lane has no switch)");
    }

    // Fixture 7 — resume-discovery. Linear narrows the scan to open,
    // parentless Issues carrying the verified issue-only label; the resuming
    // orchestrator then re-runs the seam and trusts only approved-fresh results.
    const isResumeDiscoveryCandidate = ({ parentProject, statusType, labels, seam, reconstructionVerified }) =>
      parentProject === null &&
      !["completed", "canceled"].includes(statusType) &&
      labels.includes("issue-only") &&
      reconstructionVerified === true &&
      seam.package_kind === "issue-only" &&
      seam.lifecycle_state_entity === "issue" &&
      seam.approval_status === "approved-fresh";
    const resumeCandidate = {
      parentProject: null,
      statusType: "started",
      labels: ["issue-only"],
      seam: happy,
      reconstructionVerified: true,
    };
    if (!isResumeDiscoveryCandidate(resumeCandidate)) {
      fail("resume-discovery fixture must recover an open parentless issue-only Issue");
    }
    const resumeWithoutLabelSeam = JSON.parse(
      runNode([
        "scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath,
        "--config", enableConfigPath, "--approval-verified", fingerprint,
      ])
    );
    if (isResumeDiscoveryCandidate({ ...resumeCandidate, labels: [], seam: resumeWithoutLabelSeam })) {
      fail("resume-discovery fixture must not recover a candidate without the issue-only label");
    }
    const resumeWithoutMarkerSeam = JSON.parse(
      runNode([
        "scripts/resolve-issue-context.mjs", "--issue", issuePath,
        "--config", enableConfigPath, ...issueOnlyArgs,
      ])
    );
    if (isResumeDiscoveryCandidate({ ...resumeCandidate, seam: resumeWithoutMarkerSeam })) {
      fail("resume-discovery fixture must not recover a candidate without the marker");
    }
    if (isResumeDiscoveryCandidate({ ...resumeCandidate, reconstructionVerified: false })) {
      fail("resume-discovery fixture must fail closed when reconstruction evidence is unverified");
    }

    // Fixture 5 runtime proof: the `happy` assertions above prove the valid
    // marker + trusted approval route is issue-only/approved-fresh. This second
    // invocation proves the same parentless candidate with no marker fails
    // closed to project-first, completing the two ship routes without rechecking
    // the already-proven happy object.
    const parentlessShipAbsent = JSON.parse(
      runNode([
        "scripts/resolve-issue-context.mjs", "--issue", issuePath,
        "--config", enableConfigPath, ...issueOnlyArgs,
      ])
    );
    if (
      parentlessShipAbsent.package_kind !== "project-first" ||
      parentlessShipAbsent.approval_status !== "absent"
    ) {
      fail("parentless-ship absent marker fixture must route back through project-first fallback");
    }

    // Fixture 6 runtime proof: deploy's live checklist is exactly the Issue
    // oracle AC-ID sequence. Editing an oracle criterion after approval makes
    // the marker stale and is a failure, not an excusable not-run sweep.
    const liveOracleChecklist = happy.behavioral_oracle?.acceptance_ids;
    if (JSON.stringify(liveOracleChecklist) !== JSON.stringify(["AC1", "AC2"])) {
      fail("live-oracle fixture checklist must equal the Issue behavioral_oracle AC-ID sequence");
    }
    const oracleDriftPath = path.join(dir, "issue-live-oracle-drift.md");
    fs.writeFileSync(
      oracleDriftPath,
      fs.readFileSync(issuePath, "utf8").replace(
        "AC2: missing marker yields project-first",
        "AC2: drifted live behavior",
      ),
    );
    expectCommandFailure(
      "resolve-issue-context live-oracle drift fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", oracleDriftPath,
          "--marker", markerPath, "--config", enableConfigPath, ...issueOnlyArgs,
        ]),
      "issue-only-lane: stale marker",
    );

    // Brand migration compatibility: previously approved durable Linear
    // comments keep resolving. New writes use mono; reads accept the old marker.
    fs.writeFileSync(
      markerPath,
      `${[
        "linear-issue-only marker",
        "Marker version: 1",
        `Scope fingerprint: ${fingerprint}`,
        "Acceptance IDs: AC1, AC2",
        "Risk class: standard",
        `Approval: ${fingerprint}`,
      ].join("\n")}\n`
    );
    const previousBrandMarker = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, ...issueOnlyArgs])
    );
    if (previousBrandMarker.package_kind !== "issue-only") {
      fail("resolve-issue-context must preserve previous-brand durable marker approvals");
    }

    // Guard (must-fix #3): the fingerprint binds the FULL Issue contract, not
    // just acceptance + verify. Mutating the scope or the non-goals section must
    // change the fingerprint, so an approval can never survive a contract change.
    const emitFingerprint = (issueFile) =>
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issueFile, "--emit-fingerprint"]).trim();
    const fullBody = fs.readFileSync(issuePath, "utf8");
    for (const [sentinel, label] of [
      ["SCOPE_SENTINEL", "scope/what-to-do"],
      ["NONGOALS_SENTINEL", "non-goals"],
      ["REVIEWGATE_SENTINEL", "review-gate risk"],
    ]) {
      const mutatedPath = path.join(dir, `issue-mutated-${sentinel}.md`);
      fs.writeFileSync(mutatedPath, fullBody.replace(sentinel, `${sentinel}_MUTATED`));
      if (emitFingerprint(mutatedPath) === fingerprint) {
        fail(`resolve-issue-context fingerprint must cover the ${label} section`);
      }
    }

    // Guard: issue-only requires BOTH the verified label AND a fresh caller-
    // verified approval. Drop either and a fully valid marker fails closed to
    // project-first — marker text alone never activates the lane.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      `Approval: ${fingerprint}`,
    ]);
    const noLabel = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, "--approval-verified", fingerprint])
    );
    if (noLabel.package_kind !== "project-first") {
      fail("resolve-issue-context must fail closed to project-first without the verified issue-only label");
    }
    // A full label name is matched — "not issue-only" (one label with a space) is
    // not the "issue-only" opt-in and must not activate the lane.
    const wrongLabel = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, "--label", "not issue-only", "--approval-verified", fingerprint])
    );
    if (wrongLabel.package_kind !== "project-first") {
      fail("resolve-issue-context must match the full label name, not a bare word inside a longer label");
    }
    const noApproval = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, "--label", "issue-only"])
    );
    if (noApproval.package_kind !== "project-first") {
      fail("resolve-issue-context must fail closed to project-first without a caller-verified approval");
    }
    const wrongApproval = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", "0000deadbeef"])
    );
    if (wrongApproval.package_kind !== "project-first") {
      fail("resolve-issue-context must fail closed to project-first when the caller-verified approval does not match the scope fingerprint");
    }

    // Fixture 3 — missing-marker: a marker source without the marker line is
    // fail-closed to project-first (never silently issue-only).
    const emptyMarkerPath = path.join(dir, "empty.md");
    fs.writeFileSync(emptyMarkerPath, "no marker here\n");
    const missing = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", emptyMarkerPath])
    );
    if (missing.package_kind !== "project-first") fail("resolve-issue-context missing marker must fail closed to project-first");

    // Fixture 4 — risk/scope escalation -> project-first. Start with the valid
    // standard package above, then model the two deterministic exit causes. A
    // risk reclassification to risky remains structurally valid but leaves the
    // Phase-1 envelope; a superseded approval parks pre-code scope growth. Both
    // must resolve through the same five-field seam as project-first.
    const projectFirstSeam = {
      package_kind: "project-first",
      lifecycle_state_entity: "project",
      behavioral_oracle: null,
      risk_class: null,
      approval_status: "absent",
    };
    const riskEscalatedIssuePath = path.join(dir, "issue-risk-escalated.md");
    const riskEscalatedMarkerPath = path.join(dir, "marker-risk-escalated.md");
    const riskEscalatedBody = fullBody.replace(
      "REVIEWGATE_SENTINEL standard, pre-ship review",
      "REVIEWGATE_SENTINEL risky, pre-ship review (diff reclassified)"
    );
    fs.writeFileSync(riskEscalatedIssuePath, riskEscalatedBody);
    const riskEscalatedFingerprint = emitFingerprint(riskEscalatedIssuePath);
    fs.writeFileSync(
      riskEscalatedMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${riskEscalatedFingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: risky", `Approval: ${riskEscalatedFingerprint}`].join("\n")}\n`
    );
    const riskEscalated = JSON.parse(
      runNode([
        "scripts/resolve-issue-context.mjs", "--issue", riskEscalatedIssuePath,
        "--marker", riskEscalatedMarkerPath, "--config", enableConfigPath,
        "--label", "issue-only", "--approval-verified", riskEscalatedFingerprint,
      ])
    );
    if (JSON.stringify(riskEscalated) !== JSON.stringify(projectFirstSeam)) {
      fail("resolve-issue-context risky-diff escalation must fall back to the exact project-first seam contract");
    }

    fs.writeFileSync(
      markerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${fingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", "Approval: superseded"].join("\n")}\n`
    );
    const scopeEscalated = JSON.parse(
      runNode([
        "scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath,
        "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", fingerprint,
      ])
    );
    if (JSON.stringify(scopeEscalated) !== JSON.stringify(projectFirstSeam)) {
      fail("resolve-issue-context pre-code scope escalation with superseded approval must fall back to the exact project-first seam contract");
    }

    // Negative halves of the fixture pin stable integrity failures: pretending
    // the risky body is still standard is a broken marker, while carrying the
    // old standard fingerprint into the risky body is stale.
    fs.writeFileSync(
      riskEscalatedMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${riskEscalatedFingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${riskEscalatedFingerprint}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context risk-escalation downgrade fixture",
      () => runNode([
        "scripts/resolve-issue-context.mjs", "--issue", riskEscalatedIssuePath,
        "--marker", riskEscalatedMarkerPath, "--config", enableConfigPath,
        "--label", "issue-only", "--approval-verified", riskEscalatedFingerprint,
      ]),
      "issue-only-lane: broken marker: marker Risk class"
    );
    fs.writeFileSync(
      riskEscalatedMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${fingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: risky", `Approval: ${fingerprint}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context risk-escalation stale-scope fixture",
      () => runNode([
        "scripts/resolve-issue-context.mjs", "--issue", riskEscalatedIssuePath,
        "--marker", riskEscalatedMarkerPath, "--config", enableConfigPath,
        "--label", "issue-only", "--approval-verified", fingerprint,
      ]),
      "issue-only-lane: stale marker"
    );

    // Guard: a prose MENTION of the marker line (not standalone) is not a marker —
    // an Issue documenting the convention still resolves to project-first, never a
    // spurious broken-marker hard failure (this repo's own Issues do this).
    const proseIssuePath = path.join(dir, "issue-prose-mention.md");
    fs.writeFileSync(
      proseIssuePath,
      [
        "# Prose mention",
        "",
        "## Что сделать",
        "",
        "Document the `mono-issue-only marker` convention; Marker version: 1 is inline prose.",
        "",
        "## Критерии приёмки",
        "",
        "- AC1: x",
        "",
        "## Как проверить",
        "",
        "1. step",
        "",
        "## Ревью-гейт",
        "",
        "- standard",
        "",
      ].join("\n")
    );
    const prose = JSON.parse(runNode(["scripts/resolve-issue-context.mjs", "--issue", proseIssuePath]));
    if (prose.package_kind !== "project-first") {
      fail("resolve-issue-context must treat a prose mention of the marker line as project-first, not a marker");
    }

    // Guard: a fenced code block inside a section does not truncate it — a
    // `# comment` inside a ``` fence must not drop the rest of the scope out of
    // the fingerprint, or scope drift after the fence would go undetected.
    const fencedBase = [
      "# Fenced",
      "",
      "## Что сделать",
      "",
      "```sh",
      "# setup step (a comment, not a heading)",
      "run build",
      "```",
      "",
      "FENCED_TAIL after the fence is still scope.",
      "",
      "## Критерии приёмки",
      "",
      "- AC1: x",
      "",
      "## Как проверить",
      "",
      "1. step",
      "",
      "## Ревью-гейт",
      "",
      "- standard",
      "",
    ].join("\n");
    const fencedPath = path.join(dir, "issue-fenced.md");
    fs.writeFileSync(fencedPath, fencedBase);
    const fencedFp = emitFingerprint(fencedPath);
    const fencedMutPath = path.join(dir, "issue-fenced-mut.md");
    fs.writeFileSync(fencedMutPath, fencedBase.replace("FENCED_TAIL", "FENCED_TAIL_MUTATED"));
    if (emitFingerprint(fencedMutPath) === fencedFp) {
      fail("resolve-issue-context fingerprint must include scope after a fenced code block (a fence must not truncate the section)");
    }

    // Guard: semantic indentation is part of the fingerprint — re-indenting a
    // fenced code block in the scope changes the hash, so no meaning-changing
    // whitespace edit can slip past an existing approval.
    const indentA = ["# Ind", "", "## Что сделать", "", "```python", "def f():", "    return 1", "```", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const indentAPath = path.join(dir, "issue-indent-a.md");
    const indentBPath = path.join(dir, "issue-indent-b.md");
    fs.writeFileSync(indentAPath, indentA);
    fs.writeFileSync(indentBPath, indentA.replace("    return 1", "        return 1"));
    if (emitFingerprint(indentAPath) === emitFingerprint(indentBPath)) {
      fail("resolve-issue-context fingerprint must be sensitive to semantic indentation in the scope");
    }

    // Guard: the full 64-hex sha256 is emitted, never a truncated hash (a short
    // hash is a collision target for the approval binding).
    if (!/^[0-9a-f]{64}$/.test(emitFingerprint(indentAPath))) {
      fail("resolve-issue-context must emit the full 64-hex sha256 fingerprint");
    }

    // Guard: a nested subsection under a normative heading still participates in
    // the fingerprint — content under `### Edge cases` inside `## Что сделать` is
    // hashed, so edits there invalidate an approval.
    const nestedBase = (tail) =>
      ["# N", "", "## Что сделать", "", "intro line", "", "### Edge cases", "", tail, "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const nestedAPath = path.join(dir, "issue-nested-a.md");
    const nestedBPath = path.join(dir, "issue-nested-b.md");
    fs.writeFileSync(nestedAPath, nestedBase("handle empty input"));
    fs.writeFileSync(nestedBPath, nestedBase("handle HUGE input differently"));
    if (emitFingerprint(nestedAPath) === emitFingerprint(nestedBPath)) {
      fail("resolve-issue-context fingerprint must include content under nested subsections");
    }

    // Guard: section boundaries are canonically encoded — moving a "---"-delimited
    // fragment from one section into an adjacent one changes the fingerprint (a
    // raw delimiter join would let it collide).
    const boundary = (scope, desired) =>
      ["# B", "", "## Что сделать", "", scope, "", "## Желаемое поведение", "", desired, "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const boundaryAPath = path.join(dir, "issue-boundary-a.md");
    const boundaryBPath = path.join(dir, "issue-boundary-b.md");
    fs.writeFileSync(boundaryAPath, boundary("keep", "moved"));
    fs.writeFileSync(boundaryBPath, boundary("keep\n\n---\n\nmoved", ""));
    if (emitFingerprint(boundaryAPath) === emitFingerprint(boundaryBPath)) {
      fail("resolve-issue-context fingerprint must unambiguously encode section boundaries");
    }

    // Guard: a fenced EXAMPLE of the marker format is not an opt-in — an Issue
    // documenting the format in a code fence still resolves to project-first.
    const fencedMarkerPath = path.join(dir, "issue-fenced-marker.md");
    fs.writeFileSync(
      fencedMarkerPath,
      ["# Doc", "", "## Что сделать", "", "Example marker format:", "", "```text", "mono-issue-only marker", "Marker version: 1", "Scope fingerprint: abc", "Acceptance IDs: AC1", "Risk class: standard", "Approval: none", "```", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const fencedMarker = JSON.parse(runNode(["scripts/resolve-issue-context.mjs", "--issue", fencedMarkerPath]));
    if (fencedMarker.package_kind !== "project-first") {
      fail("resolve-issue-context must treat a fenced marker example as project-first, not an opt-in");
    }

    // Guard: fence type/length is tracked — a ~~~ line inside a ```text block does
    // not close it, so a `# heading` inside the block cannot truncate the section.
    const fenceTypeBase = (tail) =>
      ["# FT", "", "## Что сделать", "", "```text", "~~~", "# not a real heading", tail, "```", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const fenceTypeAPath = path.join(dir, "issue-fencetype-a.md");
    const fenceTypeBPath = path.join(dir, "issue-fencetype-b.md");
    fs.writeFileSync(fenceTypeAPath, fenceTypeBase("payload one"));
    fs.writeFileSync(fenceTypeBPath, fenceTypeBase("payload two"));
    if (emitFingerprint(fenceTypeAPath) === emitFingerprint(fenceTypeBPath)) {
      fail("resolve-issue-context fence tracking must honor fence type so nested content stays in the section");
    }

    // Guard: a duplicate normative section is not ignored — content in a SECOND
    // `## Что сделать` is hashed too, so it cannot change post-approval unnoticed.
    const dupBase = (second) =>
      ["# Dup", "", "## Что сделать", "", "first scope", "", "## Что сделать", "", second, "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const dupAPath = path.join(dir, "issue-dup-a.md");
    const dupBPath = path.join(dir, "issue-dup-b.md");
    fs.writeFileSync(dupAPath, dupBase("second scope A"));
    fs.writeFileSync(dupBPath, dupBase("second scope B"));
    if (emitFingerprint(dupAPath) === emitFingerprint(dupBPath)) {
      fail("resolve-issue-context fingerprint must include duplicate normative sections");
    }

    // Guard: an issue-only package must be a self-contained Issue — missing
    // scope/behavior or non-goals is rejected even with valid acceptance + verify.
    const incompletePath = path.join(dir, "issue-incomplete.md");
    fs.writeFileSync(
      incompletePath,
      ["# Incomplete", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const incompleteFp = emitFingerprint(incompletePath);
    const incompleteMarkerPath = path.join(dir, "marker-incomplete.md");
    fs.writeFileSync(
      incompleteMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${incompleteFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${incompleteFp}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context incomplete contract fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", incompletePath, "--marker", incompleteMarkerPath,
          "--label", "issue-only", "--approval-verified", incompleteFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: an INLINE marker (marker source defaults to the issue body) is
    // stripped before hashing, so its own fingerprint field does not change the
    // hash — the package resolves issue-only, never self-referentially stale.
    const inlineBody = ["# Inline", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "- AC2: y", "", "## Как проверить", "", "1. s", "2. t", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const inlinePath = path.join(dir, "issue-inline.md");
    fs.writeFileSync(inlinePath, inlineBody);
    const inlineFp = emitFingerprint(inlinePath);
    fs.writeFileSync(
      inlinePath,
      `${inlineBody}\nmono-issue-only marker\nMarker version: 1\nScope fingerprint: ${inlineFp}\nAcceptance IDs: AC1, AC2\nRisk class: standard\nApproval: ${inlineFp}\n`
    );
    const inlineResolved = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", inlinePath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", inlineFp])
    );
    if (inlineResolved.package_kind !== "issue-only") {
      fail("resolve-issue-context inline marker must be stripped before hashing so it resolves issue-only, not stale");
    }

    // Guard: most-recent-wins recovery for INLINE markers — a renewed (second)
    // inline marker is authoritative, and BOTH the superseded and the fresh blocks
    // are stripped before hashing, so an old block (stale fingerprint, higher risk)
    // never binds into the fingerprint or contaminates the review-gate class.
    const renewBody = ["# Renew", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "- AC2: y", "", "## Как проверить", "", "1. s", "2. t", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const renewPath = path.join(dir, "issue-renew.md");
    fs.writeFileSync(renewPath, renewBody);
    const renewFp = emitFingerprint(renewPath);
    fs.writeFileSync(
      renewPath,
      `${renewBody}\nmono-issue-only marker\nMarker version: 1\nScope fingerprint: deadbeefdead\nAcceptance IDs: AC1, AC2\nRisk class: deep\nApproval: deadbeefdead\n\nmono-issue-only marker\nMarker version: 1\nScope fingerprint: ${renewFp}\nAcceptance IDs: AC1, AC2\nRisk class: standard\nApproval: ${renewFp}\n`
    );
    const renewResolved = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", renewPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", renewFp])
    );
    if (renewResolved.package_kind !== "issue-only") {
      fail("resolve-issue-context must strip ALL inline markers (superseded + fresh) and honor the newest, so a renewed inline marker resolves issue-only");
    }

    // Guard: negative headings are not miscounted as behavior — an English Issue
    // with only Non-goals (plus acceptance + verify) has no described behavior and
    // is rejected, not admitted as a self-contained package.
    const negHeadingPath = path.join(dir, "issue-neg-heading.md");
    fs.writeFileSync(
      negHeadingPath,
      ["# Neg", "", "## Acceptance", "", "- AC1: x", "", "## How to verify", "", "1. s", "", "## Non-goals", "", "- out of scope thing", "", "## Review gate", "", "- standard", ""].join("\n")
    );
    const negFp = emitFingerprint(negHeadingPath);
    const negMarkerPath = path.join(dir, "marker-neg.md");
    fs.writeFileSync(
      negMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${negFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${negFp}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context negative-heading behavior fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", negHeadingPath, "--marker", negMarkerPath,
          "--label", "issue-only", "--approval-verified", negFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a verification given as a bare command block (no list) is a valid
    // step, not "no steps" — the package resolves issue-only and the command is
    // preserved in the oracle's verify_steps.
    const cmdVerifyBody = ["# Cmd", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "```sh", "npm test", "```", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const cmdVerifyPath = path.join(dir, "issue-cmd-verify.md");
    fs.writeFileSync(cmdVerifyPath, cmdVerifyBody);
    const cmdVerifyFp = emitFingerprint(cmdVerifyPath);
    const cmdVerifyMarkerPath = path.join(dir, "marker-cmd-verify.md");
    fs.writeFileSync(
      cmdVerifyMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${cmdVerifyFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${cmdVerifyFp}`].join("\n")}\n`
    );
    const cmdVerify = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", cmdVerifyPath, "--marker", cmdVerifyMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", cmdVerifyFp])
    );
    if (cmdVerify.package_kind !== "issue-only") {
      fail("resolve-issue-context must accept a bare command-block verification as a valid step");
    }
    if (!cmdVerify.behavioral_oracle.verify_steps.some((step) => step.includes("npm test"))) {
      fail("resolve-issue-context must preserve command-block content in verify_steps");
    }

    // Guard: an over-broad positive-scope heading is not counted as behavior — an
    // Issue whose only scope-ish heading is "Scope exclusions" (a negative) has no
    // described behavior and is rejected as not self-contained.
    const scopeExclPath = path.join(dir, "issue-scope-excl.md");
    fs.writeFileSync(
      scopeExclPath,
      ["# SE", "", "## Scope exclusions", "", "- not this", "", "## Acceptance", "", "- AC1: x", "", "## How to verify", "", "1. s", "", "## Out of scope", "", "- nor that", "", "## Review gate", "", "- standard", ""].join("\n")
    );
    const scopeExclFp = emitFingerprint(scopeExclPath);
    const scopeExclMarkerPath = path.join(dir, "marker-scope-excl.md");
    fs.writeFileSync(
      scopeExclMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${scopeExclFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${scopeExclFp}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context scope-exclusions heading fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", scopeExclPath, "--marker", scopeExclMarkerPath,
          "--label", "issue-only", "--approval-verified", scopeExclFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: verify_steps splits only on TOP-LEVEL items — a nested item and a
    // fenced "2." line stay in their parent step, matching the section structure.
    const nestedVerifyBody = ["# NV", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. Run the check:", "   - confirm the result", "   ```sh", "   2. not a step", "   ```", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const nestedVerifyPath = path.join(dir, "issue-nested-verify.md");
    fs.writeFileSync(nestedVerifyPath, nestedVerifyBody);
    const nvFp = emitFingerprint(nestedVerifyPath);
    const nvMarkerPath = path.join(dir, "marker-nv.md");
    fs.writeFileSync(nvMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${nvFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${nvFp}`].join("\n")}\n`);
    const nv = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", nestedVerifyPath, "--marker", nvMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", nvFp])
    );
    if (nv.package_kind !== "issue-only") fail("resolve-issue-context nested-verify fixture must resolve issue-only");
    if (nv.behavioral_oracle.verify_steps.length !== 1) {
      fail("resolve-issue-context must split verify_steps only on top-level items (nested item + fenced line are not separate steps)");
    }

    // Guard: a behavior section whose content starts with a nested subheading is
    // still described behavior (extractSection keeps nested subsections).
    const nestedBehaviorBody = ["# NB", "", "## Что сделать", "", "### Details", "", "- the actual scope", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const nestedBehaviorPath = path.join(dir, "issue-nested-behavior.md");
    fs.writeFileSync(nestedBehaviorPath, nestedBehaviorBody);
    const nbFp = emitFingerprint(nestedBehaviorPath);
    const nbMarkerPath = path.join(dir, "marker-nb.md");
    fs.writeFileSync(nbMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${nbFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${nbFp}`].join("\n")}\n`);
    const nb = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", nestedBehaviorPath, "--marker", nbMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", nbFp])
    );
    if (nb.package_kind !== "issue-only") {
      fail("resolve-issue-context must count a behavior section starting with a nested subheading as described behavior");
    }

    // Guard: a behavior heading whose only content is an EMPTY fenced block has no
    // substantive content and is rejected — a fence marker is not behavior.
    const emptyFenceBody = ["# EF", "", "## Что сделать", "", "```", "```", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const emptyFencePath = path.join(dir, "issue-empty-fence.md");
    fs.writeFileSync(emptyFencePath, emptyFenceBody);
    const efFp = emitFingerprint(emptyFencePath);
    const efMarkerPath = path.join(dir, "marker-ef.md");
    fs.writeFileSync(efMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${efFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${efFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context empty-fence behavior fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", emptyFencePath, "--marker", efMarkerPath,
          "--label", "issue-only", "--approval-verified", efFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: stripMarkerBlock removes ONLY recognized marker fields — normative
    // text like "Endpoint: /admin/delete" after a (superseded) marker line stays
    // in the fingerprint, so changing it stales the approval.
    const afterMarker = (endpoint) =>
      ["# AM", "", "## Что сделать", "", "mono-issue-only marker", "Marker version: 1", "Scope fingerprint: deadbeefdead", "Acceptance IDs: AC1", "Risk class: standard", "Approval: none", `Endpoint: ${endpoint}`, "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const amAPath = path.join(dir, "issue-am-a.md");
    const amBPath = path.join(dir, "issue-am-b.md");
    fs.writeFileSync(amAPath, afterMarker("/admin/read"));
    fs.writeFileSync(amBPath, afterMarker("/admin/delete"));
    if (emitFingerprint(amAPath) === emitFingerprint(amBPath)) {
      fail("resolve-issue-context must keep non-marker content after a marker line in the fingerprint");
    }

    // Guard: a meaning-changing heading rename changes the fingerprint — the
    // matched heading text is bound into the hash, so "Scope" vs "Scope exclusions"
    // (mapping the same body) are distinct.
    const renameBody = (scopeHeading) =>
      ["# RN", "", `## ${scopeHeading}`, "", "- the body", "", "## Objective", "", "the objective", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const rnAPath = path.join(dir, "issue-rn-a.md");
    const rnBPath = path.join(dir, "issue-rn-b.md");
    fs.writeFileSync(rnAPath, renameBody("Scope"));
    fs.writeFileSync(rnBPath, renameBody("Scope exclusions"));
    if (emitFingerprint(rnAPath) === emitFingerprint(rnBPath)) {
      fail("resolve-issue-context must bind the matched heading text into the fingerprint (a rename changes the hash)");
    }

    // Guard: a bare nested subheading with no body under it is not substantive
    // behavior — the completeness gate rejects it.
    const emptyNestedPath = path.join(dir, "issue-empty-nested.md");
    fs.writeFileSync(
      emptyNestedPath,
      ["# EN", "", "## Что сделать", "", "### Details", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const enFp = emitFingerprint(emptyNestedPath);
    const enMarkerPath = path.join(dir, "marker-en.md");
    fs.writeFileSync(enMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${enFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${enFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context empty nested behavior fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", emptyNestedPath, "--marker", enMarkerPath,
          "--label", "issue-only", "--approval-verified", enFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a marker with duplicate Acceptance IDs (padding the count to mask a
    // missing required id) is rejected — IDs are compared as deduped sets.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC1",
      "Risk class: standard",
      `Approval: ${fingerprint}`,
    ]);
    expectCommandFailure(
      "resolve-issue-context duplicate acceptance id fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, ...issueOnlyArgs]),
      "issue-only-lane: broken marker: duplicate Acceptance IDs"
    );

    // Guard: a marker line OUTSIDE a fence whose fields are all INSIDE a fenced
    // code block collects no real fields (fenced = documentation example) and
    // fails closed, never a silent issue-only even with valid label/approval args.
    const fencedFieldsMarkerPath = path.join(dir, "marker-fenced-fields.md");
    fs.writeFileSync(
      fencedFieldsMarkerPath,
      `${["mono-issue-only marker", "```text", "Marker version: 1", `Scope fingerprint: ${fingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${fingerprint}`, "```"].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context fenced marker fields fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", fencedFieldsMarkerPath,
          ...issueOnlyArgs,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a heading with valid Markdown indentation (1-3 spaces) is recognized,
    // so content under an indented " ## Scope" section binds the fingerprint.
    const indentHeadingBase = (tail) =>
      ["# IH", "", " ## Что сделать", "", tail, "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const ihAPath = path.join(dir, "issue-ih-a.md");
    const ihBPath = path.join(dir, "issue-ih-b.md");
    fs.writeFileSync(ihAPath, indentHeadingBase("- scope A"));
    fs.writeFileSync(ihBPath, indentHeadingBase("- scope B"));
    if (emitFingerprint(ihAPath) === emitFingerprint(ihBPath)) {
      fail("resolve-issue-context must recognize indented Markdown headings so their content binds the fingerprint");
    }

    // Guard: a behavior section whose only content is an HTML comment is not
    // substantive and is rejected — an invisible comment is not described behavior.
    const htmlCommentPath = path.join(dir, "issue-html-comment.md");
    fs.writeFileSync(
      htmlCommentPath,
      ["# HC", "", "## Что сделать", "", "<!-- TODO: fill this in -->", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const hcFp = emitFingerprint(htmlCommentPath);
    const hcMarkerPath = path.join(dir, "marker-hc.md");
    fs.writeFileSync(hcMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${hcFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${hcFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context html-comment behavior fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", htmlCommentPath, "--marker", hcMarkerPath,
          "--label", "issue-only", "--approval-verified", hcFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: stripMarkerBlock skips the same leading blank lines findMarkerBlock
    // allows — an inline marker with a blank line before its fields still resolves.
    const blankInlineBody = ["# BI", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "- AC2: y", "", "## Как проверить", "", "1. s", "2. t", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const blankInlinePath = path.join(dir, "issue-blank-inline.md");
    fs.writeFileSync(blankInlinePath, blankInlineBody);
    const biFp = emitFingerprint(blankInlinePath);
    fs.writeFileSync(
      blankInlinePath,
      `${blankInlineBody}\nmono-issue-only marker\n\nMarker version: 1\nScope fingerprint: ${biFp}\nAcceptance IDs: AC1, AC2\nRisk class: standard\nApproval: ${biFp}\n`
    );
    const blankInline = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", blankInlinePath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", biFp])
    );
    if (blankInline.package_kind !== "issue-only") {
      fail("resolve-issue-context must strip an inline marker with a leading blank line before its fields so it resolves issue-only");
    }

    // Guard: only DECLARED acceptance IDs are collected — a cross-reference in a
    // criterion's prose ("described by AC99") and an id in a fenced example are not
    // declarations, so the oracle reports exactly the declared ids.
    const crossRefBody = ["# CR", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: preserve behavior described by AC99", "- AC2: also see AC1", "", "```", "AC77: fenced example", "```", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const crossRefPath = path.join(dir, "issue-crossref.md");
    fs.writeFileSync(crossRefPath, crossRefBody);
    const crFp = emitFingerprint(crossRefPath);
    const crMarkerPath = path.join(dir, "marker-cr.md");
    fs.writeFileSync(crMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${crFp}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${crFp}`].join("\n")}\n`);
    const cr = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", crossRefPath, "--marker", crMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", crFp])
    );
    if (cr.package_kind !== "issue-only") fail("resolve-issue-context cross-reference fixture must resolve issue-only with declared ids only");
    if (JSON.stringify(cr.behavioral_oracle.acceptance_ids) !== JSON.stringify(["AC1", "AC2"])) {
      fail("resolve-issue-context must collect only declared acceptance IDs (not cross-references or fenced examples)");
    }

    // Guard: a clean "standard" review-gate resolves issue-only. (This base issue
    // is reused below by replacing the review-gate line to test re-tier / history
    // / chain forms.)
    const reGateA = ["# RG", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: x", "", "## Как проверить", "", "1. s", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "standard", ""].join("\n");
    const reGateAPath = path.join(dir, "issue-regate-a.md");
    fs.writeFileSync(reGateAPath, reGateA);
    const rgaFp = emitFingerprint(reGateAPath);
    const rgaMarkerPath = path.join(dir, "marker-rga.md");
    fs.writeFileSync(rgaMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${rgaFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${rgaFp}`].join("\n")}\n`);
    const rga = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", reGateAPath, "--marker", rgaMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", rgaFp])
    );
    if (rga.package_kind !== "issue-only" || rga.risk_class !== "standard") {
      fail("resolve-issue-context must read the recorded review-gate class (standard), not a later 'deep' mention");
    }

    // A negated higher class still wins, but the mismatch now explains how to
    // repair the gate before approval. Preserve the exact old single-class error.
    const mismatchPrefix = 'issue-only-lane: broken marker: marker Risk class "standard" does not match the Issue review-gate class "risky"';
    for (const [name, gate, suffix] of [
      ["negated-risk", "Риск: standard.\nЗапрос только читает, поэтому не risky.", "; review-gate classes: risky, standard; leave exactly one class in the review-gate section"],
      ["repeated-classes", "standard tiny deep risky standard tiny risky", "; review-gate classes: risky, deep, standard, tiny; leave exactly one class in the review-gate section"],
      ["single-class-mismatch", "Риск: risky.", ""],
    ]) {
      const gatePath = path.join(dir, `issue-${name}.md`);
      const gateMarkerPath = path.join(dir, `marker-${name}.md`);
      fs.writeFileSync(gatePath, reGateA.replace("\nstandard\n", `\n${gate}\n`));
      const gateFp = emitFingerprint(gatePath);
      fs.writeFileSync(gateMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${gateFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${gateFp}`].join("\n")}\n`);
      const result = spawnSync(process.execPath, [
        "scripts/resolve-issue-context.mjs", "--issue", gatePath, "--marker", gateMarkerPath,
        "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", gateFp,
      ], { cwd: root, encoding: "utf8" });
      if (result.status !== 1 || result.stdout !== "" || result.stderr.trim() !== mismatchPrefix + suffix) {
        fail(`resolve-issue-context ${name} must preserve the mismatch and append only the distinct descending classes hint when needed`);
      }
    }

    // The intake check uses the existing resolver with a separate draft marker:
    // Approval:none and no label must stay project-first, yet catch broken/stale.
    const draftMarkerPath = path.join(dir, "marker-draft.md");
    fs.writeFileSync(draftMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${rgaFp}`, "Acceptance IDs: AC1", "Risk class: standard", "Approval: none"].join("\n")}\n`);
    const draftArgs = ["scripts/resolve-issue-context.mjs", "--issue", reGateAPath, "--marker", draftMarkerPath, "--config", enableConfigPath];
    if (JSON.parse(runNode(draftArgs)).package_kind !== "project-first") {
      fail("resolve-issue-context draft marker must validate without activating issue-only before approval");
    }
    fs.writeFileSync(reGateAPath, reGateA.replace("\nstandard\n", "\nРиск: standard.\nЗапрос только читает, поэтому не risky.\n"));
    const draftFp = emitFingerprint(reGateAPath);
    fs.writeFileSync(draftMarkerPath, fs.readFileSync(draftMarkerPath, "utf8").replace(rgaFp, draftFp));
    expectCommandFailure("resolve-issue-context draft marker catches multiple classes before approval", () => runNode(draftArgs), mismatchPrefix + "; review-gate classes: risky, standard; leave exactly one class in the review-gate section");
    fs.writeFileSync(reGateAPath, reGateA + "\nChanged body after draft.\n");
    fs.writeFileSync(draftMarkerPath, fs.readFileSync(draftMarkerPath, "utf8").replace(draftFp, rgaFp));
    expectCommandFailure("resolve-issue-context draft marker catches stale live body before approval", () => runNode(draftArgs), "issue-only-lane: stale marker");
    fs.writeFileSync(reGateAPath, reGateA);

    // And an explicit re-tier "standard→deep" records the target deep (out of the
    // Phase-1 envelope → project-first).
    const reGateB = reGateA.replace("standard", "standard→deep (new abstraction)");
    const reGateBPath = path.join(dir, "issue-regate-b.md");
    fs.writeFileSync(reGateBPath, reGateB);
    const rgbFp = emitFingerprint(reGateBPath);
    const rgbMarkerPath = path.join(dir, "marker-rgb.md");
    fs.writeFileSync(rgbMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${rgbFp}`, "Acceptance IDs: AC1", "Risk class: deep", `Approval: ${rgbFp}`].join("\n")}\n`);
    const rgb = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", reGateBPath, "--marker", rgbMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", rgbFp])
    );
    if (rgb.package_kind !== "project-first") {
      fail("resolve-issue-context must read a 'standard→deep' re-tier as deep (out of Phase-1 envelope → project-first)");
    }

    // Guard: a DOWNWARD re-tier "deep→standard" still records the higher class
    // (deep), so a standard marker cannot downgrade it into the lane.
    const downRetier = reGateA.replace("standard", "deep→standard (scope shrank)");
    const drPath = path.join(dir, "issue-down-retier.md");
    fs.writeFileSync(drPath, downRetier);
    const drFp = emitFingerprint(drPath);
    const drMarkerPath = path.join(dir, "marker-dr.md");
    fs.writeFileSync(drMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${drFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${drFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context downward re-tier fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", drPath, "--marker", drMarkerPath,
          "--label", "issue-only", "--approval-verified", drFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: an empty acceptance declaration ("- AC1:" with no criterion text) is
    // not a usable criterion — the Issue has no acceptance and is rejected.
    const emptyAcPath = path.join(dir, "issue-empty-ac.md");
    fs.writeFileSync(
      emptyAcPath,
      ["# EA", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1:", "", "## Как проверить", "", "1. run it", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const eaFp = emitFingerprint(emptyAcPath);
    const eaMarkerPath = path.join(dir, "marker-ea.md");
    fs.writeFileSync(eaMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${eaFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${eaFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context empty acceptance criterion fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", emptyAcPath, "--marker", eaMarkerPath,
          "--label", "issue-only", "--approval-verified", eaFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a verification placeholder ("1. <!-- TODO -->") is not a real step —
    // the Issue has no verification and is rejected.
    const placeholderVerifyPath = path.join(dir, "issue-placeholder-verify.md");
    fs.writeFileSync(
      placeholderVerifyPath,
      ["# PV", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: real criterion", "", "## Как проверить", "", "1. <!-- TODO -->", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const pvFp = emitFingerprint(placeholderVerifyPath);
    const pvMarkerPath = path.join(dir, "marker-pv.md");
    fs.writeFileSync(pvMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${pvFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${pvFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context placeholder verify fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", placeholderVerifyPath, "--marker", pvMarkerPath,
          "--label", "issue-only", "--approval-verified", pvFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a "## Что сделать" whose body is ONLY nested OTHER normative sections
    // has no scope description of its own and is rejected.
    const nestedForeignPath = path.join(dir, "issue-nested-foreign.md");
    fs.writeFileSync(
      nestedForeignPath,
      ["# NF", "", "## Что сделать", "", "### Критерии приёмки", "", "- AC1: real criterion", "", "### Как проверить", "", "1. run it", "", "### Что не входит", "", "- ng", "", "### Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const nfFp = emitFingerprint(nestedForeignPath);
    const nfMarkerPath = path.join(dir, "marker-nf.md");
    fs.writeFileSync(nfMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${nfFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${nfFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context nested-foreign-sections fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", nestedForeignPath, "--marker", nfMarkerPath,
          "--label", "issue-only", "--approval-verified", nfFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: verify steps with valid 0-3 space indentation are separate steps.
    const indentStepsBody = ["# IS", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "  1. first check", "  2. second check", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const indentStepsPath = path.join(dir, "issue-indent-steps.md");
    fs.writeFileSync(indentStepsPath, indentStepsBody);
    const isFp = emitFingerprint(indentStepsPath);
    const isMarkerPath = path.join(dir, "marker-is.md");
    fs.writeFileSync(isMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${isFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${isFp}`].join("\n")}\n`);
    const is = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", indentStepsPath, "--marker", isMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", isFp])
    );
    if (is.package_kind !== "issue-only" || is.behavioral_oracle.verify_steps.length !== 2) {
      fail("resolve-issue-context must treat 0-3 space indented list items as separate verify steps");
    }

    // Guard: only the EXACT authoritative "Review gate" heading sets the class — an
    // earlier "Review gate considerations" section cannot mask the deep class and
    // downgrade the package into the lane.
    const gateDupPath = path.join(dir, "issue-gate-dup.md");
    fs.writeFileSync(
      gateDupPath,
      ["# GD", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run it", "", "## Что не входит", "", "- ng", "", "## Review gate considerations", "", "- standard was rejected", "", "## Review gate", "", "- deep", ""].join("\n")
    );
    const gdFp = emitFingerprint(gateDupPath);
    const gdMarkerPath = path.join(dir, "marker-gd.md");
    fs.writeFileSync(gdMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${gdFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${gdFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context review-gate considerations fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", gateDupPath, "--marker", gdMarkerPath,
          "--label", "issue-only", "--approval-verified", gdFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a duplicate Acceptance ID declared in the issue body is ambiguous and
    // rejected, like a duplicate id in the marker.
    const dupAcPath = path.join(dir, "issue-dup-ac.md");
    fs.writeFileSync(
      dupAcPath,
      ["# DA", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: first criterion", "- AC1: second criterion, same id", "", "## Как проверить", "", "1. run it", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const daFp = emitFingerprint(dupAcPath);
    const daMarkerPath = path.join(dir, "marker-da.md");
    fs.writeFileSync(daMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${daFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${daFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context duplicate body acceptance id fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", dupAcPath, "--marker", daMarkerPath,
          "--label", "issue-only", "--approval-verified", daFp,
        ]),
      "issue-only-lane: broken marker: duplicate Acceptance ID declared in issue body"
    );

    // Guard: a re-classification CHAIN records the highest class — "tiny→standard→
    // deep" is deep, so a standard marker cannot downgrade it into the lane.
    const chainGate = reGateA.replace("standard", "tiny→standard→deep (grew twice)");
    const chainPath = path.join(dir, "issue-chain.md");
    fs.writeFileSync(chainPath, chainGate);
    const chFp = emitFingerprint(chainPath);
    const chMarkerPath = path.join(dir, "marker-ch.md");
    fs.writeFileSync(chMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${chFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${chFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context re-tier chain fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", chainPath, "--marker", chMarkerPath,
          "--label", "issue-only", "--approval-verified", chFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: Linear task-list acceptance criteria ("- [ ] AC1: ...") are recognized.
    const checklistBody = ["# CL", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- [ ] AC1: resolver works", "- [x] AC2: marker parses", "", "## Как проверить", "", "1. run it", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const checklistPath = path.join(dir, "issue-checklist.md");
    fs.writeFileSync(checklistPath, checklistBody);
    const clFp = emitFingerprint(checklistPath);
    const clMarkerPath = path.join(dir, "marker-cl.md");
    fs.writeFileSync(clMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${clFp}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${clFp}`].join("\n")}\n`);
    const cl = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", checklistPath, "--marker", clMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", clFp])
    );
    if (cl.package_kind !== "issue-only" || JSON.stringify(cl.behavioral_oracle.acceptance_ids) !== JSON.stringify(["AC1", "AC2"])) {
      fail("resolve-issue-context must recognize Markdown task-list acceptance criteria");
    }

    // Guard: a re-tier chain in "risk history" cannot LOWER the authoritative class
    // — "risky; previous history: tiny→standard" stays risky.
    const historyGate = reGateA.replace("standard", "risky; previous history: tiny→standard");
    const historyPath = path.join(dir, "issue-history.md");
    fs.writeFileSync(historyPath, historyGate);
    const hyFp = emitFingerprint(historyPath);
    const hyMarkerPath = path.join(dir, "marker-hy.md");
    fs.writeFileSync(hyMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${hyFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${hyFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context risk-history fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", historyPath, "--marker", hyMarkerPath,
          "--label", "issue-only", "--approval-verified", hyFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: sections hidden inside an HTML comment are invisible — an Issue whose
    // Acceptance and How-to-verify are commented out has no oracle and is rejected.
    const commentedOraclePath = path.join(dir, "issue-commented-oracle.md");
    fs.writeFileSync(
      commentedOraclePath,
      ["# CO", "", "## Что сделать", "", "- do it", "", "<!--", "## Критерии приёмки", "", "- AC1: hidden criterion", "", "## Как проверить", "", "1. hidden step", "-->", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const coFp = emitFingerprint(commentedOraclePath);
    const coMarkerPath = path.join(dir, "marker-co.md");
    fs.writeFileSync(coMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${coFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${coFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context commented-oracle fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", commentedOraclePath, "--marker", coMarkerPath,
          "--label", "issue-only", "--approval-verified", coFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: the review-gate class is the MAX of all mentioned classes — a
    // "standard was proposed; Risk class: risky" section reads risky, so a
    // standard marker cannot enter the lane.
    const maxGate = reGateA.replace("standard", "standard was proposed; Risk class: risky");
    const maxPath = path.join(dir, "issue-max-gate.md");
    fs.writeFileSync(maxPath, maxGate);
    const mgFp = emitFingerprint(maxPath);
    const mgMarkerPath = path.join(dir, "marker-mg.md");
    fs.writeFileSync(mgMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${mgFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${mgFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context max-class review-gate fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", maxPath, "--marker", mgMarkerPath,
          "--label", "issue-only", "--approval-verified", mgFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: an ATX heading with a closing "#" sequence ("## Ревью-гейт ##") is
    // still recognized.
    const closingHashBody = ["# CH", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт ##", "", "- standard", ""].join("\n");
    const closingHashPath = path.join(dir, "issue-closing-hash.md");
    fs.writeFileSync(closingHashPath, closingHashBody);
    const chhFp = emitFingerprint(closingHashPath);
    const chhMarkerPath = path.join(dir, "marker-chh.md");
    fs.writeFileSync(chhMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${chhFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${chhFp}`].join("\n")}\n`);
    const chh = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", closingHashPath, "--marker", chhMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", chhFp])
    );
    if (chh.package_kind !== "issue-only") {
      fail("resolve-issue-context must recognize ATX headings with a closing hash sequence");
    }

    // Guard: a 4-space-indented ``` is indented code, NOT a fence, so it does not
    // hide the following normative headings.
    const fourSpaceFenceBody = ["# FS", "", "## Что сделать", "", "    ```", "    code indented", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const fourSpacePath = path.join(dir, "issue-four-space.md");
    fs.writeFileSync(fourSpacePath, fourSpaceFenceBody);
    const fsFp = emitFingerprint(fourSpacePath);
    const fsMarkerPath = path.join(dir, "marker-fs.md");
    fs.writeFileSync(fsMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${fsFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${fsFp}`].join("\n")}\n`);
    const fs4 = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", fourSpacePath, "--marker", fsMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", fsFp])
    );
    if (fs4.package_kind !== "issue-only") {
      fail("resolve-issue-context must not treat a 4-space-indented ``` as a fence that hides later headings");
    }

    // Guard: a marker line indented 4+ spaces is a Markdown indented code block (a
    // documentation example), not an opt-in — even with an otherwise-valid inline
    // marker and matching label/approval, the Issue resolves project-first.
    const cleanImBody = ["# IM", "", "## Что сделать", "", "- do it", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const cleanImPath = path.join(dir, "issue-im-clean.md");
    fs.writeFileSync(cleanImPath, cleanImBody);
    const imFp = emitFingerprint(cleanImPath);
    const indentedMarkerPath = path.join(dir, "issue-indented-marker.md");
    fs.writeFileSync(
      indentedMarkerPath,
      `${cleanImBody}\n    mono-issue-only marker\n    Marker version: 1\n    Scope fingerprint: ${imFp}\n    Acceptance IDs: AC1\n    Risk class: standard\n    Approval: ${imFp}\n`
    );
    const im = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", indentedMarkerPath, "--label", "issue-only", "--approval-verified", imFp])
    );
    if (im.package_kind !== "project-first") {
      fail("resolve-issue-context must treat a 4-space-indented marker line as project-first, not an opt-in");
    }

    // Guard: a marker line inside an HTML comment (a commented-out example, e.g. an
    // Issue documenting the format) is not a marker — it resolves project-first,
    // never a spurious broken-marker error from parsing the commented fields.
    const commentedMarkerPath = path.join(dir, "issue-commented-marker.md");
    fs.writeFileSync(
      commentedMarkerPath,
      ["# CM", "", "## Что сделать", "", "Documents the marker format:", "", "<!--", "mono-issue-only marker", "Marker version: 1", "(fields omitted in this example)", "-->", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const cmm = JSON.parse(runNode(["scripts/resolve-issue-context.mjs", "--issue", commentedMarkerPath]));
    if (cmm.package_kind !== "project-first") {
      fail("resolve-issue-context must ignore a marker line inside an HTML comment (project-first, not a broken-marker error)");
    }

    // Guard: content after an HTML comment closes mid-line ("--> real scope") is
    // visible and counts — the tail after "-->" is not skipped.
    const remainderBody = ["# RM", "", "## Что сделать", "", "<!-- placeholder note", "--> the real scope is here", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const remainderPath = path.join(dir, "issue-remainder.md");
    fs.writeFileSync(remainderPath, remainderBody);
    const rmFp = emitFingerprint(remainderPath);
    const rmMarkerPath = path.join(dir, "marker-rm.md");
    fs.writeFileSync(rmMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${rmFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${rmFp}`].join("\n")}\n`);
    const rm = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", remainderPath, "--marker", rmMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", rmFp])
    );
    if (rm.package_kind !== "issue-only") {
      fail("resolve-issue-context must see content after an HTML comment closes mid-line");
    }

    // Guard: the oracle sections use EXACT headings — "## Acceptance history" and
    // "## Verify exclusions" are not the canonical acceptance/verify sections, so an
    // Issue lacking the real ones has no oracle and is rejected.
    const looseHeadingPath = path.join(dir, "issue-loose-heading.md");
    fs.writeFileSync(
      looseHeadingPath,
      ["# LH", "", "## Что сделать", "", "- do it", "", "## Acceptance history", "", "- AC1: old criterion", "", "## Verify exclusions", "", "1. not a real step", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const lhFp = emitFingerprint(looseHeadingPath);
    const lhMarkerPath = path.join(dir, "marker-lh.md");
    fs.writeFileSync(lhMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${lhFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${lhFp}`].join("\n")}\n`);
    expectCommandFailure(
      "resolve-issue-context loose-oracle-heading fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", looseHeadingPath, "--marker", lhMarkerPath,
          "--label", "issue-only", "--approval-verified", lhFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: marker fields indented 4+ spaces are a Markdown indented code block —
    // an example with an unindented marker line and indented fields collects no
    // fields and fails closed, never a silent issue-only.
    const aFp = "a".repeat(64);
    const indentedFieldsPath = path.join(dir, "issue-indented-fields.md");
    fs.writeFileSync(
      indentedFieldsPath,
      ["# IF", "", "## Что сделать", "", "Example:", "", "mono-issue-only marker", "", `    Marker version: 1`, `    Scope fingerprint: ${aFp}`, "    Acceptance IDs: AC1", "    Risk class: standard", `    Approval: ${aFp}`, "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    expectCommandFailure(
      "resolve-issue-context indented marker fields fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", indentedFieldsPath,
          "--label", "issue-only", "--approval-verified", aFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a "<!--" inside a fenced code block is literal, not a comment — it must
    // NOT swallow the real sections after the fence.
    const commentInFenceBody = ["# CF", "", "## Что сделать", "", "```", "<!-- this is code, not a comment", "```", "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const cfPath = path.join(dir, "issue-comment-in-fence.md");
    fs.writeFileSync(cfPath, commentInFenceBody);
    const cfFp = emitFingerprint(cfPath);
    const cfMarkerPath = path.join(dir, "marker-cf.md");
    fs.writeFileSync(cfMarkerPath, `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${cfFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${cfFp}`].join("\n")}\n`);
    const cf = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", cfPath, "--marker", cfMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", cfFp])
    );
    if (cf.package_kind !== "issue-only") {
      fail("resolve-issue-context must treat <!-- inside a fence as literal, not swallow the following sections");
    }

    // Guard: marker fields with a mixed space+tab indent reaching 4 columns are
    // indented code, not fields — fail closed (the old space-only check missed this).
    const tabFp = "b".repeat(64);
    const tabFieldsPath = path.join(dir, "issue-tab-fields.md");
    fs.writeFileSync(
      tabFieldsPath,
      ["# TF", "", "## Что сделать", "", "mono-issue-only marker", "", "  \tMarker version: 1", `  \tScope fingerprint: ${tabFp}`, "  \tAcceptance IDs: AC1", "  \tRisk class: standard", `  \tApproval: ${tabFp}`, "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    expectCommandFailure(
      "resolve-issue-context tab-indented marker fields fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", tabFieldsPath,
          "--label", "issue-only", "--approval-verified", tabFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a 4+-column-indented recognized-key line after an inline marker is
    // Markdown code, not a field — stripMarkerBlock leaves it in the whole-body
    // fingerprint, so changing it invalidates the approval.
    const indentedAfterMarker = (val) =>
      ["# IAM", "", "## Что сделать", "", "- do it", "", "mono-issue-only marker", "Marker version: 1", "Scope fingerprint: x", "Acceptance IDs: AC1", "Risk class: standard", "Approval: none", `    Risk class: ${val}`, "", "## Критерии приёмки", "", "- AC1: real", "", "## Как проверить", "", "1. run", "", "## Что не входит", "", "- ng", "", "## Ревью-гейт", "", "- standard", ""].join("\n");
    const iamAPath = path.join(dir, "issue-iam-a.md");
    const iamBPath = path.join(dir, "issue-iam-b.md");
    fs.writeFileSync(iamAPath, indentedAfterMarker("keep"));
    fs.writeFileSync(iamBPath, indentedAfterMarker("changed"));
    if (emitFingerprint(iamAPath) === emitFingerprint(iamBPath)) {
      fail("resolve-issue-context must keep a 4+-indent recognized-key line in the fingerprint (not strip it as a marker field)");
    }

    // Guard: a stale scope fingerprint is a hard violation, not a silent lane.
    writeMarker([
      "Marker version: 1",
      "Scope fingerprint: deadbeef12ab",
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
    ]);
    expectCommandFailure(
      "resolve-issue-context stale fingerprint fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: stale marker"
    );

    // Guard: a structurally broken marker (unknown version) is a hard violation.
    writeMarker([
      "Marker version: 2",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
    ]);
    expectCommandFailure(
      "resolve-issue-context broken marker version fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker"
    );

    // Guard: the marker ≠ route-record boundary is executable — a route-record
    // field is rejected.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
      "route_revision: 7",
    ]);
    expectCommandFailure(
      "resolve-issue-context forbidden route-record field fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker"
    );

    // Guard: the "exactly five fields, no more" contract is executable — an extra
    // sixth field (even a benign one) is rejected, so the marker can't quietly grow.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
      "Notes: sneaky sixth field",
    ]);
    expectCommandFailure(
      "resolve-issue-context unknown extra field fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker: unknown field"
    );

    // Guard: the Phase-1 eligibility envelope is executable — a marker that
    // MATCHES an Issue genuinely classified deep/risky (its review-gate carries
    // that class) falls back to project-first, never silently issue-only
    // (deep/risky keeps full ceremony until Phase 3).
    for (const ineligible of ["deep", "risky"]) {
      const ineligibleIssuePath = path.join(dir, `issue-${ineligible}.md`);
      fs.writeFileSync(ineligibleIssuePath, fullBody.replace("REVIEWGATE_SENTINEL standard", `REVIEWGATE_SENTINEL ${ineligible}`));
      const ineligibleFp = emitFingerprint(ineligibleIssuePath);
      const ineligibleMarkerPath = path.join(dir, `marker-${ineligible}.md`);
      fs.writeFileSync(
        ineligibleMarkerPath,
        `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${ineligibleFp}`, "Acceptance IDs: AC1, AC2", `Risk class: ${ineligible}`, `Approval: ${ineligibleFp}`].join("\n")}\n`
      );
      const outOfEnvelope = JSON.parse(
        runNode(["scripts/resolve-issue-context.mjs", "--issue", ineligibleIssuePath, "--marker", ineligibleMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", ineligibleFp])
      );
      if (outOfEnvelope.package_kind !== "project-first") {
        fail(`resolve-issue-context must fall back to project-first for an out-of-envelope ${ineligible} marker`);
      }
    }

    // Guard: the marker's Risk class cannot DOWNGRADE the Issue's authoritative
    // review-gate class — a "standard" marker on a deep Issue is rejected, not
    // silently admitted to the lane.
    const deepIssuePath = path.join(dir, "issue-deep.md");
    fs.writeFileSync(deepIssuePath, fullBody.replace("REVIEWGATE_SENTINEL standard", "REVIEWGATE_SENTINEL deep"));
    const deepFp = emitFingerprint(deepIssuePath);
    const downgradeMarkerPath = path.join(dir, "marker-downgrade.md");
    fs.writeFileSync(
      downgradeMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${deepFp}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${deepFp}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context risk downgrade fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", deepIssuePath, "--marker", downgradeMarkerPath, "--label", "issue-only", "--approval-verified", deepFp]),
      "issue-only-lane: broken marker"
    );

    // Guard: integrity is checked BEFORE the eligibility fallback — a deep marker
    // (matching a deep Issue) with a stale fingerprint still hard-fails via the
    // fingerprint check, it does not slip into a silent project-first.
    const deepStaleMarkerPath = path.join(dir, "marker-deep-stale.md");
    fs.writeFileSync(
      deepStaleMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", "Scope fingerprint: deadbeef12ab", "Acceptance IDs: AC1, AC2", "Risk class: deep", "Approval: none"].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context corrupt deep marker fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", deepIssuePath, "--marker", deepStaleMarkerPath]),
      "issue-only-lane: stale marker"
    );

    // Guard: a sixth field whose key uses a hyphen or digit is still parsed and
    // rejected, never skipped as end-of-block.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
      "Owner-ID: sneaky",
    ]);
    expectCommandFailure(
      "resolve-issue-context hyphenated extra field fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker"
    );

    // Guard: a duplicate field is ambiguous and rejected — a second value can
    // never silently mask the first (here a second Risk class hiding a first).
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: deep",
      "Risk class: standard",
      "Approval: none",
    ]);
    expectCommandFailure(
      "resolve-issue-context duplicate field fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker: duplicate field"
    );

    // Guard: a field-shaped line whose key holds punctuation the charset cannot
    // represent is a violation, not a silent block terminator that hides a field.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: none",
      "Notes.v2: sneaky",
    ]);
    expectCommandFailure(
      "resolve-issue-context unparseable line fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath]),
      "issue-only-lane: broken marker: unparseable line"
    );

    // Guard: an unparseable line BEFORE the first field is rejected too — a
    // punctuation-keyed line cannot hide ahead of Marker version.
    fs.writeFileSync(
      markerPath,
      `${["mono-issue-only marker", "Notes.v2: hidden", "Marker version: 1", `Scope fingerprint: ${fingerprint}`, "Acceptance IDs: AC1, AC2", "Risk class: standard", `Approval: ${fingerprint}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context pre-field unparseable line fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, ...issueOnlyArgs]),
      "issue-only-lane: broken marker: unparseable line"
    );

    // Guard: an empty behavioral oracle is rejected — issue-only needs at least
    // one acceptance ID and one verify step, so an Issue with no acceptance IDs
    // (and a marker whose "Acceptance IDs: ," parses empty) hard-fails.
    const emptyOraclePath = path.join(dir, "issue-empty-oracle.md");
    fs.writeFileSync(
      emptyOraclePath,
      ["# Empty oracle", "", "## Acceptance", "", "- no stable ids here", "", "## How to verify", "", "1. a step", "", "## Ревью-гейт", "", "- standard", ""].join("\n")
    );
    const emptyFp = runNode(["scripts/resolve-issue-context.mjs", "--issue", emptyOraclePath, "--emit-fingerprint"]).trim();
    const emptyOracleMarkerPath = path.join(dir, "marker-empty-oracle.md");
    fs.writeFileSync(
      emptyOracleMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${emptyFp}`, "Acceptance IDs: ,", "Risk class: standard", `Approval: ${emptyFp}`].join("\n")}\n`
    );
    expectCommandFailure(
      "resolve-issue-context empty oracle fixture",
      () =>
        runNode([
          "scripts/resolve-issue-context.mjs", "--issue", emptyOraclePath, "--marker", emptyOracleMarkerPath,
          "--label", "issue-only", "--approval-verified", emptyFp,
        ]),
      "issue-only-lane: broken marker"
    );

    // Guard: a stale (superseded) owner approval fails closed to project-first —
    // the lane never activates on an approval that does not match current scope.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      "Approval: 0000deadbeef (approved by owner for an older scope)",
    ]);
    const staleApproval = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", "0000deadbeef"])
    );
    if (staleApproval.package_kind !== "project-first") {
      fail("resolve-issue-context must fail closed to project-first on a stale (superseded) owner approval");
    }

    // ── No config switch (MONO-547, was the MONO-19 opt-in gate) ─────────────
    // A fully valid marker + verified label + fresh approval resolves issue-only
    // whatever the config says about the lane: no --config, no issueOnlyLane,
    // `enabled: false`, a non-boolean `enabled`, or no ownerPrincipal. Only a
    // structurally broken lane (non-object, blank set principal) hard-fails.
    writeMarker([
      "Marker version: 1",
      `Scope fingerprint: ${fingerprint}`,
      "Acceptance IDs: AC1, AC2",
      "Risk class: standard",
      `Approval: ${fingerprint}`,
    ]);
    const laneConfig = (name, lane) => {
      const configPath = path.join(dir, `config-${name}.json`);
      fs.writeFileSync(configPath, `${JSON.stringify({ schemaVersion: 1, ...(lane === undefined ? {} : { issueOnlyLane: lane }) }, null, 2)}\n`);
      return ["--config", configPath];
    };
    for (const [name, configArgs] of [
      ["no --config", []],
      ["no issueOnlyLane", laneConfig("no-lane")],
      ["enabled: false", laneConfig("disabled", { enabled: false, ownerPrincipal: "user_owner_1" })],
      ["enabled without ownerPrincipal", laneConfig("no-owner", { enabled: true })],
      ["non-boolean enabled", laneConfig("bad-enabled", { enabled: "false" })],
    ]) {
      const open = JSON.parse(
        runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, ...configArgs, ...issueOnlyArgs])
      );
      if (open.package_kind !== "issue-only" || open.approval_status !== "approved-fresh") {
        fail(`resolve-issue-context must resolve issue-only with ${name} (the lane has no switch)`);
      }
    }
    expectCommandFailure(
      "resolve-issue-context blank ownerPrincipal fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, ...laneConfig("blank-owner", { ownerPrincipal: "   " }), ...issueOnlyArgs]),
      "issue-only-lane: invalid config"
    );
    expectCommandFailure(
      "resolve-issue-context non-object issueOnlyLane fixture",
      () => runNode(["scripts/resolve-issue-context.mjs", "--issue", issuePath, "--marker", markerPath, ...laneConfig("nonobject-lane", "enabled"), ...issueOnlyArgs]),
      "issue-only-lane: invalid config"
    );

    // AC2 / MONO-15 stale-approval fixture — the create-then-approve read-back
    // guard. A marker approved against fingerprint F goes STALE the moment ANY of
    // the four contract sections (scope, acceptance, verify, non-goals) is edited
    // after approval: the whole-body fingerprint no longer matches F, so the
    // resolver hard-fails with `stale marker` and never silently resolves the
    // edited body as issue-only. This exercises the EXISTING whole-body detection
    // (no new hashing path) and proves the intake transaction parks any package
    // whose body drifts between approve and activate.
    const staleBase = [
      "# Stale After Approval",
      "",
      "## Что сделать",
      "",
      "- STALE_SCOPE build the widget",
      "",
      "## Критерии приёмки",
      "",
      "- AC1: STALE_ACCEPTANCE the widget renders",
      "",
      "## Как проверить",
      "",
      "1. STALE_VERIFY run the widget suite",
      "",
      "## Что не входит",
      "",
      "- STALE_NONGOALS theming work",
      "",
      "## Ревью-гейт",
      "",
      "- standard, pre-ship review",
      "",
    ].join("\n");
    const staleBasePath = path.join(dir, "issue-stale-base.md");
    fs.writeFileSync(staleBasePath, staleBase);
    const staleFp = emitFingerprint(staleBasePath);
    // The marker the owner approved against fingerprint F (the unedited body).
    const staleMarkerPath = path.join(dir, "marker-stale-after-approval.md");
    fs.writeFileSync(
      staleMarkerPath,
      `${["mono-issue-only marker", "Marker version: 1", `Scope fingerprint: ${staleFp}`, "Acceptance IDs: AC1", "Risk class: standard", `Approval: ${staleFp}`].join("\n")}\n`
    );
    // Sanity: the unedited body resolves issue-only under the approved marker, so
    // the failures below are caused only by the post-approval body edit.
    const staleBaseResolved = JSON.parse(
      runNode(["scripts/resolve-issue-context.mjs", "--issue", staleBasePath, "--marker", staleMarkerPath, "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", staleFp])
    );
    if (staleBaseResolved.package_kind !== "issue-only") {
      fail("resolve-issue-context stale-approval base must resolve issue-only before any post-approval edit");
    }
    // Editing ANY of the four sections after approval invalidates it: the marker
    // still records F while the body now hashes to F', so the resolver hard-fails.
    for (const [sentinel, label] of [
      ["STALE_SCOPE", "scope"],
      ["STALE_ACCEPTANCE", "acceptance"],
      ["STALE_VERIFY", "verify"],
      ["STALE_NONGOALS", "non-goals"],
    ]) {
      const editedPath = path.join(dir, `issue-stale-${sentinel}.md`);
      fs.writeFileSync(editedPath, staleBase.replace(sentinel, `${sentinel}_EDITED_AFTER_APPROVAL`));
      expectCommandFailure(
        `resolve-issue-context stale-approval ${label}-edit fixture`,
        () =>
          runNode([
            "scripts/resolve-issue-context.mjs", "--issue", editedPath, "--marker", staleMarkerPath,
            "--config", enableConfigPath, "--label", "issue-only", "--approval-verified", staleFp,
          ]),
        "issue-only-lane: stale marker"
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function validateWatcherContaminationBehavior() {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-workflow-watcher-"));
  try {
    const logsDir = path.join(fixtureRoot, "logs");
    fs.mkdirSync(logsDir);

    const contaminated = [
      "Reading additional input from stdin...",
      JSON.stringify({ type: "thread.started", thread_id: "fixture-thread" }),
      "",
    ].join("\n");
    const longEventPrefix = 'Reading additional input from stdin...\n{"type":"thread.started","payload":"';
    const boundaryPadding = (4095 - Buffer.byteLength(longEventPrefix) % 4096 + 4096) % 4096;
    const contaminatedWithBoundarySplit = `${longEventPrefix}${"x".repeat(boundaryPadding)}é"}\n`;
    const fixtures = {
      "MONO-101-mono-implement-a1.jsonl": contaminated,
      "MONO-102-mono-implement-a1.jsonl": contaminatedWithBoundarySplit,
      "MONO-103-mono-implement-a1.jsonl": "Reading additional input from stdin...\n",
      "MONO-104-mono-implement-a1.jsonl": "\n\n",
    };
    const stale = new Date(Date.now() - 181_000);
    for (const [name, body] of Object.entries(fixtures)) {
      const logPath = path.join(logsDir, name);
      fs.writeFileSync(logPath, body);
      fs.utimesSync(logPath, stale, stale);
    }
    fs.writeFileSync(
      path.join(fixtureRoot, "workers.json"),
      JSON.stringify({
        "MONO-101": { transport: "codex-cli", stage: "mono-implement", pid: process.pid, log: path.join(logsDir, "MONO-101-mono-implement-a1.jsonl") },
        "MONO-102": { transport: "codex-cli", stage: "mono-implement", pid: 999_999_999, log: path.join(logsDir, "MONO-102-mono-implement-a1.jsonl") },
        "MONO-103": { transport: "codex-cli", stage: "mono-implement", pid: 999_999_999, log: path.join(logsDir, "MONO-103-mono-implement-a1.jsonl") },
        "MONO-104": { transport: "codex-cli", stage: "mono-implement", pid: 999_999_999, log: path.join(logsDir, "MONO-104-mono-implement-a1.jsonl") },
      })
    );

    const result = spawnSync(
      process.execPath,
      [
        "scripts/watch-workers.mjs",
        "--root",
        fixtureRoot,
        "--stall-sec",
        "90",
        ...watcherClockFixture(fixtureRoot),
        "--once",
      ],
      { cwd: root, encoding: "utf8" }
    );
    const stdout = result.stdout || "";
    const stderr = result.stderr || "";
    if (result.status !== 0) {
      fail(`watcher contamination fixture failed to run: ${stderr || result.error?.message || `exit ${result.status}`}`);
      return;
    }

    if (!stdout.includes("EVENT:deadline MONO-101")) {
      fail("contaminated watcher log with a live writer must still emit deadline");
    }
    if (!stdout.includes("EVENT:dead MONO-102")) {
      fail("contaminated watcher log with a gone writer must still emit dead");
    }
    if (/EVENT:spawn-fail MONO-10[12]\b/.test(stdout)) {
      fail("contaminated watcher logs with valid JSON events must not emit spawn-fail");
    }
    if (!stdout.includes("EVENT:spawn-fail MONO-103") || !stdout.includes("EVENT:spawn-fail MONO-104")) {
      fail("watcher logs without JSON events, including blank-only output, must emit spawn-fail");
    }
    const contaminationWarnings = stderr.match(/watch-workers: non-JSON contamination before valid JSON events in MONO-10[12]-mono-implement-a1\.jsonl/g) || [];
    if (contaminationWarnings.length !== 2) {
      fail("each contaminated watcher log must emit one diagnostic warning");
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

async function validateWatcherInactiveGateSpawnBehavior() {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-workflow-watcher-inactive-"));
  let incrementalWatcher = null;
  try {
    const logsDir = path.join(fixtureRoot, "logs");
    fs.mkdirSync(logsDir);
    const freshLog = path.join(logsDir, "MONO-361-mono-implement-a1.jsonl");
    const staleLog = path.join(logsDir, "MONO-362-mono-implement-a1.jsonl");
    const otherLog = path.join(logsDir, "MONO-363-mono-implement-a1.jsonl");
    const futureLog = path.join(logsDir, "MONO-365-mono-implement-a1.jsonl");
    const partialLog = path.join(logsDir, "MONO-366-mono-implement-a1.jsonl");
    const contaminatedPartialLog = path.join(logsDir, "MONO-367-mono-implement-a1.jsonl");
    const completedFailureLog = path.join(logsDir, "MONO-368-mono-implement-a1.jsonl");
    const expiredPartialLog = path.join(logsDir, "MONO-369-mono-implement-a1.jsonl");
    const nonStartJsonLog = path.join(logsDir, "MONO-370-mono-implement-a1.jsonl");
    const contaminationOnlyLog = path.join(logsDir, "MONO-371-mono-implement-a1.jsonl");
    const missingLog = path.join(logsDir, "MONO-374-mono-implement-a1.jsonl");
    const almostExpiredLog = path.join(logsDir, "MONO-375-mono-implement-a1.jsonl");
    const oneShotLargeLog = path.join(logsDir, "MONO-376-mono-implement-a1.jsonl");
    fs.writeFileSync(freshLog, "");
    fs.writeFileSync(staleLog, "");
    fs.writeFileSync(otherLog, `${JSON.stringify({ type: "thread.started", thread_id: "other-thread" })}\n`);
    fs.writeFileSync(futureLog, "");
    fs.writeFileSync(partialLog, '{"type":"thread.started","thread_id":"partial');
    fs.writeFileSync(
      contaminatedPartialLog,
      'Reading additional input from stdin...\n{"type":"thread.started","thread_id":"partial'
    );
    fs.writeFileSync(completedFailureLog, "spawn command failed before JSON\n");
    fs.writeFileSync(expiredPartialLog, '{"type":"thread.started","thread_id":"expired');
    fs.writeFileSync(nonStartJsonLog, `${JSON.stringify({ type: "turn.completed" })}\n`);
    fs.writeFileSync(contaminationOnlyLog, "Reading additional input from stdin...\n");
    fs.writeFileSync(almostExpiredLog, "");
    fs.writeFileSync(
      oneShotLargeLog,
      `${`${JSON.stringify({ type: "turn.completed" })}\n`.repeat(12_000)}${JSON.stringify({
        type: "thread.started",
        thread_id: "one-shot-thread",
      })}\n`
    );
    const stale = new Date(Date.now() - 181_000);
    // Deliberately invert log age and registration age: startup timeout must
    // follow the durable registry publication, not a prepared log's mtime.
    fs.utimesSync(freshLog, stale, stale);
    fs.utimesSync(otherLog, stale, stale);
    fs.utimesSync(futureLog, stale, stale);
    fs.utimesSync(expiredPartialLog, stale, stale);
    fs.utimesSync(nonStartJsonLog, stale, stale);
    const registeredNow = new Date().toISOString();
    const registeredStale = stale.toISOString();
    const registeredAlmostExpired = new Date(Date.now() - 89_000).toISOString();
    const identity = {
      packVersion: "0.20.1",
      sourceCommit: "a".repeat(40),
      surfaceRevision: 3,
    };
    fs.writeFileSync(
      path.join(fixtureRoot, "workers.json"),
      JSON.stringify({
        "MONO-361": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: freshLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredNow,
          ...identity,
        },
        "MONO-362": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: staleLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
        "MONO-363": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: otherLog,
          thread_id: "other-thread",
          pid: 999_999_999,
          ...identity,
        },
        "MONO-365": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: futureLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: new Date(Date.now() + 3_600_000).toISOString(),
          ...identity,
        },
        "MONO-366": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: partialLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredNow,
          ...identity,
        },
        "MONO-367": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: contaminatedPartialLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredNow,
          ...identity,
        },
        "MONO-368": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: completedFailureLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
        "MONO-369": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: expiredPartialLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
        "MONO-370": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: nonStartJsonLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
        "MONO-371": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: contaminationOnlyLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredNow,
          ...identity,
        },
        "MONO-374": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: missingLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredNow,
          ...identity,
        },
        "MONO-375": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: almostExpiredLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredAlmostExpired,
          ...identity,
        },
        "MONO-376": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: oneShotLargeLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
      })
    );

    const result = spawnSync(
      process.execPath,
      ["scripts/watch-workers.mjs", "--root", fixtureRoot, "--stall-sec", "90", ...watcherClockFixture(fixtureRoot), "--once"],
      { cwd: root, encoding: "utf8" }
    );
    const stdout = result.stdout || "";
    if (result.status !== 0) {
      fail(`inactive gate-spawn watcher fixture failed to run: ${result.stderr || result.error?.message || `exit ${result.status}`}`);
      return;
    }
    if (/EVENT:(deadline|dead|spawn-fail) MONO-361\b/.test(stdout)) {
      fail("fresh inactive gate-spawn registration must stay quiet during its bounded startup window");
    }
    if (!stdout.includes("EVENT:spawn-fail MONO-362")) {
      fail("expired inactive gate-spawn registration must emit spawn-fail");
    }
    if (!stdout.includes("EVENT:dead MONO-363")) {
      fail("inactive gate-spawn handling must continue processing other workers");
    }
    if (!stdout.includes("EVENT:spawn-fail MONO-365")) {
      fail("future-dated inactive registration must emit spawn-fail rather than enter ordinary dead healing");
    }
    if (!stdout.includes("EVENT:spawn-fail MONO-374")) {
      fail("inactive gate-spawn registration without a readable log must emit spawn-fail");
    }
    for (const issue of ["MONO-375", "MONO-376"]) {
      if (new RegExp(`EVENT:(deadline|dead|spawn-fail) ${issue}\\b`).test(stdout)) {
        fail(`bounded startup must not fail before its threshold or before one-shot rescan (${issue})`);
      }
    }
    for (const issue of ["MONO-366", "MONO-367", "MONO-371"]) {
      if (new RegExp(`EVENT:(deadline|dead|spawn-fail) ${issue}\\b`).test(stdout)) {
        fail(`startup without thread.started must remain bounded during its window (${issue})`);
      }
    }
    for (const issue of ["MONO-368", "MONO-369", "MONO-370"]) {
      if (!stdout.includes(`EVENT:spawn-fail ${issue}`)) {
        fail(`completed failure or startup without thread.started must emit spawn-fail (${issue})`);
      }
    }

    const incrementalLog = path.join(logsDir, "MONO-372-mono-implement-a1.jsonl");
    const sentinelLog = path.join(logsDir, "MONO-373-mono-implement-a1.jsonl");
    const busyEvent = `${JSON.stringify({
      type: "turn.completed",
      detail: "x".repeat(900),
    })}\n`;
    fs.writeFileSync(
      incrementalLog,
      `${busyEvent.repeat(400)}${JSON.stringify({
        type: "thread.started",
        thread_id: "incremental-thread",
      })}\n`
    );
    fs.writeFileSync(sentinelLog, "");
    const incrementalEntry = {
      transport: "codex-cli",
      stage: "mono-implement",
      log: incrementalLog,
      thread_id: null,
      pid: null,
      gates: ["pack-identity"],
      spawned_at: registeredStale,
      ...identity,
    };
    fs.writeFileSync(
      path.join(fixtureRoot, "workers.json"),
      JSON.stringify({ "MONO-372": incrementalEntry })
    );
    incrementalWatcher = startWatcherFixture(fixtureRoot);
    await new Promise((resolve) => setTimeout(resolve, 2_200));

    fs.writeFileSync(
      path.join(fixtureRoot, "workers.json"),
      JSON.stringify({
        "MONO-372": incrementalEntry,
        "MONO-373": {
          transport: "codex-cli",
          stage: "mono-implement",
          log: sentinelLog,
          thread_id: null,
          pid: null,
          gates: ["pack-identity"],
          spawned_at: registeredStale,
          ...identity,
        },
      })
    );
    const sentinelObserved = waitForWatcherFixture(
      () => watcherOutput(incrementalWatcher.stdoutPath).includes("EVENT:spawn-fail MONO-373"),
      5_000
    );
    const incrementalOutput = watcherOutput(incrementalWatcher.stdoutPath);
    if (!sentinelObserved) {
      fail("incremental startup fixture did not observe the post-update sentinel scan");
    }
    if (/EVENT:(deadline|dead|spawn-fail) MONO-372\b/.test(incrementalOutput)) {
      fail("bounded incremental log scanning must still discover a later thread.started event");
    }
  } finally {
    if (incrementalWatcher !== null) {
      await incrementalWatcher.stop();
    }
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

function waitForWatcherFixture(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  return null;
}

function watcherClockFixture(fixtureRoot) {
  const file = path.join(fixtureRoot, "watcher-clocks.json");
  fs.writeFileSync(file, JSON.stringify({ orchestration: { delivery: { stallSec: 90, ackWaitSec: 350, pollSec: 10 } } }));
  return ["--config", file];
}

function startWatcherFixture(fixtureRoot, extraArgs = []) {
  const stdoutPath = path.join(fixtureRoot, "watcher.stdout");
  const stderrPath = path.join(fixtureRoot, "watcher.stderr");
  const stdoutFd = fs.openSync(stdoutPath, "w");
  const stderrFd = fs.openSync(stderrPath, "w");
  const child = spawn(
    process.execPath,
    [
      "scripts/watch-workers.mjs",
      "--root",
      fixtureRoot,
      "--stall-sec",
      "90",
      ...watcherClockFixture(fixtureRoot),
      "--repeat-sec",
      "1",
      "--interval-sec",
      "1",
      ...extraArgs,
    ],
    { cwd: root, stdio: ["ignore", stdoutFd, stderrFd] }
  );
  return {
    child,
    stdoutPath,
    stderrPath,
    async stop() {
      const exited = new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const timeout = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`watcher fixture did not exit after SIGTERM: ${fixtureRoot}`));
        }, 5_000);
        child.once("exit", () => {
          clearTimeout(timeout);
          resolve();
        });
        child.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
      });
      child.kill("SIGTERM");
      try {
        await exited;
      } finally {
        fs.closeSync(stdoutFd);
        fs.closeSync(stderrFd);
      }
    },
  };
}

function watcherOutput(pathname) {
  try {
    return fs.readFileSync(pathname, "utf8");
  } catch {
    return "";
  }
}

async function validateWatcherV3Behavior() {
  const identity = {
    packVersion: "0.20.1",
    sourceCommit: "a".repeat(40),
    surfaceRevision: 1,
  };
  const reportFor = (issue, stage = "mono-implement", overrides = {}) => ({
    issue,
    stage,
    status: "implemented-needs-preflight",
    ...identity,
    ...overrides,
  });
  const registryFor = (issue, log, overrides = {}) => ({
    [issue]: {
      transport: "codex-cli",
      stage: "mono-implement",
      log,
      pid: process.pid,
      ...identity,
      ...overrides,
    },
  });
  const writeJson = (pathname, value) =>
    fs.writeFileSync(pathname, `${JSON.stringify(value, null, 2)}\n`);
  const writeLog = (pathname) =>
    fs.writeFileSync(pathname, `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`);

  // AC1 create/unchanged/update: one watcher process remembers report
  // versions by mtime+size across scans, but a fresh process would emit the
  // current version again (at-least-once across watcher restarts).
  const reportCycleRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-report-cycle-"));
  try {
    const logsDir = path.join(reportCycleRoot, "logs");
    const reportsDir = path.join(reportCycleRoot, "reports");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(reportsDir);
    const logPath = path.join(logsDir, "MONO-201-mono-implement-a1.jsonl");
    const reportPath = path.join(reportsDir, "MONO-201-mono-implement.json");
    writeLog(logPath);
    writeJson(path.join(reportCycleRoot, "workers.json"), registryFor("MONO-201", logPath));
    writeJson(path.join(reportCycleRoot, "control.json"), { state: "active" });
    writeJson(reportPath, reportFor("MONO-201"));

    const watcher = startWatcherFixture(reportCycleRoot, ["--idle-sec", "30"]);
    const first = waitForWatcherFixture(() => {
      const output = watcherOutput(watcher.stdoutPath);
      return (output.match(/EVENT:report MONO-201\b/g) || []).length === 1 && output;
    });
    if (!first) fail("watcher report create fixture did not emit exactly once");

    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_150);
    const unchanged = watcherOutput(watcher.stdoutPath);
    if ((unchanged.match(/EVENT:report MONO-201\b/g) || []).length !== 1) {
      fail("watcher unchanged report fixture must stay silent across scans");
    }

    writeJson(reportPath, reportFor("MONO-201", "mono-implement", { notes: "updated report version" }));
    const updated = waitForWatcherFixture(() => {
      const output = watcherOutput(watcher.stdoutPath);
      return (output.match(/EVENT:report MONO-201\b/g) || []).length === 2 && output;
    });
    if (!updated) fail("watcher updated report fixture did not emit a second report event");
    await watcher.stop();

    const restart = spawnSync(
      process.execPath,
      ["scripts/watch-workers.mjs", "--root", reportCycleRoot, "--stall-sec", "90", ...watcherClockFixture(reportCycleRoot), "--idle-sec", "30", "--once"],
      { cwd: root, encoding: "utf8" }
    );
    if (restart.status !== 0 || !restart.stdout.includes("EVENT:report MONO-201")) {
      fail("watcher restart must re-emit the current report version once");
    }
  } finally {
    fs.rmSync(reportCycleRoot, { recursive: true, force: true });
  }

  // AC1 lag/prior-attempt/foreign-identity/non-codex-silence in one scan.
  const correlationRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-report-correlation-"));
  try {
    const logsDir = path.join(correlationRoot, "logs");
    const reportsDir = path.join(correlationRoot, "reports");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(reportsDir);
    const workers = {};

    const addFixture = (issue, { reportFirst = false, registry = {}, report = {} } = {}) => {
      const logPath = path.join(logsDir, `${issue}-mono-implement-a1.jsonl`);
      const reportPath = path.join(reportsDir, `${issue}-mono-implement.json`);
      if (reportFirst) writeJson(reportPath, reportFor(issue, "mono-implement", report));
      writeLog(logPath);
      workers[issue] = registryFor(issue, logPath, registry)[issue];
      if (!reportFirst) writeJson(reportPath, reportFor(issue, "mono-implement", report));
      return { logPath, reportPath };
    };

    const lag = addFixture("MONO-202");
    const lagBirthMs = fs.statSync(lag.logPath).birthtimeMs;
    fs.utimesSync(lag.logPath, new Date(lagBirthMs + 60_000), new Date(lagBirthMs + 60_000));
    fs.utimesSync(lag.reportPath, new Date(lagBirthMs + 10), new Date(lagBirthMs + 10));

    const prior = addFixture("MONO-203", { reportFirst: true });
    const priorBirthMs = fs.statSync(prior.logPath).birthtimeMs;
    fs.utimesSync(prior.reportPath, new Date(priorBirthMs - 1_000), new Date(priorBirthMs - 1_000));

    addFixture("MONO-204", { report: { sourceCommit: "b".repeat(40) } });
    addFixture("MONO-205", { registry: { transport: "claude-code-desktop", pid: null } });
    addFixture("MONO-209", {
      registry: { packVersion: undefined, sourceCommit: undefined, surfaceRevision: undefined },
      report: { packVersion: undefined, sourceCommit: undefined, surfaceRevision: undefined },
    });
    writeJson(path.join(correlationRoot, "workers.json"), workers);
    writeJson(path.join(correlationRoot, "control.json"), { state: "active" });

    const result = spawnSync(
      process.execPath,
      ["scripts/watch-workers.mjs", "--root", correlationRoot, "--stall-sec", "90", ...watcherClockFixture(correlationRoot), "--idle-sec", "30", "--once"],
      { cwd: root, encoding: "utf8" }
    );
    if (result.status !== 0) {
      fail(`watcher report correlation fixtures failed to run: ${result.stderr || `exit ${result.status}`}`);
    } else {
      if (!result.stdout.includes("EVENT:report MONO-202")) {
        fail("watcher report lag fixture must allow report mtime within the stall threshold");
      }
      for (const [issue, label] of [
        ["MONO-203", "prior-attempt"],
        ["MONO-204", "foreign-identity"],
        ["MONO-205", "non-codex-silence"],
        ["MONO-209", "missing-identity"],
      ]) {
        if (result.stdout.includes(`EVENT:report ${issue}`)) {
          fail(`watcher ${label} report fixture must stay silent`);
        }
      }
    }
  } finally {
    fs.rmSync(correlationRoot, { recursive: true, force: true });
  }

  // MONO-48: liveness suppression must consume the same correlated report
  // snapshot as report delivery. A fresh pathname alone proves nothing: wrong
  // issue/stage, missing identity, and foreign identity must each leave the
  // named liveness branch armed. The log is aged BEFORE the report is written
  // so report.mtime >= log.birthtime holds with macOS btime and Node's
  // ctime-as-birthtime fallback alike.
  const suppressionRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-report-suppression-"));
  try {
    const logsDir = path.join(suppressionRoot, "logs");
    const reportsDir = path.join(suppressionRoot, "reports");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(reportsDir);
    const workers = {};
    const staleLog = new Date(Date.now() - 200_000);

    const addSuppressionFixture = (issue, { pid, report }) => {
      const logPath = path.join(logsDir, `${issue}-mono-implement-a1.jsonl`);
      const reportPath = path.join(reportsDir, `${issue}-mono-implement.json`);
      writeLog(logPath);
      fs.utimesSync(logPath, staleLog, staleLog);
      writeJson(reportPath, report);
      workers[issue] = registryFor(issue, logPath, { pid })[issue];
    };

    // Positive controls: a correlated fresh report still suppresses every
    // non-live outcome exactly as before.
    addSuppressionFixture("MONO-210", {
      pid: process.pid,
      report: reportFor("MONO-210"),
    });
    addSuppressionFixture("MONO-211", {
      pid: 999_999_999,
      report: reportFor("MONO-211"),
    });
    addSuppressionFixture("MONO-212", {
      pid: null,
      report: reportFor("MONO-212"),
    });

    // Negative controls name the exact branch that an uncorrelated report must
    // not suppress.
    addSuppressionFixture("MONO-213", {
      pid: process.pid,
      report: reportFor("MONO-999", "mono-preflight"),
    });
    addSuppressionFixture("MONO-214", {
      pid: 999_999_999,
      report: {},
    });
    addSuppressionFixture("MONO-215", {
      pid: null,
      report: reportFor("MONO-215", "mono-implement", { sourceCommit: "b".repeat(40) }),
    });

    writeJson(path.join(suppressionRoot, "workers.json"), workers);
    writeJson(path.join(suppressionRoot, "control.json"), { state: "active" });

    const result = spawnSync(
      process.execPath,
      ["scripts/watch-workers.mjs", "--root", suppressionRoot, "--stall-sec", "90", ...watcherClockFixture(suppressionRoot), "--idle-sec", "30", "--once"],
      { cwd: root, encoding: "utf8" }
    );
    if (result.status !== 0) {
      fail(`watcher report suppression fixtures failed to run: ${result.stderr || `exit ${result.status}`}`);
    } else {
      for (const issue of ["MONO-210", "MONO-211", "MONO-212"]) {
        if (new RegExp(`EVENT:(deadline|dead) ${issue}\\b`).test(result.stdout)) {
          fail(`watcher correlated fresh report must suppress every liveness branch (${issue})`);
        }
      }
      if (!result.stdout.includes("EVENT:deadline MONO-213")) {
        fail("watcher wrong issue/stage report must not suppress the named stall event");
      }
      if (!/EVENT:dead MONO-214\b.*writer pid .* is gone/.test(result.stdout)) {
        fail("watcher report without pack identity must not suppress the named dead-writer event");
      }
      if (!/EVENT:dead MONO-215\b.*with no writer evidence/.test(result.stdout)) {
        fail("watcher foreign-identity report must not suppress the named no-writer-evidence event");
      }
    }
  } finally {
    fs.rmSync(suppressionRoot, { recursive: true, force: true });
  }

  // AC2 threshold/no-spam plus live codex and pid-less non-codex blockers.
  for (const [label, workers, expectIdle, idleSec] of [
    ["empty registry threshold", {}, true, "2"],
    ["live codex worker", registryFor("MONO-206", "/missing-but-registered.jsonl"), false, "1"],
    ["pid-less non-codex worker", registryFor("MONO-207", null, { transport: "fallback", pid: null, log: null }), false, "1"],
  ]) {
    const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-idle-basic-"));
    try {
      fs.mkdirSync(path.join(fixtureRoot, "logs"));
      fs.mkdirSync(path.join(fixtureRoot, "reports"));
      const workersPath = path.join(fixtureRoot, "workers.json");
      writeJson(workersPath, workers);
      writeJson(path.join(fixtureRoot, "control.json"), { state: Object.keys(workers).length === 0 ? "idle" : "active" });
      const old = new Date(Date.now() - 10_000);
      fs.utimesSync(workersPath, old, old);
      const watcher = startWatcherFixture(fixtureRoot, ["--idle-sec", idleSec]);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_150);
      await watcher.stop();
      const idleEvents = watcherOutput(watcher.stdoutPath).match(/EVENT:idle\b/g) || [];
      if (expectIdle && idleEvents.length !== 1) fail(`watcher ${label} fixture must emit once without spam`);
      if (!expectIdle && idleEvents.length !== 0) fail(`watcher ${label} fixture must not emit idle`);
    } finally {
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    }
  }

  // AC2 positive A5 retirement transition: active/draining entries block;
  // after the entry is removed and control reaches idle, the latest emitted
  // report event — not an artificially old registry mtime — starts the clock.
  const retirementRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-idle-retirement-"));
  try {
    const logsDir = path.join(retirementRoot, "logs");
    const reportsDir = path.join(retirementRoot, "reports");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(reportsDir);
    const logPath = path.join(logsDir, "MONO-208-mono-implement-a1.jsonl");
    const reportPath = path.join(reportsDir, "MONO-208-mono-implement.json");
    const workersPath = path.join(retirementRoot, "workers.json");
    const controlPath = path.join(retirementRoot, "control.json");
    writeLog(logPath);
    writeJson(reportPath, reportFor("MONO-208"));
    writeJson(workersPath, registryFor("MONO-208", logPath));
    writeJson(controlPath, { state: "active" });

    const watcher = startWatcherFixture(retirementRoot, ["--idle-sec", "1"]);
    if (!waitForWatcherFixture(() => watcherOutput(watcher.stdoutPath).includes("EVENT:report MONO-208"))) {
      fail("watcher retirement fixture did not emit its initial report event");
    }
    writeJson(controlPath, { state: "draining" });
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(workersPath, old, old);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_150);
    if (watcherOutput(watcher.stdoutPath).includes("EVENT:idle")) {
      fail("watcher active/draining registry entries must block idle");
    }

    writeJson(reportPath, reportFor("MONO-208", "mono-implement", { notes: "event resets idle_since" }));
    const secondReportLine = waitForWatcherFixture(() => {
      const lines = watcherOutput(watcher.stdoutPath).split("\n").filter((line) => line.includes("EVENT:report MONO-208"));
      return lines.length === 2 ? lines[1] : null;
    });
    if (!secondReportLine) fail("watcher retirement fixture did not emit the clock-resetting event");

    writeJson(workersPath, {});
    writeJson(controlPath, { state: "idle" });
    fs.utimesSync(workersPath, old, old);
    const idleLine = waitForWatcherFixture(() =>
      watcherOutput(watcher.stdoutPath).split("\n").find((line) => line.includes("EVENT:idle")),
      4_000
    );
    await watcher.stop();
    if (!idleLine) {
      fail("watcher retirement fixture must emit idle after all entries retire and idle-sec elapses");
    } else if (secondReportLine) {
      const reportAt = Date.parse(secondReportLine.split(" ")[0]);
      const idleAt = Date.parse(idleLine.split(" ")[0]);
      if (idleAt - reportAt < 1_000) {
        fail("watcher idle_since must move forward when any event is emitted");
      }
    }
  } finally {
    fs.rmSync(retirementRoot, { recursive: true, force: true });
  }
}

// MONO-47 — `gate-ack` is additive to the v3 event set. It rides the same
// correlation surface as `report`, and only a FRESH `gates-passed` ack
// suppresses stall/dead: the gate pause of the two-phase dispatch handshake is
// a contracted wait, while a blocked, stale, or malformed ack proves nothing
// and must leave the liveness ladder armed.
// The report override and the suppression branch must both key on BELONGING, so
// that any ack belonging to the attempt makes suppression bounded rather than
// absolute (orchestrator amendment 3 on MONO-47). This replaces an earlier pin
// that required the pause-fresh predicate here: two review rounds asked for
// mutually inverse predicates, each correct about its own failure — requiring a
// current pause let unbounded report suppression bury the ack/report pair
// forever, requiring belonging with an unbounded override called a completed
// worker dead. Bounding it satisfies both, and the post-bound event is a
// consumption boundary, never a healing signal.
//
// A runtime fixture cannot pin the distinguishing state: it needs
// birthtime <= ack.mtime < log.mtime - stall with the log already stale, and
// birthtime cannot be moved backwards portably — macOS pulls it back on an
// earlier utimes, Linux does not — the same limit documented on MONO-333. So it
// is pinned structurally.
function validateGateAckSuppressionPredicate() {
  const watcher = read("scripts/watch-workers.mjs");
  const override = watcher.slice(watcher.indexOf("  const pausedOnAck ="), watcher.indexOf("  const reportStat ="));
  if (!override.includes("ackBelongsToAttempt(gateAck.stat, log)")) {
    fail(
      "watch-workers.mjs: pausedOnAck must key on ackBelongsToAttempt so any belonging ack bounds report suppression (amendment 3); requiring a current pause lets unbounded report suppression bury the ack/report pair"
    );
  }
  if (override.includes("isFreshForLog")) {
    fail(
      "watch-workers.mjs: pausedOnAck must not key on isFreshForLog; a retained crash-window ack still has to bound report suppression after execution advances the log"
    );
  }
  const suppression = watcher.slice(watcher.indexOf("if (gateAck !== null && ackBelongsToAttempt(gateAck.stat, log))"));
  if (!suppression.startsWith("if (gateAck !== null && ackBelongsToAttempt(gateAck.stat, log))")) {
    fail(
      "watch-workers.mjs: the gate-pause suppression branch must use the same belonging predicate as the override, or the two disagree and the pair is neither bounded nor suppressed"
    );
  }

}

function validateWatcherGateAckBehavior() {
  const identity = {
    packVersion: "0.20.1",
    sourceCommit: "a".repeat(40),
    surfaceRevision: 1,
  };
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-watcher-gate-ack-"));
  try {
    const logsDir = path.join(fixtureRoot, "logs");
    const reportsDir = path.join(fixtureRoot, "reports");
    fs.mkdirSync(logsDir);
    fs.mkdirSync(reportsDir);
    const workers = {};
    // Well past 2x the 90s stall threshold, and every writer pid is gone —
    // exactly the shape a codex-cli gate pause leaves behind.
    const staleLog = new Date(Date.now() - 200_000);

    const gateAck = (issue, status, gates = null) => ({
      issue,
      phase: "gate",
      // A blocked ack must carry a blocked gate: the invariant runs both ways,
      // so an all-pass `blocked` ack is a contradiction, not a default.
      gates: gates ?? [
        { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" },
        ...(status === "blocked"
          ? [{ gate: "context seam", status: "blocked", evidence: "snapshot has no seam field" }]
          : []),
      ],
      status,
    });

    const addFixture = (
      issue,
      ack,
      {
        registry = {},
        priorAttempt = false,
        report = null,
        fallbackAck = false,
        stage = "mono-implement",
        attempt = 1,
        omitRegistryGates = false,
      } = {}
    ) => {
      const logPath = path.join(logsDir, `${issue}-${stage}-a${attempt}.jsonl`);
      fs.writeFileSync(logPath, `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`);
      // Age the log FIRST and read its birthtime after: macOS pulls a file's
      // birthtime back to an earlier mtime, so a prior-attempt ack computed
      // from the pre-aging birthtime would land inside the freshness window.
      fs.utimesSync(logPath, staleLog, staleLog);
      const birthMs = fs.statSync(logPath).birthtimeMs;
      // The sandbox fallback the protocol permits: same JSON, under the
      // worker's own worktree instead of the mailbox.
      const worktree = path.join(fixtureRoot, "worktrees", issue);
      if (ack) {
        let ackPath;
        if (fallbackAck) {
          fs.mkdirSync(path.join(worktree, ".orchestrator"), { recursive: true });
          ackPath = path.join(worktree, ".orchestrator", `${issue}-gate-ack-a${attempt}.json`);
        } else {
          ackPath = path.join(reportsDir, `${issue}-gate-ack-a${attempt}.json`);
        }
        fs.writeFileSync(ackPath, `${JSON.stringify(ack, null, 2)}\n`);
        // A prior attempt's ack predates this log file and proves nothing
        // about this writer.
        if (priorAttempt) fs.utimesSync(ackPath, new Date(birthMs - 1_000), new Date(birthMs - 1_000));
      }
      if (report) {
        fs.writeFileSync(path.join(reportsDir, `${issue}-${stage}.json`), `${JSON.stringify(report, null, 2)}\n`);
      }
      const inferredRegistryGates = [
        ...new Set(
          (Array.isArray(ack?.gates) ? ack.gates : [])
            .map((entry) => entry?.gate)
            .filter((gate) => typeof gate === "string" && gate.length > 0)
        ),
      ];
      workers[issue] = {
        transport: "codex-cli",
        stage,
        log: logPath,
        worktree,
        pid: 999_999_999,
        ...identity,
        ...(ack === null || omitRegistryGates
          ? {}
          : {
              gates: inferredRegistryGates.length > 0 ? inferredRegistryGates : ["pack identity gate"],
            }),
        ...registry,
      };
    };

    addFixture("MONO-301", gateAck("MONO-301", "gates-passed"));
    addFixture("MONO-302", gateAck("MONO-302", "blocked"));
    addFixture("MONO-303", gateAck("MONO-303", "gates-passed"), { priorAttempt: true });
    addFixture("MONO-304", gateAck("MONO-304", "gates-passed"), {
      registry: { transport: "claude-code-desktop" },
    });
    addFixture("MONO-305", { ...gateAck("MONO-305", "gates-passed"), phase: "execution" });
    addFixture("MONO-306", gateAck("MONO-306", "gates-passed"), {
      report: { issue: "MONO-306", stage: "mono-implement", status: "implemented-needs-preflight", ...identity },
    });
    // The ack is the only evidence the gates ran, so an ack that skips or
    // contradicts that evidence must neither deliver nor suppress.
    addFixture("MONO-307", { issue: "MONO-307", phase: "gate", status: "gates-passed" });
    addFixture("MONO-308", gateAck("MONO-308", "gates-passed", []));
    addFixture(
      "MONO-309",
      gateAck("MONO-309", "gates-passed", [
        { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" },
        { gate: "context seam", status: "blocked", evidence: "snapshot has no seam field" },
      ])
    );
    addFixture("MONO-310", gateAck("MONO-310", "gates-passed", [{ gate: "pack identity gate", status: "pass" }]));
    // Mirror of MONO-309: `blocked` over gates that all passed is consumed as a
    // real refusal and strands a dispatch whose gates actually passed.
    addFixture(
      "MONO-331",
      gateAck("MONO-331", "blocked", [
        { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" },
      ])
    );
    // A repeated gate name could stand in for an omitted one under a coverage
    // check that counts entries instead of comparing the set.
    addFixture(
      "MONO-316",
      gateAck("MONO-316", "gates-passed", [
        { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" },
        { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" },
      ])
    );
    // The documented sandbox fallback must be observed, or a worker that
    // acked from its worktree reads as dead during a contracted wait.
    addFixture("MONO-311", gateAck("MONO-311", "gates-passed"), { fallbackAck: true });
    // A consumed ack no longer correlates: the rename at resume time is what
    // re-arms the liveness ladder for the execution phase.
    addFixture("MONO-312", null);
    fs.writeFileSync(
      path.join(reportsDir, "MONO-312-gate-ack-a1.applied.json"),
      `${JSON.stringify(gateAck("MONO-312", "gates-passed"), null, 2)}\n`
    );
    // A prior attempt's mailbox ack must not shadow the fresh fallback ack of
    // the worker that is paused right now.
    addFixture("MONO-313", gateAck("MONO-313", "gates-passed"), { fallbackAck: true });
    const shadowingAckPath = path.join(reportsDir, "MONO-313-gate-ack-a1.json");
    fs.writeFileSync(shadowingAckPath, `${JSON.stringify(gateAck("MONO-313", "blocked"), null, 2)}\n`);
    const shadowStale = new Date(fs.statSync(workers["MONO-313"].log).birthtimeMs - 1_000);
    fs.utimesSync(shadowingAckPath, shadowStale, shadowStale);
    // Suppression demands the same registry correlation delivery does: a
    // foreign-stage entry can neither deliver its ack nor silence liveness.
    addFixture("MONO-314", gateAck("MONO-314", "gates-passed"), {
      registry: { stage: "mono-preflight" },
    });
    // Registry and log can also AGREE on a stage that has no gate phase at
    // all: preflight and ship dispatches carry no lifecycle move, so an ack
    // there is spurious however well-formed it looks.
    addFixture("MONO-315", gateAck("MONO-315", "gates-passed"), { stage: "mono-preflight" });

    // MONO-49 U4 — the durable dispatched-gate registry contract. The watcher
    // must compare the ack names with `registryEntry.gates` at its shared read
    // boundary, so the same result controls both delivery and suppression.
    const packGate = { gate: "pack identity gate", status: "pass", evidence: "pack-state: identity verified" };
    const seamGate = { gate: "context seam", status: "pass", evidence: "project-first package complete" };
    const blockedSeamGate = { gate: "context seam", status: "blocked", evidence: "snapshot incomplete" };
    const reviewGate = { gate: "approval review", status: "pass", evidence: "review ready" };
    const blockedReviewGate = { gate: "approval review", status: "blocked", evidence: "approval missing" };
    const dispatchedGates = ["pack identity gate", "context seam"];
    // (a) exact match.
    addFixture("MONO-336", gateAck("MONO-336", "gates-passed", [packGate, seamGate]), {
      registry: { gates: dispatchedGates },
    });
    // (b) exact match in another order.
    addFixture("MONO-337", gateAck("MONO-337", "gates-passed", [seamGate, packGate]), {
      registry: { gates: dispatchedGates },
    });
    // (c-e) subset, extra name, and foreign name.
    addFixture("MONO-338", gateAck("MONO-338", "gates-passed", [packGate]), {
      registry: { gates: dispatchedGates },
    });
    addFixture("MONO-339", gateAck("MONO-339", "gates-passed", [packGate, seamGate]), {
      registry: { gates: ["pack identity gate"] },
    });
    addFixture("MONO-340", gateAck("MONO-340", "gates-passed", [packGate, reviewGate]), {
      registry: { gates: dispatchedGates },
    });
    // (f-j) malformed present registry values fail closed.
    addFixture("MONO-341", gateAck("MONO-341", "gates-passed", [packGate]), {
      registry: { gates: [] },
    });
    addFixture("MONO-342", gateAck("MONO-342", "gates-passed", [packGate]), {
      registry: { gates: ["pack identity gate", "pack identity gate"] },
    });
    addFixture("MONO-343", gateAck("MONO-343", "gates-passed", [packGate]), {
      registry: { gates: "pack identity gate" },
    });
    addFixture("MONO-344", gateAck("MONO-344", "gates-passed", [packGate]), {
      registry: { gates: ["pack identity gate", 1] },
    });
    addFixture("MONO-345", gateAck("MONO-345", "gates-passed", [packGate]), {
      registry: { gates: ["pack identity gate", ""] },
    });
    // (k) An ack beside a gates-less registry entry fails closed. There is no
    // legacy form-only branch.
    addFixture("MONO-346", gateAck("MONO-346", "gates-passed", [packGate]), {
      omitRegistryGates: true,
    });
    // (m) a prior attempt's tombstone must not hide a valid current attempt.
    addFixture("MONO-347", gateAck("MONO-347", "gates-passed", [seamGate, packGate]), {
      registry: { gates: dispatchedGates },
      attempt: 2,
    });
    fs.writeFileSync(
      path.join(reportsDir, "MONO-347-gate-ack-a1.applied.json"),
      `${JSON.stringify(gateAck("MONO-347", "gates-passed", [packGate]), null, 2)}\n`
    );
    // (n) a blocked ack may honestly report a non-empty subset of the gates
    // dispatched for this attempt.
    addFixture("MONO-348", gateAck("MONO-348", "blocked", [blockedSeamGate]), {
      registry: { gates: dispatchedGates },
    });
    // Reports have no attempt number. A late superseded report can look fresh
    // beside the current blocked ack, so the watcher must surface BOTH and
    // leave attempt reconciliation to the orchestrator consumer.
    addFixture("MONO-364", gateAck("MONO-364", "blocked", [blockedSeamGate]), {
      registry: { gates: dispatchedGates },
      report: {
        issue: "MONO-364",
        stage: "mono-implement",
        status: "blocked",
        ...identity,
      },
    });
    // (o) blocked remains fail-closed when it names a foreign gate.
    addFixture("MONO-349", gateAck("MONO-349", "blocked", [blockedReviewGate]), {
      registry: { gates: dispatchedGates },
    });
    // No ack means there is no gate contract to consume. A gates-less entry
    // keeps the ordinary liveness behavior rather than entering a discriminator.
    addFixture("MONO-352", null);

    // The fallback ack path is inside the worker's own worktree, so it is
    // worker-controlled. Anything that is not a bounded regular file must be
    // rejected BEFORE it is opened: the watcher is synchronous, so a FIFO would
    // block it forever and a device would read without bound, silently ending
    // liveness monitoring for every worker at once.
    const hostileFallback = (issue, build) => {
      addFixture(issue, null, { registry: { gates: ["pack identity gate"] } });
      const ackDir = path.join(fixtureRoot, "worktrees", issue, ".orchestrator");
      fs.mkdirSync(ackDir, { recursive: true });
      build(path.join(ackDir, `${issue}-gate-ack-a1.json`));
    };
    // A symlink pointing at a perfectly valid ack is still not a regular file.
    const realAckPath = path.join(fixtureRoot, "valid-ack.json");
    fs.writeFileSync(realAckPath, `${JSON.stringify(gateAck("MONO-317", "gates-passed"), null, 2)}\n`);
    hostileFallback("MONO-317", (ackPath) => fs.symlinkSync(realAckPath, ackPath));
    // Oversized: a real ack is a handful of gate entries.
    hostileFallback("MONO-318", (ackPath) => {
      const padded = gateAck("MONO-318", "gates-passed");
      padded.gates[0].evidence = "x".repeat(128 * 1024);
      fs.writeFileSync(ackPath, JSON.stringify(padded));
    });
    // The one that would actually hang a synchronous reader.
    let fifoIssue = null;
    if (spawnSync("mkfifo", ["--version"], { encoding: "utf8" }).error === undefined) {
      fifoIssue = "MONO-319";
      hostileFallback(fifoIssue, (ackPath) => spawnSync("mkfifo", [ackPath]));
      if (!fs.existsSync(path.join(fixtureRoot, "worktrees", fifoIssue, ".orchestrator", `${fifoIssue}-gate-ack-a1.json`))) {
        fifoIssue = null;
      }
    }

    // The failure round 8 named: a superseded attempt that is still alive
    // writes its ack AFTER its successor's log was born, so every timestamp
    // test accepts it. A retry carries the same gate names, so set equality
    // downstream would not catch it either — the orchestrator would apply the
    // moves and resume attempt 2 on gates only attempt 1 ever ran. Only the
    // attempt number in the path can tell the two writers apart.
    const lateAckIssue = "MONO-320";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const supersededLog = path.join(logsDir, `${lateAckIssue}-mono-implement-a1.jsonl`);
      const currentLog = path.join(logsDir, `${lateAckIssue}-mono-implement-a2.jsonl`);
      fs.writeFileSync(supersededLog, logLine);
      fs.writeFileSync(currentLog, logLine);
      const older = new Date(Date.now() - 300_000);
      fs.utimesSync(supersededLog, older, older);
      fs.utimesSync(currentLog, staleLog, staleLog);
      // Written now: newer than attempt 2's log birthtime, so freshness alone
      // would take it.
      fs.writeFileSync(
        path.join(reportsDir, `${lateAckIssue}-gate-ack-a1.json`),
        `${JSON.stringify(gateAck(lateAckIssue, "gates-passed"), null, 2)}\n`
      );
      workers[lateAckIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: currentLog,
        worktree: path.join(fixtureRoot, "worktrees", lateAckIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A resume that failed after the moves landed: the ack is never consumed,
    // and freshness against the log alone would suppress liveness forever
    // because both its operands are fixed file timestamps. The wall-clock
    // bound is what re-arms the ladder on a parked Issue.
    const stalePauseIssue = "MONO-321";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${stalePauseIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      const longAgo = new Date(Date.now() - 900_000);
      fs.utimesSync(logPath, longAgo, longAgo);
      const ackPath = path.join(reportsDir, `${stalePauseIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(stalePauseIssue, "gates-passed"), null, 2)}\n`);
      // Newer than the log's birthtime, so isFreshForLog still accepts it —
      // only the wall-clock bound (4x the 90s stall threshold) rejects it.
      const pausedAt = new Date(Date.now() - 700_000);
      fs.utimesSync(ackPath, pausedAt, pausedAt);
      workers[stalePauseIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", stalePauseIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A forged future date must not buy suppression: the worker sets its own
    // timestamps on the fallback path, and a negative age would otherwise slip
    // under a ceiling-only bound and restore unbounded silence.
    const futureAckIssue = "MONO-322";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${futureAckIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      const ackPath = path.join(reportsDir, `${futureAckIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(futureAckIssue, "gates-passed"), null, 2)}\n`);
      const future = new Date(Date.now() + 3_600_000);
      fs.utimesSync(ackPath, future, future);
      workers[futureAckIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", futureAckIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // Two fresh candidates tying on mtime, disagreeing on status: a leftover
    // mailbox `gates-passed` must not shadow the current fallback `blocked`.
    // Ambiguity fails closed — neither is selected.
    const tieIssue = "MONO-323";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${tieIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      const mailboxAck = path.join(reportsDir, `${tieIssue}-gate-ack-a1.json`);
      const fallbackDir = path.join(fixtureRoot, "worktrees", tieIssue, ".orchestrator");
      fs.mkdirSync(fallbackDir, { recursive: true });
      const fallbackAck = path.join(fallbackDir, `${tieIssue}-gate-ack-a1.json`);
      fs.writeFileSync(mailboxAck, `${JSON.stringify(gateAck(tieIssue, "gates-passed"), null, 2)}\n`);
      fs.writeFileSync(fallbackAck, `${JSON.stringify(gateAck(tieIssue, "blocked"), null, 2)}\n`);
      const sameInstant = new Date(Date.now() - 5_000);
      fs.utimesSync(mailboxAck, sameInstant, sameInstant);
      fs.utimesSync(fallbackAck, sameInstant, sameInstant);
      workers[tieIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", tieIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // Near-future, inside the old one-stall tolerance: a worker must not be
    // able to mint extra suppression for itself by nudging its own mtime.
    const nearFutureIssue = "MONO-324";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${nearFutureIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      const ackPath = path.join(reportsDir, `${nearFutureIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(nearFutureIssue, "gates-passed"), null, 2)}\n`);
      const nearFuture = new Date(Date.now() + 30_000);
      fs.utimesSync(ackPath, nearFuture, nearFuture);
      workers[nearFutureIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", nearFutureIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // The unselected leftover after consumption: the fallback ack was the one
    // renamed, and the mailbox copy stayed behind. A tombstone for the attempt
    // must stop it becoming current on the next scan.
    const leftoverIssue = "MONO-325";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${leftoverIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      const fallbackDir = path.join(fixtureRoot, "worktrees", leftoverIssue, ".orchestrator");
      fs.mkdirSync(fallbackDir, { recursive: true });
      // Consumed: the selected artifact was renamed in the fallback location.
      fs.writeFileSync(
        path.join(fallbackDir, `${leftoverIssue}-gate-ack-a1.applied.json`),
        `${JSON.stringify(gateAck(leftoverIssue, "gates-passed"), null, 2)}\n`
      );
      // Left behind, still perfectly valid and fresh.
      fs.writeFileSync(
        path.join(reportsDir, `${leftoverIssue}-gate-ack-a1.json`),
        `${JSON.stringify(gateAck(leftoverIssue, "gates-passed"), null, 2)}\n`
      );
      workers[leftoverIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", leftoverIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A superseded attempt's report must not hide the successor's valid ack.
    // Reports carry no attempt number, so an older report beside a newer ack
    // is exactly that shape: the ack still has to be delivered.
    const staleReportIssue = "MONO-327";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${staleReportIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      const reportPath = path.join(reportsDir, `${staleReportIssue}-mono-implement.json`);
      fs.writeFileSync(
        reportPath,
        `${JSON.stringify({ issue: staleReportIssue, stage: "mono-implement", status: "implemented-needs-preflight", ...identity }, null, 2)}\n`
      );
      const ackPath = path.join(reportsDir, `${staleReportIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(staleReportIssue, "gates-passed"), null, 2)}\n`);
      // Report older than the ack; both still fresh against the log.
      const reportAt = new Date(Date.now() - 60_000);
      fs.utimesSync(reportPath, reportAt, reportAt);
      workers[staleReportIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", staleReportIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A stuck worker touching its own ack must not buy another window: the
    // deadline runs on the pause, not on the ack's mtime.
    const renewedAckIssue = "MONO-328";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${renewedAckIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      const longQuiet = new Date(Date.now() - 900_000);
      fs.utimesSync(logPath, longQuiet, longQuiet);
      // Freshly touched, as a worker renewing its deadline would.
      fs.writeFileSync(
        path.join(reportsDir, `${renewedAckIssue}-gate-ack-a1.json`),
        `${JSON.stringify(gateAck(renewedAckIssue, "gates-passed"), null, 2)}\n`
      );
      workers[renewedAckIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", renewedAckIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A valid blocked ack is spent once consumed, and its consumption state has
    // to be one the watcher recognises or it redelivers on every restart.
    const blockedConsumedIssue = "MONO-329";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${blockedConsumedIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      fs.writeFileSync(
        path.join(reportsDir, `${blockedConsumedIssue}-gate-ack-a1.blocked.json`),
        `${JSON.stringify(gateAck(blockedConsumedIssue, "blocked"), null, 2)}\n`
      );
      fs.writeFileSync(
        path.join(reportsDir, `${blockedConsumedIssue}-gate-ack-a1.json`),
        `${JSON.stringify(gateAck(blockedConsumedIssue, "blocked"), null, 2)}\n`
      );
      workers[blockedConsumedIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", blockedConsumedIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate", "context seam"],
      };
    }

    // A report beside an unconsumed gates-passed ack must not silence the
    // worker past the gate-pause bound: that pairing needs reconciliation, and
    // reconciliation needs a liveness signal to trigger it.
    const maskedIssue = "MONO-330";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${maskedIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      const longQuiet = new Date(Date.now() - 900_000);
      fs.utimesSync(logPath, longQuiet, longQuiet);
      fs.writeFileSync(
        path.join(reportsDir, `${maskedIssue}-gate-ack-a1.json`),
        `${JSON.stringify(gateAck(maskedIssue, "gates-passed"), null, 2)}\n`
      );
      fs.writeFileSync(
        path.join(reportsDir, `${maskedIssue}-mono-implement.json`),
        `${JSON.stringify({ issue: maskedIssue, stage: "mono-implement", status: "implemented-needs-preflight", ...identity }, null, 2)}\n`
      );
      workers[maskedIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", maskedIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // Greptile P1: a superseded attempt that is still appending outranks the
    // current one in collectLatestLogs, so the current attempt's ack must be
    // read against the log the REGISTRY names or a contracted pause reads as
    // death.
    const supersededNewerIssue = "MONO-332";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const supersededLog = path.join(logsDir, `${supersededNewerIssue}-mono-implement-a1.jsonl`);
      const currentLog = path.join(logsDir, `${supersededNewerIssue}-mono-implement-a2.jsonl`);
      fs.writeFileSync(supersededLog, logLine);
      fs.writeFileSync(currentLog, logLine);
      // The zombie's log is NEWER, so collectLatestLogs picks it.
      const zombieTouch = new Date(Date.now() - 100_000);
      const currentQuiet = new Date(Date.now() - 200_000);
      fs.utimesSync(currentLog, currentQuiet, currentQuiet);
      fs.utimesSync(supersededLog, zombieTouch, zombieTouch);
      fs.writeFileSync(
        path.join(reportsDir, `${supersededNewerIssue}-gate-ack-a2.json`),
        `${JSON.stringify(gateAck(supersededNewerIssue, "gates-passed"), null, 2)}\n`
      );
      workers[supersededNewerIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: currentLog,
        worktree: path.join(fixtureRoot, "worktrees", supersededNewerIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // The crash window survives execution: an unconsumed ack must still be
    // DELIVERED after the resumed worker advanced the log past it, so the
    // consumer sees the ack/report pair and reconciles.
    //
    // Portability matters more than realism in how this is staged. The
    // distinction under test needs birthtime <= ack.mtime < log.mtime - stall,
    // and a real 90s gap cannot be manufactured by backdating: macOS pulls
    // st_birthtime back when an earlier mtime is set, Linux does not, and where
    // btime is unsupported Node falls back to ctime — which utimes bumps to now.
    // Backdating the log therefore made the ack predate birthtime on CI only.
    // Advancing the log FORWARD instead is symmetric on both platforms: the ack
    // is written after the log is created, so it always post-dates birthtime,
    // and the log's mtime is pushed beyond it by more than the stall threshold.
    const survivesExecutionIssue = "MONO-333";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const logPath = path.join(logsDir, `${survivesExecutionIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      // Advance the log BEFORE writing the ack. utimes bumps ctime, and where
      // btime is unsupported Node reports ctime as birthtime — so writing the
      // ack last keeps ack.mtime >= birthtime under either interpretation.
      const advanced = new Date(Date.now() + 200_000);
      fs.utimesSync(logPath, advanced, advanced);
      const ackPath = path.join(reportsDir, `${survivesExecutionIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(survivesExecutionIssue, "gates-passed"), null, 2)}\n`);
      workers[survivesExecutionIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", survivesExecutionIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // Greptile: a superseded attempt that keeps writing must not hold the
    // current attempt's gate pause open. Its log is newer and gets selected,
    // but the pause bound is measured on the registry's attempt log, which has
    // been quiet far past the bound — so liveness re-arms.
    const zombieHoldsPauseIssue = "MONO-334";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      const zombieLog = path.join(logsDir, `${zombieHoldsPauseIssue}-mono-implement-a1.jsonl`);
      const pausedLog = path.join(logsDir, `${zombieHoldsPauseIssue}-mono-implement-a2.jsonl`);
      fs.writeFileSync(pausedLog, logLine);
      fs.writeFileSync(zombieLog, logLine);
      const pausedQuiet = new Date(Date.now() - 900_000);
      fs.utimesSync(pausedLog, pausedQuiet, pausedQuiet);
      // The zombie is ACTIVELY writing — inside the stall window. That is the
      // case that reproduces the defect: driven from the mtime-selected log the
      // scan takes the healthy early return and the paused attempt's expired
      // bound is never reached. Staging the zombie as merely "older than the
      // threshold" could not reproduce it, which is what the review caught.
      const zombieTouch = new Date(Date.now() - 30_000);
      fs.utimesSync(zombieLog, zombieTouch, zombieTouch);
      // Ack written after both utimes so it post-dates birthtime under either
      // the real-btime or the ctime-fallback reading.
      fs.writeFileSync(
        path.join(reportsDir, `${zombieHoldsPauseIssue}-gate-ack-a2.json`),
        `${JSON.stringify(gateAck(zombieHoldsPauseIssue, "gates-passed"), null, 2)}\n`
      );
      workers[zombieHoldsPauseIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: pausedLog,
        worktree: path.join(fixtureRoot, "worktrees", zombieHoldsPauseIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    // A leftover ack from a PRIOR attempt must not switch off report
    // suppression: the completed worker below has a valid fresh report and must
    // not be called dead because a stale ack file is still lying around.
    const staleAckIssue = "MONO-335";
    {
      const logLine = `${JSON.stringify({ type: "thread.started", thread_id: "fixture" })}\n`;
      // Ack first and explicitly old, so it predates the log's birthtime under
      // either the real-btime or the ctime-fallback reading.
      const ackPath = path.join(reportsDir, `${staleAckIssue}-gate-ack-a1.json`);
      fs.writeFileSync(ackPath, `${JSON.stringify(gateAck(staleAckIssue, "gates-passed"), null, 2)}\n`);
      const ackAt = new Date(Date.now() - 500_000);
      fs.utimesSync(ackPath, ackAt, ackAt);
      const logPath = path.join(logsDir, `${staleAckIssue}-mono-implement-a1.jsonl`);
      fs.writeFileSync(logPath, logLine);
      fs.utimesSync(logPath, staleLog, staleLog);
      // Report written last: the stage completed normally.
      fs.writeFileSync(
        path.join(reportsDir, `${staleAckIssue}-mono-implement.json`),
        `${JSON.stringify({ issue: staleAckIssue, stage: "mono-implement", status: "implemented-needs-preflight", ...identity }, null, 2)}\n`
      );
      workers[staleAckIssue] = {
        transport: "codex-cli",
        stage: "mono-implement",
        log: logPath,
        worktree: path.join(fixtureRoot, "worktrees", staleAckIssue),
        pid: 999_999_999,
        ...identity,
        gates: ["pack identity gate"],
      };
    }

    fs.writeFileSync(path.join(fixtureRoot, "workers.json"), `${JSON.stringify(workers, null, 2)}\n`);
    fs.writeFileSync(path.join(fixtureRoot, "control.json"), `${JSON.stringify({ state: "active" }, null, 2)}\n`);

    const runOnce = () =>
      spawnSync(
        process.execPath,
        [path.join(root, "scripts", "watch-workers.mjs"), "--root", fixtureRoot, "--stall-sec", "90", ...watcherClockFixture(fixtureRoot), "--idle-sec", "30", "--once"],
        // The timeout is the regression detector for the FIFO fixture: without
        // the pre-read lstat guard this scan never returns at all.
        { cwd: root, encoding: "utf8", timeout: 60_000 }
      );

    const result = runOnce();
    if (result.signal === "SIGTERM" || result.error?.code === "ETIMEDOUT") {
      fail(
        "watcher scan never returned: a worker-controlled fallback ack path must be rejected by lstat before it is opened"
      );
      return;
    }
    if (result.status !== 0) {
      fail(`watcher gate-ack fixtures failed to run: ${result.stderr || `exit ${result.status}`}`);
      return;
    }
    const stdout = result.stdout || "";

    // Hostile fallback shapes deliver nothing and suppress nothing.
    for (const issue of ["MONO-317", "MONO-318", ...(fifoIssue ? [fifoIssue] : [])]) {
      if (stdout.includes(`EVENT:gate-ack ${issue}`)) {
        fail(`watcher must not deliver a gate-ack from a non-regular or oversized fallback path (${issue})`);
      }
      if (!stdout.includes(`EVENT:dead ${issue}`)) {
        fail(`watcher must still emit dead when the only fallback ack is not a bounded regular file (${issue})`);
      }
    }

    for (const [issue, label] of [
      ["MONO-301", "gates-passed"],
      ["MONO-302", "blocked"],
      ["MONO-311", "worktree-fallback"],
      ["MONO-327", "ack newer than a superseded attempt's report"],
      ["MONO-332", "ack on the registry log while a superseded log is newer"],
      ["MONO-333", "unconsumed ack after execution advanced the log"],
      ["MONO-306", "unconsumed ack beside a completed stage report"],
      ["MONO-336", "registry gate names exact match"],
      ["MONO-337", "registry gate names exact match in another order"],
      ["MONO-347", "current attempt despite prior-attempt tombstone"],
      ["MONO-348", "blocked ack with a non-empty registry-gate subset"],
      ["MONO-364", "blocked ack beside a potentially superseded shared-path report"],
    ]) {
      if (!stdout.includes(`EVENT:gate-ack ${issue}`)) {
        fail(`watcher ${label} gate-ack fixture must emit a gate-ack event`);
      }
    }
    for (const [issue, label] of [
      ["MONO-303", "prior-attempt"],
      ["MONO-304", "non-codex"],
      ["MONO-305", "malformed-phase"],
      ["MONO-307", "missing-gates-array"],
      ["MONO-308", "empty-gates-array"],
      ["MONO-309", "gates-passed-over-a-blocked-gate"],
      ["MONO-310", "gate-entry-without-evidence"],
      ["MONO-312", "consumed-ack"],
      ["MONO-314", "foreign-stage-registry"],
      ["MONO-315", "no-gate-phase-stage"],
      ["MONO-316", "duplicate-gate-name"],
      ["MONO-320", "late-ack-from-a-superseded-attempt"],
      ["MONO-313", "two-files-for-one-attempt"],
      ["MONO-322", "future-dated"],
      ["MONO-324", "near-future"],
      ["MONO-323", "ambiguous-tie"],
      ["MONO-325", "leftover-candidate-after-consumption"],
      ["MONO-329", "consumed-blocked-ack"],
      ["MONO-331", "blocked-ack-over-all-passing-gates"],
      ["MONO-338", "registry-gates-subset"],
      ["MONO-339", "registry-gates-extra-name"],
      ["MONO-340", "registry-gates-foreign-name"],
      ["MONO-341", "registry-gates-empty-array"],
      ["MONO-342", "registry-gates-duplicates"],
      ["MONO-343", "registry-gates-non-array"],
      ["MONO-344", "registry-gates-non-string-element"],
      ["MONO-345", "registry-gates-empty-string"],
      ["MONO-349", "blocked ack with a foreign registry gate"],
      ["MONO-346", "gates-less registry entry with an ack"],
      ["MONO-352", "gates-less registry entry without an ack"],
    ]) {
      if (stdout.includes(`EVENT:gate-ack ${issue}`)) {
        fail(`watcher ${label} gate-ack fixture must stay silent`);
      }
    }

    // The event must identify WHICH artifact was validated: mailbox and
    // fallback share a filename, and MONO-313 has both present and disagreeing.
    const ackLineFor = (issue) =>
      stdout.split("\n").find((line) => line.includes(`EVENT:gate-ack ${issue}`)) ?? "";
    for (const [issue, expectedDir] of [
      ["MONO-301", path.join(fixtureRoot, "reports")],
      ["MONO-311", path.join(fixtureRoot, "worktrees", "MONO-311", ".orchestrator")],
    ]) {
      const line = ackLineFor(issue);
      if (!line.includes(path.join(expectedDir, `${issue}-gate-ack-a1.json`))) {
        fail(
          `watcher gate-ack event for ${issue} must name the full path of the artifact it validated, got: ${JSON.stringify(line)}`
        );
      }
    }

    // A healthy gate pause must not read as death, wherever the ack landed.
    for (const [issue, label] of [
      ["MONO-335", "completed worker whose only ack is from a prior attempt"],
      ["MONO-332", "registry log while a superseded log is newer"],
      ["MONO-301", "mailbox"],
      ["MONO-311", "worktree fallback"],
      ["MONO-302", "valid blocked ack awaiting its stage report"],
      ["MONO-348", "valid blocked-subset ack awaiting its stage report"],
    ]) {
      if (new RegExp(`EVENT:(deadline|dead) ${issue}\\b`).test(stdout)) {
        fail(`a fresh usable gate-ack in the ${label} must suppress stall and dead for that worker`);
      }
    }
    // Everything that is not a healthy pause keeps the liveness ladder armed.
    for (const [issue, label] of [
      ["MONO-303", "prior-attempt ack"],
      ["MONO-305", "malformed ack"],
      ["MONO-307", "gates-passed ack with no gates array"],
      ["MONO-308", "gates-passed ack with an empty gates array"],
      ["MONO-309", "gates-passed ack over a blocked gate"],
      ["MONO-331", "blocked ack over gates that all passed"],
      ["MONO-310", "gate entry with no evidence"],
      ["MONO-312", "consumed ack"],
      // An ack the watcher would not deliver must not silence liveness either.
      ["MONO-304", "non-codex entry's ack"],
      ["MONO-314", "ack under a foreign-stage registry entry"],
      ["MONO-315", "ack beside a stage that has no gate phase"],
      ["MONO-316", "ack repeating one gate name"],
      ["MONO-320", "late ack written by a superseded attempt"],
      ["MONO-321", "gate-ack whose pause outlived the suppression bound"],
      ["MONO-328", "freshly touched ack whose pause outlived the bound"],
      ["MONO-334", "zombie log holding open an expired gate pause"],
      ["MONO-330", "report masking an unconsumed ack past the gate-pause bound"],
      ["MONO-322", "future-dated gate-ack"],
      ["MONO-313", "two ack files for one attempt"],
      ["MONO-323", "ambiguous tie between mailbox and fallback acks"],
      ["MONO-324", "near-future gate-ack"],
      ["MONO-325", "leftover ack candidate whose attempt was already consumed"],
      ["MONO-338", "ack whose names are a subset of registry gates"],
      ["MONO-339", "ack with a gate beyond the registry gates"],
      ["MONO-340", "ack with a foreign gate name"],
      ["MONO-341", "present empty registry gates array"],
      ["MONO-342", "present registry gates array with duplicates"],
      ["MONO-343", "present non-array registry gates value"],
      ["MONO-344", "present registry gates array with a non-string element"],
      ["MONO-345", "present registry gates array with an empty string"],
      ["MONO-349", "blocked ack with a foreign registry gate"],
      ["MONO-346", "gates-less registry entry with an ack"],
      ["MONO-352", "gates-less registry entry without an ack"],
    ]) {
      if (!stdout.includes(`EVENT:dead ${issue}`)) {
        fail(`watcher must still emit dead for a worker whose only evidence is a ${label}`);
      }
    }
    // v3 semantics intact: the report event still fires next to a gate-ack.
    if (!stdout.includes("EVENT:report MONO-306") || !stdout.includes("EVENT:report MONO-364")) {
      fail("gate-ack must not suppress the v3 report event for the same worker");
    }

    // At-least-once across watcher restarts, same rule as `report`.
    const restart = runOnce();
    if (restart.status !== 0 || !restart.stdout.includes("EVENT:gate-ack MONO-301")) {
      fail("watcher restart must re-emit the current gate-ack version once");
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

function validateCompactionContract() {
  const hookRelativePath = "skills/orchestrate/templates/orchestrator-compaction-hook.sh";
  const instructionsRelativePath = "skills/orchestrate/templates/compact-instructions.md";

  if (!exists(hookRelativePath)) {
    fail(`Missing ${hookRelativePath}`);
  } else {

    const hookPath = path.join(root, hookRelativePath);
    const runHook = (fixtureRoot, trigger, env = {}) =>
      spawnSync("bash", [hookPath, fixtureRoot], {
        cwd: root,
        encoding: "utf8",
        input: `${JSON.stringify({ trigger })}\n`,
        env: { ...process.env, ...env },
      });
    const parseHookOutput = (label, result) => {
      if (result.status !== 0) {
        fail(`${label} exited ${result.status}: ${result.stderr || result.error?.message || "unknown error"}`);
        return null;
      }
      try {
        return JSON.parse((result.stdout || "").trim());
      } catch {
        fail(`${label} did not emit JSON: ${JSON.stringify(result.stdout)}`);
        return null;
      }
    };
    const withFixtureRoot = (label, callback) => {
      const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), `mono-compaction-${label}-`));
      try {
        callback(fixtureRoot);
      } finally {
        fs.rmSync(fixtureRoot, { recursive: true, force: true });
      }
    };

    withFixtureRoot("manual", (fixtureRoot) => {
      const output = parseHookOutput("manual compaction fixture", runHook(fixtureRoot, "manual"));
      if (output && Object.keys(output).length !== 0) fail("manual compaction must be allowed");
    });

    withFixtureRoot("missing", (fixtureRoot) => {
      const output = parseHookOutput("missing sentinel fixture", runHook(fixtureRoot, "auto"));
      if (output?.decision !== "block" || typeof output.reason !== "string" || output.reason.length === 0) {
        fail("automatic compaction without a sentinel must block with a reason");
      }
    });

    withFixtureRoot("missing-root", (fixtureRoot) => {
      const missingRoot = path.join(fixtureRoot, "not-created");
      const output = parseHookOutput("missing orchestrator root fixture", runHook(missingRoot, "auto"));
      if (output?.decision !== "block" || !output.reason?.includes("does not exist")) {
        fail("automatic compaction with a missing orchestrator root must block with an explicit reason");
      }
    });

    withFixtureRoot("fresh", (fixtureRoot) => {
      fs.writeFileSync(path.join(fixtureRoot, ".compact-block-count"), "2\n");
      fs.writeFileSync(path.join(fixtureRoot, "compaction-safe"), "");
      const now = new Date();
      fs.utimesSync(path.join(fixtureRoot, "compaction-safe"), now, now);
      const output = parseHookOutput("fresh sentinel fixture", runHook(fixtureRoot, "auto"));
      if (output && Object.keys(output).length !== 0) fail("automatic compaction at a fresh sentinel must be allowed");
      if (fs.readFileSync(path.join(fixtureRoot, ".compact-block-count"), "utf8").trim() !== "0") {
        fail("fresh-sentinel allow must reset the deferral counter");
      }
    });

    withFixtureRoot("stale", (fixtureRoot) => {
      fs.writeFileSync(path.join(fixtureRoot, "compaction-safe"), "");
      const stale = new Date(Date.now() - 301_000);
      fs.utimesSync(path.join(fixtureRoot, "compaction-safe"), stale, stale);
      const output = parseHookOutput("stale sentinel fixture", runHook(fixtureRoot, "auto"));
      if (output?.decision !== "block") fail("automatic compaction at a stale sentinel must block");
      if (fs.readFileSync(path.join(fixtureRoot, ".compact-block-count"), "utf8").trim() !== "1") {
        fail("stale-sentinel block must increment the deferral counter");
      }
    });

    withFixtureRoot("forced", (fixtureRoot) => {
      fs.writeFileSync(path.join(fixtureRoot, ".compact-block-count"), "3\n");
      const output = parseHookOutput("forced allow fixture", runHook(fixtureRoot, "auto"));
      if (output && Object.keys(output).length !== 0) fail("the fourth automatic attempt must be forcibly allowed");
      if (fs.readFileSync(path.join(fixtureRoot, ".compact-block-count"), "utf8").trim() !== "0") {
        fail("forced allow must reset the deferral counter");
      }
    });

    for (const style of ["bsd", "gnu"]) {
      withFixtureRoot(`mtime-${style}`, (fixtureRoot) => {
        const binDir = path.join(fixtureRoot, "bin");
        const statLog = path.join(fixtureRoot, "stat.log");
        fs.mkdirSync(binDir);
        fs.writeFileSync(
          path.join(binDir, "stat"),
          "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$MONO_STAT_CALL_LOG\"\nprintf '%s\\n' \"$MONO_STAT_MTIME\"\n"
        );
        fs.chmodSync(path.join(binDir, "stat"), 0o755);
        fs.writeFileSync(path.join(fixtureRoot, "compaction-safe"), "");
        const output = parseHookOutput(
          `${style} mtime fixture`,
          runHook(fixtureRoot, "auto", {
            MONO_COMPACTION_STAT_STYLE: style,
            MONO_STAT_CALL_LOG: statLog,
            MONO_STAT_MTIME: String(Math.floor(Date.now() / 1000)),
            PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}`,
          })
        );
        if (output && Object.keys(output).length !== 0) fail(`${style} mtime branch must allow a fresh sentinel`);
        const expectedArgs = style === "bsd" ? "-f %m" : "-c %Y";
        if (!fs.readFileSync(statLog, "utf8").includes(expectedArgs)) {
          fail(`${style} mtime branch did not execute stat ${expectedArgs}`);
        }
      });
    }
  }

  if (!exists(instructionsRelativePath)) {
    fail(`Missing ${instructionsRelativePath}`);
  } else {

  }

}

// MONO-43: the stage-report contract has one home per fact. The certificate
// lives in `certificate` and is referenced, never copied, from a queued
// mutation; the `verification_items` semantics and status enum are stated
// once in the report template and pointed at from the dispatch template.

function costTemplateFieldFaults(surfaces) {
  const faults = [];
  const statusSlice = boundedSlice(
    "skills/orchestrate/templates/orchestrator-brief.md",
    surfaces.brief,
    "Решений от тебя:",
    "\n```",
    "ordinary orchestrator status"
  );
  if (statusSlice && !/^Цена волны:\s*\S/m.test(statusSlice)) {
    faults.push("status-wave-cost-field");
  }
  return faults;
}

function validateCostTemplateFields() {
  const surfaces = {
    brief: read("skills/orchestrate/templates/orchestrator-brief.md"),
  };
  const faults = costTemplateFieldFaults(surfaces);
  if (faults.length > 0) {
    fail(`cost template fields are incomplete: ${faults.join(", ")}`);
  }

  const negativeFixtures = [
    ["status-wave-cost-field", { ...surfaces, brief: surfaces.brief.replace(/^Цена волны:.*$/m, "") }],
  ];
  for (const [expectedFault, fixture] of negativeFixtures) {
    if (!costTemplateFieldFaults(fixture).includes(expectedFault)) {
      fail(`cost template negative fixture must reject removal of ${expectedFault}`);
    }
  }
}

function parseWaveCostOutput(output) {
  const marker = "\nЦена волны ";
  const markerIndex = output.lastIndexOf(marker);
  if (markerIndex < 0) throw new Error("missing Russian one-line output");
  return {
    json: JSON.parse(output.slice(0, markerIndex)),
    line: output.slice(markerIndex + 1).trim(),
  };
}

function validateWaveCostBehavior() {
  const scriptPath = path.join(root, "scripts", "wave-cost.mjs");
  if (!fs.existsSync(scriptPath)) {
    fail("Missing runtime script: scripts/wave-cost.mjs");
    return;
  }

  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wave-cost-"));
  try {
    const logsDir = path.join(fixtureRoot, "logs");
    const reportsDir = path.join(fixtureRoot, "reports");
    const consumedDir = path.join(fixtureRoot, "consumed");
    const installedSkillsRoot = path.join(fixtureRoot, ".claude", "skills");
    const installedSkill = path.join(installedSkillsRoot, "mono-implement", "SKILL.md");
    fs.mkdirSync(logsDir, { recursive: true });
    fs.mkdirSync(reportsDir, { recursive: true });
    fs.mkdirSync(consumedDir, { recursive: true });
    fs.mkdirSync(path.dirname(installedSkill), { recursive: true });
    fs.writeFileSync(installedSkill, "# Installed fixture\n1234567890\n");
    fs.writeFileSync(path.join(fixtureRoot, "workers.json"), "{}\n");
    fs.writeFileSync(
      path.join(fixtureRoot, "ledger.md"),
      "## 2026-09-09\n- 10:00 (09.09) MONO-999 DISPATCHED: mono-implement, fixture\n"
    );

    const event = (value) => `${JSON.stringify(value)}\n`;
    fs.writeFileSync(
      path.join(logsDir, "MONO-999-mono-implement-a1.jsonl"),
      event({ type: "thread.started", thread_id: "fixture-1", metadata_path: installedSkill }) +
        event({
          type: "item.completed",
          item: { type: "command_execution", command: `/bin/zsh -lc 'cat ${installedSkill}'` },
        }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 250,
            cached_input_tokens: 200,
            cache_write_input_tokens: 0,
            output_tokens: 20,
            reasoning_output_tokens: 5,
          },
        }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 100,
            cached_input_tokens: 40,
            cache_write_input_tokens: 0,
            output_tokens: 10,
            reasoning_output_tokens: 3,
          },
        })
    );
    fs.writeFileSync(
      path.join(logsDir, "MONO-999-mono-implement-a2.jsonl"),
      event({ type: "thread.started", thread_id: "fixture-2" }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 50,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 5,
            reasoning_output_tokens: 1,
          },
        })
    );

    const checkoutOutput = parseWaveCostOutput(
      runNode(["scripts/wave-cost.mjs", "MONO-999", "--root", fixtureRoot])
    );
    const result = checkoutOutput.json;
    if (
      result.worker.turns !== 3 ||
      result.worker.attempt_count !== 2 ||
      result.worker.usage.input_tokens !== 400 ||
      result.worker.usage.cached_input_tokens !== 240 ||
      result.worker.usage.output_tokens !== 35 ||
      result.worker.usage.non_overlapping_total_tokens !== 435
    ) {
      fail("wave-cost per-turn fixture must sum every turn of every attempt without adding cached input twice");
    }
    if (
      result.accounting_comparison.old_last_event_rule.input_tokens !== 150 ||
      result.accounting_comparison.corrected_all_turns.input_tokens !== 400 ||
      result.accounting_comparison.input_delta_tokens !== 250
    ) {
      fail("wave-cost output must explain the divergence from the retired last-event accounting rule");
    }
    if (
      !String(result.intervals.dispatch_to_green_pr).startsWith("unavailable: ") ||
      !String(result.intervals.dispatch_to_merge).startsWith("unavailable: ") ||
      !String(result.autoreview.usage).startsWith("unavailable: ") ||
      !String(result.orchestrator.usage).startsWith("unavailable: ") ||
      result.phase_usage_note !== "по фазам недоступно"
    ) {
      fail("wave-cost missing-phase fixture must name every unavailable component and the phase-usage limit");
    }
    if (
      result.pack_reading.files.length !== 1 ||
      result.pack_reading.files[0].read_commands !== 1 ||
      result.pack_reading.total_bytes !== fs.statSync(installedSkill).size ||
      result.pack_reading.approx_tokens !== Math.ceil(fs.statSync(installedSkill).size / 4)
    ) {
      fail("wave-cost pack-reading fixture must count each actually read installed pack file once");
    }
    if (
      !checkoutOutput.line.startsWith("Цена волны MONO-999:") ||
      checkoutOutput.line.includes("unavailable:") ||
      checkoutOutput.line.includes("{") ||
      !checkoutOutput.line.includes("авто-ревью н/д (помощник не сообщает учёт)") ||
      !checkoutOutput.line.includes("оркестратор н/д (транскрипт не передан)")
    ) {
      fail("wave-cost must emit a compact Russian summary without raw unavailable values or JSON");
    }

    fs.appendFileSync(
      path.join(logsDir, "MONO-999-mono-implement-a1.jsonl"),
      event({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "autoreview --mode branch",
          aggregated_output:
            "autoreview target: branch\nreview passes: 1\nautoreview usage: input=10 cached=2 output=2\n",
        },
      })
    );
    fs.writeFileSync(
      path.join(consumedDir, "MONO-999-mono-ship.json"),
      `${JSON.stringify({
        issue: "MONO-999",
        stage: "mono-ship",
        review_rounds: { novel_resolver_rounds: 2, unresolved_threads: 0 },
      })}\n`
    );
    const wrongIssueReport = path.join(reportsDir, "MONO-999-mono-ship-a9.json");
    fs.writeFileSync(
      wrongIssueReport,
      `${JSON.stringify({
        issue: "MONO-9999",
        stage: "mono-ship",
        review_rounds: 99,
        green_at: "2026-09-09T10:45:00Z",
      })}\n`
    );
    const futureReportTime = new Date(Date.now() + 60_000);
    fs.utimesSync(wrongIssueReport, futureReportTime, futureReportTime);
    fs.writeFileSync(
      path.join(fixtureRoot, "workers.json"),
      `${JSON.stringify({ "MONO-999": { model: "fixture-model", effort: "medium" } })}\n`
    );
    fs.writeFileSync(
      path.join(fixtureRoot, "ledger.md"),
      [
        "## 2026-09-09",
        "- 10:00 (09.09) MONO-999 DISPATCHED: legacy record",
        "- 10:05 (09.09) MONO-999 SHIP GREEN: first record",
        "- 10:06 (09.09) MONO-999 MERGED: first record",
        "- 2026-09-09T09:55:00Z MONO-999 clock correction: thread.started ≈ 2026-09-09T09:55:00Z; DISPATCHED",
        "- 10:15 (09.09) MONO-999 SHIP GREEN: corrected record",
        "- 10:20 (09.09) MONO-999 MERGED: corrected record",
        "- 10:30 (09.09) MONO-9999 MERGED: another Issue",
        "- 10:40 (09.09) MONO-1000 MERGED: example output names MONO-999",
        "",
      ].join("\n")
    );
    const transcript = path.join(fixtureRoot, "orchestrator.jsonl");
    fs.writeFileSync(
      transcript,
      event({
        type: "item.completed",
        item: { type: "agent_message", text: `MONO-999 uses model ${"GPT-" + "5"}` },
      }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 20,
            cached_input_tokens: 5,
            cache_write_input_tokens: 0,
            output_tokens: 3,
            reasoning_output_tokens: 1,
          },
        }) +
        event({ type: "item.completed", item: { type: "agent_message", text: "MONO-9999" } }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 1_000,
            cached_input_tokens: 0,
            cache_write_input_tokens: 0,
            output_tokens: 100,
            reasoning_output_tokens: 10,
          },
        })
    );

    const measuredOutput = parseWaveCostOutput(
      runNode([
        "scripts/wave-cost.mjs",
        "MONO-999",
        "--root",
        fixtureRoot,
        "--orchestrator-transcript",
        transcript,
      ])
    );
    if (
      measuredOutput.json.review_rounds !== 2 ||
      measuredOutput.json.measurable_total.input_tokens !== 430 ||
      measuredOutput.json.measurable_total.cached_input_tokens !== 247 ||
      measuredOutput.json.measurable_total.output_tokens !== 40 ||
      measuredOutput.json.intervals.dispatch_to_green_pr.seconds !== 1200 ||
      measuredOutput.json.intervals.dispatch_to_merge.seconds !== 1500
    ) {
      fail("wave-cost measured fixture must normalize review rounds and prefer corrected interval endpoints");
    }
    if (
      measuredOutput.line.length > 320 ||
      measuredOutput.line.includes("{") ||
      measuredOutput.line.includes("unavailable:")
    ) {
      fail("wave-cost fully measured Russian summary must be one compact sentence of at most 320 characters");
    }

    // Named behavior fixture: gate receipts (evidenceRoot outside every worker grant) replace the legacy helper-log review counters.
    const evidence = path.join(fixtureRoot, "evidence");
    fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
    const reviewRound = { number: 1, head: "a".repeat(40), base: "b".repeat(40), costs: [
      { role: "reviewer", engine: "codex", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, reasoning_output_tokens: 2 } },
      { role: "checker", engine: "claude", usage: { input_tokens: 10, cache_creation_input_tokens: 30, cache_read_input_tokens: 60, output_tokens: 5 } },
    ] };
    for (const [runId, issue] of [["first", "MONO-999"], ["reused", "MONO-999"], ["other", "MONO-9999"]]) {
      const receipt = { producer: "gate-review-v3", runId, pins: { file: path.join(fixtureRoot, "dispatch", `${issue}-a1`, "pins.json") },
        review: { outcome: "clean", spent: runId !== "reused", record: { contractDigest: "c".repeat(64), rounds: [reviewRound] } } };
      fs.writeFileSync(path.join(evidence, "history", `${runId}.json`), JSON.stringify({ receipt }));
    }
    const receiptOutput = parseWaveCostOutput(runNode(["scripts/wave-cost.mjs", "MONO-999", "--root", fixtureRoot, "--evidence-root", evidence]));
    if (receiptOutput.json.autoreview.receipts?.rounds !== 1 || receiptOutput.json.autoreview.receipts.calls !== 2 ||
      receiptOutput.json.autoreview.usage.input_tokens !== 200 || receiptOutput.json.autoreview.usage.cached_input_tokens !== 100 ||
      !receiptOutput.line.includes("авто-ревью: кругов 1, 210 токенов") || receiptOutput.line.includes("проходов авто-ревью")) {
      fail("review receipt cost fixture must count each round of the Issue once and ignore foreign receipts");
    }

    fs.appendFileSync(
      transcript,
      event({
        type: "item.completed",
        item: { type: "agent_message", text: "Compare MONO-999 with MONO-1000" },
      }) +
        event({
          type: "turn.completed",
          usage: {
            input_tokens: 500,
            cached_input_tokens: 100,
            cache_write_input_tokens: 0,
            output_tokens: 50,
            reasoning_output_tokens: 10,
          },
        })
    );
    const ambiguousOutput = parseWaveCostOutput(
      runNode([
        "scripts/wave-cost.mjs",
        "MONO-999",
        "--root",
        fixtureRoot,
        "--orchestrator-transcript",
        transcript,
      ])
    );
    if (
      !String(ambiguousOutput.json.orchestrator.usage).startsWith(
        "unavailable: orchestrator transcript has a multi-Issue turn"
      ) ||
      !ambiguousOutput.line.includes("оркестратор н/д (ход затрагивает несколько задач)")
    ) {
      fail("wave-cost must not attribute one multi-Issue orchestrator turn to every mentioned Issue");
    }

    const installedScript = path.join(
      installedSkillsRoot,
      "scripts",
      "wave-cost.mjs"
    );
    fs.mkdirSync(path.dirname(installedScript), { recursive: true });
    fs.cpSync(path.join(root, "scripts"), path.dirname(installedScript), { recursive: true });
    const installedOutput = execFileSync(
      process.execPath,
      [installedScript, "MONO-999", "--root", fixtureRoot],
      { cwd: fixtureRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const installedResult = parseWaveCostOutput(installedOutput);
    if (installedResult.json.worker.usage.input_tokens !== 400) {
      fail("plugin-layout wave-cost fixture must run without a pack checkout");
    }

    fs.appendFileSync(
      path.join(logsDir, "MONO-999-mono-implement-a2.jsonl"),
      event({
        type: "turn.completed",
        usage: { input_tokens: 5, output_tokens: 1 },
      })
    );
    const partialOutput = parseWaveCostOutput(
      runNode(["scripts/wave-cost.mjs", "MONO-999", "--root", fixtureRoot])
    );
    if (
      partialOutput.json.worker.complete !== false ||
      !String(partialOutput.json.worker.usage_status).startsWith("unavailable: ") ||
      !String(partialOutput.json.measurable_total_status).startsWith("unavailable: ") ||
      partialOutput.line.includes("токенов измеримо") ||
      !partialOutput.line.includes("исполнитель н/д (неполные данные в логах)")
    ) {
      fail("wave-cost must not publish a partial worker total as fully measurable");
    }
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

const REGISTRY_GATE_REQUIREMENTS = [
  {
    "label": "watcher-inactive-registration-clock",
    "file": "watcher",
    "text": "Date.parse(registryEntry.spawned_at)"
  },
  {
    "label": "watcher-inactive-future-timestamp",
    "file": "watcher",
    "text": "if (inactiveSpawn.invalidTimestamp)"
  },
  {
    "label": "watcher-inactive-requires-thread-started",
    "file": "watcher",
    "text": "if (inactiveSpawn !== null && !inspection.hasThreadStarted)"
  },
  {
    "label": "watcher-log-scan-budget",
    "file": "watcher",
    "text": "const LOG_SCAN_MAX_BYTES = 256 * 1024"
  },
  {
    "label": "watcher-log-scan-cursor",
    "file": "watcher",
    "text": "state.offset += bytesRead"
  },
  {
    "label": "watcher-log-scan-completion-barrier",
    "file": "watcher",
    "text": "if (!inspection.scanComplete)"
  },
  {
    "label": "watcher-log-scan-frozen-timeout-snapshot",
    "file": "watcher",
    "text": "freezeLogInspectionTarget(log.filePath, inspection.observedSize)"
  },
  {
    "label": "watcher-log-scan-one-shot-progress",
    "file": "watcher",
    "text": "} while (args.once && oneShotNeedsRescan)"
  },
  {
    "label": "watcher-startup-timeout-millisecond-boundary",
    "file": "watcher",
    "text": "if (startupAgeMs < args.stallSec * 1000) return"
  },
  {
    "label": "watcher-inactive-missing-log-recovery",
    "file": "watcher",
    "text": "inactive gate spawn has no readable attempt log"
  },
  {
    "label": "watcher-inspection-state-active-registry-eviction",
    "file": "watcher",
    "text": "currentLogPaths.add(path.resolve(expandHome(entry.log)))"
  }
];

function registryGateContractFaults(surfaces) {
  const faults = [];
  for (const requirement of REGISTRY_GATE_REQUIREMENTS) {
    if (!surfaces.watcher.includes(requirement.text)) faults.push(requirement.label);
  }

  const watcher = surfaces.watcher;
  const registryReadStart = watcher.indexOf("function readRegistryGates(registryEntry)");
  const elementValidation = watcher.indexOf("for (const gate of gates)", registryReadStart);
  const registrySet = watcher.indexOf("const gateNames = new Set(gates)", registryReadStart);
  if (
    registryReadStart < 0 ||
    elementValidation < registryReadStart ||
    registrySet < elementValidation
  ) {
    faults.push("watcher-full-shape-before-set");
  }
  for (const [label, text] of [
    ["watcher-legacy-presence", 'Object.prototype.hasOwnProperty.call(registryEntry ?? {}, "gates")'],
    ["watcher-absent-null", 'Object.prototype.hasOwnProperty.call(registryEntry ?? {}, "gates")) {\n    return null;'],
    ["watcher-malformed-null", "if (registryGates === null) return null;"],
    ["watcher-no-foreign-gates", "!ack.gateNames.every((gateName) => registryGates.gateNames.has(gateName))"],
    [
      "watcher-passed-set-equality",
      'ack.status === "gates-passed" && ack.gateNames.length !== registryGates.gateNames.size',
    ],
  ]) {
    if (!watcher.includes(text)) faults.push(label);
  }
  if (watcher.includes("INSTALLED_SOURCE_COMMIT") || watcher.includes("installedSourceCommit")) {
    faults.push("watcher-source-commit-discriminator-removed");
  }
  return faults;
}

function validateRegistryGateContract() {
  const surfaces = { watcher: read("scripts/watch-workers.mjs") };
  for (const requirement of REGISTRY_GATE_REQUIREMENTS) requireMachineToken(requirement.text);
  const faults = registryGateContractFaults(surfaces);
  if (faults.length) fail(`registry gate contract is incomplete: ${faults.join(", ")}`);
  for (const { label, text } of REGISTRY_GATE_REQUIREMENTS) {
    const mutated = { watcher: surfaces.watcher.replace(text, "") };
    if (!registryGateContractFaults(mutated).includes(label)) {
      fail(`registry gate negative fixture did not reject removed ${label} branch`);
    }
  }
}

function validateStatusTemplateFields() {
  // Existing template field labels are structure. Agent-facing wording and
  // the order in which an agent presents the blocks are reviewed as text.
  const file = "skills/orchestrate/templates/orchestrator-brief.md";
  const section = modelSection(read(file), "Статус");
  const blocks = section === null ? [] : fencedBlocks(section);
  for (const field of ["Решений от тебя:", "Техника (можно не читать):", "Нужно от тебя (<N> решений):"]) {
    requireMachineToken(field);
    if (!blocks.some((block) => block.includes(field))) fail(file + ": missing status field " + field);
  }
}

// Fenced blocks of a Markdown surface, in order, without their fence lines.
// Recovery depends on fields inside the durable machine block.
function fencedBlocks(text) {
  const blocks = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (/^\s{0,3}```/.test(line)) {
      if (current === null) current = [];
      else {
        blocks.push(current.join("\n"));
        current = null;
      }
      continue;
    }
    if (current !== null) current.push(line);
  }
  return blocks;
}

function boundedSlice(relativePath, text, startMarker, endMarker, label) {
  const start = text.indexOf(startMarker);
  const end = start >= 0 ? text.indexOf(endMarker, start + startMarker.length) : -1;
  if (start < 0 || end <= start) {
    fail(`${relativePath} must carry a ${label} section bounded by its own markers`);
    return null;
  }
  return text.slice(start, end);
}

function validateProjectUpdateSurface() {
  const { paths } = extractReadFirstEntries(read("skills/deploy/SKILL.md"));
  if (!paths.includes("references/project-update.md")) {
    fail("skills/deploy/SKILL.md must read its short project-update reference");
  }

  // The orchestrator publishes project updates too, so the template must sit in
  // its deferred read ladder. extractReadFirstEntries parses tier-1 entries
  // only, so this is a substring check on the tier-2 slice between the
  // "Read when" heading and the tier rule.
  const orchestrateSurface = "skills/orchestrate/SKILL.md";
  const orchestrateText = read(orchestrateSurface);
  const tierRange = readTierBounds(orchestrateText, orchestrateSurface);
  const tierTwoStart = tierRange?.start ?? -1;
  const tierTwoEnd = tierRange?.end ?? -1;
  if (tierTwoStart < 0 || tierTwoEnd <= tierTwoStart) {
    fail(`${orchestrateSurface} must carry a "Read when" tier block holding the project-update contract`);
  } else if (
    !orchestrateText
      .slice(tierTwoStart, tierTwoEnd)
      .includes("templates/project-update.md")
  ) {
    fail(
      `${orchestrateSurface} must read templates/project-update.md in its "Read when" tier: the orchestrator writes project updates too`
    );
  }
}

// MONO-69: model cells are data, never fixture expectations. Role bindings,
// command fields, route keys and effort values are structural contracts.
const MODEL_POLICY_PATH = "references/model-policy.md";
// MONO-545 (U2): the role models and efforts live in the pack's defaults file; the policy table mirrors it and this
// check holds the two equal, so the table stays the readable reference and the file the one source.
const SETTINGS_DEFAULTS_PATH = "scripts/settings-defaults.json";
const MODEL_ROLES = Object.keys(packDefaults(root).models.roles);
function defaultsPolicyCells(defaults, role) {
  const entry = defaults.models.roles[role];
  if (role === "orchestrator") return { model: entry.claude.model, effort: "n/a" };
  if (role === "autoreview") return { model: entry.claude.model, effort: Object.entries(entry.claude.effortByRisk).map(([risk, effort]) => `${risk}: ${effort}`).join("; ") };
  if (entry.hostFamily === "same") {
    const [claude, gpt] = [entry.claude, entry.gpt];
    return { model: `claude-code: ${claude.model}; codex: ${gpt.model}`,
      effort: claude.effort === gpt.effort ? claude.effort : `claude-code: ${claude.effort}; codex: ${gpt.effort}` };
  }
  return entry[entry.defaultFamily];
}
const MODEL_ENUM_ALLOWLIST = new Set([
  "claude-code-desktop", "claude-5", "gpt-worker", "gpt-5",
]);
const MODEL_EFFORTS = ["low", "medium", "high", "xhigh"];
const REVIEW_ROUTES = new Map([
  ["tiny", "low"], ["standard", "medium"], ["deep", "high"],
  ["risky", "high"], ["risky with critical escalation", "xhigh"],
]);
const REVIEW_ROUND_ROLES = ["code-review", "code-review-checker"];
// The legacy autoreview role keeps its routes in its policy effort cell (old pins must re-resolve byte for byte).
const LEGACY_REVIEW_EFFORT = [...REVIEW_ROUTES].map(([key, effort]) => `${key === "risky with critical escalation" ? "riskyCritical" : key}: ${effort}`).join("; ");
const NORMATIVE_MODEL_SECTIONS = [
  ["references/lifecycle.md", "Preflight", REVIEW_ROUND_ROLES],
  ["references/artifact-quality.md", "Preflight Certificate", REVIEW_ROUND_ROLES],
  ["references/install.md", "Project Policy", REVIEW_ROUND_ROLES],
];

function executableModelIds(text) {
  // Deliberately independent of table contents: old and fabricated ids count.
  return [...text.matchAll(/\b(?:claude|gpt)-[a-z0-9]+(?:[.-][a-z0-9]+)*\b/gi)]
    .map((match) => match[0])
    .filter((token) => /\d/.test(token) && !MODEL_ENUM_ALLOWLIST.has(token));
}

function isModelId(value) {
  const ids = executableModelIds(value);
  return ids.length === 1 && ids[0] === value;
}

function modelSection(text, title) {
  const lines = text.split("\n");
  let start = -1;
  let level = 0;
  let fence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*```/.test(lines[i])) { fence = !fence; continue; }
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
    if (!heading) continue;
    if (start >= 0 && heading[1].length <= level) return lines.slice(start, i).join("\n");
    if (heading[2] === title) { start = i + 1; level = heading[1].length; }
  }
  return start < 0 ? "" : lines.slice(start).join("\n");
}

function modelTable(section, columns) {
  const rows = [];
  forEachMarkdownLine(section, (line) => {
    if (line.trim().startsWith("|")) {
      rows.push(line.trim().slice(1, -1).split("|").map((cell) => cell.trim()));
    }
  });
  const header = rows.shift();
  const separator = rows.shift();
  if (!header || header.join("|").toLowerCase() !== columns.join("|") ||
      !separator || separator.length !== columns.length || !separator.every((cell) => /^:?-+:?$/.test(cell))) {
    throw new Error(`invalid table header; expected ${columns.join(" | ")}`);
  }
  if (rows.some((row) => row.length !== columns.length || row.some((cell) => !cell))) {
    throw new Error("invalid or empty table cell");
  }
  return rows;
}

function policyRoles(text, defaults) {
  const rows = modelTable(modelSection(text, "Roles"), ["role", "model id", "reasoning effort", "applies to", "decided by"]);
  const roles = new Map();
  for (const [roleCell, modelCell, effortCell, appliesTo, decidedBy] of rows) {
    const role = roleCell.replaceAll("`", "");
    const model = modelCell.replaceAll("`", "");
    const effort = effortCell.replaceAll("`", "");
    if (roles.has(role)) throw new Error(`duplicate role ${role}`);
    if (!Object.hasOwn(defaults.models.roles, role)) throw new Error(`unknown role ${role}`);
    const followsHost = defaults.models.roles[role].hostFamily === "same";
    const hosts = followsHost ? /^claude-code: ([^;\s]+); codex: ([^;\s]+)$/.exec(model) : null;
    if (role === "orchestrator" ? model !== "session-selected" : followsHost
      ? !hosts || !(Object.hasOwn(defaults.models.claudeModels, hosts[1]) || isModelId(hosts[1])) || !isModelId(hosts[2]) : !isModelId(model)) throw new Error(`invalid model id for ${role}`);
    if (role === "orchestrator" ? effort !== "n/a" : role === "autoreview"
      ? effort !== LEGACY_REVIEW_EFFORT
      : role === "scout" ? effort !== "claude-code: medium; codex: high"
      : !MODEL_EFFORTS.includes(effort)) throw new Error(`invalid effort source for ${role}`);
    roles.set(role, { model, effort, appliesTo, decidedBy, ...(hosts ? { hosts: { "claude-code": hosts[1], codex: hosts[2] } } : {}) });
  }
  if (roles.size !== Object.keys(defaults.models.roles).length) throw new Error("policy must define all required roles");
  return roles;
}

function modelRoleReferences(text) {
  return [...text.matchAll(/\[role:([a-z][a-z0-9-]*)\]\(([^)]+)\)/g)]
    .map((match) => ({ role: match[1], target: match[2] }));
}

function modelActiveFiles(base) {
  const files = [];
  function walk(relative) {
    for (const entry of fs.readdirSync(path.join(base, relative), { withFileTypes: true })) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && !/^scripts\/fixtures\/idea-gate\/probe\/(?:claude-code|codex)\/(?:project\.json|comments(?:\.limit4)?\.page-[1-3]\.json|calls\.json|README\.md|MANIFEST\.sha256)$/.test(child) &&
        !/^scripts\/fixtures\/claude-pr-replies\/(?:attempt-1\/MONO-322-mono-deliver-a1\.jsonl|attempt-2\/MONO-322-mono-deliver-a2\.jsonl|attempt-[12]\/launch\/(?:entry|invocation|settings|startup-check)\.json)$/.test(child) &&
        !/^scripts\/fixtures\/codex-gpt-scout-live\/(?:README\.md|scout-(?:code|web|linear(?:-missing)?)\.jsonl)$/.test(child) &&
        !/^scripts\/test-fixtures\/mono-580-source-(?:config|settings-defaults)\.json$/.test(child)) files.push(child);
    }
  }
  for (const directory of ["skills", "references", "templates", "scripts"]) walk(directory);
  files.push("README.md", "HANDBOOK.md", "UPGRADING.md");
  return files;
}

function modelRecordErrors(record) {
  // Fixture validation only: never reads or mutates a live worker registry.
  const intended = record.model_policy;
  const launch = record.model_launch;
  if (intended === undefined && launch === undefined) return []; // Legacy: do not backfill.
  const errors = [];
  if (!intended || !MODEL_ROLES.filter((role) => role.startsWith("worker-")).includes(intended.role) ||
      !isModelId(intended.model || "") || !MODEL_EFFORTS.includes(intended.effort)) errors.push("invalid policy intent");
  if (!launch || launch.case !== record.transport || !["codex-cli", "fallback", "claude-code-desktop"].includes(launch.case)) {
    return [...errors, "invalid transport case"];
  }
  if (launch.actual_model !== null || typeof launch.evidence !== "string" || !launch.evidence.trim()) errors.push("invalid unknown/evidence boundary");
  if (launch.case === "codex-cli") {
    if (launch.model_parameter !== intended?.model || launch.effort_parameter !== intended?.effort || launch.effort_source !== "explicit") errors.push("codex launch pins differ from recorded intent");
  } else if (launch.case === "fallback") {
    if (typeof launch.model_parameter !== "string" || !launch.model_parameter.trim() || launch.effort_parameter !== null || launch.effort_source !== "runtime-default") errors.push("fallback must record alias and uncontrolled effort");
  } else if (launch.model_parameter !== null || launch.effort_parameter !== null || launch.effort_source !== "unknown") {
    errors.push("desktop parameters must stay unknown");
  }
  return errors;
}

function renderModelRegistryExample(sample, intended, transport) {
  // Instantiate the documented shape for fixtures, preserving literal values
  // so a contradictory template parameter is checked rather than overwritten.
  const codex = transport === "codex-cli";
  const fallback = transport === "fallback";
  const values = new Map([
    ["<codex-cli | claude-code-desktop | fallback>", transport],
    ["<codex-cli | fallback | claude-code-desktop>", transport],
    ["<selected worker role>", intended.role],
    ["<resolved policy model id>", intended.model],
    ["<resolved policy effort>", intended.effort],
    ["<exact id or runtime alias actually set, or null>", codex ? intended.model : fallback ? "runtime-alias" : null],
    ["<effort actually set, or null>", codex ? intended.effort : null],
    ["<explicit | runtime-default | unknown>", codex ? "explicit" : fallback ? "runtime-default" : "unknown"],
    ["<requested command parameters | runtime alias assumption | manually selected, actual model unverified>",
      codex ? "requested command parameters" : fallback ? "runtime alias assumption" : "manually selected, actual model unverified"],
  ]);
  return JSON.parse(JSON.stringify(sample), (_key, value) => {
    return typeof value === "string" && values.has(value) ? values.get(value) : value;
  });
}

function checkModelPolicy(base) {
  const errors = [];
  const body = (file) => fs.readFileSync(path.join(base, file), "utf8");
  let roles, defaults;
  try {
    defaults = packDefaults(base);
    roles = policyRoles(body(MODEL_POLICY_PATH), defaults);
  }
  catch (error) { return [`${MODEL_POLICY_PATH}: ${error.message}`]; }
  for (const section of ["Reviewer and producer", "Product overrides", "Audience profile", "Application boundary", "Orchestrator self-check", "Launch evidence"]) {
    if (!modelSection(body(MODEL_POLICY_PATH), section).trim()) errors.push(`${MODEL_POLICY_PATH}: missing policy section ${section}`);
  }
  function binding(file, section, expected) {
    const refs = modelRoleReferences(section);
    const found = new Set(refs.map((ref) => ref.role));
    if (found.size !== expected.length || expected.some((role) => !found.has(role))) {
      errors.push(`${file}: role binding must be ${expected.join(", ")}; found ${[...found].join(", ") || "none"}`);
    }
  }
  try {
    for (const [role, entry] of roles) {
      const cells = defaultsPolicyCells(defaults, role);
      if (cells.model !== entry.model || cells.effort !== entry.effort) errors.push(`${MODEL_POLICY_PATH}: role ${role} differs from ${SETTINGS_DEFAULTS_PATH}`);
    }
    const agentTemplates = [
      ...PLUGIN_SCOUTS.map(name => [`agents/${name}.md`, "scout"]),
      ...Object.keys(defaults.models.roles).filter(role => role.startsWith("stage-")).map(role => ["templates/stage-agent.md", role]),
      ["templates/qa-agent.md", "qa"],
    ];
    for (const [file, role] of agentTemplates) {
      const route = resolveRole(role, {}, { packRoot: base, host: "claude-code" });
      const fields = parseFrontmatter(renderAgentDefinition(body(file), route));
      if (fields.model !== defaults.models.roles[role].claude.model || fields.effort !== defaults.models.roles[role].claude.effort)
        errors.push(`${file}: rendered ${role} model/effort differs from ${SETTINGS_DEFAULTS_PATH}`);
    }
  } catch (error) { errors.push(`${SETTINGS_DEFAULTS_PATH}: ${error.message}`); }
  for (const file of [...modelActiveFiles(base), "AGENTS.md"]) {
    const text = body(file);
    if (file !== MODEL_POLICY_PATH && file !== SETTINGS_DEFAULTS_PATH) {
      for (const id of executableModelIds(text)) errors.push(`${file}: executable model id outside policy: ${id}`);
    }
    for (const ref of modelRoleReferences(text)) {
      if (!roles.has(ref.role)) errors.push(`${file}: unknown role ${ref.role}`);
      if (!/(?:^|\/)model-policy\.md#roles$/.test(ref.target)) errors.push(`${file}: invalid policy role target ${ref.target}`);
    }
    const markers = [...text.matchAll(/\[role:([a-z][a-z0-9-]*)\]/g)];
    if (markers.length !== modelRoleReferences(text).length) errors.push(`${file}: policy role reference must be a link`);
    for (const [, role] of markers) {
      if (!roles.has(role)) errors.push(`${file}: unknown role ${role}`);
    }
    // A risk route table anywhere is another route authority: the only one is the
    // legacy autoreview policy cell, and the review round roles have one effort each.
    const routeRows = (source) => [...source.matchAll(/^\s*\|\s*`?(?:tiny|standard|deep|risky)\b[^\n]*$/gm)].map((match) => match[0]);
    if (routeRows(text).length) errors.push(`${file}: route rows outside the policy`);
  }
  for (const [file, section, roles] of NORMATIVE_MODEL_SECTIONS) binding(file, modelSection(body(file), section), roles);
  const preflightFile = "skills/preflight/SKILL.md";
  binding("skills/code-review/SKILL.md", body("skills/code-review/SKILL.md"), ["code-review", "code-review-checker"]);
  const preflight = body(preflightFile);
  const reviewStep = namedWorkflowStep(preflight, "review round") ?? "";
  binding(preflightFile, reviewStep, REVIEW_ROUND_ROLES);
  binding("skills/orchestrate/SKILL.md", body("skills/orchestrate/SKILL.md"), ["orchestrator"]);
  const orchestrationFile = "skills/orchestrate/references/stages.md";
  const dispatchFile = "skills/orchestrate/references/dispatch.md";
  const orchestration = body(orchestrationFile);
  const dispatchPolicy = body(dispatchFile);
  const voiceFile = "references/second-voice.md";
  binding(voiceFile, body(voiceFile), ["second-voice"]);
  const workers = modelSection(dispatchPolicy, "Выбор модели исполнителя");
  binding(dispatchFile + " spawn", workers, ["worker-default", "worker-complex"]);
  binding(dispatchFile + " Claude transport", modelSection(dispatchPolicy, "Транспорты Claude"), ["worker-claude", "worker-complex"]);
  // Worker and Second Voice efforts cannot be copied into their consumers.
  for (const file of ["skills/orchestrate/references/orchestration.md", orchestrationFile, dispatchFile, "skills/orchestrate/references/delivery.md", "skills/orchestrate/SKILL.md", "skills/orchestrate/templates/orchestrator-brief.md", "skills/orchestrate/templates/orchestrator-report.md"]) {
    const literalEffort = /(?:model_reasoning_effort\s*=\s*["']?|--effort\s+|(?:at|both sides at)\s+)(?:low|medium|high|xhigh)\b/i;
    if (literalEffort.test(body(file))) errors.push(`${file}: worker/Second Voice effort literal outside policy`);
  }
  const registryFile = "skills/orchestrate/templates/orchestrator-report.md";
  try {
    const section = modelSection(body(registryFile), "Реестр исполнителей (workers.json)");
    const block = /```json\s*\n([\s\S]*?)```/.exec(section)?.[1];
    const sample = JSON.parse(block.replace("<repeat the dispatch pin, integer>", "1"))["<ISSUE-KEY>"];
    for (const [field, keys] of [["model_policy", ["role", "model", "effort"]], ["model_launch", ["case", "model_parameter", "effort_parameter", "effort_source", "actual_model", "evidence"]]]) {
      if (!sample[field] || keys.some((key) => !Object.hasOwn(sample[field], key))) errors.push(`${registryFile}: missing ${field} provenance fields`);
    }
    if (sample.model_launch?.actual_model !== null) errors.push(`${registryFile}: actual served model must be unknown`);
    for (const transport of ["codex-cli", "fallback", "claude-code-desktop"]) {
      const role = transport === "codex-cli" ? "worker-default" : "worker-claude";
      const intended = { role, model: roles.get(role).model, effort: roles.get(role).effort };
      const record = renderModelRegistryExample(sample, intended, transport);
      for (const error of modelRecordErrors(record)) errors.push(`${registryFile}: ${transport} template provenance: ${error}`);
    }
  } catch (error) { errors.push(`${registryFile}: invalid registry model shape: ${error.message}`); }
  const statusLabel = "Модель оркестратора:";
  const statusValues = ["<модель запуска>", "не удалось определить"];
  for (const token of ["session-selected", statusLabel, ...statusValues]) requireMachineToken(token);
  for (const file of [MODEL_POLICY_PATH, "skills/orchestrate/SKILL.md", "skills/orchestrate/templates/orchestrator-brief.md"]) {
    const status = body(file).split(statusLabel)[1]?.split(/[»\n]/)[0].trim().replace(/\.$/, "") || "";
    const values = status.split("|").map((value) => value.trim());
    if (values.length !== statusValues.length || values.some((value, index) => value !== statusValues[index])) errors.push(`${file}: invalid informational orchestrator status field`);
  }
  return errors;
}

// Split only the long file. Companion commands run whole and have their own
// state roots. Wait for every child before scratch cleanup, even on failure.
async function runFixtureShards(cwd, file, count, flags, companions, subset = null) {
  const run = promisify(execFile);
  const start = async (args, shard) => {
    const dir = fs.mkdtempSync(path.join(validationStateRoot, "fixture-"));
    const reports = path.join(dir, "reports");
    const env = { ...process.env, MONO_WORKFLOW_STATE_ROOT: dir };
    if (shard) Object.assign(env, { MONO_TEST_SHARD: shard, MONO_TEST_SHARD_REPORT: reports });
    await run(process.execPath, ["--test", ...args], { cwd, env });
    if (!shard) return;
    const files = fs.readdirSync(reports);
    if (files.length !== 1) throw new Error(`${file} ${shard}: expected one shard report`);
    const report = JSON.parse(fs.readFileSync(path.join(reports, files[0]), "utf8"));
    if (report.file !== file || report.shard !== shard || !Number.isInteger(report.total) || report.total <= 0)
      throw new Error(`${file} ${shard}: invalid shard report`);
    return report;
  };
  const indices = subset ?? Array.from({ length: count }, (_, index) => index + 1);
  const parts = indices.map((shardIndex) => start([...flags, file], `${shardIndex}/${count}`));
  const results = await Promise.allSettled([...parts, ...companions.map(args => start(args))]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const reports = results.slice(0, indices.length).map(result => result.value);
  const total = reports[0].total;
  if (reports.some((report, index) => report.total !== total || report.kept !== Math.ceil((total - (indices[index] - 1)) / count)) ||
      (!subset && reports.reduce((sum, report) => sum + report.kept, 0) !== total))
    throw new Error(`${file}: inconsistent fixture counts`);
  console.log(`PASS ${file}: ${total} registrations across ${subset ? `shards ${subset.join(",")}/${count}` : `${count} shards`}`);
}

// The model consumers run on a clean copy of the pack, independently of the
// policy mutations. Keep the direct --model-policy-fixtures path whole.
async function validateModelConsumers(scratch, mode) {
  const launch = ["--test-name-pattern=launch pins resolve BASE", "scripts/delivery-runtime.test.mjs"];
  if (!mode) {
    runNode(["--test", "scripts/project-config.test.mjs", "scripts/gate.test.mjs"], { cwd: scratch });
    runNode(["--test", ...launch], { cwd: scratch });
  } else if (mode === "gate-1") {
    await runFixtureShards(scratch, "scripts/gate.test.mjs", 4, [], [], [1, 2]);
  } else if (mode === "gate-2") {
    await runFixtureShards(scratch, "scripts/gate.test.mjs", 4, [], [], [3, 4]);
  } else if (mode === "gate") {
    await runFixtureShards(scratch, "scripts/gate.test.mjs", 4, [], []);
  } else if (mode === "rest") {
    const run = promisify(execFile);
    const start = async (args) => {
      const dir = fs.mkdtempSync(path.join(validationStateRoot, "fixture-"));
      await run(process.execPath, ["--test", ...args], { cwd: scratch, env: { ...process.env, MONO_WORKFLOW_STATE_ROOT: dir } });
    };
    const results = await Promise.allSettled([start(["scripts/project-config.test.mjs"]), start(launch)]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  } else {
    await runFixtureShards(scratch, "scripts/gate.test.mjs", 4, [], [["scripts/project-config.test.mjs"], launch]);
  }
  console.log("PASS model role consumers: config, gate and immutable BASE launch pins");
}

async function validateModelPolicyFixtures(mode = "all") {
  const scratch = fs.mkdtempSync(path.join(fixtureScratchParent(), "mono-model-policy-"));
  try {
    for (const name of ["skills", "agents", "references", "templates", "scripts", "evals/code-review", "AGENTS.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "VERSION"]) {
      fs.cpSync(path.join(root, name), path.join(scratch, name), { recursive: true });
    }
    const script = path.join(scratch, "scripts/validate-workflow.mjs");
    fs.mkdirSync(path.join(scratch, '.agents'), { recursive: true });
    fs.copyFileSync(path.join(root, '.agents/mono-workflow.config.json'), path.join(scratch, '.agents/mono-workflow.config.json'));
    if (["consumers", "consumers-gate", "consumers-gate-1", "consumers-gate-2", "consumers-rest"].includes(mode)) {
      await validateModelConsumers(scratch, mode === "consumers" ? "split" : mode.slice("consumers-".length));
      return;
    }
    const check = () => runNode([script, "--model-policy-only"], { cwd: scratch });
    const file = (name) => path.join(scratch, name);
    const originalPolicy = fs.readFileSync(file(MODEL_POLICY_PATH), "utf8");
    const originals = new Map();
    function change(name, transform, { sync = true } = {}) {
      const before = fs.readFileSync(file(name), "utf8");
      const after = transform(before);
      if (typeof after !== "string" || after === before) throw new Error(`Fixture did not change ${name}`);
      if (!originals.has(name)) originals.set(name, before);
      fs.writeFileSync(file(name), after);
      if (fs.readFileSync(file(name), "utf8") !== after) throw new Error(`Fixture write failed: ${name}`);
      if (name === MODEL_POLICY_PATH && sync) syncDefaults();
    }
    // A policy cell fixture moves the defaults file with the table (the authority moved there in MONO-545); the
    // table/file equality has its own negative fixtures below.
    function syncDefaults() {
      const before = fs.readFileSync(file(SETTINGS_DEFAULTS_PATH), "utf8");
      if (!originals.has(SETTINGS_DEFAULTS_PATH)) originals.set(SETTINGS_DEFAULTS_PATH, before);
      const defaults = JSON.parse(before), split = (value) => Object.fromEntries(value.split(";").map((part) => part.split(":").map((x) => x.trim())));
      for (const line of fs.readFileSync(file(MODEL_POLICY_PATH), "utf8").split("\n")) {
        const role = rowKey(line), entry = defaults.models.roles[role];
        if (!entry || !MODEL_ROLES.includes(role)) continue;
        const [model, effort] = line.split("|").slice(2, 4).map((cell) => cell.trim().replaceAll("`", ""));
        if (entry.hostFamily === "same") {
          const models = model.includes(":") ? split(model) : {}, efforts = effort.includes(":") ? split(effort) : { "claude-code": effort, codex: effort };
          Object.assign(entry.claude, { model: models["claude-code"] ?? model, effort: efforts["claude-code"] });
          Object.assign(entry.gpt, { model: models.codex ?? model, effort: efforts.codex });
        } else if (role === "autoreview") Object.assign(entry.claude, { model, effortByRisk: split(effort) });
        else Object.assign(entry[entry.defaultFamily], { model, effort: role === "orchestrator" ? null : effort });
      }
      fs.writeFileSync(file(SETTINGS_DEFAULTS_PATH), `${JSON.stringify(defaults, null, 2)}\n`);
    }
    function restore() {
      for (const [name, text] of originals) {
        fs.writeFileSync(file(name), text);
        if (fs.readFileSync(file(name), "utf8") !== text) throw new Error(`Fixture restore failed: ${name}`);
      }
      originals.clear();
    }
    function rowKey(line) {
      return line.trimStart().startsWith("|") ? line.split("|")[1].trim().replaceAll("`", "") : null;
    }
    function row(text, key, transform) {
      return text.split("\n").map((line) => rowKey(line) === key ? transform(line) : line).join("\n");
    }
    function cell(text, role, index, value) {
      return row(text, role, (line) => {
        const cells = line.split("|");
        cells[index + 1] = ` \`${value}\` `;
        return cells.join("|");
      });
    }
    // Build ids, not a second inventory of current or historic model names.
    const fabricated = (family, variant) => [family, "987", `fixture${variant}`].join("-");
    const roles = policyRoles(originalPolicy, packDefaults(scratch));
    const marker = (role) => `[role:${role}]`;
    const link = (role) => `[role:${role}](references/model-policy.md#roles)`;
    check();
    console.log("PASS model-policy session-selected orchestrator marker");
    // Host defaults and overrides must not perturb unrelated role routes.
    for (const host of ["claude-code", "codex"]) {
      const options = { packRoot: scratch, host };
      const defaults = roleDefaults(scratch, host);
      const helper = resolveRole("idea-helper", {}, options);
      const expectedEngine = host === "claude-code" ? "claude" : "codex";
      if (helper.model !== roles.get("idea-helper").hosts[host] || helper.engine !== expectedEngine || helper.effort !== "high" ||
          helper.provider.id !== (host === "claude-code" ? "anthropic" : "openai")) throw new Error(`idea-helper ${host} default mismatch`);
      const config = { models: { roles: { "idea-helper": { model: fabricated(expectedEngine === "claude" ? "claude" : "gpt", "idea"), effort: "medium" } } } };
      const overridden = resolveRole("idea-helper", config, options);
      if (overridden.model !== config.models.roles["idea-helper"].model || overridden.effort !== "medium" || overridden.engine !== expectedEngine ||
          requiredPairings(config, options).length) throw new Error(`idea-helper ${host} override mismatch`);
      for (const role of MODEL_ROLES.filter(role => role !== "idea-helper")) {
        const { fingerprint, ...route } = resolveRole(role, config, options);
        if (JSON.stringify(route) !== JSON.stringify(defaults[role])) throw new Error(`idea-helper changed ${role}`);
      }
      config.models.roles["idea-helper"] = { engine: "codex", model: fabricated("gpt", "explicit"), effort: "high" };
      if (resolveRole("idea-helper", config, options).engine !== "codex") throw new Error("idea-helper explicit engine override ignored");
    }
    const productConfig = JSON.parse(fs.readFileSync(file('.agents/mono-workflow.config.json'), 'utf8'));
    const baselineRoutes = Object.fromEntries(MODEL_ROLES.filter(role => !["idea-helper", "scout"].includes(role)).map(role => [role, resolveRole(role, productConfig, { packRoot: scratch })]));
    productConfig.models.roles["idea-helper"] = { model: fabricated("gpt", "configured"), effort: "high" };
    for (const [role, baseline] of Object.entries(baselineRoutes)) {
      const { fingerprint, ...route } = resolveRole(role, productConfig, { packRoot: scratch, host: "claude-code" });
      const { fingerprint: previousFingerprint, ...previous } = baseline;
      if (JSON.stringify(route) !== JSON.stringify(previous)) throw new Error(`configured idea-helper changed ${role}`);
    }
    console.log("PASS idea-helper host defaults, override precedence and unchanged other roles");
    for (const host of ["claude-code", "codex"]) {
      const options = { packRoot: scratch, host }, defaults = roleDefaults(scratch, host);
      const scout = resolveRole("scout", {}, options);
      if (scout.model !== roles.get("scout").hosts[host] || scout.effort !== (host === "claude-code" ? "medium" : "high")) throw new Error(`scout ${host} default mismatch`);
      const config = { models: { roles: { scout: { model: fabricated("gpt", "scout"), effort: "low" } } } };
      const override = resolveRole("scout", config, options);
      if (override.model !== config.models.roles.scout.model || override.effort !== "low") throw new Error(`scout ${host} override mismatch`);
      for (const role of MODEL_ROLES.filter(role => role !== "scout")) {
        const { fingerprint, ...route } = resolveRole(role, config, options);
        if (JSON.stringify(route) !== JSON.stringify(defaults[role])) throw new Error(`scout changed ${role}`);
      }
    }
    console.log("PASS scout host models/efforts, overrides and unchanged other roles");
    change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, fabricated("gpt", "a")));
    check();
    console.log("PASS model-policy AE1: changed cell, unchanged fixtures");
    restore(); check();
    // A role default or the Claude scout front matter kept on one side only is a second authority.
    function negativeEarly(label, mutate, expected) {
      try { mutate(); expectCommandFailure(label, check, expected); } finally { restore(); check(); }
      console.log(`PASS model-policy ${label}: red (${expected}), restored green`);
    }
    negativeEarly("table without defaults file", () => change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, fabricated("gpt", "c")), { sync: false }),
      `${MODEL_POLICY_PATH}: role worker-default differs from ${SETTINGS_DEFAULTS_PATH}`);
    negativeEarly("defaults file without table", () => change(SETTINGS_DEFAULTS_PATH, (text) => {
      const settings = JSON.parse(text);
      const worker = settings.models.roles["worker-complex"];
      worker[worker.defaultFamily].effort = "max";
      return `${JSON.stringify(settings, null, 2)}\n`;
    }),
      `${MODEL_POLICY_PATH}: role worker-complex differs from ${SETTINGS_DEFAULTS_PATH}`);
    function negative(label, mutate, expected) {
      const previousFailures = failures.length;
      try {
        mutate();
        if (originals.size === 0) throw new Error(`${label}: fixture made no edits`);
        expectCommandFailure(label, check, expected);
      } finally {
        restore();
        check();
      }
      if (failures.length === previousFailures) console.log(`PASS model-policy ${label}: red (${expected}), restored green`);
    }
    for (const role of MODEL_ROLES.filter((role) => role !== "orchestrator")) {
      negative(`session-selected rejected for ${role}`, () => change(MODEL_POLICY_PATH,
        (text) => cell(text, role, 1, "session-selected")), `invalid model id for ${role}`);
    }
    negative("idea-helper missing host", () => change(MODEL_POLICY_PATH,
      text => cell(text, "idea-helper", 1, `codex: ${fabricated("gpt", "only")}`)), "invalid model id for idea-helper");
    negative("idea-helper malformed host model", () => change(MODEL_POLICY_PATH,
      text => cell(text, "idea-helper", 1, `claude-code: invalid; codex: ${fabricated("gpt", "valid")}`)), "invalid model id for idea-helper");
    negative("scout invalid host effort", () => change(MODEL_POLICY_PATH,
      text => cell(text, "scout", 2, "claude-code: high; codex: high")), "invalid effort source for scout");
    negative("scout missing host", () => change(MODEL_POLICY_PATH,
      text => cell(text, "scout", 1, "sonnet")), "invalid model id for scout");
    negative("orchestrator concrete model rejected", () => change(MODEL_POLICY_PATH,
      (text) => cell(text, "orchestrator", 1, fabricated("claude", "orchestrator"))), "invalid model id for orchestrator");
    for (const name of [MODEL_POLICY_PATH, "skills/orchestrate/SKILL.md", "skills/orchestrate/templates/orchestrator-brief.md"]) {
      negative(`orchestrator status ${name}`, () => change(name,
        (text) => text.replace("<модель запуска>", "<missing-model>")), "invalid informational orchestrator status field");
    }
    negative("AE2 stale literal", () => {
      change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, fabricated("gpt", "b")));
      change("skills/preflight/SKILL.md", (text) => text + `\n${roles.get("worker-default").model}\n`);
    }, "skills/preflight/SKILL.md: executable model id outside policy");
    negative("AE3 wrong existing role", () => change("skills/preflight/SKILL.md", (text) => text.replace(marker("code-review"), marker("worker-default"))), "role binding must be code-review, code-review-checker");
    negative("AE4 duplicate role", () => change(MODEL_POLICY_PATH, (text) => row(text, "worker-default", (line) => `${line}\n${line}`)), "duplicate role worker-default");
    negative("AE4 unknown role", () => change("README.md", (text) => text + `\n${link("unknown-reviewer")}\n`), "unknown role unknown-reviewer");
    const legacyCell = roles.get("autoreview").effort;
    negative("AE4 changed class effort", () => change(MODEL_POLICY_PATH, (text) => cell(text, "autoreview", 2, legacyCell.replace("standard: medium", "standard: high"))), "invalid effort source for autoreview");
    negative("AE4 sixth route", () => change(MODEL_POLICY_PATH, (text) => cell(text, "autoreview", 2, `${legacyCell}; extra: high`)), "invalid effort source for autoreview");
    negative("AE4 duplicate route", () => change(MODEL_POLICY_PATH, (text) => cell(text, "autoreview", 2, `tiny: low; ${legacyCell}`)), "invalid effort source for autoreview");
    for (const [name, , expected] of NORMATIVE_MODEL_SECTIONS) {
      negative(`normative reference ${name}`, () => change(name, (text) => text.replace(new RegExp(`\\[role:${expected[0]}\\]\\([^)]+\\)`, "g"), "reviewer")), `${name}: role binding must be ${expected.join(", ")}`);
    }
    change("scripts/fixtures/claude-pr-replies/attempt-1/launch/entry.json", text =>
      JSON.stringify({ ...JSON.parse(text), model: fabricated("claude", "archived") }));
    check(); restore(); check();
    console.log("PASS model-policy archived Claude probe is data, not launch policy");
    const probeNeighbor = "scripts/fixtures/claude-pr-replies/active.mjs";
    try {
      fs.writeFileSync(file(probeNeighbor), `const model = "${fabricated("claude", "neighbor")}";\n`);
      expectCommandFailure("archived probe executable neighbor", check, `${probeNeighbor}: executable model id outside policy`);
    } finally { fs.rmSync(file(probeNeighbor), { force: true }); }
    check();
    console.log("PASS model-policy executable neighbor stays checked");
    for (const name of ["README.md", "references/execution-quality.md", "skills/orchestrate/templates/orchestrator-brief.md", "scripts/verify.mjs",
      "scripts/fixtures/claude-pr-replies/README.md", "scripts/claude-delivery.test.mjs"]) {
      negative(`active detector ${name}`, () => change(name, (text) => text + `\n${fabricated("claude", "stale")}\n`), `${name}: executable model id outside policy`);
    }
    change("README.md", (text) => text + `\n${[...MODEL_ENUM_ALLOWLIST].join(" ")}\n`);
    check(); restore(); check();
    console.log("PASS model-policy enum allowlist");
    if (mode === "all") await validateModelConsumers(scratch, false);
    // Worker launch policy is exercised by the installed spawn/resume fixture in delivery-runtime.test.mjs; no shell-template prose pin.
    negative("AE4 route table outside the policy cell", () => change("references/readiness-gates.md",
      (text) => `${text}\n| \`tiny\` | [role:code-review](model-policy.md#roles) | \`high\` | Copied route. |\n`), "route rows outside the policy");
    negative("Second Voice wrong role", () => change("references/second-voice.md", (text) => text.replace(marker("second-voice"), marker("orchestrator"))), "references/second-voice.md: role binding must be second-voice");
    negative("registry provenance fields", () => change("skills/orchestrate/templates/orchestrator-report.md", (text) => text.replace(/"effort_parameter"\s*:/, '"lost_effort_parameter":')), "missing model_launch provenance fields");
    negative("registry template model mismatch", () => change("skills/orchestrate/templates/orchestrator-report.md", (text) => text.replace(/("model_parameter"\s*:)\s*"[^"]*"/, '$1 "runtime-alias"')), "codex-cli template provenance: codex launch pins differ");
    negative("registry template uncontrolled effort", () => change("skills/orchestrate/templates/orchestrator-report.md", (text) => text.replace(/("effort_source"\s*:)\s*"[^"]*"/, '$1 "explicit"')), "fallback template provenance: fallback must record alias and uncontrolled effort");
    negative("registry template desktop parameter", () => change("skills/orchestrate/templates/orchestrator-report.md", (text) => text.replace(/("effort_parameter"\s*:)\s*"[^"]*"/, '$1 "<resolved policy effort>"')), "claude-code-desktop template provenance: desktop parameters must stay unknown");

    const nextVoiceModel = fabricated("gpt", "voice");
    const nextReviewModel = fabricated("claude", "review");
    const nextEffort = MODEL_EFFORTS.find((effort) => effort !== roles.get("second-voice").effort);
    change(MODEL_POLICY_PATH, (text) => cell(cell(cell(text, "second-voice", 1, nextVoiceModel), "second-voice", 2, nextEffort), "autoreview", 1, nextReviewModel));
    check();
    const defaults = roleDefaults(scratch, "claude-code");
    const voice = defaults["second-voice"], legacyRoute = defaults.autoreview;
    if (voice.model !== nextVoiceModel || voice.effort !== nextEffort ||
        legacyRoute.model !== nextReviewModel || legacyRoute.effortByRisk.risky !== REVIEW_ROUTES.get("risky") ||
        legacyRoute.effortByRisk.riskyCritical !== REVIEW_ROUTES.get("risky with critical escalation")) fail("AE5 consumers must read changed model and effort cells");
    console.log(`PASS model-policy AE5 Second Voice: ${voice.model} ${voice.effort}`);
    console.log(`PASS model-policy AE5 legacy reviewer route: ${legacyRoute.model} ${JSON.stringify(legacyRoute.effortByRisk)}`);
    restore(); check();

    const legacy = { transport: "codex-cli" };
    const before = JSON.stringify(legacy);
    if (modelRecordErrors(legacy).length || JSON.stringify(legacy) !== before) fail("AE8 legacy entries must remain unchanged");
    const intended = { role: "worker-default", model: roles.get("worker-default").model, effort: roles.get("worker-default").effort };
    const launch = { case: "codex-cli", model_parameter: intended.model, effort_parameter: intended.effort, effort_source: "explicit", actual_model: null, evidence: "requested command parameters" };
    const current = { transport: "codex-cli", model_policy: intended, model_launch: launch };
    const serialized = JSON.stringify(current);
    change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, fabricated("gpt", "newlaunch")));
    const newIntended = { ...intended, model: policyRoles(fs.readFileSync(file(MODEL_POLICY_PATH), "utf8"), packDefaults(scratch)).get("worker-default").model };
    const newRecord = { ...current, model_policy: newIntended, model_launch: { ...launch, model_parameter: newIntended.model } };
    if (modelRecordErrors(current).length || modelRecordErrors(newRecord).length || JSON.stringify(current) !== serialized || newRecord.model_policy.model === current.model_policy.model) fail("AE8 new launch/retained pins boundary");
    for (const transport of ["fallback", "claude-code-desktop"]) {
      const record = { transport, model_policy: { role: "worker-claude", model: roles.get("worker-claude").model, effort: roles.get("worker-claude").effort }, model_launch: { case: transport, model_parameter: transport === "fallback" ? "runtime-alias" : null, effort_parameter: null, effort_source: transport === "fallback" ? "runtime-default" : "unknown", actual_model: null, evidence: "transport assumption; served model unverified" } };
      if (modelRecordErrors(record).length) fail(`AE8 ${transport} valid provenance rejected`);
      record.model_launch.effort_parameter = intended.effort;
      if (!modelRecordErrors(record).length) fail(`AE8 ${transport} must reject intended effort as applied`);
    }
    restore(); check();
    console.log("PASS model-policy AE8: provenance cases, retained pins and legacy no-backfill");
  } catch (error) {
    fail(`Model policy fixtures failed: ${error.message}\n${error.stdout || ""}\n${error.stderr || ""}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

const STRING_PINS = [
  ["skills/qa/SKILL.md", "references/qa-skills.md"],
  ["skills/orchestrate/SKILL.md", "mono:qa"],
  ["skills/orchestrate/references/delivery.md", "qa/state.json"],
  ["skills/orchestrate/references/delivery.md", "heldIssues"],
  ["skills/orchestrate/references/delivery.md", "finalIssue"],
  ["references/qa-recipes.md", "<!-- mono-qa product: Mono Agent Workflow -->"],
  ["skills/qa/SKILL.md", "mono:qa"],
  ["skills/qa/SKILL.md", "mono-qa certificate"],
  ["skills/qa/SKILL.md", "given-version"],
  ["templates/qa-output.md", "expectedItems"],
  ["templates/qa-output.md", "taskCriteria"],
  ["templates/qa-output.md", "Среда:"],
  ["templates/stage-agent.md", "Среда:"],
  ["skills/orchestrate/templates/orchestrator-brief.md", "Среда за неделю:"],
  ["references/worker-contract.md", "environment_problems"],
  ["references/lifecycle.md", "mono-tech: approved"],
  ["references/lifecycle.md", "mono-tech-page"],
  ["skills/check/references/before-work.md", "next="],
  ["references/lifecycle.md", "Этап"],
  ["templates/stage-task.md", "Этап"],
  ["skills/idea/SKILL.md", "mono:idea"],
  ["skills/idea/SKILL.md", "linear-scout"],
  ["skills/idea/SKILL.md", "code-scout"],
  ["skills/idea/SKILL.md", "references/record.md"],
  ["skills/idea/references/record.md", "mono-idea: approved project=<uuid> sha256=<64 hex>"],
  ["references/brief.md", "mono-brief"],
  ["skills/discovery/references/prd.md", "mono-prd: approved"],
  ["skills/discovery/references/prd.md", "by=owner"],
  ["references/owner-dialog.md", "by=orchestrator"],
  ["references/repair-machine.md", "prd-before-package-approval"],
  ["skills/idea/references/record.md", "node <корень>/scripts/idea-gate.mjs verify --project <id> --dump <папка>/linear"],
  ["skills/handoff/references/record.md", "approval_status=approved"],
  ["skills/handoff/references/record.md", "mono-package: recorded"],
  ["skills/handoff/references/record.md", "mono-package: start"],
  ["skills/handoff/references/record.md", "by=orchestrator"],
  // MONO-485: forward-consent record markers; the stand fixtures guard their behavior.
  ["references/owner-dialog.md", "mono-forward: granted"],
  ["references/owner-dialog.md", "mono-forward: revoked"],
  ["references/owner-dialog.md", "Согласие наперёд:"],
  ["skills/handoff/references/record.md", "Согласие наперёд:"],
  ["skills/check/references/delivery.md", "Согласие наперёд:"],
  ["references/contracts/project.md", "mono-forward: granted scope=start"],
  // MONO-259: entity-format consumers share a path; prose remains unpinned.
  ...["skills/handoff/references/record.md", "templates/issue.md", "references/lifecycle.md",
    "references/review-rubric.md", "references/artifact-quality.md", "references/artifact-rules.md",
    "skills/check/references/delivery.md", "skills/issue/references/run.md", "HANDBOOK.md"]
    .map(file => [file, "references/linear-links.md"]),
  ["skills/check/references/before-work.md", "mono-package: recorded"],
  ["skills/handoff/SKILL.md", "цель"],
  ["skills/handoff/SKILL.md", "shared-base"],
  ["skills/handoff/SKILL.md", "probe"],
  ["skills/handoff/SKILL.md", "scripts/change-size.mjs"],
  // MONO-976: goal-based slicing reason and size fields in package record, issue template and handoff check.
  ["skills/handoff/references/record.md", "размер:"],
  ["skills/handoff/references/record.md", "неделимая:"],
  ["skills/handoff/references/record.md", "Размер:"],
  ["templates/issue.md", "Размер:"],
  ["skills/check/references/before-work.md", "цель"],
  // MONO-522: polish task reason, label, gate command and closure mode; behavior lives in polish-gate/qa-gate fixtures.
  ["skills/handoff/SKILL.md", "доводка"],
  ["skills/handoff/references/record.md", "Доводка"],
  ["skills/check/references/before-work.md", "scripts/polish-gate.mjs"],
  ["skills/orchestrate/references/delivery.md", "main-final"],
  ["skills/orchestrate/references/delivery.md", "close-polish"],
  ["skills/orchestrate/references/delivery.md", "мобильный выпуск решает владелец"],
  ["skills/implement/references/start.md", "node <pack-root>/scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>"],
  // MONO-95: render placeholders replace angle-substitution prose.
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{approval}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{attempt}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{base}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{branch}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{round_request}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{wait_round}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{constraints}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{context_seam}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{decisions}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{delivery_skill}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{evidence_root}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{fallback}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{fingerprint}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{gate_ack}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{gate_request}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{gates}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{handshake}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{identity_command}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{issue_body}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{issue_only_config}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{issue}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{label}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{mailbox}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{marker}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{model_routes}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{moves}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{outcome}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{owner_approval}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{pack_version}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{pins_digest}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{pins_file}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{prd}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{preflight_pins}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{product}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{profile}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{project_brief}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{runtime_scripts}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{pack_root}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{snapshot_note}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{source_commit}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{spawn_request}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{spec}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{surface_revision}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{title}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{transport}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{verification_items}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{wait_or_resume}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{worktree}}"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","{{writable_roots}}"],

  ["skills/ship/SKILL.md","templates/ship-status-ux.md"],
  ["templates/ship-output.md","Статус ревью:"],
  ["templates/ship-status-ux.md","Review timeline:"],
  ["skills/orchestrate/references/dispatch.md","orchestration.workerAudience"],
  ["skills/issue/SKILL.md","Тематический проект:"],
  ["templates/issue.md","Тематический проект:"],
  ["templates/project-update.md","Тематический проект:"],
  ["templates/review-output.md","Ревью Linear:"],
  ["templates/review-output.md","Блокирующие замечания:"],
  ["templates/review-output.md","Предложенные исправления:"],
  ["templates/review-output.md","Нужно твоё решение:"],
  ["templates/review-output.md","К сведению:"],
  ["templates/ship-output.md","Preflight:"],
  ["templates/ship-output.md","Bug/perf proof:"],
  ["templates/check-output.md","Смысл:"],
  ["templates/check-output.md","Чего не хватает:"],
  ["templates/check-output.md","Расхождения:"],
  ["templates/check-output.md","Следующий unblock:"],
  ["templates/check-output.md","Нарушение контракта:"],
  ["templates/check-output.md","Как починить:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md",".orchestrator/"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Что решаем:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Почему сейчас:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Что уже доказано:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Рекомендация:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Решил сам:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Нужно от тебя:"],
  ["references/worker-contract.md","\"issue\""],
  ["references/worker-contract.md","\"stage\""],
  ["references/worker-contract.md","\"status\""],
  ["references/worker-contract.md","\"verification_items\""],
  ["references/worker-contract.md","\"question\""],
  ["references/worker-contract.md","\"recommendation\""],
  ["references/worker-contract.md","\"linear_mutations_pending\""],
  ["references/worker-contract.md","\"notes\""],
  ["references/worker-contract.md","needs-decision"],
  ["references/worker-contract.md","needs-human"],
  ["references/worker-contract.md","drift-candidate"],
  ["skills/orchestrate/templates/orchestrator-report.md","workers.json"],
  ["skills/handoff/SKILL.md","references/repair-machine.md"],
  ["skills/handoff/SKILL.md","mono:review artifact"],
  ["skills/review/SKILL.md","references/repair-machine.md"],
  ["skills/review/SKILL.md","- `artifact`"],
  ["skills/check/SKILL.md","references/repair-machine.md"],
  ["skills/check/SKILL.md","repair"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","packVersion"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","sourceCommit"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","surfaceRevision"],
  ["skills/orchestrate/templates/orchestrator-report.md","packVersion"],
  ["skills/orchestrate/templates/orchestrator-report.md","sourceCommit"],
  ["skills/orchestrate/templates/orchestrator-report.md","surfaceRevision"],
  ["skills/orchestrate/templates/orchestrator-report.md","control.json"],
  ["scripts/verify.mjs","verify-pack-state.mjs"],
  ["references/install.md","packVersion"],
  ["references/install.md","sourceCommit"],
  ["references/install.md","surfaceRevision"],
  ["references/install.md","verify-pack-state.mjs"],
  ["references/install.md","packVersion"],
  ["references/install.md","sourceCommit"],
  ["references/install.md","surfaceRevision"],
  ["references/install.md","verify-pack-state.mjs"],
  ["skills/implement/SKILL.md","blocked"],
  ["skills/preflight/SKILL.md","blocked"],
  ["skills/ship/SKILL.md","blocked"],
  ["skills/orchestrate/references/orchestration.md","control.json"],
  ["skills/orchestrate/references/dispatch.md","verify-pack-state.mjs identity"],
  ["skills/orchestrate/SKILL.md","control.json"],
  ["skills/orchestrate/SKILL.md","active"],
  ["skills/orchestrate/SKILL.md","idle"],
  ["skills/orchestrate/SKILL.md","surfaceRevision"],
  ["references/issue-only-lane.md","mono-issue-only marker"],
  ["references/issue-only-lane.md","Marker version: 1"],
  ["references/issue-only-lane.md","Scope fingerprint"],
  ["references/issue-only-lane.md","Acceptance IDs"],
  ["references/issue-only-lane.md","Risk class"],
  ["references/issue-only-lane.md","Approval"],
  ["references/issue-only-lane.md","route_revision"],
  ["references/issue-only-lane.md","assurance_vector"],
  ["references/issue-only-lane.md","required_artifacts"],
  ["references/issue-only-lane.md","package_kind"],
  ["references/issue-only-lane.md","lifecycle_state_entity"],
  ["references/issue-only-lane.md","behavioral_oracle"],
  ["references/issue-only-lane.md","issue-verification"],
  ["references/issue-only-lane.md","risk_class"],
  ["references/issue-only-lane.md","approval_status"],
  ["references/issue-only-lane.md","scripts/resolve-issue-context.mjs"],
  ["references/issue-only-lane.md","--verify-owner"],
  ["references/issue-only-lane.md","ownerPrincipal"],
  ["references/issue-only-lane.md","scripts/resolve-issue-context.mjs"],
  ["skills/implement/SKILL.md","lifecycle_state_entity=issue"],
  ["references/worker-contract.md","approval_status=approved-fresh"],
  ["references/issue-only-lane.md","Approval: superseded"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","PRD:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Tech Spec:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Issue-only marker:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Verified label:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Scope fingerprint:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Issue-only config:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Owner approval:"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Context seam:"],
  ["skills/issue/SKILL.md","scripts/resolve-issue-context.mjs"],
  ["skills/issue/SKILL.md","--emit-fingerprint"],
  ["skills/issue/references/decisions.md","--issue <issue-body> --emit-fingerprint"],
  ["skills/issue/references/decisions.md","--issue <live-issue-body> --emit-fingerprint"],
  ["skills/issue/references/decisions.md","Находка:"],
  ["references/issue-only-lane.md","receipt.review.successors"],
  ["skills/check/references/delivery.md","--source-comments"],
  ["skills/orchestrate/references/dispatch.md","--source-comments"],
  ["skills/issue/SKILL.md","--approval-verified"],
  ["skills/issue/SKILL.md","scripts/resolve-issue-context.mjs"],
  ["skills/issue/SKILL.md","issueOnlyLane.ownerPrincipal"],
  ["skills/issue/SKILL.md","route_revision"],
  ["skills/idea/SKILL.md","mono:issue"],
  ["skills/issue/SKILL.md","references/contracts/issue.md"],
  ["templates/review-output.md","issue-only"],
  ["HANDBOOK.md","mono:implement"],
  ["HANDBOOK.md","mono:preflight"],
  ["HANDBOOK.md","mono:deploy"],
  ["HANDBOOK.md","node scripts/project-config.mjs"],
  ["HANDBOOK.md","~/.claude/skills"],
  ["references/artifact-intake.md","read"],
  ["references/artifact-intake.md","unavailable"],
  ["references/artifact-intake.md","stale_or_ignored"],
  ["references/artifact-intake.md","conflicts"],
  ["references/artifact-intake.md","decisions_carried_forward"],
  ["references/artifact-intake.md","confidence_boundary"],
  ["references/readiness-gates.md","tiny"],
  ["references/readiness-gates.md","standard"],
  ["references/readiness-gates.md","deep"],
  ["references/readiness-gates.md","risky"],
  ["references/review-rubric.md","Allowed review verdicts:"],
  ["references/review-rubric.md","ready"],
  ["references/review-rubric.md","advisory-ready"],
  ["references/review-rubric.md","needs-fixes"],
  ["references/review-rubric.md","blocked"],
  ["references/install.md",".agents/mono-workflow.config.json"],
  ["skills/orchestrate/references/dispatch.md","claude-code-desktop"],
  ["skills/orchestrate/references/delivery.md","scope-drift-needs-handoff"],
  ["skills/orchestrate/references/dispatch.md","codex-cli"],
  ["skills/orchestrate/references/dispatch.md","--add-dir"],
  ["skills/orchestrate/references/orchestration.md","workers.json"],
  ["skills/orchestrate/references/dispatch.md","git worktree add"],
  ["references/install.md","\"orchestration\""],
  ["scripts/verify.mjs","watch-workers.mjs"],
  ["skills/orchestrate/references/dispatch.md","thread.started"],
  ["skills/orchestrate/references/delivery.md","watch-workers.mjs"],
  ["skills/orchestrate/references/delivery.md","EVENT:"],
  ["skills/orchestrate/SKILL.md","watch-workers.mjs"],
  ["skills/orchestrate/SKILL.md","scripts/watch-workers.mjs"],
  ["skills/orchestrate/references/delivery.md","node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono-agent-workflow/orchestrator/<product>"],
  ["skills/orchestrate/references/orchestration.md","recorded-late"],
  ["skills/orchestrate/references/orchestration.md","CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"],
  ["skills/orchestrate/references/orchestration.md","compaction-safe"],
  ["skills/orchestrate/references/dispatch.md","fallback"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Что пошло не так:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Контекст: ~N%"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","MONO_ORCHESTRATOR_ROOT"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","MONO_COMPACTION_FRESHNESS_SECONDS:-300"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","MONO_COMPACTION_MAX_DEFERRALS:-3"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","get_mtime()"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","stat -f %m"],
  ["skills/orchestrate/templates/orchestrator-compaction-hook.sh","stat -c %Y"],
  ["skills/orchestrate/templates/compact-instructions.md","workers.json"],
  ["skills/orchestrate/SKILL.md","CLAUDE_AUTOCOMPACT_PCT_OVERRIDE"],
  ["skills/orchestrate/SKILL.md","\"75\""],
  ["skills/orchestrate/SKILL.md","\"PreCompact\""],
  ["skills/orchestrate/SKILL.md","\"matcher\": \"auto\""],
  ["skills/orchestrate/SKILL.md","templates/orchestrator-compaction-hook.sh"],
  ["skills/orchestrate/SKILL.md",".claude/settings.json"],
  ["HANDBOOK.md","\"qa\""],
  ["HANDBOOK.md","cookie-import"],
  ["HANDBOOK.md","test-account"],
  ["HANDBOOK.md","owner-session"],
  ["references/worker-contract.md","pass | deferred | not-run"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","skills/orchestrate/references/dispatch.md"],
  ["skills/implement/SKILL.md","references/worker-contract.md"],
  ["references/worker-contract.md","node '<pack-root>/scripts/verify-pack-state.mjs' identity"],
  ["references/worker-contract.md","--pack-root '<pack-root>'"],
  ["references/worker-contract.md","--pack-version '<dispatch packVersion>'"],
  ["references/worker-contract.md","--source-commit"],
  ["references/worker-contract.md","--surface-revision '<dispatch surfaceRevision>'"],
  ["references/ship-feedback-loop.md","gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state==\"PENDING\")'"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Изменилось после твоего одобрения:"],
  ["skills/orchestrate/references/orchestration.md","Изменилось после твоего одобрения:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Решений от тебя:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Можешь потрогать:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","В работе сейчас:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Дальше по очереди:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Чем рискуем:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Обещал, не сделал:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Следующий контакт:"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Техника (можно не читать):"],
  ["skills/orchestrate/templates/compact-instructions.md","product_name"],
  ["references/install.md","git show"],
  ["skills/handoff/references/record.md","references/artifact-intake.md"],
  ["skills/implement/SKILL.md","implemented-needs-preflight"],
  ["skills/implement/SKILL.md","scope-drift-needs-handoff"],
  ["skills/preflight/SKILL.md","mono:ship"],
  ["skills/ship/SKILL.md","ship-pr.mjs report"],
  ["skills/ship/SKILL.md","Next: mono:deploy"],
  ["skills/deploy/SKILL.md","deployApproval"],
  ["templates/ship-output.md","ship-pr.mjs report"],
  ["templates/ship-output.md","Next:"],
  ["skills/check/SKILL.md","project-config"],
  ["skills/orchestrate/SKILL.md","scope-drift-needs-handoff"],
  ["skills/orchestrate/SKILL.md","references/orchestration.md"],
  ["skills/orchestrate/SKILL.md","templates/orchestrator-dispatch.md"],
  ["skills/orchestrate/SKILL.md","templates/orchestrator-brief.md"],
  ["skills/orchestrate/SKILL.md","templates/orchestrator-report.md"],
  ["skills/orchestrate/SKILL.md","Итоги сессии:"],
  ["skills/orchestrate/SKILL.md","codex-cli"],
  ["skills/orchestrate/SKILL.md","workers.json"],
  ["skills/orchestrate/SKILL.md","orchestration.transport"],
  ["templates/review-output.md","Ревью Linear: <ready|advisory-ready|needs-fixes|blocked>"],
  ["templates/ship-output.md","Preflight: <ready/not run/requested review>"],
  ["templates/ship-output.md","Bug/perf proof: <not applicable or original symptom/baseline + fix proof + regression proof/gap>"],
  ["skills/handoff/SKILL.md","`mono:review artifact`"],
  ["skills/check/SKILL.md","`repair`"],
  ["skills/implement/SKILL.md","`lifecycle_state_entity=issue`"],
  ["references/worker-contract.md","`approval_status=approved-fresh`"],
  ["skills/idea/SKILL.md","`mono:issue`"],
  ["references/artifact-intake.md","`read`"],
  ["references/artifact-intake.md","`unavailable`"],
  ["references/artifact-intake.md","`stale_or_ignored`"],
  ["references/artifact-intake.md","`conflicts`"],
  ["references/artifact-intake.md","`decisions_carried_forward`"],
  ["references/artifact-intake.md","`confidence_boundary`"],
  ["references/readiness-gates.md","`tiny`:"],
  ["references/readiness-gates.md","`standard`:"],
  ["references/readiness-gates.md","`deep`:"],
  ["references/readiness-gates.md","`risky`:"],
  ["references/review-rubric.md","`ready`"],
  ["references/review-rubric.md","`advisory-ready`"],
  ["references/review-rubric.md","`needs-fixes`"],
  ["references/review-rubric.md","`blocked`"],
  ["skills/orchestrate/references/delivery.md","EVENT:<deadline|wait-done|wake|late-remark|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|gate-ack|halt|idle|login-expiring|login-expired>"],
  ["skills/orchestrate/references/orchestration.md","`recorded-late`"],
  ["skills/design/references/approval.md", "mono-design: approved"],
  ["skills/design/references/drawing.md", "«Утверждено»"],
  ["skills/design/references/drawing.md", "«Архив»"],
  ["skills/design/references/drawing.md", "`Components`"],
  ["skills/design/references/drawing.md", "`Archive`"],
  ["skills/design/references/approval.md", "`unavailable_states`"],
  ["references/lifecycle.md", "design="],
  // MONO-481: the host, not Deploy or the worker, compares screens with the mockups when the recipe turns it on.
  ["references/ui-implementation.md", "screenCheck"],
  ["references/worker-contract.md", "screenCheck"],
  ["skills/implement/SKILL.md", "screenCheck"],
  ["skills/qa/SKILL.md", "screenCheck"],
  ["references/qa-recipes.md", "screenCheck"],
];
const REQUIRED_HEADINGS = [
  ["references/qa-skills.md", "Драйверы"],
  ["references/qa-skills.md", "Рубрика разговора"],
  ["skills/orchestrate/references/delivery.md", "Независимый QA до слияния"],
  ["skills/orchestrate/references/delivery.md", "Хостовые входы QA"],
  ["skills/orchestrate/references/delivery.md", "Итоговый проход проекта и доводка"],
  ["skills/orchestrate/references/delivery.md", "Сверка экранов до ревью"],
  ["skills/qa/SKILL.md", "Вход"],
  ["skills/qa/SKILL.md", "Ожидания до первого действия"],
  ["skills/qa/SKILL.md", "Копия и данные"],
  ["skills/qa/SKILL.md", "Проход и исходы"],
  ["skills/qa/SKILL.md", "Отчёт и сертификат"],
  ["templates/qa-output.md", "Ожидания и результаты"],
  ["templates/qa-output.md", "Баги"],
  ["templates/qa-output.md", "Итог владельцу"],
  ["templates/qa-output.md", "Машинная форма"],
  ["skills/implement/SKILL.md", "mono:implement"],
  ["skills/implement/SKILL.md", "Как ты думаешь"],
  ["skills/implement/SKILL.md", "Как ты говоришь"],
  ["skills/implement/SKILL.md", "Работа"],
  ["skills/implement/SKILL.md", "Остановка"],
  ["skills/implement/references/start.md", "Вход и старт"],
  ["references/execution-quality.md", "Implementation Proof"],
  ["references/worker-contract.md", "Implementation exit evidence"],
  ["skills/design/SKILL.md", "mono:design"],
  ["skills/design/references/run.md", "Задача этапа"],
  ["skills/design/references/memory.md", "Первый запуск"],
  ["skills/design/references/drawing.md", "Первый запуск части"],
  ["skills/design/references/drawing.md", "Страница задачи и раскладка"],
  ["skills/design/references/drawing.md", "Компоненты"],
  ["skills/design/references/drawing.md", "Проверка по картинке"],
  ["skills/design/references/approval.md", "Перенос в рабочий файл"],
  ["skills/design/references/approval.md", "Файл состава экрана"],
  ["skills/design/references/approval.md", "Отмена после переноса"],
  ["skills/design/references/approval.md", "Повторный вход"],
  ["skills/design/references/approval.md", "Вход для исправления записи"],
  ["skills/initiative/SKILL.md", "mono:initiative"],
  ["skills/initiative/SKILL.md", "1. Что это: задача, проект или инициатива"],
  ["skills/initiative/SKILL.md", "2. Разогнать"],
  ["skills/initiative/SKILL.md", "3. Оформить и утвердить"],
  ["skills/initiative/SKILL.md", "4. Нарезать на проекты"],
  ["skills/initiative/SKILL.md", "5. Повторный вход"],
  ["skills/initiative/references/linear.md", "Утверждение"],
  ["skills/initiative/references/linear.md", "Карта в «Решении»"],
  ["skills/initiative/references/linear.md", "Создание проектов"],
  ["skills/initiative/references/linear.md", "Состояния проектов при повторном входе"],
  ["skills/tech-evaluation/SKILL.md", "mono:tech-evaluation"],
  ["skills/tech-evaluation/references/spec.md", "Вход для исправления записи"],
  ["skills/tech-evaluation/references/run.md", "Вход"],
  ["skills/tech-evaluation/references/run.md", "Повторный вход"],
  ["skills/tech-evaluation/references/examples.md", "Страница"],
  ["skills/tech-evaluation/references/page.md", "Утверждение"],
  ["skills/tech-evaluation/references/spec.md", "Порядок записи"],
  ["skills/tech-evaluation/references/helpers.md", "Задание помощнику"],
  ["references/owner-dialog.md", "Владелец из задания запуска"],
  ["templates/tech-spec.md", "Решения"],
  ["templates/tech-spec.md", "Прикидка для Handoff"],
  ["references/lifecycle.md", "Задачи этапов"],
  ["templates/stage-task.md", "Роль"],
  ["templates/stage-task.md", "Вводные со ссылками"],
  ["templates/stage-task.md", "Что сделать"],
  ["templates/stage-task.md", "Результат и где лежит"],
  ["templates/stage-task.md", "Когда готово"],
  ["templates/stage-task.md", "Чего не делать"],
  ["skills/research/SKILL.md", "mono:research"],
  ["references/worker-contract.md", "AFK Contract"],
  ["references/worker-contract.md", "Direct Start"],
  ["references/worker-contract.md", "Delivery Reports and Capsule"],
  ["skills/preflight/SKILL.md", "Workflow"],
  ["skills/deliver/SKILL.md", "Sequence and Recovery"],
  ["references/repair-machine.md","Class 2 effect fixture: snapshot-sync"],
  ["references/repair-machine.md","Class 2 effect fixture: stale-preflight-cert"],
  ["references/repair-machine.md","Class 2 effect fixture: stale-worker-stop"],
  ["skills/orchestrate/references/dispatch.md","Приоритет правил и адаптер аудитории"],
  ["skills/orchestrate/references/stages.md","Ревью пакета до записи"],
  ["templates/prd.md","Акторы"],
  ["templates/prd.md","Текущий процесс"],
  ["templates/prd.md","Требования"],
  ["templates/prd.md","Примеры приемки"],
  ["templates/prd.md","Что должна доказать проверка"],
  ["templates/prd.md","Критерии успеха"],
  ["templates/prd.md","Допущения"],
  ["templates/prd.md","Открытые вопросы"],
  ["templates/prd.md","Связи"],
  ["templates/issue.md","Прочитать сначала"],
  ["templates/issue.md","Готовность агента"],
  ["templates/issue.md","Зависимости"],
  ["templates/issue.md","Ключевые контракты"],
  ["templates/issue.md","Текущее поведение"],
  ["templates/issue.md","Желаемое поведение"],
  ["templates/issue.md","Шаги воспроизведения"],
  ["templates/issue.md","Ревью-гейт"],
  ["templates/issue.md","Снимок контекста"],
  ["templates/issue.md","Как проверить"],
  ["templates/issue.md","Критерии приемки"],
  ["templates/issue.md","Что не входит"],
  ["templates/project.md","Что"],
  ["templates/project.md","Зачем"],
  ["templates/project.md","Образ результата"],
  ["templates/project.md","Что входит"],
  ["templates/project.md","Что не входит"],
  ["templates/project-update.md","Shape"],
  ["templates/project-update.md","Invariants"],
  ["templates/project-update.md","Live mode"],
  ["templates/project-update.md","Theme project"],
  ["templates/project-update.md","State update"],
  ["templates/project-update.md","Examples"],
  ["templates/project-update.md","Acceptance set"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Задание"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Договор цели"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Среда запуска"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Снимок контекста"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Договор AFK"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Почтовый ящик"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Права и восстановление"],
  ["skills/orchestrate/templates/orchestrator-report.md","Запись журнала (ledger.md)"],
  ["skills/orchestrate/templates/orchestrator-report.md","Реестр исполнителей (workers.json)"],
  ["references/lifecycle.md","Artifact Repair"],
  ["references/issue-only-lane.md","Pre-code exit"],
  ["references/issue-only-lane.md","Post-`ready` exit"],
  ["references/contracts/issue.md","IS-005 — Issue-only branch"],
  ["references/contracts/issue.md","IS-008 — Project-first sources"],
  ["references/contracts/issue.md","IS-019 — Project-first chips"],
  ["examples/consumer-dogfood.md","Risk-Based Review Gate Examples"],
  ["examples/consumer-dogfood.md","Correct Risky Handoff Review"],
  ["examples/consumer-dogfood.md","Correct Implement To Preflight To Ship"],
  ["examples/consumer-dogfood.md","Anti-Example: Ship Owns Deploy"],
  ["examples/consumer-dogfood.md","Anti-Example: Vendored Project Install"],
  ["examples/consumer-dogfood.md","Correct Tiny Advisory Review"],
  ["examples/consumer-dogfood.md","Anti-Example: Required Review Skipped"],
  ["examples/consumer-dogfood.md","Anti-Example: Review Mutates Linear"],
  ["examples/consumer-dogfood.md","Anti-Example: Preflight Owns Ship"],
  ["references/readiness-gates.md","Tiny Output Profile"],
  ["references/artifact-quality.md","PRD"],
  ["references/artifact-quality.md","Tech Spec"],
  ["references/artifact-quality.md","Issue"],
  ["references/artifact-quality.md","Review Findings"],
  ["references/artifact-quality.md","Preflight Certificate"],
  ["references/human-friendly-output.md","Machine Blocks In Linear Comments"],
  ["references/human-friendly-output.md","Linear Exit Comments"],
  ["references/execution-quality.md","PRD Coverage"],
  ["references/execution-quality.md","Durable Issue Writing"],
  ["references/execution-quality.md","Agent Readiness"],
  ["references/execution-quality.md","Bug And Performance Proof"],
  ["references/execution-quality.md","Architecture Lens"],
  ["skills/orchestrate/references/orchestration.md","Роли и владение этапами"],
  ["skills/orchestrate/references/orchestration.md","Полномочия и решения"],
  ["skills/orchestrate/references/dispatch.md","Транспорты и модели исполнителей"],
  ["skills/orchestrate/references/orchestration.md","Почтовый ящик и журнал"],
  ["skills/orchestrate/references/delivery.md","Ожидания со сроком и события сторожа"],
  ["skills/orchestrate/references/orchestration.md","Брифы решений"],
  ["skills/orchestrate/references/orchestration.md","Возобновление сессии"],
  ["references/questioning.md","Autonomy Defaults"],
  ["references/questioning.md","Orchestrated Mode"],
  ["references/lifecycle.md","Orchestration"],
  ["skills/orchestrate/references/stages.md","Короткий пакет и отдельные этапы"],
  ["skills/orchestrate/references/stages.md","Встречная проверка и второе мнение"],
  ["skills/orchestrate/references/orchestration.md","Сверка записей Linear"],
  ["skills/orchestrate/references/orchestration.md","Бюджет контекста"],
  ["skills/orchestrate/templates/compact-instructions.md","НЕМЕДЛЕННОЕ СЛЕДУЮЩЕЕ ДЕЙСТВИЕ"],
  ["skills/orchestrate/templates/compact-instructions.md","ЖИВЫЕ ВОРКЕРЫ"],
  ["skills/orchestrate/templates/compact-instructions.md","РЕШЕНИЯ ВЛАДЕЛЬЦА"],
  ["skills/orchestrate/templates/compact-instructions.md","РЕШИЛ САМ"],
  ["skills/orchestrate/templates/compact-instructions.md","ТУПИКИ"],
  ["skills/orchestrate/templates/compact-instructions.md","Особенности восстановления"],
  ["skills/orchestrate/templates/compact-instructions.md","ОЧЕРЕДЬ ЗАДАЧ"],
  ["skills/orchestrate/templates/compact-instructions.md","ПРЕДПОЧТЕНИЯ ВЛАДЕЛЬЦА"],
  ["references/contracts/tech-spec.md","TS-015 — Observed backend contracts"],
  ["references/contracts/tech-spec.md","TS-016 — Unreachable backend fallback"],
  ["skills/orchestrate/references/dispatch.md","Песочница и проверка пака"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Фаза старта"],
  ["skills/orchestrate/references/orchestration.md","Учёт цены"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Цена волны"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Целостность брифа"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Статус"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Итог волны"],
  ["references/human-friendly-output.md","Product Language For The Owner"],
  ["skills/check/SKILL.md","Mono Check"],
  ["skills/deploy/SKILL.md","Mono Deploy"],
  ["skills/handoff/SKILL.md","mono:handoff"],
  ["skills/issue/SKILL.md","mono:issue"],
  ["skills/orchestrate/SKILL.md","mono:orchestrate"],
  ["skills/preflight/SKILL.md","Mono Preflight"],
  ["skills/review/SKILL.md","Mono Review"],
  ["skills/ship/SKILL.md","Mono Ship"],
  ["templates/ship-status-ux.md","Ship status UX (interactive mode)"],
  ["references/readiness-gates.md","Review Gate Policy"],
  ["skills/orchestrate/references/stages.md","Недоступный маршрут"],
  ["templates/prd.md","PRD Template"],
  ["templates/tech-spec.md","Tech Spec Template"],
  ["templates/issue.md","Issue Template"],
  ["templates/project.md","Project Template"],
  ["templates/review-output.md","Review Output Template"],
  ["references/review-rubric.md","Checks"],
  ["AGENTS.md","Source Of Truth"],

  ["skills/orchestrate/references/dispatch.md","Транспорты Claude"],
  ["references/issue-only-lane.md","Marker ≠ Route-Record"],
  ["references/issue-only-lane.md","The Context Contract (the seam)"],
  ["references/issue-only-lane.md","The Resolver"],
  ["references/issue-only-lane.md","Trust boundary"],
  ["references/issue-only-lane.md","Deterministic Project-first fallback"],
  ["skills/issue/references/decisions.md","Ответы по порядку"],
  ["references/artifact-rules.md","Linear Artifact Rules"],
  ["skills/issue/references/run.md","Девять условий"],
  ["skills/issue/SKILL.md","Право на путь"],
  ["skills/issue/references/decisions.md","Запись и доверие"],
  ["skills/issue/references/decisions.md","Повторный вход"],
  ["skills/issue/SKILL.md","Подготовка и показ"],
  ["references/contracts/issue.md","IS-001 — Issue routing"],
  ["references/contracts/issue.md","IS-003 — Internal helper boundary"],
  ["references/contracts/issue.md","IS-004 — Targeted-use eligibility"],
  ["HANDBOOK.md","Principles"],
  ["examples/consumer-dogfood.md","Consumer Dogfood Example"],
  ["references/artifact-intake.md","Source Precedence"],
  ["references/artifact-intake.md","Configured Artifact Roots"],
  ["references/readiness-gates.md","Risk Classification"],

  ["skills/orchestrate/references/dispatch.md","Выбор модели исполнителя"],
  ["references/install.md","Project Config Contract"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Эталоны первого продукта"],
  ["HANDBOOK.md","Skills"],

  ["skills/orchestrate/references/dispatch.md","Прямой старт и старый handshake"],
  ["skills/orchestrate/SKILL.md","Локальная отсрочка сжатия"],
  ["references/lifecycle.md","Deploy"],
  ["references/install.md","Project Policy"],
  ["references/worker-contract.md","Worker Report"],
  ["skills/orchestrate/templates/orchestrator-dispatch.md","Шаблон задания исполнителю"],
  ["references/ship-feedback-loop.md","Review Bot Configuration Check"],
  ["references/ship-feedback-loop.md","Published Replies"],
  ["references/ship-feedback-loop.md","Green Exit"],
  ["references/install.md","Install-Source Verification (Deploy)"],
  ["references/review-rubric.md","Mono Review Rubric"],
  ["references/lifecycle.md","Linear Lifecycle"],
  ["AGENTS.md","AGENTS.md"],
  ["references/issue-only-lane.md","Issue-Only Lane Foundation"],
  ["skills/orchestrate/references/orchestration.md","Политика оркестрации"],
  ["references/contracts/issue.md","Issue artifact contract"],
  ["references/questioning.md","Questioning Policy"],
  ["skills/orchestrate/templates/orchestrator-brief.md","Шаблоны оркестратора: бриф и статус"],
  ["HANDBOOK.md","Mono Agent Workflow"],
  ["references/install.md","Plugin Installation and Compatibility"],
  ["skills/orchestrate/templates/compact-instructions.md","Инструкции сжатия контекста оркестратора"],
  ["skills/orchestrate/templates/orchestrator-report.md","Шаблоны отчётов, реестра и журнала"],
  ["references/readiness-gates.md","Readiness Gates"],
  ["references/human-friendly-output.md","Human-Friendly Workflow Output"],
  ["templates/project-update.md","Project Update Template"],
  ["skills/orchestrate/templates/orchestrator-report.md","Происхождение модели"],
  ["references/lifecycle.md","Delivery"],
  ["references/lifecycle.md","Ship"],
  ["HANDBOOK.md","Workflow"],
  ["references/lifecycle.md","Preflight"],
  ["AGENTS.md","Fixture Coupling"],
  ["HANDBOOK.md","Documentation Map"],
  ["references/second-voice.md","Second Voice launch"],
  ["templates/ship-status-ux.md","Статус ревью при наличии PR"],
  ["templates/ship-status-ux.md","Review timeline"],
  ["templates/ship-status-ux.md","Verdict copy"],
];
const ISSUE_RECOVERY_CASES = [
  "yes-label",
  "yes-label-no-answer",
  "yes-comment",
  "yes-readback",
  "yes-marker",
  "yes-check",
  "later-initial",
  "later-launch-label",
  "later-launch-comment",
  "later-launch-marker",
  "yes-later-label-removed",
  "yes-later-superseded",
  "yes-later-comment",
  "interrupted-yes-later-first",
  "interrupted-yes-later-done",
  "yes-stop-label-removed",
  "yes-stop-superseded",
  "yes-stop-comment",
  "interrupted-yes-stop-first",
  "interrupted-yes-stop-label-removed",
  "interrupted-yes-stop-marker",
  "later-stop-first",
  "later-stop-label-absent",
  "later-stop-marker",
  "launch-after-revocation",
  "superseded-no-answer",
  "edit-label-removed",
  "edit-old-superseded",
  "interrupted-yes-edit-first",
  "edit-body-stale",
  "edit-body-broken-criteria",
  "edit-body-broken-risk",
  "edit-outside-lane",
  "edit-new-superseded",
  "edit-reviewed",
  "edit-shown",
  "edit-new-consent",
  "superseded-new-yes-label",
  "superseded-new-yes-comment",
  "superseded-new-yes-readback",
  "superseded-new-yes-marker",
  "edit-new-permit",
  "write-failed-after-retry",
  "revoke-write-failed",
  "yes-later-label-removed-no-answer",
  "yes-stop-label-removed-no-answer",
  "edit-label-removed-no-answer",
  "recovery-permit-superseded",
  "recovery-new-yes-label",
  "recovery-new-yes-label-no-answer",
  "recovery-new-yes-comment-failed",
  "recovery-new-yes-comment"
];

const MACHINE_TOKENS = new Set([
  "Находка:", "receipt.review.successors", "--source-comments",
  "environment_problems", "Среда:", "Среда за неделю:",
  "orchestration.tools", "orchestration.codex.mcpServers", "addTool", "missingMcpServers",
  "references/linear-links.md",
  "requireQaPassed",
  "scripts/deploy.mjs",
  "skills/deploy/references/output.md",
  "references/project-update.md",
  "references/output.md",
  // MONO-422: installer command/flags; installation behavior lives in its CLI fixtures.
  "scripts/pack-install.mjs", "scripts/pack-install.test.mjs", "--tag", "--profile", "--remove-place", "--watcher-config", "--breaking", "--wave",
  // MONO-881/883/884/888/1085: pack release verification, CI verification pin, unified head judge, and single-read ready checks.
  "releaseVerification", "\"releaseVerification\": false", "\"ciVerification\": null", "orchestration.delivery.ciVerification", "scripts/pack-release.mjs", "scripts/pack-release.test.mjs", "scripts/ci-verification-pin.test.mjs", "scripts/verification-judge.test.mjs", "scripts/ci-verification-collector.test.mjs", "scripts/wait-round-quiet.test.mjs", "judgeHeadVerification", "ci wait start", "ci wait end", "checkReadyChecks", "ship-pr.mjs report", "Preflight: <ready/not run/requested review>", "background_terminal_max_timeout=1800000", "collector-heartbeat.json", "waitRoundTimeoutSec", "<!-- ci-verification:start -->", "<!-- ci-verification:end -->", "{{ci_verification_check}}", "mono/release-verification", "landing/release-verification/<tree>.json",
  ...Object.values(ISSUE_STEP_INPUTS).flat(),
  ...Object.values(ISSUE_STEP_COMMANDS).flat(),
  ...Object.entries(ISSUE_DECISION_STEPS).flatMap(([lane, names]) => names.map(name => `issue-${lane}:${name}`)),
  "mono:check issue", "PASS", // Readiness invocation and closed verdict, not prose.
  ...ISSUE_RECOVERY_CASES, "дописать", "ждать", "старта нет",
  "references/qa-skills.md",
  // QA routing, certificate fields and modes; behavior is tested in QA fixtures.
  "qa", "mono:qa", "mono-qa certificate", "given-version", "expectedItems", "taskCriteria",
  "scripts/orchestrator/qa.mjs", "qa/state.json", "heldIssues", "finalIssue",
  "<!-- mono-qa product: Mono Agent Workflow -->",
  // MONO-481: recipe switch and host result path of the screen check before review; behavior lives in gate/collector fixtures.
  "screenCheck", "screen-check/<head>.json",
  "head", "phase_result",
  // Shared dialogue path; no-window behavior is covered by native text fixtures.
  "owner-dialog.md",
  // MONO-333: retired stage question form, a label line followed by option labels.
  "Вопрос: «",
  // MONO-239: invocation flags, template fields/placeholders and dialogue skeleton.
  "tools", "hooks", "PreToolUse", "Agent|Task", "command", "type",
  "{{tools}}", "{{model}}", "{{effort}}", "{{hook_path}}", "{{linear_scout}}", "{{code_scout}}", "{{web_scout}}",
  "mono-{{product}}-{{stage}}", "Владелец из задания запуска", "Idea",
  // MONO-567: owner decision line prefix, read beside «Владелец: ответил «…»» by --verify-owner and the issue-only start.
  "Решение владельца:",

  "design", "mono-design: approved", "design=",
  // MONO-610: canvas labels and the composition field; the scenario checks their use.
  "«Утверждено»", "«Архив»", "`Components`", "`Archive`", "`unavailable_states`",
  // MONO-485: forward-consent markers.
  "mono-forward: granted", "mono-forward: revoked", "Согласие наперёд:", "mono-forward: granted scope=start",
  "tech",
  "mono-tech: approved",
  "next=",
  "mono-tech-page",
  "mono-prd: approved", "by=owner", "by=orchestrator", "prd-before-package-approval",
  "mono-package: recorded", "mono-package: start", "цель", "shared-base", "probe", "размер:", "неделимая:", "Размер:", "scripts/change-size.mjs",
  "доводка", "Доводка", "scripts/polish-gate.mjs", "main-final", "close-polish", "мобильный выпуск решает владелец",
  "Этап", // MONO-183: Linear stage-task label, not editorial wording.
  "mono-research", "ready", "hold", "not-required", "web-scout", "mono:research",
  "reader", "subagent", "definitions",
  "<корень>/agents/linear-scout.md", "<корень>/agents/code-scout.md",
  "linear-scout", "code-scout", "references/record.md", "mono:check idea",
  "node <корень>/scripts/idea-gate.mjs verify --project <id> --dump <папка>/linear",
  "node <pack-root>/scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>",
  "approval_status=approved",
  // MONO-187: CLI commands, closed result dictionary and plugin-agent fields.
  "record", "verify", "helper", "--help", "--draft", "--project", "--brief", "--brief-draft", "--out", "--dump", "--expect", "--host",
  "scout", "claude-code", "codex", "sonnet", "medium", "high",
  "name", "description", "model", "effort", "disallowedTools", "Write", "Edit", "NotebookEdit",
  "pass", "legacy-before-cutoff", "legacy-migrate", "issue-only", "no-record", "other-project", "bad-record", "stale",
  "missing-heading", "duplicate-heading", "unsupported-format", "bad-since", "read-failed",
  "skills/idea/references/initiative.md",
  "idea-helper", "mono-idea-snapshot", "mono-brief", "references/brief.md", "mono-idea: approved project=<uuid> sha256=<64 hex>",
  "node scripts/idea-gate.mjs check --mode fresh --snapshot <dir> --config <path>",
  "node scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>",
  // MONO-175: closed Research gate refusal codes; shared success/date codes above.
  "research-missing", "research-bad-record", "research-other-project", "research-not-referenced",
  "session-selected", "Модель оркестратора:", "<модель запуска>", "не удалось определить",
  "git show",
  "references/landing.md#scheduling",
  "landing-drain.mjs", "LANDED", "DRAIN-CLOSE", "--install-sha", "--evidence", "--attempt", "--pr",
  "landing-guard.mjs", "LANDING-CORRECTIVE", "--repo", "--sha", "--root", "--json", "--issue", "--red-sha", "--reason", "filter=all",
  "changelog-assemble.mjs", "--worktree", "--config", "--check", "--test-concurrency=1",
  "<!-- fragment: <KEY> sha256:<digest> -->", "changelog.d/<ISSUE-KEY>.md",
  "landing", "serialPaths", "changelog", "fragmentDir", "target", "heading",
  "validation", "check", "timeoutSec", "install", "per-merge", "wave-drain",
  "release", "--release", "--no-renames", "landing.serialPaths",
  "serial path touched: <path>", "landing policy requires pinned dispatch",
  "references/landing.md", "landing.md", "examples/landing-config.json",
  "<!-- landing:start -->", "<!-- landing:end -->",
  "{{landing_paths}}", "{{landing_fragments}}", "{{landing_release}}",
  "# Предприменение", "Предприменение:", "sha256 `", "```text",
  // MONO-95: named placeholders, command paths and session/admission dictionary.
  "{{approval}}",
  "{{attempt}}",
  "{{base}}",
  "{{branch}}",
  "{{budget}}",
  "{{round_request}}",
  "{{wait_round}}",
  "{{constraints}}",
  "{{context_seam}}",
  "{{decisions}}",
  "{{delivery_skill}}",
  "{{evidence_root}}",
  "{{fallback}}",
  "{{fingerprint}}",
  "{{gate_ack}}",
  "{{gate_request}}",
  "{{gates}}",
  "{{handshake}}",
  "{{identity_command}}",
  "{{issue_body}}",
  "{{issue_only_config}}",
  "{{issue}}",
  "{{label}}",
  "{{mailbox}}",
  "{{marker}}",
  "{{model_routes}}",
  "{{design_context}}",
  "{{moves}}",
  "{{outcome}}",
  "{{owner_approval}}",
  "{{pack_version}}",
  "{{pins_digest}}",
  "{{pins_file}}",
  "{{prd}}",
  "{{preflight_pins}}",
  "{{product}}",
  "{{profile}}",
  "{{project_brief}}",
  "{{runtime_scripts}}",
  "{{pack_root}}",
  "{{snapshot_note}}",
  "{{source_commit}}",
  "{{spawn_request}}",
  "{{spec}}",
  "{{surface_revision}}",
  "{{title}}",
  "{{transport}}",
  "{{verification_items}}",
  "{{wait_or_resume}}",
  "{{worktree}}",
  "{{writable_roots}}",
  "scripts/orchestrator/dispatch.mjs", "scripts/orchestrator/accept.mjs",
  "planDigest", "reportDigest", "writeDigest", "observedAt", "manifestDigest",

  // MONO-93: command names, request/registry/config dictionary keys and values.
  "wait-ack", "wait-round", "handshake", "profile", "short", "full",
  "procStart", "last_wait", "consumedAt", "ackWaitSec", "stallSec",

  ...README_SECTIONS,
  "if (inactiveSpawn !== null && !inspection.hasThreadStarted)",
  "\"75\"",
  "\"PreCompact\"",
  "\"issue\"",
  "\"linear_mutations_pending\"",
  "\"matcher\": \"auto\"",
  "\"notes\"",
  "\"orchestration\"",
  "\"qa\"",
  "\"question\"",
  "\"recommendation\"",
  "\"stage\"",
  "\"status\"",
  "\"verification_items\"",
  "-",
  "- `artifact`",
  "--add-dir",
  "--approval-verified",
  "--emit-fingerprint",
  "--issue <issue-body> --emit-fingerprint",
  "--issue <live-issue-body> --emit-fingerprint",
  "--pack-root '<pack-root>'",
  "--pack-version '<dispatch packVersion>'",
  "--pack-version '<packVersion above>'",
  "--source-commit",
  "--surface-revision '<dispatch surfaceRevision>'",
  "--surface-revision '<surfaceRevision above>'",
  "scripts/watch-workers.mjs",
  "scripts/wave-cost.mjs",
  ".agents/mono-workflow.config.json",
  ".claude/settings.json",
  "scripts/resolve-issue-context.mjs",
  "scripts/watch-workers.mjs",
  ".orchestrator/",
  "< /dev/null",
  "AGENTS.md",
  "Acceptance IDs",
  "Allowed review verdicts:",
  "Approval",
  "Approval: superseded",
  "Review:",
  "Review successors:",
  "Review route:",
  "Branch:",
  "Bug/perf proof:",
  "Bug/perf proof: <not applicable or original symptom/baseline + fix proof + regression proof/gap>",
  "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
  "Changed files:",
  "Context seam:",
  "Context seam: <resolved 5-field JSON, or `n/a` when resolution is blocked>",
  "Cost:",
  "Date.parse(registryEntry.spawned_at)",
  "Decision needed:",
  "Deploy status:",
  "Deploy workflow",
  "Deploy workflow:",
  "Documentation workflow",
  "Drift candidate:",
  "EVENT:",
  "EVENT:<deadline|wait-done|wake|late-remark|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|gate-ack|halt|idle|login-expiring|login-expired>",
  "Exit disposition:",
  "Expansion destination:",
  "Frozen slice disposition:",
  "Implementation workflow",
  "Issue(s):",
  "Issue-only config:",
  "Issue-only config: <`enabled=true; ownerPrincipal=<stable Linear user ID>`, or `n/a (project-first)`>",
  "Issue-only marker:",
  "Issue-only marker: <current marker comment verbatim, or `n/a (project-first)`>",
  "Learnings consulted:",
  "Learnings recorded",
  "Learnings recorded:",
  "Linear review:",
  "Live QA:",
  "Local verification:",
  "MONO_COMPACTION_FRESHNESS_SECONDS:-300",
  "MONO_COMPACTION_MAX_DEFERRALS:-3",
  "MONO_ORCHESTRATOR_ROOT",
  "Marker version: 1",
  "Next:",
  "Next: mono:deploy",
  "Not checked:",
  "Owner approval:",
  "Owner approval: <authenticated author plus approved fingerprint, or `n/a (project-first)`>",
  "PRD:",
  "PRD: <full text, the sections relevant to this Issue, or `n/a (issue-only)`>",
  "Preflight:",
  "Preflight: <ready/blocked/drift-candidate/needs-human/not run>",
  "Project update:",
  "Modes:",
  "Режимы:",
  "Promotion mode:",
  "README.md",
  "Review timeline:",
  "Risk class",
  "Scope fingerprint",
  "Scope fingerprint:",
  "Scope fingerprint: <fresh whole-body SHA-256, or `n/a (project-first)`>",
  "Итоги сессии:",
  "Ship certificate:",
  "Ship certificate: <found/missing/stale>",
  "Tech Spec:",
  "Tech Spec: <full text, the contracts relevant to this Issue, or `n/a (issue-only)`>",
  "Verified label:",
  "Verified label: <`issue-only`, or `n/a (project-first)`>",
  "`advisory-ready`",
  "`approval_status=approved-fresh`",
  "`blocked`",
  "`confidence_boundary`",
  "`conflicts`",
  "`decisions_carried_forward`",
  "`deep`:",
  "`lifecycle_state_entity=issue`",
  "`mono:issue`",
  "`mono:review artifact`",
  "`needs-fixes`",
  "`read`",
  "`ready`",
  "`recorded-late`",
  "`repair`",
  "`risky`:",
  "`stale_or_ignored`",
  "`standard`:",
  "`tiny`:",
  "`unavailable`",
  "absent",
  "acceptance",
  "active",
  "advisory-ready",
  "ambiguous",
  "applied | rejected | blocked",
  "approval_status",
  "approval_status=approved-fresh",
  "approved-fresh",
  "assurance_vector",
  "attempt",
  "autoreview",
  "behavioral_oracle",
  "blocked",
  "branch",
  "certificate",
  "changed_files",
  "claude-code-desktop",
  "codex exec resume",
  "codex-cli",
  "compaction-safe",
  "confidence_boundary",
  "conflicts",
  "const LOG_SCAN_MAX_BYTES = 256 * 1024",
  "control.json",
  "cookie-import",
  "currentLogPaths.add(path.resolve(expandHome(entry.log)))",
  "decisions_carried_forward",
  "deep",
  "deployApproval",
  "draining",
  "drift-candidate",
  "error",
  "evidence",
  "examples/consumer-dogfood.md",
  "explicit",
  "fallback",
  "forbidden",
  "freezeLogInspectionTarget(log.filePath, inspection.observedSize)",
  "gate",
  "gates",
  "gates-passed | blocked",
  "get_mtime()",
  "gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state==\"PENDING\")'",
  "git rev-parse HEAD",
  "git show",
  "git worktree add",
  "gstack-learnings-log",
  "gstack-learnings-search",
  "identity",
  "idle",
  "if (!inspection.scanComplete)",
  "if (inactiveSpawn.invalidTimestamp)",
  "if (startupAgeMs < args.stallSec * 1000) return",
  "implemented-needs-preflight",
  "inactive gate spawn has no readable attempt log",
  "invalid",
  "issue",
  "issue-only",
  "issue-verification",
  "--verify-owner",
  "issueOnlyLane.ownerPrincipal",
  "item",
  "label",
  "ledger.md",
  "lifecycle_state_entity",
  "lifecycle_state_entity=issue",
  "linear_mutations_pending",
  "mailbox",
  "manual",
  "maxParallelWorkers",
  "model",
  "model_reasoning_effort",
  "mono:deploy",
  "mono:handoff",
  "mono:handoff repair",
  "mono:idea",
  "mono:implement",
  "mono:issue",
  "mono-issue-only marker",
  "mono:preflight",
  "mono-preflight certificate",
  "mono-preflight certificate\nPreflight: <ready|blocked|drift-candidate|needs-human>",
  "mono:review artifact",
  "mono:ship",
  "mono-ship green certificate",
  "needs-decision",
  "needs-fixes",
  "needs-human",
  "next",
  "node '<pack-root>/scripts/watch-workers.mjs' --root ~/.mono-agent-workflow/orchestrator/<product>",
  "node '<pack-root>/scripts/verify-pack-state.mjs' identity",
  "node scripts/project-config.mjs",
  "none",
  "notes",
  "orchestration.transport",
  "orchestration.workerAudience",
  "orchestrator",
  "outcome",
  "owner-session",
  "ownerPrincipal",
  "pack-identity",
  "packVersion",
  "package_kind",
  "park-and-restart-project-first",
  "pass",
  "pass | blocked",
  "pass | deferred | not-run",
  "phase",
  "product_name",
  "project",
  "project-config",
  "project-first",
  "qaAuth",
  "question",
  "quiescence",
  "read",
  "ready",
  "recommendation",
  "recorded",
  "recorded-late",
  "references/artifact-intake.md",
  "references/artifact-quality.md",
  "references/contracts/issue.md",
  "references/human-friendly-output.md",
  "references/install.md",
  "references/issue-only-lane.md",
  "references/lifecycle.md",
  "references/orchestration.md",
  "skills/orchestrate/references/orchestration.md",
  "skills/orchestrate/references/stages.md",
  "skills/orchestrate/references/dispatch.md",
  "skills/orchestrate/references/delivery.md",
  "skills/orchestrate/templates/compact-instructions.md",
  "skills/orchestrate/templates/orchestrator-brief.md",
  "skills/orchestrate/templates/orchestrator-compaction-hook.sh",
  "skills/orchestrate/templates/orchestrator-dispatch.md",
  "skills/orchestrate/templates/orchestrator-report.md",
  "references/worker-contract.md",
  "references/questioning.md",
  "references/readiness-gates.md",
  "references/repair-machine.md",
  "references/review-rubric.md",
  "references/ship-feedback-loop.md",
  "references/install.md",
  "repair",
  "reports",
  "required_artifacts",
  "result",
  "review",
  "risk",
  "risk_class",
  "risky",
  "route_revision",
  "run",
  "scope",
  "scope-drift-needs-handoff",
  "scripts/resolve-issue-context.mjs",
  "second-voice",
  "second-voice.md",
  "separate-follow-up-project",
  "ship-unchanged-or-cancel",
  "skills/check/SKILL.md",
  "skills/deploy/SKILL.md",
  "skills/handoff/SKILL.md",
  "skills/idea/SKILL.md",
  "skills/implement/SKILL.md",
  "skills/issue/SKILL.md",
  "skills/orchestrate/SKILL.md",
  "skills/preflight/SKILL.md",
  "skills/review/SKILL.md",
  "skills/ship/SKILL.md",
  "source",
  "sourceCommit",
  "stage",
  "stale_or_ignored",
  "standard",
  "stat -c %Y",
  "stat -f %m",
  "state",
  "state.offset += bytesRead",
  "status",
  "surfaceRevision",
  "templates/compact-instructions.md",
  "skills/deploy/references/output.md",
  "templates/orchestrator-brief.md",
  "templates/orchestrator-compaction-hook.sh",
  "templates/orchestrator-dispatch.md",
  "templates/orchestrator-report.md",
  "templates/review-output.md",
  "templates/ship-output.md",
  "templates/ship-status-ux.md",
  "templates/tech-spec.md",
  "test-account",
  "tests",
  "thread.started",
  "timed-out",
  "tiny",
  "unavailable",
  "unavailable: <reason>",
  "unknown",
  "unresolved",
  "verification_items",
  "verify-pack-state.mjs",
  "verify-pack-state.mjs identity",
  "watch-workers.mjs",
  "wave-cost.mjs",
  "workers.json",
  "workflows.qa",
  "} while (args.once && oneShotNeedsRescan)",
  "~/.claude/skills",
  "Блокирующие замечания:",
  "В работе сейчас:",
  "Дальше по очереди:",
  "Изменилось после твоего одобрения:",
  "К сведению:",
  "Как починить:",
  "Контекст: ~N%",
  "Можешь потрогать:",
  "Нарушение контракта:",
  "Нужно от тебя (<N> решений):",
  "Нужно от тебя:",
  "Нужно твоё решение:",
  "Обещал, не сделал:",
  "Почему сейчас:",
  "Предложенные исправления:",
  "Расхождения:",
  "Ревью Linear:",
  "Ревью Linear: <ready|advisory-ready|needs-fixes|blocked>",
  "Рекомендация:",
  "Решений от тебя:",
  "Решил сам:",
  "Следующий unblock:",
  "Следующий контакт:",
  "Смысл:",
  "Статус ревью:",
  "Тематический проект:",
  "Техника (можно не читать):",
  "Учтённые learnings:",
  "Цена волны:",
  "Чего не хватает:",
  "Чем рискуем:",
  "Что пошло не так:",
  "Что решаем:",
  "Что уже доказано:",
  // MONO-549 (U16, S12): the settings check every entry with a person runs, its reference and the full-set marker.
  "scripts/settings-check.mjs", "references/settings-check.md", "scripts/settings-check.test.mjs", "\"fullSet\": true",
  "greptileModes", "orchestration.ship.greptile", "--greptile", "--branch-consent", "autoReview: []"
]);

// Document skeleton and existing machine shapes; agent-only rules stay in text and review.
// Prose is deliberately not an input to these predicates. The four artifact
// contracts retain their existing bounded fingerprints in validateArtifactContractParity.
let rejectedStringPins = 0;

if (process.argv.includes("--read-budget-fixtures")) {
  validateReadBudgetFixtures();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  process.exit(0);
}

function requireMachineToken(token) {
  if (!MACHINE_TOKENS.has(token)) {
    rejectedStringPins++;
    fail(`String pin outside MACHINE_TOKENS: ${JSON.stringify(token)}`);
    return false;
  }
  return true;
}
function assertIncludes(relativePath, token, label = token) {
  if (requireMachineToken(token) && !read(relativePath).includes(token)) {
    fail(`${relativePath} missing machine token ${label}`);
  }
}
// Only a section's own lines count. A nested heading, a code example, or a
// second section of the same name cannot donate a missing lane field.
function documentSection(text, title) {
  const lines = [];
  let active = false, matches = 0, fence = null;
  for (const line of text.split("\n")) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (delimiter) {
      if (fence === null) fence = delimiter[1][0];
      else if (delimiter[1][0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) { active = heading[2] === title; if (active) matches++; continue; }
    if (active) lines.push(line);
  }
  return matches === 1 ? lines : null;
}
// The four lane fields are the explicit, bounded dictionary exception.
const LANE_FIELDS = [
  ["Deterministic Project-first fallback", "Promotion mode:", "forbidden"],
  ["Pre-code exit", "Exit disposition:", "park-and-restart-project-first"],
  ["Post-`ready` exit", "Expansion destination:", "separate-follow-up-project"],
  ["Post-`ready` exit", "Frozen slice disposition:", "ship-unchanged-or-cancel"],
];
function laneFieldFaults(text) {
  const faults = [];
  for (const [section, field, expected] of LANE_FIELDS) {
    requireMachineToken(field); requireMachineToken(expected);
    const lines = documentSection(text, section);
    if (lines === null) { faults.push(`${section}: missing or duplicate section`); continue; }
    const values = lines.map((line) => line.trim()).filter((line) => line.startsWith(field))
      .map((line) => line.slice(field.length).trim());
    if (values.length !== 1) faults.push(`${field} missing or duplicate field`);
    else if (values[0] !== expected) faults.push(`${field} dictionary mismatch`);
  }
  return faults;
}
function validateDocumentSkeleton() {
  // Agent rules remain prose/review; verify only changed section step skeletons.
  for (const [file, section, count] of [
    ["skills/implement/SKILL.md", "Работа", 3],
    ["skills/preflight/SKILL.md", "Workflow", 3],
    ["skills/deliver/SKILL.md", "Sequence and Recovery", 3],
  ]) {
    const steps = (documentSection(read(file), section) ?? []).flatMap(line => {
      const step = /^(\d+)\. /.exec(line); return step ? [Number(step[1])] : [];
    });
    if (JSON.stringify(steps) !== JSON.stringify(Array.from({length: count}, (_, i) => i + 1)))
      fail(`${file}: changed section step skeleton ${section}`);
  }
  for (const [file, tokens] of [
    ["skills/orchestrate/templates/orchestrator-dispatch.md", ["handshake", "profile", "wait-round"]],
    ["skills/orchestrate/references/dispatch.md", ["handshake", "profile", "procStart"]],
    ["skills/orchestrate/references/delivery.md", ["procStart", "stallSec"]],
  ]) for (const token of tokens) assertIncludes(file, token);
  for (const [file, tokens] of [
    ["templates/issue.md", ["# Предприменение", "sha256 `", "```text"]],
    ["templates/tech-spec.md", ["Предприменение:", "sha256 `", "```text"]],
  ]) for (const token of tokens) assertIncludes(file, token);
  for (const [file, token] of STRING_PINS) assertIncludes(file, token);
  for (const [file, heading] of REQUIRED_HEADINGS) {
    if (!read(file).split("\n").some((line) => /^#{1,6}\s+/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === heading)) fail(`${file}: missing required heading ${heading}`);
  }
  // MONO-481: the screen check section names the pin and the host result it waits for.
  const screenSection = documentSection(read("skills/orchestrate/references/delivery.md"), "Сверка экранов до ревью");
  for (const token of ["screenCheck", "screen-check/<head>.json"])
    if (requireMachineToken(token) && !(screenSection ?? []).join("\n").includes(token)) fail(`skills/orchestrate/references/delivery.md: Сверка экранов до ревью missing ${token}`);
  failures.push(...laneFieldFaults(read("references/issue-only-lane.md")));
  validateSettingsCheckEntries();
  console.log(`Prose-pin counter = ${rejectedStringPins}; machine-token list self-check ${rejectedStringPins ? "red" : "green"}.`);
}
// MONO-549 (U16): orchestrator start and every stage entry with a person run the settings check, through its
// reference or (implement, inside the delivery read budget) the command itself; later releases keep the marker (U17).
function validateSettingsCheckEntries() {
  for (const token of ["orchestration.tools", "orchestration.codex.mcpServers", "addTool", "missingMcpServers"])
    assertIncludes("skills/orchestrate/references/dispatch.md", token);
  assertIncludes("references/settings-check.md", "scripts/settings-check.mjs");
  assertIncludes("scripts/settings-defaults.json", "\"fullSet\": true");
  const modes = packDefaults().greptileModes;
  if (!Array.isArray(modes) || modes.length !== GREPTILE_MODES.length || !GREPTILE_MODES.every(mode => modes.includes(mode)))
    fail("scripts/settings-defaults.json: greptileModes must advertise every supported mode");
  for (const token of ["orchestration.ship.greptile", "--greptile", "--branch-consent", "autoReview: []", "orchestration.delivery.ciVerification"])
    assertIncludes("references/settings-check.md", token);
  assertIncludes("scripts/verify.mjs", "scripts/settings-check.test.mjs");
  for (const skill of ["orchestrate", "idea", "research", "discovery", "design", "tech-evaluation", "handoff", "issue"])
    assertIncludes(`skills/${skill}/SKILL.md`, "references/settings-check.md");
  assertIncludes("skills/implement/SKILL.md", "scripts/settings-check.mjs");
}
// Mode declarations are a machine dictionary, separate from explanatory prose.
function validateLandingSurface() {
  for (const token of ["scripts/pack-install.mjs", "--tag", "--profile", "--remove-place", "--watcher-config", "--breaking", "--wave", "scripts/pack-release.mjs", "mono/release-verification", "landing/release-verification/<tree>.json"])
    assertIncludes("references/install.md", token);
  assertIncludes("HANDBOOK.md", "scripts/pack-install.mjs");
  assertIncludes("HANDBOOK.md", "scripts/pack-release.mjs");
  assertIncludes("skills/deploy/references/local.md", "releaseVerification");
  assertIncludes("scripts/verify.mjs", "scripts/pack-install.test.mjs");
  assertIncludes("scripts/verify.mjs", "scripts/pack-release.test.mjs");
  assertIncludes("scripts/verify.mjs", "scripts/ci-verification-pin.test.mjs");
  assertIncludes("scripts/verify.mjs", "scripts/verification-judge.test.mjs");
  assertIncludes("scripts/verify.mjs", "scripts/ci-verification-collector.test.mjs");
  assertIncludes("scripts/verify.mjs", "scripts/wait-round-quiet.test.mjs");
  assertIncludes("HANDBOOK.md", "judgeHeadVerification");
  assertIncludes("HANDBOOK.md", "ci wait start");
  assertIncludes("HANDBOOK.md", "ci wait end");
  assertIncludes("HANDBOOK.md", "checkReadyChecks");
  assertIncludes("HANDBOOK.md", "background_terminal_max_timeout=1800000");
  assertIncludes("HANDBOOK.md", "collector-heartbeat.json");
  assertIncludes("HANDBOOK.md", "waitRoundTimeoutSec");
  for (const token of ["<!-- ci-verification:start -->", "<!-- ci-verification:end -->", "{{ci_verification_check}}"])
    assertIncludes("skills/orchestrate/templates/orchestrator-dispatch.md", token);
  assertIncludes("scripts/settings-defaults.json", "\"releaseVerification\": false");
  assertIncludes("scripts/settings-defaults.json", "\"ciVerification\": null");
  for (const file of ["references/worker-contract.md", "skills/implement/SKILL.md", "skills/preflight/SKILL.md", "skills/ship/SKILL.md"]) {
    const target = file.startsWith("references/") ? "landing.md" : "references/landing.md";
    requireMachineToken(target);
    const targets = isRussianStage(file) ? [target, `<корень>/${target}`] : [target];
    if (targets.reduce((count, link) => count + read(file).split(`](${link})`).length - 1, 0) !== 1) fail(`${file}: expected one landing reference`);
  }
  for (const heading of ["Landing", "Shared paths", "Configuration", "Task fragment", "Release task", "Changelog assembly", "Merge validation", "Install", "Scheduling", "Landing journal"])
    if (documentSection(read("references/landing.md"), heading) === null) fail(`landing reference: missing or duplicate section ${heading}`);
  if (documentSection(read("HANDBOOK.md"), "Landing") === null) fail("HANDBOOK: missing Landing section");
  for (const token of ["landing", "serialPaths", "changelog", "fragmentDir", "target", "heading", "validation", "check", "timeoutSec", "install", "per-merge", "wave-drain", "release", "--release", "--no-renames", "landing.serialPaths", "serial path touched: <path>", "landing policy requires pinned dispatch"])
    assertIncludes("references/landing.md", token);
  for (const token of ["<!-- landing:start -->", "<!-- landing:end -->", "{{landing_paths}}", "{{landing_fragments}}", "{{landing_release}}"])
    assertIncludes("skills/orchestrate/templates/orchestrator-dispatch.md", token);
  for (const [file, targets] of [["skills/handoff/SKILL.md", ["references/landing.md#scheduling"]], ["skills/orchestrate/SKILL.md", ["references/landing.md#scheduling"]]])
    for (const target of targets) {
      requireMachineToken(target);
      const links = isRussianStage(file) ? [target, `<корень>/${target}`] : [target];
      if (links.reduce((count, link) => count + read(file).split(`](${link})`).length - 1, 0) !== 1) fail(`${file}: expected one landing rule reference`);
    }
  assertIncludes("HANDBOOK.md", "references/landing.md"); assertIncludes("HANDBOOK.md", "examples/landing-config.json");
  for (const token of ["changelog-assemble.mjs", "--worktree", "--config", "--check", "<!-- fragment: <KEY> sha256:<digest> -->"])
    assertIncludes("references/landing.md", token);
  for (const token of ["landing-guard.mjs", "LANDING-CORRECTIVE", "--repo", "--sha", "--root", "--json", "--issue", "--red-sha", "--reason", "filter=all"])
    assertIncludes("references/landing.md", token);
  for (const token of ["landing-drain.mjs", "LANDED", "DRAIN-CLOSE", "--install-sha", "--evidence", "--attempt", "--pr"])
    assertIncludes("references/landing.md", token);
  for (const token of ["landing-guard.mjs", "landing-drain.mjs", "requireQaPassed"])
    assertIncludes("scripts/deploy.mjs", token);
  if (documentSection(read("skills/orchestrate/references/delivery.md"), "Выкладка и закрытие") === null) fail("orchestration: missing Выкладка и закрытие section");
  if (documentSection(read("AGENTS.md"), "Change Discipline") === null) fail("AGENTS: missing Change Discipline section");
  assertIncludes("AGENTS.md", "changelog.d/<ISSUE-KEY>.md");
}
async function validateLandingBehavior() {
  const flags = ["--test-name-pattern=landing"];
  try {
    await runFixtureShards(root, "scripts/landing-drain.test.mjs", 2, flags, [
      [...flags, "scripts/project-config.test.mjs", "scripts/landing.test.mjs", "scripts/changelog-assemble.test.mjs", "scripts/landing-guard.test.mjs"],
    ]);
  }
  catch (error) { fail(`landing named scratch fixtures: ${error.message}`); }
}
function validateCheckModeDeclaration() {
  requireMachineToken("Режимы:");
  const lines = documentSection(read("skills/check/SKILL.md"), "Mono Check") || [];
  const starts = lines.flatMap((line, index) => line === "Режимы:" ? [index] : []);
  const modes = [];
  if (starts.length === 1) for (const line of lines.slice(starts[0] + 1)) {
    if (!line.trim()) continue;
    const entry = /^- `([^`]+)`$/.exec(line);
    if (!entry) break;
    modes.push(entry[1]);
  }
  for (const mode of ["repair", "tech", "design"]) {
    requireMachineToken(mode);
    if (modes.filter(value => value === mode).length !== 1) fail(`mono:check Modes: missing or duplicate ${mode} declaration`);
  }
}
function readTierBounds(text, file = "") {
  const now = (isRussianStage(file) ? /^(?:Read now|Прочитай сразу)(?:\s|:|$).*$/m : /^Read now(?:\s|:|$).*$/m).exec(text);
  const when = (isRussianStage(file) ? /^(?:Read when|Прочитай, когда)(?:\s|:|$).*$/m : /^Read when(?:\s|:|$).*$/m).exec(text);
  if (!now || !when || when.index <= now.index) return null;
  const start = when.index + when[0].length;
  let end = start, started = false;
  for (const line of text.slice(start).split("\n")) {
    if (/^(?:- |\d+\. )/.test(line)) started = true;
    else if (started && line.trim() && !/^\s/.test(line)) break;
    end += line.length + 1;
  }
  return { now: now.index, start, end: Math.min(end, text.length) };
}
function validateReadFirstTierContract() {
  for (const skill of RUSSIAN_STAGES) {
    if (!listSkillNames().includes(skill)) fail(`Russian stage list names missing skill ${skill}`);
  }
  for (const skill of listSkillNames()) {
    const file = `skills/${skill}/SKILL.md`, text = read(file);
    if (!isRussianStage(file) && /^Прочитай(?: сразу|, когда)/m.test(text)) fail(`${file}: Russian read tiers require a listed Russian stage`);
    const tier = readTierBounds(text, file);
    if (!tier) { fail(`${file}: missing or unordered read tiers`); continue; }
    // U9: Deploy consumes the product instructions already loaded by its session;
    // its complete dedicated reading union has the separate 13,000-byte ceiling.
    const first = file === "skills/deploy/SKILL.md" ? "references/output.md" : "AGENTS.md";
    if (!isRussianStage(file) && extractReadFirstEntries(text, file).paths[0] !== first) fail(`${file}: ${first} must be the first eager read`);
    const conditional = text.slice(tier.start, tier.end);
    for (const line of conditional.split("\n")) {
      if (/^\d+\.\s/.test(line.trim())) fail(`${file}: numbered conditional read`);
      if (line.startsWith("- ")) {
        const paths = conditionalReadPaths(line, file);
        if (!paths) fail(`${file}: conditional read needs a path and a condition`);
        else for (const named of paths) {
          if (!validateReadFirstPath(named, file)) fail(`${file}: broken conditional read path ${named}`);
        }
      }
    }
  }
  const ideaFile = "skills/idea/SKILL.md", ideaText = read(ideaFile), ideaTier = readTierBounds(ideaText, ideaFile);
  requireMachineToken("references/brief.md");
  if (!ideaTier || extractReadFirstEntries(ideaText, ideaFile).paths.some(named => named.replace(/^<корень>\//, "") === "references/brief.md") ||
      !ideaText.slice(ideaTier.start, ideaTier.end).split("\n").some(line =>
        conditionalReadPaths(line, ideaFile)?.some(named => named.replace(/^<корень>\//, "") === "references/brief.md")))
    fail("Idea must keep the Brief reference conditional, outside mandatory reading");
  const tiered = ["Read first:", "Read now:", "1. `AGENTS.md`", "2. `references/lifecycle.md`", "Read when:", "- `references/issue-only-lane.md` — fixture `lifecycle_state_entity=issue`", "", "End."].join("\n");
  if (extractReadFirstEntries(tiered).paths.join("|") !== "AGENTS.md|references/lifecycle.md") fail("read-tier fixture: conditional path leaked into eager reads");
  const misplaced = tiered.replace("2. `references/lifecycle.md`", "2. `references/lifecycle.md` — fixture `lifecycle_state_entity=issue`");
  if (!extractReadFirstEntries(misplaced).paths.includes("lifecycle_state_entity=issue") || validateReadFirstPath("lifecycle_state_entity=issue")) fail("read-tier fixture: eager condition must fail path validation");
  for (const field of ["Статус ревью:", "Review timeline:"]) {
    if (read("skills/ship/SKILL.md").includes(field)) fail(`mono:ship re-inlines ${field}`);
  }
  for (const error of skillReferenceReachabilityErrors(root)) fail(error);
  validateSkillReferenceReachabilityFixture();
}
// Every file in skills/<skill>/references/ must be reachable from that
// skill's SKILL.md reading paths, directly or through another of its own
// references. Only paths are checked, never the condition prose. Existence of
// SKILL.md paths is checkPlugin's job; this adds existence for the reading
// paths named inside the skill's own references.
function skillReferenceReachabilityErrors(base) {
  const errors = [];
  for (const skill of fs.readdirSync(path.join(base, "skills"), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    const entry = `skills/${skill}/SKILL.md`, referenceDir = path.join(base, "skills", skill, "references");
    if (!fs.existsSync(referenceDir) || !fs.existsSync(path.join(base, entry))) continue;
    const reached = new Set(), queue = [entry];
    while (queue.length) {
      const from = queue.shift();
      let named;
      try { named = readingPaths(fs.readFileSync(path.join(base, from), "utf8"), { file: from }); }
      catch (error) { errors.push(error.message); continue; }
      for (const reference of named) {
        // Inside a reference, a bare or ./ name is a sibling file.
        const sibling = from !== entry && /^(?:\.\/)?[^/]+\.md$/.test(reference) && reference !== "AGENTS.md";
        if (!sibling && !/^(?:<(?:корень|pack-root)>\/)?(?:skills|references|templates|scripts|evals)\//.test(reference)) continue;
        const resolved = sibling ? path.resolve(path.dirname(path.join(base, from)), reference) : resolveSkillPath(base, from, reference);
        if (!fs.existsSync(resolved)) {
          if (from !== entry) errors.push(`${from}: reading path ${reference} does not exist`);
          continue;
        }
        const relative = path.relative(base, resolved).split(path.sep).join("/");
        if (resolved.startsWith(referenceDir + path.sep) && relative.endsWith(".md") && !reached.has(relative)) {
          reached.add(relative);
          queue.push(relative);
        }
      }
    }
    const walk = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap(item =>
      item.isDirectory() ? walk(path.join(directory, item.name)) : item.name.endsWith(".md") ? [path.relative(referenceDir, path.join(directory, item.name)).split(path.sep).join("/")] : []);
    for (const file of walk(referenceDir).sort()) {
      if (!reached.has(`skills/${skill}/references/${file}`)) errors.push(`${entry}: references/${file} is not named in any reading list of the skill`);
    }
  }
  return errors;
}
function validateSkillReferenceReachabilityFixture() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-reference-reachability-"));
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(scratch, name)), { recursive: true }); fs.writeFileSync(path.join(scratch, name), text); };
  const stage = "skills/design/SKILL.md", run = "skills/design/references/run.md";
  const stageText = "Прочитай сразу: `references/run.md`.\n\nПрочитай, когда:\n- `references/paper.md`: выбран paper.\n- `references/tools/wonder.md`: выбран wonder.\n";
  const runText = "Прочитай, когда:\n- `references/nested.md`: условие.\n- `sibling.md`: условие.\n";
  try {
    write(stage, stageText); write(run, runText);
    write("skills/design/references/paper.md", "paper\n"); write("skills/design/references/nested.md", "nested\n"); write("skills/design/references/sibling.md", "sibling\n"); write("skills/design/references/tools/wonder.md", "wonder\n");
    const errors = () => skillReferenceReachabilityErrors(scratch).join("\n");
    if (errors()) fail(`reference reachability fixture: clean tree must pass, got ${errors()}`);
    write(stage, stageText.replace("- `references/paper.md`: выбран paper.\n", ""));
    if (!/skills\/design\/SKILL\.md: references\/paper\.md is not named/.test(errors())) fail("reference reachability fixture: a dropped stage reference must fail with its file name");
    write(stage, stageText.replace("- `references/tools/wonder.md`: выбран wonder.\n", ""));
    if (!/references\/tools\/wonder\.md is not named/.test(errors())) fail("reference reachability fixture: a dropped reference in a subfolder must fail with its path");
    write(stage, stageText); write(run, "Прочитай, когда:\n- `references/missing.md`: условие.\n");
    const missing = errors();
    if (!/skills\/design\/references\/run\.md: reading path references\/missing\.md does not exist/.test(missing)) fail("reference reachability fixture: a missing path read inside a reference must fail");
    if (!/references\/nested\.md is not named/.test(missing)) fail("reference reachability fixture: a reference read only through a nested reference must lose reachability with it");
    console.log("PASS reference reachability fixtures: dropped stage reference, missing nested reading path");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
function validateDocumentBoundaries() {
  const check = read("skills/check/SKILL.md");
  for (const token of ["templates/review-output.md", "Linear review:", "Ревью Linear:"]) {
    requireMachineToken(token);
    if (check.includes(token)) fail(`mono:check must not carry review output ${token}`);
  }
  const bannedHeadings = {
    "templates/project.md": ["Lifecycle", "Документы", "План задач", "Ревью-гейт", "Текущий статус"],
    "templates/tech-spec.md": ["Skill contracts", "mono:check design", "Дизайн mono:check", "Дизайн mono:review"],
  };
  for (const [file, headings] of Object.entries(bannedHeadings)) for (const heading of headings) {
    if (read(file).split("\n").some((line) => /^#{1,6}\s+/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === heading)) fail(`${file}: forbidden workflow heading ${heading}`);
  }
  for (const file of ["skills/ship/SKILL.md", "templates/ship-output.md"]) if (read(file).includes("pr-created")) fail(`${file}: retired terminal status pr-created`);
  for (const file of ["skills/preflight/SKILL.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "CHANGELOG.md", "examples/consumer-dogfood.md"]) if (read(file).includes("`tiny` ->")) fail(`${file}: duplicate canonical review route`);
  const dispatch = read("skills/orchestrate/templates/orchestrator-dispatch.md");
  if (dispatch.includes("pass | deferred | not-run")) fail("dispatch duplicates the report's verification status dictionary");
  const report = read("skills/orchestrate/templates/orchestrator-report.md") + read("references/worker-contract.md");
  const records = fencedBlocks(report).filter((block) => block.trim().startsWith("{"));
  if (!records.length) fail("report must keep its JSON machine shapes");
  // surfaceRevision is numeric in both report and registry examples, not a
  // quoted placeholder. Parse the actual blocks, as the model-policy parser does.
  for (const block of records) {
    if (!block.includes('"surfaceRevision"')) continue;
    try {
      const value = JSON.parse(block.replaceAll("<repeat the dispatch pin, integer>", "1"));
      const record = value["<ISSUE-KEY>"] || value;
      if (!Number.isInteger(record.surfaceRevision)) fail("report surfaceRevision must be an integer");
    } catch (error) { fail(`report JSON shape: ${error.message}`); }
  }
}

function validateAe6Fixtures(mode = "all") {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mono-document-schema-"));
  const originals = new Map();
  const file = (name) => path.join(scratch, name);
  function change(name, transform) {
    const before = fs.readFileSync(file(name), "utf8"), after = transform(before);
    if (typeof after !== "string" || after === before) throw new Error(`AE6 mutation made no change: ${name}`);
    if (!originals.has(name)) originals.set(name, before);
    fs.writeFileSync(file(name), after);
    if (fs.readFileSync(file(name), "utf8") !== after) throw new Error(`AE6 mutation read-back failed: ${name}`);
  }
  function restore() {
    for (const [name, before] of originals) fs.writeFileSync(file(name), before);
    originals.clear();
  }
  let hookObservations;
  const check = () => {
    hookObservations ??= stageHookCases(scratch);
    const { digest, results } = hookObservations;
    return runNode([file("scripts/validate-workflow.mjs"), "--document-skeleton-only", "--ae6-hook-observations"], {
      cwd: scratch, input: JSON.stringify({ digest, results }), stdio: ["pipe", "pipe", "pipe"],
    });
  };
  function negative(label, mutate, expected) {
    const before = failures.length;
    try { mutate(); expectCommandFailure(label, check, expected); }
    finally { restore(); check(); }
    if (failures.length === before) console.log(`PASS AE6 ${label}: red, restored green`);
  }
  try {
    for (const name of ["skills", "agents", "references", "templates", "scripts", "evals/code-review", "AGENTS.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "CHANGELOG.md", "examples", "VERSION", ".claude-plugin", ".codex-plugin"]) {
      fs.cpSync(path.join(root, name), file(name), { recursive: true });
    }
    check();
    // Select prose by its section and paragraph shape, never its wording.
    // Prefixing contextual wording preserves the rule and works after a prior
    // editorial rewrite too; no baseline sentence is required by the fixture.
    for (const [name, heading] of [
      ["skills/implement/SKILL.md", "Как ты думаешь"],
      ["references/issue-only-lane.md", "Post-`ready` exit"],
      ["skills/orchestrate/references/orchestration.md", "Учёт цены"],
    ]) change(name, (text) => {
      const paragraph = documentSection(text, heading)?.join("\n").split(/\n\s*\n/)
        .map((block) => block.trim()).find((block) => /^\p{L}/u.test(block) &&
          !/^[A-Za-z][A-Za-z -]*:/.test(block) && /[.!?]$/.test(block));
      if (!paragraph) throw new Error(`AE6 missing prose paragraph: ${name} / ${heading}`);
      return text.replace(paragraph, "In this workflow, " + paragraph[0].toLowerCase() + paragraph.slice(1));
    });
    change("references/worker-contract.md", text => text.replace(/("question"\s*:\s*)(null|"(?:[^"\\]|\\.)*")/u,
      (_, field, value) => field + JSON.stringify("Reworded " + JSON.parse(value))));
    check();
    // Re-run the entire AE6 suite against already reworded documents. The
    // child still exercises every fixture; only recursive rehearsal stops.
    if (mode !== "source" && !process.argv.includes("--ae6-reworded-tree")) {
      runNode([file("scripts/validate-workflow.mjs"), "--ae6-fixtures", "--ae6-reworded-tree"], { cwd: scratch });
      console.log("PASS AE6 reworded tree: complete AE6 suite green");
    }
    restore(); check();
    if (mode === "reworded") return;
    console.log("PASS AE6 equivalent prose: skill, lane and cost rewordings green");
    negative("changed helper hook refuses an allowed scout", () => change("templates/stage-helper-hook.mjs",
      text => text + '\nprocess.exit(2);\n'), "stage helper hook fixture: allowed scout");
    for (const field of ["head", "phase_result"]) negative(`worker report missing top-level ${field}`,
      () => change("references/worker-contract.md", text => text.replace(new RegExp(`^  "${field}":\\s*[^\\n]+\\n`, "m"), "")),
      "worker report: missing mandatory machine field");
    negative("handbook rule target renamed", () => change("AGENTS.md", (text) => text.replace("## Change Discipline\n", "## Renamed fixture\n")), "HANDBOOK.md K-31:");
    negative("handbook required section removed", () => change("HANDBOOK.md", (text) => text.replace("## Gates\n", "")), "HANDBOOK.md: missing or duplicate required section Gates");
    negative("handbook target file missing", () => change("HANDBOOK.md", (text) => text.replace("AGENTS.md#change-discipline", "missing.md#change-discipline").replaceAll("AGENTS.md#change-discipline", "missing.md#change-discipline")), "HANDBOOK.md K-31:");
    negative("handbook rule removed", () => change("HANDBOOK.md", (text) => text.replace(/^- \*\*K-31\.[^\n]+\n/m, "")), "HANDBOOK.md: missing rule K-31");
    negative("handbook rule link removed", () => change("HANDBOOK.md", (text) => text.replace(/^(- \*\*K-31\.[^\n]*?)\[[^\]]+\]\([^)]+\)/m, "$1unlinked")), "HANDBOOK.md K-31: missing rule link");
    negative("handbook target heading fenced", () => change("AGENTS.md", (text) => text.replace("## Change Discipline\n", "~~~text\n## Change Discipline\n~~~\n")), "HANDBOOK.md K-31:");
    change("HANDBOOK.md", (text) => text.replace(/^(- \*\*K-31\.\*\* )/m, "$1In this pack, "));
    check(); restore(); check();
    console.log("PASS handbook rule prose rewording: green");
    change("scripts/russian-stages.mjs", text => text.replace(/(export const RUSSIAN_STAGES = )\[[^\]]*\]/, `$1${JSON.stringify([...RUSSIAN_STAGES, "review"])}`));
    change("skills/review/SKILL.md", text => text
      .replace(/^Read first:\n/m, "")
      .replace(/^Read now.*$/m, "Прочитай сразу:")
      .replace(/^1\. `AGENTS.md`\n/m, "")
      .replace(/^2\. `references\/contracts\/issue.md`\n/m, "")
      .replaceAll("`references/contracts/issue.md`", "the Issue contract")
      .replace(/^Read when.*$/m, "Прочитай, когда:\n- `<корень>/references/contracts/issue.md`: перед записью.")
      .replace(/(?<!<корень>\/)references\//g, "<корень>/references/")
      .replace(/^(- `[^`]+`) — /gm, "$1: "));
    check();
    const listedBudget = JSON.parse(runNode(["--input-type=module", "-e",
      `import { measureReadBudget } from ${JSON.stringify(file("scripts/read-budget.mjs"))}; console.log(JSON.stringify(measureReadBudget(${JSON.stringify(scratch)}, { skills: ["review"], includeConditional: false })));`]));
    if (listedBudget.files.some(entry => entry.path === "references/contracts/issue.md")) fail("listed Russian stage conditional contract leaked into mandatory read budget");
    restore(); check();
    console.log("PASS AE6 listed Russian stage: Russian tiers, no first AGENTS read, conditional contract and pack-root paths green");
    negative("unlisted stage with Russian read tiers", () => change("skills/review/SKILL.md", text => text
      .replace(/^Read now.*$/m, "Прочитай сразу:")
      .replace(/^Read when.*$/m, "Прочитай, когда:")), "Russian read tiers require a listed Russian stage");
    negative("unlisted stage without first AGENTS read", () => change("skills/review/SKILL.md", text => text.replace(/^1\. `AGENTS.md`\n/m, "")), "AGENTS.md must be the first eager read");
    negative("unlisted stage with colon condition", () => change("skills/review/SKILL.md", text => text.replace(/^(- `[^`]+`) — /m, "$1: ")), "conditional read needs a path and a condition");
    negative("unlisted stage with Russian pack-root path", () => change("skills/review/SKILL.md", text => text.replace("4. `references/readiness-gates.md`", "4. `<корень>/references/readiness-gates.md`")), "missing pack file <корень>/references/readiness-gates.md");
    negative("unlisted stage with conditional Issue contract", () => {
      change("scripts/validate-workflow.mjs", text => text.replace(
        'contractConsumers: ["skills/issue/SKILL.md", "skills/handoff/SKILL.md"]',
        'contractConsumers: ["skills/review/SKILL.md", "skills/handoff/SKILL.md"]'));
      change("skills/review/SKILL.md", text => text.replace(/^Read when.*$/m,
        "$&\n- `references/contracts/issue.md` — before fixture write."));
    }, "must read references/contracts/issue.md as its normative artifact source");
    negative("Handoff conditional Issue contract removed", () => change("skills/handoff/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/issue\.md`:[^\n]+\n/m, "")), "must read references/contracts/issue.md as its normative artifact source");
    negative("Discovery conditional PRD contract removed", () => change("skills/discovery/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/prd\.md`:[^\n]+\n/m, "")), "must read references/contracts/prd.md as its normative artifact source");
    negative("Idea conditional Project contract removed", () => change("skills/idea/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/project\.md`:[^\n]+\n/m, "")), "must read references/contracts/project.md as its normative artifact source");
    negative("required section removed", () => change("references/issue-only-lane.md", (text) => text.replace("### Post-`ready` exit\n", "")), "missing or duplicate section");
    for (const [, field, value] of LANE_FIELDS) {
      negative(`required lane field removed: ${field}`, () => change("references/issue-only-lane.md", (text) => text.replace(`${field} ${value}\n`, "")), `${field} missing or duplicate field`);
    }
    negative("protected destination weakened with headings and identifiers intact", () => {
      change("references/issue-only-lane.md", (text) => {
        const weakened = text.replace("Expansion destination: separate-follow-up-project", "Expansion destination: current-project");
        const structure = (body) => body.split("\n").filter((line) => /^#{1,6} /.test(line)).join("\n") + "\n" +
          [...body.matchAll(/^([A-Za-z][A-Za-z -]+):/gm)].map((match) => match[1]).join("\n");
        if (structure(text) !== structure(weakened)) throw new Error("AE6 weakening changed a heading or field identifier");
        return weakened;
      });
    }, "Expansion destination: dictionary mismatch");
    negative("arbitrary sentence pin", () => change("scripts/validate-workflow.mjs", (text) => text.replace(
      "\n  validateDocumentSkeleton();", '\n  assertIncludes("README.md", "This arbitrary sentence must never become a pin.");\n  validateDocumentSkeleton();')), "String pin outside MACHINE_TOKENS");
    negative("contract edited without fingerprint refresh", () => change("references/contracts/issue.md", (text) => text + "\nFixture edit.\n"), "fingerprint");
    negative("field donated by nested section", () => change("references/issue-only-lane.md", (text) => text.replace(
      "Expansion destination: separate-follow-up-project", "#### Nested fixture\n\nExpansion destination: separate-follow-up-project")), "Expansion destination: missing or duplicate field");
    negative("duplicate field", () => change("references/issue-only-lane.md", (text) => text.replace(
      "Promotion mode: forbidden", "Promotion mode: forbidden\nPromotion mode: forbidden")), "Promotion mode: missing or duplicate field");
    negative("forbidden template heading", () => change("templates/project.md", (text) => text.replace(
      "# Что\n", "# Lifecycle\n\n# Что\n")), "forbidden workflow heading Lifecycle");
    negative("report field removed", () => change("references/worker-contract.md", (text) => text.replace(
      /"question"\s*:\s*(?:null|"(?:[^"\\]|\\.)*")\s*,/u, "")), "missing mandatory machine field");
    negative("repair mode declaration removed with prose intact", () => change("skills/check/SKILL.md", (text) => text.replace(
      "- `repair`\n", "")), "Modes: missing or duplicate repair declaration");
    negative("tech mode declaration removed with prose intact", () => change("skills/check/SKILL.md", (text) => text.replace(
      "- `tech`\n", "")), "Modes: missing or duplicate tech declaration");
  } catch (error) {
    fail(`AE6 fixtures failed: ${error.message}\n${error.stdout || ""}\n${error.stderr || ""}`);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

// Named workflow steps are machine identifiers; ordinal changes are editorial.
function namedWorkflowStep(text, id) {
  const lines = text.split("\n");
  let start = -1, end = lines.length, count = 0;
  for (let index = 0; index < lines.length; index++) {
    const match = /^\d+\.\s+`([^`]+)`(?:\s|:|$)/.exec(lines[index]);
    if (match?.[1] === id) { count++; start = index; }
    else if (start >= 0 && /^\d+\.\s/.test(lines[index]) && end === lines.length) end = index;
  }
  return count === 1 ? lines.slice(start, end).join("\n") : null;
}
function validateCostCommandStructure() {
  const status = read("skills/orchestrate/SKILL.md");
  for (const [label, text, field] of [["orchestrator status", status, "Цена волны:"]]) {
    if (text === null) { fail(`${label}: missing or duplicate named step`); continue; }
    for (const token of ["scripts/wave-cost.mjs", field, "unavailable: <reason>"]) {
      requireMachineToken(token);
      if (!text.includes(token)) fail(`${label}: missing command operand ${token}`);
    }
  }
  if (exists("skills/mono-issue-intake")) fail("Retired skills/mono-issue-intake directory must be absent");
}
function validateMachineShapes() {
  function example(file, predicate) {
    const records = [];
    for (const block of fencedBlocks(read(file))) {
      if (!block.trim().startsWith("{")) continue;
      try { records.push(JSON.parse(block.replaceAll("<repeat the dispatch pin, integer>", "1"))); }
      catch { continue; }
    }
    const matches = records.filter(predicate);
    if (matches.length !== 1) { fail(`${file}: missing or duplicate machine example`); return null; }
    return matches[0];
  }
  function fields(record, required, label) {
    required.forEach(requireMachineToken);
    if (!record || required.some((field) => !Object.hasOwn(record, field))) fail(`${label}: missing mandatory machine field`);
  }
  const report = example("references/worker-contract.md", (value) => value.issue === "<ISSUE-KEY>" && Object.hasOwn(value, "stage"));
  fields(report, ["issue", "stage", "head", "phase_result", "status", "packVersion", "sourceCommit", "surfaceRevision", "branch", "changed_files", "tests", "verification_items", "question", "recommendation", "linear_mutations_pending", "certificate", "notes", "next"], "worker report");
  if (report) {
    fields(report.tests, ["run", "result"], "report tests");
    fields(report.verification_items?.[0], ["item", "status", "evidence"], "verification item");
    const status = report.verification_items?.[0]?.status;
    requireMachineToken("pass | deferred | not-run");
    if (status !== "pass | deferred | not-run") fail("verification item: closed status dictionary changed");
  }
}

validateReadme();
if (process.argv.includes("--handbook-only")) {
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Handbook sections and 34 rule links passed.");
  process.exit(0);
}

if (process.argv.includes("--issue-recovery-only")) {
  validateIssueDecisionSteps();
  validateIssueRecoveryStates();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Issue recovery validation passed."); process.exit(0);
}

if (process.argv.includes("--retired-adapters-only")) {
  validateRetiredAdapterReferenceAllowlist();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Retired adapter reference validation passed."); process.exit(0);
}

// Partial modes run their own subset in the original order and always exit.
const PARTIAL_MODES = ["--ae6-fixtures", "--document-skeleton-only", "--model-policy-only", "--model-policy-fixtures"];
if (PARTIAL_MODES.some((flag) => process.argv.includes(flag))) {
  if (!process.argv.includes("--ae6-fixtures") && !process.argv.includes("--document-skeleton-only") && !process.argv.includes("--model-policy-only") && !process.argv.includes("--model-policy-fixtures")) { validateReadBudget(); validateReadBudgetFixtures(); }
  failures.push(...checkModelPolicy(root));
  if (!process.argv.includes("--ae6-fixtures") && !process.argv.includes("--document-skeleton-only") && !process.argv.includes("--model-policy-only") && failures.length === 0) await validateModelPolicyFixtures();
  if (process.argv.includes("--model-policy-only") || process.argv.includes("--model-policy-fixtures")) {
    if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
    console.log("Model policy validation passed.");
    process.exit(0);
  }

  failures.push(...checkPlugin(root));
  validatePluginAgents();
  validateStageDelegation();
  validateStageDialogueRules();
  validateLandingSurface();
  validateDocumentSkeleton();
  validateCheckModeDeclaration();
  validateDocumentBoundaries();
  validateCostCommandStructure();
  validateMachineShapes();
  validateChangeSizeSync();
  if (process.argv.includes("--document-skeleton-only") || process.argv.includes("--ae6-fixtures")) {
    validateSkills();
    validateReadFirstTierContract();
    validateProjectUpdateSurface();







    validateArtifactContractParity();
    validateRepairAndRoutingContract();
    validateRegistryGateContract();
    validateCostTemplateFields();
    validateStatusTemplateFields();
    if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
    if (process.argv.includes("--ae6-fixtures")) validateAe6Fixtures();
    if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
    console.log("Document skeleton validation passed."); process.exit(0);
  }
}

function validateChangeSizeSync() {
  const handoff = read("skills/handoff/SKILL.md");
  const expectedTokens = [
    "scripts/change-size.mjs",
    LOCK_SUFFIX,
    ...LOCK_FILENAMES,
    SNAPSHOT_DIR,
    SNAPSHOT_SUFFIX,
    GENERATED_MARKER,
    GENERATED_ATTR,
    ...TEST_DIRS,
    ...TEST_PATTERNS,
    ...Object.entries(TSHIRT_THRESHOLDS).map(([size, limit]) => `\`${size}\` до ${limit}`),
  ];
  for (const token of expectedTokens) {
    if (!handoff.includes(token)) {
      fail(`skills/handoff/SKILL.md is out of sync with scripts/change-size.mjs: missing ${token}`);
    }
  }
}

function validateRecordReadbackFixtures() {
  try {
    runNode(["--test", "--test-name-pattern=MONO-357", "scripts/skills-records.test.mjs"]);
    console.log("PASS records fixtures: relative link wrappers, content then patch, invalid patch anchors");
  } catch (error) {
    fail(`Records read-back fixtures failed: ${error.message}\n${error.stdout || ""}\n${error.stderr || ""}`);
  }
}

// The full validation is a list of independent sections. Under MONO_TEST_SHARD
// (scripts/verify.mjs splits this check) a process runs its weighted share and
// records it, so the run can prove every section ran exactly once. Weights are
// seconds on a GitHub runner; MONO_SECTION_TIMINGS=<file> records actual ones.
const SECTIONS = [
  ["read-budget", 1, () => { validateReadBudget(); validateReadBudgetFixtures(); }],
  // Fixtures assume a policy that already passes its own check.
  ["model-policy", 24, async () => { const before = failures.length; failures.push(...checkModelPolicy(root)); if (failures.length === before) await validateModelPolicyFixtures("mutations"); }],
  ["model-consumers-gate-1", 20, () => validateModelPolicyFixtures("consumers-gate-1")],
  ["model-consumers-gate-2", 20, () => validateModelPolicyFixtures("consumers-gate-2")],
  ["model-consumers-rest", 16, () => validateModelPolicyFixtures("consumers-rest")],
  ["plugin", 1, () => failures.push(...checkPlugin(root))],
  ["plugin-agents", 1, validatePluginAgents],
  ["stage-delegation", 1, validateStageDelegation],
  ["stage-dialogue", 1, validateStageDialogueRules],
  ["landing-surface", 1, validateLandingSurface],
  ["document-skeleton", 1, () => { validateDocumentSkeleton(); validateChangeSizeSync(); }],
  ["check-mode", 1, validateCheckModeDeclaration],
  ["document-boundaries", 1, validateDocumentBoundaries],
  ["cost-command", 1, validateCostCommandStructure],
  ["machine-shapes", 1, validateMachineShapes],
  // Partial modes above intentionally do not load the scenario corpus.
  ["scenario-catalog", 1, () => { try { loadCatalog(path.join(root, "evals/scenarios/index.json")); } catch (error) { failures.push(error.message); } }],
  ["record-readback", 1, validateRecordReadbackFixtures],
  ["skills", 1, validateSkills],
  ["read-first-tier", 1, validateReadFirstTierContract],
  ["project-update", 1, validateProjectUpdateSurface],
  ["retired-adapters", 1, validateRetiredAdapterReferenceAllowlist],
  ["artifact-parity", 1, validateArtifactContractParity],
  ["repair-routing", 1, validateRepairAndRoutingContract],
  ["landing-behavior", 26, validateLandingBehavior],
  ["project-config-behavior", 1, validateProjectConfigBehavior],
  ["issue-only-lane", 12, validateIssueOnlyLaneBehavior],
  ["issue-owner", 4, validateIssueOwnerFixtures],
  ["issue-decision", 1, validateIssueDecisionSteps],
  ["issue-recovery", 5, validateIssueRecoveryStates],
  ["watcher-contamination", 1, validateWatcherContaminationBehavior],
  ["watcher-inactive-gate", 3, validateWatcherInactiveGateSpawnBehavior],
  ["watcher-v3", 9, validateWatcherV3Behavior],
  ["watcher-gate-ack", 1, validateWatcherGateAckBehavior],
  ["gate-ack-suppression", 1, validateGateAckSuppressionPredicate],
  ["compaction", 1, validateCompactionContract],
  ["registry-gate", 1, validateRegistryGateContract],
  ["cost-template", 1, validateCostTemplateFields],
  ["wave-cost", 1, validateWaveCostBehavior],
  ["ae6", 28, () => validateAe6Fixtures("source")],
  ["ae6-reworded", 28, () => validateAe6Fixtures("reworded")],
  ["status-template", 1, validateStatusTemplateFields],
];
const DOC_ONLY_DIFF_PATH = /^(?:AGENTS\.md|HANDBOOK\.md|README\.md|UPGRADING\.md|CHANGELOG\.md|SECURITY\.md|docs\/.+|changelog\.d\/.+|plans\/.+|references\/.+|skills\/.+\.md|templates\/.+\.md|examples\/.+|agents\/.+\.md)$/;
const FAST_SECTION_NAMES = new Set([
  "read-budget",
  "plugin",
  "plugin-agents",
  "stage-delegation",
  "stage-dialogue",
  "landing-surface",
  "document-skeleton",
  "check-mode",
  "document-boundaries",
  "cost-command",
  "machine-shapes",
  "scenario-catalog",
  "skills",
  "read-first-tier",
  "project-update",
  "retired-adapters",
  "artifact-parity",
  "repair-routing",
  "issue-decision",
  "compaction",
  "registry-gate",
  "cost-template",
  "status-template",
]);

function isLocalDocOnlyDiff() {
  try {
    const changed = new Set();
    let baseRef = null;
    for (const candidate of ["origin/main", "main"]) {
      const check = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (check.status === 0) { baseRef = candidate; break; }
    }
    if (baseRef) {
      const diff = spawnSync("git", ["diff", "--name-only", "--no-renames", "-z", `${baseRef}...HEAD`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (diff.status !== 0) return false;
      for (const file of (diff.stdout || "").split("\0")) if (file) changed.add(file);
    }
    const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "-z"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    if (status.status !== 0) return false;
    const entries = (status.stdout || "").split("\0");
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const file = entry.slice(3);
      if (file) changed.add(file);
      if (xy.includes("R") || xy.includes("C")) {
        const orig = entries[i + 1];
        if (orig) changed.add(orig);
        i += 1;
      }
    }
    if (changed.size === 0) return false;
    for (const file of changed) {
      if (!DOC_ONLY_DIFF_PATH.test(file)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function runParallelLocalShards(shardCount = 4) {
  const started = Date.now();
  const scriptFile = fileURLToPath(import.meta.url);
  const requested = Number(process.env.MONO_VERIFY_JOBS);
  const defaultJobs = Math.min(3, Math.max(2, Math.floor(os.availableParallelism() / 4)));
  const jobs = Math.min(shardCount, Number.isInteger(requested) && requested > 0 ? requested : defaultJobs);
  let next = 1;
  const failed = [];
  const runShard = (index) => new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptFile, "--full"], {
      cwd: root,
      env: { ...process.env, MONO_TEST_SHARD: `${index}/${shardCount}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("close", (code) => {
      if (code !== 0) failed.push({ index, code, out, err });
      resolve();
    });
    child.on("error", (error) => {
      failed.push({ index, code: 1, out, err: `${err}\n${error.message}` });
      resolve();
    });
  });
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next <= shardCount) {
      const index = next;
      next += 1;
      await runShard(index);
    }
  }));
  if (failed.length > 0) {
    failed.sort((a, b) => a.index - b.index);
    for (const item of failed) {
      console.error(`--- validate-workflow shard ${item.index}/${shardCount} failed (exit ${item.code}) ---`);
      if (item.out.trim()) console.error(item.out.trim());
      if (item.err.trim()) console.error(item.err.trim());
    }
    process.exit(1);
  }
  const sec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Mono workflow validation passed (${listSkillNames().length} skills checked across ${shardCount} parallel shards in ${sec}s).`);
  process.exit(0);
}

const wantsFast = process.argv.includes("--fast");
const wantsFull = process.argv.includes("--full");
const wantsSerial = process.argv.includes("--serial") || process.env.MONO_VERIFY_JOBS === "1";
const inShardOrCi = Boolean(process.env.MONO_TEST_SHARD || SECTION_TIMINGS || process.env.CI);
const autoDocOnlyFast = !wantsFast && !wantsFull && !inShardOrCi && isLocalDocOnlyDiff();

if (wantsFast || autoDocOnlyFast) {
  const started = Date.now();
  failures.push(...checkModelPolicy(root));
  for (const [name, , run] of SECTIONS) {
    if (!FAST_SECTION_NAMES.has(name)) continue;
    await run();
  }
  if (failures.length > 0) {
    console.error("Mono workflow fast validation failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  const sec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`Mono workflow fast validation passed (${listSkillNames().length} skills checked in ${sec}s${autoDocOnlyFast ? "; doc-only diff — pass --full for runtime fixtures" : ""}).`);
  process.exit(0);
}

if (!inShardOrCi && !wantsSerial) {
  if (failures.length > 0) {
    console.error("Mono workflow validation failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  await runParallelLocalShards(4);
}

const sectionTimings = {};
for (const { name, run } of shardSections(SECTIONS.map(([name, weight, run]) => ({ name, weight, run })))) {
  const started = Date.now();
  await run();
  sectionTimings[name] = Date.now() - started;
}
if (SECTION_TIMINGS) fs.writeFileSync(SECTION_TIMINGS, `${JSON.stringify(sectionTimings, null, 2)}\n`);

if (failures.length > 0) {
  console.error("Mono workflow validation failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`Mono workflow validation passed (${listSkillNames().length} skills checked).`);

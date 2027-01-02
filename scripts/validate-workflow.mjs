#!/usr/bin/env node

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verificationMount } from "./decision-storage.mjs";
import { resolveRole, roleDefaults, requiredPairings, SHORT_CLAUDE_MODEL } from "./runtime.mjs";
import { GREPTILE_MODES, packDefaults } from "./settings.mjs";
import { checkPlugin, resolveSkillPath } from "./validate-plugin.mjs";
import { measureReadBudget, readingPaths, READ_BUDGET_MAX_BYTES, DEPLOY_READ_BUDGET_MAX_BYTES, DELIVERY_SKILLS } from "./read-budget.mjs";
import { RUSSIAN_STAGES, isRussianStage } from "./russian-stages.mjs";
import { renderAgentDefinition } from "./agent-launch.mjs";
import { loadCatalog } from './skills-catalog.mjs';
import { isShard, shardSections } from './test-fixtures/shard.mjs';

let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
let failures = [];
const EXPECTED_SKILLS = [
  "delivery",
  "deploy",
  "design",
  "discovery",
  "handoff",
  "idea",
  "implementation",
  "orchestrator",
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
  const orchestrateDir = path.join(root, "skills", "orchestrator");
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
    if (file === "skills/orchestrator/SKILL.md") mainWords = words;
  }
  console.log(`Orchestrator word budget: SKILL.md ${mainWords}/${ORCHESTRATOR_MAIN_MAX_WORDS} words; total (${files.length} files) ${totalWords}/${ORCHESTRATOR_TOTAL_MAX_WORDS} words`);
  if (mainWords > ORCHESTRATOR_MAIN_MAX_WORDS) {
    console.warn(`warning: skills/orchestrator/SKILL.md exceeds ${ORCHESTRATOR_MAIN_MAX_WORDS} words (${mainWords})`);
  }
  if (totalWords > ORCHESTRATOR_TOTAL_MAX_WORDS) {
    console.warn(`warning: skills/orchestrator/ total exceeds ${ORCHESTRATOR_TOTAL_MAX_WORDS} words (${totalWords})`);
  }
}

function validateReadBudget() {
  try {
    const budget = measureReadBudget(root);
    for (const entry of budget.files) console.log(`read-budget ${entry.bytes} bytes ${entry.path}`);
    for (const warning of budget.warnings) console.warn(`warning: ${warning}`);
    console.log(`Read budget: ${budget.bytes} bytes / ~${budget.approximate_tokens} tokens; ceiling ${READ_BUDGET_MAX_BYTES} bytes`);
    if (!budget.within_ceiling) console.warn("warning: Delivery reading corpus exceeds the byte ceiling");
    const deployBudget = measureReadBudget(root, { skills: ["deploy"] });
    for (const warning of deployBudget.warnings) console.warn(`warning: ${warning}`);
    if (!deployBudget.within_ceiling) console.warn(`warning: Deploy reading corpus exceeds ${DEPLOY_READ_BUDGET_MAX_BYTES} bytes`);
    for (const stage of RUSSIAN_STAGES) {
      const stageBudget = measureReadBudget(root, { skills: [stage], includeConditional: false });
      console.log(`${stage} mandatory read budget: ${stageBudget.bytes} bytes`);
      for (const warning of stageBudget.warnings) console.warn(`warning: ${warning}`);
      if (stageBudget.bytes > 20_480) console.warn(`warning: ${stage} mandatory reading corpus exceeds 20 KB`);
      if (stage !== "orchestrator" && stageBudget.files.some(entry => /^(?:skills\/orchestrator\/references\/|references\/orchestration(?:-[a-z]+)?\.md$)/.test(entry.path))) console.warn(`warning: ${stage} eagerly reads orchestration policy`);
    }
  } catch (error) { console.warn(`warning: Read budget: ${error.message}`); }
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) {
    if (/skills\/orchestrator\/references\/|orchestration(?:-[a-z]+)?\.md/.test(read(`skills/${skill}/SKILL.md`))) console.warn(`warning: ${skill}: phase names orchestrator reference`);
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
  fixture("Implement actual mandatory inputs and byte total", () => {
    const expected = ["skills/implementation/SKILL.md", "skills/implementation/references/start.md", "references/execution-quality.md"].sort();
    const budget = measureReadBudget(root, { skills: ["implementation"], includeConditional: false });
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
      ["mandatory", base.replace("Read when:", "3. `<pack-root>/references/large.md`\n\nRead when:")],
      ["conditional", base + "- `<pack-root>/references/large.md` — even if never true.\n"],
      ["inline", base + "\nBefore proceeding, read\n[large](../../references/large.md).\n"],
      ["plain-path", base + "\nFollow <pack-root>/references/large.md.\n"],
      ["inline-tier", base + "\nRead when: `<pack-root>/references/large.md` — condition.\n"],
    ]) fixture(`${label} overrun succeeds in verification and retains the composition`, () => {
      write("skills/delivery/SKILL.md", text);
      const result = spawnSync(process.execPath, [path.join(root, "scripts/read-budget.mjs"), "--root", scratch, "--advisory", "--json"], { encoding: "utf8" });
      require(result.status === 0, `expected advisory success, got ${result.status}: ${result.stderr}`);
      const budget = JSON.parse(result.stdout);
      require(!budget.within_ceiling && budget.files.some((entry) => entry.path === "references/large.md"), "overrun omitted from the measured composition");
      write("skills/delivery/SKILL.md", base);
    });
    fixture("verification warns on a read-budget overrun and succeeds", () => {
      write("skills/delivery/SKILL.md", base + "- `<pack-root>/references/large.md` — even if never true.\n");
      const result = spawnSync(process.execPath, [path.join(root, "scripts/read-budget.mjs"), "--root", scratch, "--advisory"], { encoding: "utf8" });
      write("skills/delivery/SKILL.md", base);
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
      write("skills/delivery/large.md", "x".repeat(READ_BUDGET_MAX_BYTES));
      write("skills/delivery/SKILL.md", base + "- `large.md` — conditional.\n");
      require(!measureReadBudget(scratch).within_ceiling, "bare list entry omitted");
      write("skills/delivery/SKILL.md", base);
    });
    fixture("missing reading input warns without failing", () => {
      write("references/nested.md", "Read `references/missing.md`.\n");
      const budget = measureReadBudget(scratch);
      require(budget.warnings.some((item) => item.includes("missing reading input")), "missing input must emit a warning");
      write("references/nested.md", "Read `references/shared.md`.\n");
    });
    fixture("state file ledger.md is skipped cleanly in orchestrator read budget", () => {
      const budget = measureReadBudget(root, { skills: ["orchestrator"] });
      require(!budget.files.some((entry) => entry.path.endsWith("/ledger.md") || entry.path === "ledger.md"), "state file ledger.md must not enter pack files");
      require(!budget.warnings.some((item) => item.includes("ledger.md")), `ledger.md must not emit a warning: ${budget.warnings.join("; ")}`);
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
      const missingLocal = measureReadBudget(scratch, { skills: ["idea"], includeConditional: false });
      require(missingLocal.warnings.some((item) => item.includes("missing reading input")), "missing local input must warn instead of falling back to pack references");
      require(!missingLocal.files.some((entry) => entry.path === "references/examples.md"), "missing local input fell back to pack references");
    });

  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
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
  const now = /^(?:Read now|Прочитай сразу)(?:\s|:|$).*$/m.exec(text);
  const first = now ?? /^Read first:.*$/m.exec(text);
  if (!first) return { paths: [], malformedLines: [] };
  const paths = [];
  const malformedLines = [];
  const when = /^(?:Read when|Прочитай, когда)(?:\s|:|$)/m.exec(text.slice(first.index + first[0].length));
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

function conditionalReadPaths(line) {
  const entry = /^-((?:\s+`[^`]+`,?)+)\s*(?:—|:)\s+\S/.exec(line);
  return entry ? [...entry[1].matchAll(/`([^`]+)`/g)].map(match => match[1]) : null;
}

function validateReadFirstPath(referencedPath, from = "") {
  if (referencedPath === "AGENTS.md") return exists("AGENTS.md");
  if (/^(https?:|\/)/.test(referencedPath)) return false;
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

const PLUGIN_SCOUTS = ["linear-scout", "code-scout", "web-scout"];
const PLUGIN_AGENTS = [
  ...PLUGIN_SCOUTS.map(name => [name, "scout"]),
  ["idea", "stage-idea"],
  ["research", "stage-research"],
  ["discovery", "stage-discovery"],
  ["design", "stage-design"],
  ["tech-evaluation", "stage-tech-evaluation"],
  ["handoff", "stage-handoff"],
  ["qa", "qa"],
];
function pluginAgentFaults(text, name, role) {
  const allowed = name === "web-scout"
    ? ["name", "description", "model", "effort", "tools", "disallowedTools"]
    : ["name", "description", "model", "effort"];
  const roleDefaults = packDefaults(root).models.roles[role];
  const expectedRoute = name === "web-scout" ? roleDefaults.web : roleDefaults.claude;
  const header = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!header) return ["missing agent frontmatter"];
  const lines = header[1].split("\n"), keys = lines.map(line => /^([A-Za-z][A-Za-z0-9_-]*):\s*.+$/.exec(line)?.[1]);
  if (keys.some(key => !allowed.includes(key)) || new Set(keys).size !== keys.length) return ["unknown, duplicate or malformed agent field"];
  const fields = parseFrontmatter(text), errors = [];
  if (fields.name !== name || !fields.description || fields.description.length < 20) errors.push("agent name/description invalid");
  if (fields.model !== expectedRoute.model || fields.effort !== expectedRoute.effort) errors.push(`agent model/effort must match ${role} default`);
  if (name === "web-scout") {
    const list = value => (value ?? "").split(",").map(s => s.trim()).filter(Boolean);
    if (list(fields.tools).some(tool => !["WebSearch", "WebFetch"].includes(tool))) errors.push("web-scout tools must stay within quarantine whitelist");
    if (list(fields.disallowedTools).some(tool => ["WebSearch", "WebFetch"].includes(tool))) errors.push("web-scout disallowedTools must not deny quarantine tools");
  }
  if (!text.slice(header[0].length).trim()) errors.push("agent body missing");
  return errors;
}

// MONO-239: agent rules stay prose/review; only structure and exact names/flags are pinned.
const STAGE_VOICE_FILES = [
  "skills/research/references/run.md", "skills/discovery/references/helpers.md",
  "skills/tech-evaluation/references/helpers.md", "skills/handoff/references/review.md",
  "skills/orchestrator/references/stages.md",
];

function validateStageDelegation() {
  const launchReference = "second-voice.md";
  requireMachineToken(launchReference);
  for (const file of STAGE_VOICE_FILES) {
    if (!read(file).includes(launchReference)) fail(`${file}: missing shared Second Voice launch reference`);
  }
  // Skeleton replaces the deleted mode-heading and provenance pins. Meaning
  // (Idea exclusion, owner-session boundary, two start cases) remains in review.
  const section = documentSection(read("references/owner-dialog.md"), "Владелец из задания запуска");
  for (const token of ["Idea", "by=owner", "by=orchestrator"]) {
    requireMachineToken(token);
    if (!section?.join("\n").includes(token)) fail(`owner-dialog launch-context skeleton missing ${token}`);
  }
  console.log("PASS stage delegation: shared Second Voice launch and owner-dialog skeleton");
}

function validateStageDialogueRules() {
  // Former host-tool presence pins are retired. References route every stage to
  // one dialogue owner; native text fixtures enforce the no-window invariant.
  for (const stage of ["idea", "research", "discovery", "design", "tech-evaluation", "handoff", "orchestrator"]) {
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
  for (const [name, role] of PLUGIN_AGENTS) {
    const file = `agents/${name}.md`;
    if (!exists(file)) { fail(`Missing plugin agent: ${file}`); continue; }
    const text = read(file);
    for (const error of pluginAgentFaults(text, name, role)) fail(`${file}: ${error}`);
    for (const field of ["hooks", "mcpServers", "permissionMode", ...(name === "web-scout" ? [] : ["tools", "disallowedTools"]), "unknownField"]) {
      const altered = text.replace("---\n", `---\n${field}: forbidden\n`);
      if (!pluginAgentFaults(altered, name, role).length) fail(`${file}: forbidden-field fixture ${field} passed`);
    }
    if (name === "web-scout") {
      if (!pluginAgentFaults(text.replace(/^tools: .*$/m, "tools: WebSearch, Bash"), name, role).length)
        fail(`${file}: quarantine whitelist tool fixture passed`);
      if (!pluginAgentFaults(text.replace(/^disallowedTools: .*$/m, "disallowedTools: WebSearch"), name, role).length)
        fail(`${file}: quarantine disallowedTools contradiction fixture passed`);
      if (!pluginAgentFaults(text.replace(/^model: .*$/m, "model: sonnet"), name, role).length)
        fail(`${file}: web-scout stale model fixture passed`);
      if (!pluginAgentFaults(text.replace(/^effort: .*$/m, "effort: medium"), name, role).length)
        fail(`${file}: web-scout stale effort fixture passed`);
    }
    for (const field of ["model", "effort"]) {
      if (!pluginAgentFaults(text.replace(new RegExp(`^${field}: .*$`, "m"), `${field}: inherit`), name, role).length) fail(`${file}: fixed route fixture passed`);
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

    if (!/^(?:Read first:|Read now:|Прочитай сразу:|Прочитай, когда:)/m.test(text)) fail(`${relativePath} missing Read first section`);

    const { paths: readFirstPaths, malformedLines } = extractReadFirstEntries(text, relativePath);
    for (const malformedLine of malformedLines) {
      fail(`${relativePath} has malformed Read first entry: ${malformedLine}`);
    }
    for (const referencedPath of readFirstPaths) {
      if (!validateReadFirstPath(referencedPath, relativePath)) {
        fail(`${relativePath} has broken Read first path: ${referencedPath}`);
      }
    }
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
  const artifacts = {
    project: {
      prefix: "PC",
      contractPath: "references/contracts/project.md",
      templatePath: "templates/project.md",
      contractFingerprint: "2c363817ec02d8ed3a2548cfcf8d2b3c149de62bd530a88d472f634bc3a0054f",
      contractConsumers: [
        "skills/idea/SKILL.md",
        "skills/handoff/SKILL.md",
      ],
    },
    prd: {
      prefix: "PR",
      contractPath: "references/contracts/prd.md",
      templatePath: "templates/prd.md",
      contractFingerprint: "a55a2a41399f89f1e83ddbc39bbdf5ca2daf98fc1b4611bbae2320f7a37ae234",
      contractConsumers: [
        "skills/discovery/SKILL.md",
        "skills/handoff/SKILL.md",
        "skills/ship/SKILL.md",
      ],
    },
    "tech-spec": {
      prefix: "TS",
      contractPath: "references/contracts/tech-spec.md",
      templatePath: "templates/tech-spec.md",
      contractFingerprint: "e5a491b9f1eca23be8fced70188a616175adea1905a9be14173d729483d1c506",
      contractConsumers: [
        "skills/handoff/SKILL.md",
        "skills/ship/SKILL.md",
      ],
    },
    issue: {
      prefix: "IS",
      contractPath: "references/contracts/issue.md",
      templatePath: "templates/issue.md",
      contractFingerprint: "185ec903d8a8ae3f4a65818655bc446988f371a111fb7dae2e18ac21bf0b2fb0",
      contractConsumers: ["skills/handoff/SKILL.md"],
    },
  };

  if (!exists(indexPath)) {
    fail(`Missing artifact contract index: ${indexPath}`);
    return;
  }

  const index = read(indexPath);
  const definedIds = new Map();

  for (const [artifact, config] of Object.entries(artifacts)) {
    const contractLink = `[${artifact}](contracts/${artifact}.md)`;
    if (!index.includes(contractLink)) fail(`${indexPath} missing contract link ${contractLink}`);

    if (!exists(config.contractPath)) {
      fail(`Missing artifact contract: ${config.contractPath}`);
      continue;
    }

    const contract = read(config.contractPath);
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
    const relativeTemplatePath = `../../${config.templatePath}`;
    const templateLink = `[${config.templatePath}](${relativeTemplatePath})`;
    if (!contract.includes(templateLink)) fail(`${config.contractPath} must link ${config.templatePath}`);
    if (contract.includes("```")) fail(`${config.contractPath} must link templates instead of copying fenced template content`);

    const rulePattern = new RegExp(`^## (${config.prefix}-\\d{3}) — .+$`, "gm");
    const ruleIds = [];
    for (const match of contract.matchAll(rulePattern)) {
      const ruleId = match[1];
      if (definedIds.has(ruleId)) {
        fail(`Duplicate artifact contract rule ID ${ruleId} in ${definedIds.get(ruleId)} and ${config.contractPath}`);
      } else {
        definedIds.set(ruleId, config.contractPath);
        ruleIds.push(ruleId);
      }
    }
    if (!ruleIds.length) fail(`${config.contractPath} defines no ${config.prefix}-* rule IDs`);
    for (const [idx, ruleId] of [...ruleIds].sort().entries()) {
      const expectedRuleId = `${config.prefix}-${String(idx + 1).padStart(3, "0")}`;
      if (ruleId !== expectedRuleId) fail(`${config.contractPath}: expected sequential rule ID ${expectedRuleId}, got ${ruleId}`);
    }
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
    ["issue-only-body-edit", "mono:idea"],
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

    const configPath = path.join(repo, ".agents", "mono.config.json");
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

    // MONO-1492: legacy issueOnlyLane is accepted silently without errors or warnings.
    for (const lane of [{ enabled: true, ownerPrincipal: "user_abc123" }, { enabled: true }, { enabled: false }, { enabled: "false" }, { enabled: true, ownerPrincipal: "  " }]) {
      config.issueOnlyLane = lane;
      fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      const output = runNode(["scripts/project-config.mjs", "--repo", repo, "--check"]);
      if (/issueOnlyLane/.test(output)) fail(`project-config --check must accept issueOnlyLane ${JSON.stringify(lane)} silently`);
    }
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
      fs.readFileSync(path.join(jsonMigrationRepo, ".agents", "mono.config.json"), "utf8")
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

// MONO-43: the stage-report contract has one home per fact. The certificate
// lives in `certificate` and is referenced, never copied, from a queued
// mutation; the `verification_items` semantics and status enum are stated
// once in the report template and pointed at from the dispatch template.

function costTemplateFieldFaults(surfaces) {
  const faults = [];
  const statusSlice = boundedSlice(
    "skills/orchestrator/templates/orchestrator-brief.md",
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
    brief: read("skills/orchestrator/templates/orchestrator-brief.md"),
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

function validateStatusTemplateFields() {
  // Existing template field labels are structure. Agent-facing wording and
  // the order in which an agent presents the blocks are reviewed as text.
  const file = "skills/orchestrator/templates/orchestrator-brief.md";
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
  const { paths } = extractReadFirstEntries(read("skills/deploy/SKILL.md"), "skills/deploy/SKILL.md");
  if (!paths.includes("references/project-update.md")) {
    fail("skills/deploy/SKILL.md must read its short project-update reference");
  }

  // The orchestrator publishes project updates too, so the template must sit in
  // its deferred read ladder. extractReadFirstEntries parses tier-1 entries
  // only, so this is a substring check on the tier-2 slice between the
  // "Read when" heading and the tier rule.
  const orchestrateSurface = "skills/orchestrator/SKILL.md";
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
const REVIEW_ROUND_ROLES = ["code-review"];
// The legacy autoreview role keeps its routes in its policy effort cell (old pins must re-resolve byte for byte).
const LEGACY_REVIEW_EFFORT = [...REVIEW_ROUTES].map(([key, effort]) => `${key === "risky with critical escalation" ? "riskyCritical" : key}: ${effort}`).join("; ");
const NORMATIVE_MODEL_SECTIONS = [
  ["references/lifecycle.md", "Доставка", REVIEW_ROUND_ROLES],
  ["references/install.md", "Project Policy", REVIEW_ROUND_ROLES],
];

function executableModelIds(text) {
  // Deliberately independent of table contents: old and fabricated ids count.
  return [...text.matchAll(/\b(?:claude|gpt)-[a-z0-9]+(?:[.-][a-z0-9]+)*\b/gi)]
    .map((match) => match[0])
    .filter((token) => /\d/.test(token) && !/^claude-code-/i.test(token) && !MODEL_ENUM_ALLOWLIST.has(token));
}

function versionedModelIds(text) {
  // Hardcoded versioned model ids across all three families (hyphen, dot, or space separated,
  // including short Claude tier names with digits), excluding CLI names such as claude-code-2.1.0.
  const pattern = /(?<![a-z0-9])(?:(?:claude|gpt|gemini)(?:[-.][a-z0-9]+)+|(?:opus|sonnet|haiku|fable)[-.\s]+\d+(?:[.-][a-z0-9]+)*|(?:claude|gpt|gemini)\s+(?:(?:opus|sonnet|haiku|fable)\s+)?\d+(?:[.-][a-z0-9]+)*)/gi;
  return [...text.matchAll(pattern)]
    .map((match) => match[0])
    .filter((token) => /\d/.test(token) && !/^claude-code-/i.test(token));
}

// Unversioned live/latest model names allowed in defaults, policy and agent headers:
// live Claude names (opus, sonnet, haiku, fable) or any unversioned family-prefixed name
// (gpt-latest, claude-latest, gemini-latest, gemini-helium, etc.); rejects version digits.
function isPolicyModelId(value) {
  return typeof value === "string" && !/\d/.test(value) &&
    (SHORT_CLAUDE_MODEL.test(value) || /^(?:claude|gpt|gemini)-[a-z]+(?:-[a-z]+)*$/u.test(value));
}

function isModelId(value) {
  if (isPolicyModelId(value)) return true;
  if (/\s/.test(value)) return false;
  const ids = versionedModelIds(value);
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
      ? !hosts || !isPolicyModelId(hosts[1]) || !isPolicyModelId(hosts[2]) : !isPolicyModelId(model)) throw new Error(`invalid model id for ${role}: ${model}`);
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
  for (const section of ["Ревьюер и автор", "Переопределения продукта", "Граница применения", "Самопроверка оркестратора", "Доказательства запуска"]) {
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
    for (const id of versionedModelIds(body(SETTINGS_DEFAULTS_PATH))) errors.push(`${SETTINGS_DEFAULTS_PATH}: versioned model id forbidden: ${id}`);
    for (const [role, spec] of Object.entries(defaults.models.roles)) {
      for (const family of Object.keys(defaults.models.families)) {
        const route = spec[family];
        if (!route) continue;
        if (role === "orchestrator" ? route.model !== "session-selected" : !isPolicyModelId(route.model))
          errors.push(`${SETTINGS_DEFAULTS_PATH}: invalid or versioned model for ${role}.${family}: ${route.model}`);
      }
      if (spec.web) {
        if (!isPolicyModelId(spec.web.model))
          errors.push(`${SETTINGS_DEFAULTS_PATH}: invalid or versioned model for ${role}.web: ${spec.web.model}`);
        if (!MODEL_EFFORTS.includes(spec.web.effort))
          errors.push(`${SETTINGS_DEFAULTS_PATH}: invalid effort for ${role}.web: ${spec.web.effort}`);
      }
    }
    for (const id of versionedModelIds(body(MODEL_POLICY_PATH))) errors.push(`${MODEL_POLICY_PATH}: versioned model id forbidden: ${id}`);
    for (const [role, entry] of roles) {
      const cells = defaultsPolicyCells(defaults, role);
      if (cells.model !== entry.model || cells.effort !== entry.effort) errors.push(`${MODEL_POLICY_PATH}: role ${role} differs from ${SETTINGS_DEFAULTS_PATH}`);
    }
    const agentFiles = fs.readdirSync(path.join(base, "agents")).filter((name) => name.endsWith(".md")).sort().map((name) => `agents/${name}`);
    for (const file of agentFiles) {
      const text = body(file);
      for (const id of versionedModelIds(text)) errors.push(`${file}: versioned model id forbidden: ${id}`);
      const rawFields = parseFrontmatter(text);
      if (!isPolicyModelId(rawFields.model)) errors.push(`${file}: invalid or versioned model in frontmatter: ${rawFields.model}`);
    }
    const agentTemplates = PLUGIN_AGENTS.map(([name, role]) => [name, `agents/${name}.md`, role]);
    for (const [name, file, role] of agentTemplates) {
      const expected = name === "web-scout" ? defaults.models.roles[role].web : defaults.models.roles[role].claude;
      const rawFields = parseFrontmatter(body(file));
      if (rawFields.model !== expected.model || rawFields.effort !== expected.effort)
        errors.push(`${file}: ${role} model/effort differs from ${SETTINGS_DEFAULTS_PATH}`);
      const route = name === "web-scout" ? expected : resolveRole(role, {}, { packRoot: base, host: "claude-code" });
      const fields = parseFrontmatter(renderAgentDefinition(body(file), route));
      if (fields.model !== expected.model || fields.effort !== expected.effort)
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
  const deliveryFile = "skills/delivery/SKILL.md";
  binding("skills/review/references/code.md", body("skills/review/references/code.md"), REVIEW_ROUND_ROLES);
  const delivery = body(deliveryFile);
  const reviewStep = modelSection(delivery, "Порядок работы") ?? "";
  binding(deliveryFile, reviewStep, REVIEW_ROUND_ROLES);
  binding("skills/orchestrator/SKILL.md", body("skills/orchestrator/SKILL.md"), ["orchestrator"]);
  const orchestrationFile = "skills/orchestrator/references/stages.md";
  const dispatchFile = "skills/orchestrator/references/dispatch.md";
  const dispatchPolicy = body(dispatchFile);
  const voiceFile = "references/second-voice.md";
  binding(voiceFile, body(voiceFile), ["second-voice"]);
  binding(dispatchFile, dispatchPolicy, ["worker-default", "worker-claude", "worker-complex"]);
  // Worker and Second Voice efforts cannot be copied into their consumers.
  for (const file of ["skills/orchestrator/references/orchestration.md", orchestrationFile, dispatchFile, "skills/orchestrator/references/delivery.md", "skills/orchestrator/SKILL.md", "skills/orchestrator/templates/orchestrator-brief.md", "skills/orchestrator/templates/orchestrator-report.md"]) {
    const literalEffort = /(?:model_reasoning_effort\s*=\s*["']?|--effort\s+|(?:at|both sides at)\s+)(?:low|medium|high|xhigh)\b/i;
    if (literalEffort.test(body(file))) errors.push(`${file}: worker/Second Voice effort literal outside policy`);
  }
  const registryFile = "skills/orchestrator/templates/orchestrator-report.md";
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
  for (const file of [MODEL_POLICY_PATH, "skills/orchestrator/SKILL.md", "skills/orchestrator/templates/orchestrator-brief.md"]) {
    const status = body(file).split(statusLabel)[1]?.split(/[»\n]/)[0].trim().replace(/\.$/, "") || "";
    const values = status.split("|").map((value) => value.trim());
    if (values.length !== statusValues.length || values.some((value, index) => value !== statusValues[index])) errors.push(`${file}: invalid informational orchestrator status field`);
  }
  return errors;
}

async function validateModelPolicyFixtures() {
  const scratch = fs.mkdtempSync(path.join(fixtureScratchParent(), "mono-model-policy-"));
  try {
    for (const name of ["skills", "agents", "references", "templates", "scripts", "AGENTS.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "VERSION"]) {
      fs.cpSync(path.join(root, name), path.join(scratch, name), { recursive: true });
    }
    fs.mkdirSync(path.join(scratch, '.agents'), { recursive: true });
    fs.copyFileSync(path.join(root, '.agents/mono.config.json'), path.join(scratch, '.agents/mono.config.json'));
    const check = () => {
      const errors = checkModelPolicy(scratch);
      if (errors.length) {
        const error = new Error(errors.join("\n"));
        error.stderr = errors.join("\n");
        throw error;
      }
    };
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
    const unversioned = (family, variant) => [family, "fixture", variant].join("-");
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
    const productConfig = JSON.parse(fs.readFileSync(file('.agents/mono.config.json'), 'utf8'));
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
    change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, unversioned("gpt", "a")));
    check();
    console.log("PASS model-policy AE1: changed cell, unchanged fixtures");
    restore(); check();
    // Unversioned live names work across all families (Claude opus/sonnet/haiku/fable, Gemini gemini-helium, latest aliases).
    for (const liveClaude of ["sonnet", "haiku", "fable"]) {
      change(MODEL_POLICY_PATH, (text) => cell(text, "worker-claude", 1, liveClaude));
      check();
      restore();
    }
    change(MODEL_POLICY_PATH, (text) => cell(text, "scout", 1, "claude-code: opus; codex: gpt-latest"));
    for (const scout of ["linear-scout", "code-scout"]) change(`agents/${scout}.md`, (text) => text.replace(/^model: sonnet$/m, "model: opus"));
    check(); restore(); check();
    change(SETTINGS_DEFAULTS_PATH, (text) => {
      const settings = JSON.parse(text);
      settings.models.roles["worker-default"].antigravity.model = "gemini-helium";
      return `${JSON.stringify(settings, null, 2)}\n`;
    });
    change(MODEL_POLICY_PATH, (text) => text.replace("gemini-latest", "gemini-helium"));
    check(); restore(); check();
    console.log("PASS model-policy unversioned live names accepted (Claude + Gemini)");
    // A role default or the Claude scout front matter kept on one side only is a second authority.
    function negativeEarly(label, mutate, expected) {
      try { mutate(); expectCommandFailure(label, check, expected); } finally { restore(); check(); }
      console.log(`PASS model-policy ${label}: red (${expected}), restored green`);
    }
    negativeEarly("table without defaults file", () => change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, unversioned("gpt", "c")), { sync: false }),
      `${MODEL_POLICY_PATH}: role worker-default differs from ${SETTINGS_DEFAULTS_PATH}`);
    negativeEarly("defaults file without table", () => change(SETTINGS_DEFAULTS_PATH, (text) => {
      const settings = JSON.parse(text);
      const worker = settings.models.roles["worker-complex"];
      worker[worker.defaultFamily].effort = "max";
      return `${JSON.stringify(settings, null, 2)}\n`;
    }),
      `${MODEL_POLICY_PATH}: role worker-complex differs from ${SETTINGS_DEFAULTS_PATH}`);
    negativeEarly("web-scout frontmatter model drift", () => change("agents/web-scout.md",
      (text) => text.replace(/^model: opus$/m, "model: sonnet")),
      `agents/web-scout.md: scout model/effort differs from ${SETTINGS_DEFAULTS_PATH}`);
    negativeEarly("web-scout frontmatter effort drift", () => change("agents/web-scout.md",
      (text) => text.replace(/^effort: high$/m, "effort: medium")),
      `agents/web-scout.md: scout model/effort differs from ${SETTINGS_DEFAULTS_PATH}`);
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
      text => cell(text, "idea-helper", 1, `codex: ${unversioned("gpt", "only")}`)), "invalid model id for idea-helper");
    negative("idea-helper malformed host model", () => change(MODEL_POLICY_PATH,
      text => cell(text, "idea-helper", 1, `claude-code: invalid; codex: ${unversioned("gpt", "valid")}`)), "invalid model id for idea-helper");
    negative("scout invalid host effort", () => change(MODEL_POLICY_PATH,
      text => cell(text, "scout", 2, "claude-code: high; codex: high")), "invalid effort source for scout");
    negative("scout missing host", () => change(MODEL_POLICY_PATH,
      text => cell(text, "scout", 1, "sonnet")), "invalid model id for scout");
    negative("orchestrator concrete model rejected", () => change(MODEL_POLICY_PATH,
      (text) => cell(text, "orchestrator", 1, unversioned("claude", "orchestrator"))), "invalid model id for orchestrator");
    for (const [family, defaultsKey, policyRole] of [
      ["claude", "claude", "worker-claude"],
      ["gpt", "gpt", "worker-default"],
      ["gemini", "antigravity", null],
    ]) {
      const versioned = fabricated(family, "ver");
      negative(`versioned ${family} in settings-defaults.json`, () => change(SETTINGS_DEFAULTS_PATH, (text) => {
        const settings = JSON.parse(text);
        settings.models.roles["worker-default"][defaultsKey].model = versioned;
        return `${JSON.stringify(settings, null, 2)}\n`;
      }), `${SETTINGS_DEFAULTS_PATH}: versioned model id forbidden: ${versioned}`);
      negative(`versioned ${family} in model-policy.md`, () => change(MODEL_POLICY_PATH, (text) =>
        policyRole ? cell(text, policyRole, 1, versioned) : text.replace("gemini-latest", versioned), { sync: false }),
        policyRole ? `invalid model id for ${policyRole}: ${versioned}` : `${MODEL_POLICY_PATH}: versioned model id forbidden: ${versioned}`);
      negative(`versioned ${family} in agents/research.md`, () => change("agents/research.md",
        (text) => text.replace(/^model: opus$/m, `model: ${versioned}`)), `agents/research.md: versioned model id forbidden: ${versioned}`);
    }
    const versionedVoice = fabricated("gpt", "voice");
    negative("versioned second-voice in model-policy.md names model", () => change(MODEL_POLICY_PATH,
      (text) => cell(text, "second-voice", 1, versionedVoice), { sync: false }),
      `invalid model id for second-voice: ${versionedVoice}`);
    // Tool version strings like claude-code-2.1.0 are not model versions; dot/space/underscore/tier variants are caught.
    change(MODEL_POLICY_PATH, (text) => `${text}\nCLI: claude-code-2.1.0\n`, { sync: false });
    check(); restore(); check();
    for (const [label, sample] of [
      ["dot-separated gpt", ["gpt", "6.2-sol"].join(".")],
      ["versioned tier opus", ["opus", "5", "5"].join("-")],
      ["spaced Claude Opus", ["Claude", "Opus", "5.6"].join(" ")],
      ["underscore-prefixed gpt", ["openai", ["gpt", "6.3", "astra"].join("-")].join("_")],
    ]) {
      negative(`versioned variant ${label}`, () => change(MODEL_POLICY_PATH,
        (text) => `${text}\n${sample}\n`, { sync: false }), `${MODEL_POLICY_PATH}: versioned model id forbidden:`);
    }
    for (const name of [MODEL_POLICY_PATH, "skills/orchestrator/SKILL.md", "skills/orchestrator/templates/orchestrator-brief.md"]) {
      negative(`orchestrator status ${name}`, () => change(name,
        (text) => text.replace("<модель запуска>", "<missing-model>")), "invalid informational orchestrator status field");
    }
    negative("AE2 stale literal", () => {
      change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, unversioned("gpt", "b")));
      change("skills/delivery/SKILL.md", (text) => text + `\n${fabricated("gpt", "stale")}\n`);
    }, "skills/delivery/SKILL.md: executable model id outside policy");
    negative("AE3 wrong existing role", () => change("skills/delivery/SKILL.md", (text) => text.replace(marker("code-review"), marker("worker-default"))), "role binding must be code-review;");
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
    for (const name of ["README.md", "references/execution-quality.md", "skills/orchestrator/templates/orchestrator-brief.md", "scripts/verify.mjs",
      "scripts/fixtures/claude-pr-replies/README.md"]) {
      negative(`active detector ${name}`, () => change(name, (text) => text + `\n${fabricated("claude", "stale")}\n`), `${name}: executable model id outside policy`);
    }
    change("README.md", (text) => text + `\n${[...MODEL_ENUM_ALLOWLIST].join(" ")}\n`);
    check(); restore(); check();
    console.log("PASS model-policy enum allowlist");
    // Model consumer tests (gate.test.mjs, project-config.test.mjs, delivery-runtime.test.mjs) run in verify.mjs delivery-runtime.
    // Worker launch policy is exercised by the installed spawn/resume fixture in delivery-runtime.test.mjs; no shell-template prose pin.
    negative("AE4 route table outside the policy cell", () => change("references/readiness-gates.md",
      (text) => `${text}\n| \`tiny\` | [role:code-review](model-policy.md#roles) | \`high\` | Copied route. |\n`), "route rows outside the policy");
    negative("Second Voice wrong role", () => change("references/second-voice.md", (text) => text.replace(marker("second-voice"), marker("orchestrator"))), "references/second-voice.md: role binding must be second-voice");
    negative("registry provenance fields", () => change("skills/orchestrator/templates/orchestrator-report.md", (text) => text.replace(/"effort_parameter"\s*:/, '"lost_effort_parameter":')), "missing model_launch provenance fields");
    negative("registry template model mismatch", () => change("skills/orchestrator/templates/orchestrator-report.md", (text) => text.replace(/("model_parameter"\s*:)\s*"[^"]*"/, '$1 "runtime-alias"')), "codex-cli template provenance: codex launch pins differ");
    negative("registry template uncontrolled effort", () => change("skills/orchestrator/templates/orchestrator-report.md", (text) => text.replace(/("effort_source"\s*:)\s*"[^"]*"/, '$1 "explicit"')), "fallback template provenance: fallback must record alias and uncontrolled effort");
    negative("registry template desktop parameter", () => change("skills/orchestrator/templates/orchestrator-report.md", (text) => text.replace(/("effort_parameter"\s*:)\s*"[^"]*"/, '$1 "<resolved policy effort>"')), "claude-code-desktop template provenance: desktop parameters must stay unknown");

    const nextVoiceModel = unversioned("gpt", "voice");
    const nextReviewModel = unversioned("claude", "review");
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
    change(MODEL_POLICY_PATH, (text) => cell(text, "worker-default", 1, unversioned("gpt", "newlaunch")));
    const newIntended = { ...intended, model: policyRoles(fs.readFileSync(file(MODEL_POLICY_PATH), "utf8"), packDefaults(scratch)).get("worker-default").model };
    const newRecord = { ...current, model_policy: newIntended, model_launch: { ...launch, model_parameter: newIntended.model } };
    if (modelRecordErrors(current).length || modelRecordErrors(newRecord).length || JSON.stringify(current) !== serialized || newRecord.model_policy.model === current.model_policy.model) fail("AE8 new launch/retained pins boundary");
    for (const pinned of [fabricated("gpt", "pin"), fabricated("claude", "pin"), fabricated("gemini", "pin"), "gemini-latest", "opus"]) {
      const pinnedRecord = { transport: "codex-cli", model_policy: { ...intended, model: pinned }, model_launch: { ...launch, model_parameter: pinned } };
      if (modelRecordErrors(pinnedRecord).length) fail(`AE8 registry model ${pinned} rejected`);
    }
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
  ["skills/orchestrator/SKILL.md", "mono:qa"],
  ["skills/orchestrator/references/delivery.md", "qa/state.json"],
  ["skills/orchestrator/references/delivery.md", "heldIssues"],
  ["skills/orchestrator/references/delivery.md", "finalIssue"],
  ["references/qa-recipes.md", "<!-- mono-qa product: Mono -->"],
  ["skills/qa/SKILL.md", "mono:qa"],
  ["skills/qa/SKILL.md", "mono-qa certificate"],
  ["skills/qa/SKILL.md", "given-version"],
  ["skills/qa/templates/qa-output.md", "expectedItems"],
  ["skills/qa/templates/qa-output.md", "taskCriteria"],
  ["skills/qa/templates/qa-output.md", "Среда:"],
  ["agents/idea.md", "Среда:"],
  ["skills/orchestrator/templates/orchestrator-brief.md", "Среда за неделю:"],
  ["references/worker-contract.md", "environment_problems"],
  ["references/lifecycle.md", "mono-tech: approved"],
  ["references/lifecycle.md", "mono-tech-page"],
  ["skills/review/references/inputs-before-work.md", "next="],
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
  // MONO-1124: one-consent markers on Idea and downstream stages (replaces retired MONO-485 forward-consent pins).
  ["references/owner-dialog.md", "consent=start"],
  ["references/owner-dialog.md", "by=idea"],
  ["skills/idea/references/record.md", "consent=start"],
  ["skills/handoff/references/record.md", "by=idea"],
  ["skills/review/references/inputs-delivery.md", "by=idea"],
  ["references/contracts/project.md", "consent=start"],
  ["references/contracts/project.md", "by=idea"],
  // MONO-259: entity-format consumers share a path; prose remains unpinned.
  ...["skills/handoff/references/record.md", "templates/issue.md", "references/lifecycle.md",
    "skills/review/references/review-rubric.md", "references/artifact-rules.md",
    "skills/review/references/inputs-delivery.md", "HANDBOOK.md"]
    .map(file => [file, "references/linear-links.md"]),
  ["skills/review/references/inputs-before-work.md", "mono-package: recorded"],
  ["skills/handoff/SKILL.md", "цель"],
  ["skills/handoff/SKILL.md", "shared-base"],
  ["skills/handoff/SKILL.md", "probe"],
  ["skills/handoff/SKILL.md", "scripts/change-size.mjs"],
  // MONO-976: goal-based slicing reason and size fields in package record, issue template and handoff check.
  ["skills/handoff/references/record.md", "размер:"],
  ["skills/handoff/references/record.md", "неделимая:"],
  ["skills/handoff/references/record.md", "Размер:"],
  ["templates/issue.md", "Размер:"],
  ["skills/review/references/inputs-before-work.md", "цель"],
  // MONO-522: polish closure mode; behavior lives in qa-gate fixtures.
  ["skills/orchestrator/references/delivery.md", "main-final"],
  ["skills/orchestrator/references/delivery.md", "close-polish"],
  ["skills/orchestrator/references/delivery.md", "мобильный выпуск решает владелец"],
  ["skills/implementation/references/start.md", "node <корень>/scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>"],

  ["skills/ship/SKILL.md","templates/ship-status-ux.md"],
  ["skills/ship/templates/ship-output.md","Статус ревью:"],
  ["skills/ship/templates/ship-status-ux.md","Хронология ревью:"],
  ["skills/orchestrator/references/dispatch.md","orchestration.workerAudience"],
  ["templates/issue.md","Тематический проект:"],
  ["templates/project-update.md","Тематический проект:"],
  ["skills/review/templates/review-output.md","Ревью Linear:"],
  ["skills/review/templates/review-output.md","Блокирующие замечания:"],
  ["skills/review/templates/review-output.md","Предложенные исправления:"],
  ["skills/review/templates/review-output.md","Нужно твоё решение:"],
  ["skills/review/templates/review-output.md","К сведению:"],
  ["skills/ship/templates/ship-output.md","Круг ревью:"],
  ["skills/ship/templates/ship-output.md","Доказательство правки/скорости:"],
  ["skills/review/templates/check-output.md","Смысл:"],
  ["skills/review/templates/check-output.md","Чего не хватает:"],
  ["skills/review/templates/check-output.md","Расхождения:"],
  ["skills/review/templates/check-output.md","Что разблокирует:"],
  ["skills/review/templates/check-output.md","Нарушение контракта:"],
  ["skills/review/templates/check-output.md","Как починить:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Что решаем:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Почему сейчас:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Что уже доказано:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Рекомендация:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Решил сам:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Нужно от тебя:"],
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
  ["skills/orchestrator/templates/orchestrator-report.md","workers.json"],
  ["skills/handoff/SKILL.md","references/repair-machine.md"],
  ["skills/handoff/SKILL.md","mono:review artifact"],
  ["skills/review/SKILL.md","references/repair-machine.md"],
  ["skills/review/SKILL.md","| `artifact` |"],
  ["skills/review/SKILL.md","| `repair` |"],
  ["skills/orchestrator/templates/orchestrator-report.md","packVersion"],
  ["skills/orchestrator/templates/orchestrator-report.md","sourceCommit"],
  ["skills/orchestrator/templates/orchestrator-report.md","surfaceRevision"],
  ["skills/orchestrator/templates/orchestrator-report.md","control.json"],
  ["scripts/verify.mjs","verify-pack-state.mjs"],
  ["references/install.md","packVersion"],
  ["references/install.md","sourceCommit"],
  ["references/install.md","surfaceRevision"],
  ["references/install.md","verify-pack-state.mjs"],
  ["skills/implementation/SKILL.md","blocked"],
  ["skills/delivery/SKILL.md","blocked"],
  ["skills/ship/SKILL.md","blocked"],
  ["skills/orchestrator/SKILL.md","active"],
  ["skills/orchestrator/SKILL.md","idle"],
  ["references/worker-contract.md","approval_status=approved-fresh"],
  ["skills/idea/SKILL.md","references/task.md"],
  ["skills/orchestrator/SKILL.md","skills/idea/references/task.md"],
  ["skills/review/templates/review-output.md","issue-only"],
  ["HANDBOOK.md","mono:implementation"],
  ["HANDBOOK.md","mono:delivery"],
  ["HANDBOOK.md","mono:deploy"],
  ["HANDBOOK.md","node scripts/project-config.mjs"],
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
  ["skills/review/references/review-rubric.md","Допустимые вердикты ревью:"],
  ["skills/review/references/review-rubric.md","ready"],
  ["skills/review/references/review-rubric.md","advisory-ready"],
  ["skills/review/references/review-rubric.md","needs-fixes"],
  ["skills/review/references/review-rubric.md","blocked"],
  ["references/install.md",".agents/mono.config.json"],
  ["skills/orchestrator/references/delivery.md","scope-drift-needs-handoff"],
  ["skills/orchestrator/references/orchestration.md","workers.json"],
  ["references/install.md","\"orchestration\""],
  ["skills/orchestrator/references/orchestration.md","recorded-late"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Что пошло не так:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Контекст: ~N%"],
  ["HANDBOOK.md","\"qa\""],
  ["HANDBOOK.md","cookie-import"],
  ["HANDBOOK.md","test-account"],
  ["HANDBOOK.md","owner-session"],
  ["references/worker-contract.md","pass | deferred | not-run"],
  ["skills/implementation/SKILL.md","references/worker-contract.md"],
  ["references/worker-contract.md","node '<pack-root>/scripts/verify-pack-state.mjs' identity"],
  ["references/worker-contract.md","--pack-root '<pack-root>'"],
  ["references/worker-contract.md","--pack-version '<dispatch packVersion>'"],
  ["references/worker-contract.md","--source-commit"],
  ["references/worker-contract.md","--surface-revision '<dispatch surfaceRevision>'"],
  ["skills/ship/references/ship-feedback-loop.md","gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state==\"PENDING\")'"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Изменилось после твоего одобрения:"],
  ["skills/orchestrator/references/orchestration.md","Изменилось после твоего одобрения:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Решений от тебя:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Можешь потрогать:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","В работе сейчас:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Дальше по очереди:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Чем рискуем:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Обещал, не сделал:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Следующий контакт:"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Техника (можно не читать):"],
  ["skills/handoff/references/record.md","references/artifact-intake.md"],
  ["skills/implementation/SKILL.md","scope-drift-needs-handoff"],
  ["skills/delivery/SKILL.md","mono:ship"],
  ["skills/ship/SKILL.md","ship-pr.mjs ready"],
  ["skills/ship/SKILL.md","Дальше: mono:deploy"],
  ["skills/deploy/SKILL.md","deployApproval"],
  ["skills/ship/templates/ship-output.md","ship-pr.mjs ready"],
  ["skills/ship/templates/ship-output.md","Дальше:"],
  ["skills/review/SKILL.md","project-config"],
  ["skills/orchestrator/SKILL.md","scope-drift-needs-handoff"],
  ["skills/orchestrator/SKILL.md","references/orchestration.md"],
  ["skills/orchestrator/SKILL.md","templates/orchestrator-brief.md"],
  ["skills/orchestrator/SKILL.md","templates/orchestrator-report.md"],
  ["skills/orchestrator/SKILL.md","Итоги сессии:"],
  ["skills/orchestrator/SKILL.md","workers.json"],
  ["skills/orchestrator/SKILL.md","orchestration.transport"],
  ["skills/review/templates/review-output.md","Ревью Linear: <ready|advisory-ready|needs-fixes|blocked>"],
  ["skills/ship/templates/ship-output.md","Круг ревью: <ready | not run | requested review>"],
  ["skills/ship/templates/ship-output.md","Доказательство правки/скорости: <не требуется или исходный симптом/база + доказательство правки + проверка регрессии/пробел>"],
  ["skills/handoff/SKILL.md","`mono:review artifact`"],
  ["skills/review/SKILL.md","`repair`"],
  ["references/worker-contract.md","`approval_status=approved-fresh`"],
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
  ["skills/review/references/review-rubric.md","`ready`"],
  ["skills/review/references/review-rubric.md","`advisory-ready`"],
  ["skills/review/references/review-rubric.md","`needs-fixes`"],
  ["skills/review/references/review-rubric.md","`blocked`"],
  ["skills/orchestrator/references/orchestration.md","`recorded-late`"],
  ["skills/design/references/approval.md", "mono-design: approved"],
  ["skills/design/references/drawing.md", "«Утверждено»"],
  ["skills/design/references/drawing.md", "«Архив»"],
  ["skills/design/references/drawing.md", "`Components`"],
  ["skills/design/references/drawing.md", "`Archive`"],
  ["skills/design/references/approval.md", "`unavailable_states`"],
  ["references/lifecycle.md", "design="],
  // MONO-481: the host, not Deploy or the worker, compares screens with the mockups when the recipe turns it on.
  ["references/worker-contract.md", "screenCheck"],
  ["skills/implementation/SKILL.md", "screenCheck"],
  ["skills/qa/SKILL.md", "screenCheck"],
  ["references/qa-recipes.md", "screenCheck"],
];
const REQUIRED_HEADINGS = [
  ["skills/qa/references/qa-skills.md", "Драйверы"],
  ["skills/qa/references/qa-skills.md", "Рубрика разговора"],
  ["skills/orchestrator/references/delivery.md", "Независимый QA до слияния"],
  ["skills/orchestrator/references/delivery.md", "Хостовые входы QA"],
  ["skills/orchestrator/references/delivery.md", "Итоговый проход проекта и доводка"],
  ["skills/orchestrator/references/delivery.md", "Сверка экранов до ревью"],
  ["skills/qa/SKILL.md", "Вход"],
  ["skills/qa/SKILL.md", "Ожидания до первого действия"],
  ["skills/qa/SKILL.md", "Копия и данные"],
  ["skills/qa/SKILL.md", "Проход и исходы"],
  ["skills/qa/SKILL.md", "Отчёт и сертификат"],
  ["skills/qa/templates/qa-output.md", "Ожидания и результаты"],
  ["skills/qa/templates/qa-output.md", "Баги"],
  ["skills/qa/templates/qa-output.md", "Итог владельцу"],
  ["skills/qa/templates/qa-output.md", "Машинная форма"],
  ["skills/implementation/SKILL.md", "mono:implementation"],
  ["skills/implementation/SKILL.md", "Вход и границы"],
  ["skills/implementation/SKILL.md", "Порядок работы"],
  ["skills/implementation/SKILL.md", "Результат"],
  ["skills/implementation/references/start.md", "Вход и старт"],
  ["references/execution-quality.md", "Доказательство реализации"],
  ["references/worker-contract.md", "Доказательства на выходе из реализации"],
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
  ["references/worker-contract.md", "Режим AFK"],
  ["references/worker-contract.md", "Прямой старт"],
  ["references/worker-contract.md", "Отчёты доставки и капсула"],
  ["skills/delivery/SKILL.md", "Порядок работы"],
  ["references/repair-machine.md","Эффект класса 2: snapshot-sync"],
  ["references/repair-machine.md","Эффект класса 2: stale-preflight-cert"],
  ["references/repair-machine.md","Эффект класса 2: stale-worker-stop"],
  ["skills/orchestrator/references/stages.md","Ревью пакета до записи"],
  ["templates/prd.md","Акторы"],
  ["templates/prd.md","Текущий процесс"],
  ["templates/prd.md","Требования"],
  ["templates/prd.md","Примеры приемки"],
  ["templates/prd.md","Что должна доказать проверка"],
  ["templates/prd.md","Критерии успеха"],
  ["templates/prd.md","Допущения"],
  ["templates/prd.md","Открытые вопросы"],
  ["templates/prd.md","Связи"],
  ["templates/issue.md","Зачем и что изменится"],
  ["templates/issue.md","Что делаем"],
  ["templates/issue.md","Готово, когда"],
  ["templates/issue.md","Не входит"],
  ["templates/project.md","Что"],
  ["templates/project.md","Зачем"],
  ["templates/project.md","Образ результата"],
  ["templates/project.md","Что входит"],
  ["templates/project.md","Что не входит"],
  ["templates/project-update.md","Форма"],
  ["templates/project-update.md","Инварианты"],
  ["templates/project-update.md","Живой режим"],
  ["templates/project-update.md","Тематический проект"],
  ["templates/project-update.md","Апдейт состояния"],
  ["templates/project-update.md","Примеры"],
  ["templates/project-update.md","Приёмочный набор"],
  ["skills/orchestrator/templates/orchestrator-report.md","Запись журнала (ledger.md)"],
  ["skills/orchestrator/templates/orchestrator-report.md","Реестр исполнителей (workers.json)"],
  ["references/lifecycle.md","Ремонт артефактов"],
  ["skills/idea/references/task.md","Одна задача"],
  ["skills/idea/references/task.md","Просьба владельца"],
  ["skills/idea/references/task.md","После согласия"],
  ["skills/idea/references/task.md","Находка агента"],
  ["skills/idea/references/task.md","Прежние задачи"],
  ["references/contracts/issue.md","IS-005 — Issue-only branch"],
  ["references/contracts/issue.md","IS-008 — Project-first sources"],
  ["references/contracts/issue.md","IS-019 — Project-first chips"],
  ["references/readiness-gates.md","Краткий формат вывода"],
  ["references/human-friendly-output.md","Машинные блоки в комментариях Linear"],
  ["references/human-friendly-output.md","Комментарии об остановке в Linear"],
  ["references/execution-quality.md","Покрытие PRD"],
  ["references/execution-quality.md","Устойчивая формулировка задач"],
  ["references/execution-quality.md","Готовность для агента"],
  ["references/execution-quality.md","Доказательство правок и ускорений"],
  ["references/execution-quality.md","Архитектурная проверка"],
  ["skills/orchestrator/references/orchestration.md","Роли и владение этапами"],
  ["skills/orchestrator/references/orchestration.md","Полномочия и решения"],
  ["skills/orchestrator/references/orchestration.md","Почтовый ящик и журнал"],
  ["skills/orchestrator/references/orchestration.md","Брифы решений"],
  ["skills/orchestrator/references/orchestration.md","Возобновление сессии"],
  ["references/lifecycle.md","Оркестрация"],
  ["skills/orchestrator/references/stages.md","Короткий пакет и отдельные этапы"],
  ["skills/orchestrator/references/stages.md","Встречная проверка и второе мнение"],
  ["skills/orchestrator/references/orchestration.md","Сверка записей Linear"],
  ["skills/orchestrator/references/orchestration.md","Бюджет контекста"],
  ["references/contracts/tech-spec.md","TS-015 — Observed backend contracts"],
  ["references/contracts/tech-spec.md","TS-016 — Unreachable backend fallback"],
  ["skills/orchestrator/references/orchestration.md","Учёт цены"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Цена волны"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Целостность брифа"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Статус"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Итог волны"],
  ["references/human-friendly-output.md","Язык продукта для владельца"],
  ["skills/deploy/SKILL.md","mono:deploy"],
  ["skills/delivery/SKILL.md","mono:delivery"],
  ["skills/handoff/SKILL.md","mono:handoff"],
  ["skills/orchestrator/SKILL.md","mono:orchestrator"],
  ["skills/review/SKILL.md","mono:review"],
  ["skills/ship/SKILL.md","mono:ship"],
  ["skills/ship/templates/ship-status-ux.md","Статус Ship в разговоре"],
  ["references/readiness-gates.md","Политика проверок до записи"],
  ["skills/orchestrator/references/stages.md","Недоступный маршрут"],
  ["templates/prd.md","Шаблон PRD"],
  ["templates/tech-spec.md","Шаблон Tech Spec"],
  ["templates/issue.md","Шаблон задачи"],
  ["templates/project.md","Шаблон проекта"],
  ["skills/review/templates/review-output.md","Шаблон отчёта ревью"],
  ["skills/review/references/review-rubric.md","Проверки"],
  ["AGENTS.md","Source Of Truth"],

  ["references/artifact-rules.md","Правила артефактов Linear"],
  ["references/contracts/issue.md","IS-001 — Issue routing"],
  ["references/contracts/issue.md","IS-003 — Internal helper boundary"],
  ["references/contracts/issue.md","IS-004 — Targeted-use eligibility"],
  ["HANDBOOK.md","Principles"],
  ["references/artifact-intake.md","Source Precedence"],
  ["references/artifact-intake.md","Configured Artifact Roots"],
  ["references/readiness-gates.md","Классификация риска"],

  ["references/install.md","Project Config Contract"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Эталоны первого продукта"],
  ["HANDBOOK.md","Skills"],

  ["references/lifecycle.md","Выкладка"],
  ["references/install.md","Project Policy"],
  ["references/worker-contract.md","Отчёт исполнителя"],
  ["skills/ship/references/ship-feedback-loop.md","Проверки ботов"],
  ["skills/ship/references/ship-feedback-loop.md","Опубликованные ответы"],
  ["skills/ship/references/ship-feedback-loop.md","Зелёный выход"],
  ["references/install.md","Install-Source Verification (Deploy)"],
  ["skills/review/references/review-rubric.md","Рубрика ревью Mono"],
  ["references/lifecycle.md","Жизненный цикл в Linear"],
  ["AGENTS.md","AGENTS.md"],
  ["skills/orchestrator/references/orchestration.md","Политика оркестрации"],
  ["references/contracts/issue.md","Issue artifact contract"],
  ["skills/orchestrator/templates/orchestrator-brief.md","Шаблоны оркестратора: бриф и статус"],
  ["HANDBOOK.md","Mono handbook"],
  ["references/install.md","Plugin Installation and Compatibility"],
  ["skills/orchestrator/templates/orchestrator-report.md","Шаблоны отчётов, реестра и журнала"],
  ["references/readiness-gates.md","Ворота готовности"],
  ["references/human-friendly-output.md","Человекопонятный вывод"],
  ["templates/project-update.md","Шаблон апдейта проекта"],
  ["skills/orchestrator/templates/orchestrator-report.md","Происхождение модели"],
  ["references/lifecycle.md","Доставка"],
  ["references/lifecycle.md","Ship"],
  ["HANDBOOK.md","Workflow"],
  ["AGENTS.md","Fixture Coupling"],
  ["HANDBOOK.md","Documentation Map"],
  ["references/second-voice.md","Запуск второго мнения"],
  ["skills/ship/templates/ship-status-ux.md","Статус ревью при наличии PR"],
  ["skills/ship/templates/ship-status-ux.md","Хронология ревью"],
  ["skills/ship/templates/ship-status-ux.md","Формулировки вердиктов"],
];

const MACHINE_TOKENS = new Set([
  "Находка:", "receipt.review.successors",
  "environment_problems", "Среда:", "Среда за неделю:",
  "orchestration.tools", "orchestration.codex.mcpServers", "addTool", "missingMcpServers",
  "references/linear-links.md",
  "requireQaPassed",
  // MONO-422: installer command/flags; installation behavior lives in its CLI fixtures.
  "scripts/pack-install.mjs", "scripts/pack-install.test.mjs", "--tag", "--profile", "--remove-place", "--watcher-config", "--breaking", "--wave",
  // MONO-881/883/884/888/1085: pack release verification, CI verification pin, and single-read ready checks.
  "releaseVerification", "\"releaseVerification\": false", "\"ciVerification\": null", "orchestration.delivery.ciVerification", "scripts/pack-release.mjs", "scripts/pack-release.test.mjs", "scripts/ci-verification-pin.test.mjs", "checkReadyChecks", "ship-pr.mjs ready", "Круг ревью: <ready | not run | requested review>", "<!-- ci-verification:start -->", "<!-- ci-verification:end -->", "{{ci_verification_check}}", "mono/release-verification", "landing/release-verification/<tree>.json",
  // Readiness invocation and closed verdict, not prose.
  "references/qa-skills.md",
  // QA routing, certificate fields and modes; behavior is tested in QA fixtures.
  "mono:qa", "mono-qa certificate", "given-version", "expectedItems", "taskCriteria",
  "qa/state.json", "heldIssues", "finalIssue",
  "<!-- mono-qa product: Mono -->",
  // MONO-481: recipe switch and host result path of the screen check before review; behavior lives in gate/collector fixtures.
  "screenCheck", "screen-check/<head>.json",
  "head", "phase_result",
  // Shared dialogue path; no-window behavior is covered by native text fixtures.
  "owner-dialog.md",
  // MONO-333: retired stage question form, a label line followed by option labels.
  "Вопрос: «",
  // MONO-239: invocation flags, template fields/placeholders and dialogue skeleton.
  "Idea",
  // MONO-567: owner decision line prefix.
  "Решение владельца:",
  "design", "mono-design: approved", "design=",
  // MONO-610: canvas labels and the composition field; the scenario checks their use.
  "«Утверждено»", "«Архив»", "`Components`", "`Archive`", "`unavailable_states`",
  // MONO-1124: one-consent markers (replaces retired MONO-485 forward-consent pins; legacy check pin kept for MONO-1133).
  "consent=start", "by=idea",
  "tech",
  "mono-tech: approved",
  "next=",
  "mono-tech-page",
  "mono-prd: approved", "by=owner", "by=orchestrator", "prd-before-package-approval",
  "mono-package: recorded", "mono-package: start", "цель", "shared-base", "probe", "размер:", "неделимая:", "Размер:", "scripts/change-size.mjs",
  "main-final", "close-polish", "мобильный выпуск решает владелец",
  "Этап", // MONO-183: Linear stage-task label, not editorial wording.
  "ready",
  "reader", "subagent", "definitions",
  "<корень>/agents/linear-scout.md", "<корень>/agents/code-scout.md",
  "linear-scout", "code-scout", "references/record.md",
  "node <корень>/scripts/idea-gate.mjs verify --project <id> --dump <папка>/linear",
  "node <корень>/scripts/idea-gate.mjs check --mode approved --snapshot <dir> --config <path>",
  "approval_status=approved",
  // MONO-187: CLI commands, closed result dictionary and plugin-agent fields.
  "issue-only",
  "skills/idea/references/initiative.md",
  "mono-brief", "references/brief.md", "mono-idea: approved project=<uuid> sha256=<64 hex>",
  // MONO-175: closed Research gate refusal codes; shared success/date codes above.
  "session-selected", "Модель оркестратора:", "<модель запуска>", "не удалось определить",
  "references/landing.md#порядок-слияния",
  "landing-drain.mjs", "LANDED", "DRAIN-CLOSE", "--install-sha", "--evidence", "--attempt", "--pr",
  "landing-guard.mjs", "LANDING-CORRECTIVE", "--repo", "--sha", "--root", "--json", "--issue", "--red-sha", "--reason", "filter=all",
  "changelog-assemble.mjs", "--worktree", "--config", "--check",
  "<!-- fragment: <KEY> sha256:<digest> -->", "changelog.d/<ISSUE-KEY>.md",
  "landing", "serialPaths", "changelog", "fragmentDir", "target", "heading",
  "validation", "check", "timeoutSec", "install", "per-merge", "wave-drain",
  "release", "--no-renames", "landing.serialPaths",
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
  "{{round_request}}",
  "{{wait_round}}",
  "{{context_seam}}",
  "{{delivery_skill}}",
  "{{evidence_root}}",
  "{{fallback}}",
  "{{fingerprint}}",
  "{{gate_request}}",
  "{{identity_command}}",
  "{{issue_body}}",
  "{{issue_only_config}}",
  "{{issue}}",
  "{{label}}",
  "{{mailbox}}",
  "{{marker}}",
  "{{moves}}",
  "{{owner_approval}}",
  "{{pack_version}}",
  "{{pins_digest}}",
  "{{pins_file}}",
  "{{prd}}",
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
  "{{worktree}}",
  "{{writable_roots}}",
  // MONO-93: command names, request/registry/config dictionary keys and values.
  "wait-round", "profile",
  "procStart", "stallSec",
  ...README_SECTIONS,
  "\"issue\"",
  "\"linear_mutations_pending\"",
  "\"notes\"",
  "\"orchestration\"",
  "\"qa\"",
  "\"question\"",
  "\"recommendation\"",
  "\"stage\"",
  "\"status\"",
  "\"verification_items\"",
  "| `artifact` |",
  "| `repair` |",
  "--add-dir",
  "--pack-root '<pack-root>'",
  "--pack-version '<dispatch packVersion>'",
  "--source-commit",
  "--surface-revision '<dispatch surfaceRevision>'",
  "scripts/wave-cost.mjs",
  ".agents/mono.config.json",
  ".orchestrator/",
  "Риск:",
  "tiny|standard|deep|risky",
  "Зависимости:",
  ">>> **Для агента**",
  "Допустимые вердикты ревью:",
  "Доказательство правки/скорости:",
  "Доказательство правки/скорости: <не требуется или исходный симптом/база + доказательство правки + проверка регрессии/пробел>",
  "EVENT:",
  "EVENT:<deadline|wait-done|wake|late-remark|linear-sync|dead|long-command|warning|spawn-fail|failed|completed-without-report|report|phase|phase-rejected|screen-check|live-run|parked|green|halt|idle>",
  "Exit disposition:",
  "Expansion destination:",
  "Frozen slice disposition:",
  "Дальше:",
  "Дальше: mono:deploy",
  "PRD:",
  "Круг ревью:",
  "Режимы:",
  "Promotion mode:",
  "Хронология ревью:",
  "Итоги сессии:",
  "Tech Spec:",
  "`advisory-ready`",
  "`approval_status=approved-fresh`",
  "`blocked`",
  "`confidence_boundary`",
  "`conflicts`",
  "`decisions_carried_forward`",
  "`deep`:",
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
  "active",
  "advisory-ready",
  "approval_status",
  "approval_status=approved-fresh",
  "assurance_vector",
  "behavioral_oracle",
  "blocked",
  "branch",
  "prReport",
  "changed_files",
  "claude-code-desktop",
  "codex-cli",
  "confidence_boundary",
  "conflicts",
  "control.json",
  "cookie-import",
  "decisions_carried_forward",
  "deep",
  "deployApproval",
  "drift-candidate",
  "evidence",
  "fallback",
  "forbidden",
  "gh api repos/<owner>/<repo>/pulls/<n>/reviews --jq '.[] | select(.state==\"PENDING\")'",
  "git worktree add",
  "idle",
  "implemented-needs-preflight",
  "issue",
  "item",
  "linear_mutations_pending",
  "mono:delivery",
  "mono:deploy",
  "mono:idea",
  "mono:implementation",
  "mono:review artifact",
  "mono:ship",
  "needs-decision",
  "needs-fixes",
  "needs-human",
  "next",
  "node '<pack-root>/scripts/verify-pack-state.mjs' identity",
  "node scripts/project-config.mjs",
  "notes",
  "orchestration.transport",
  "orchestration.workerAudience",
  "owner-session",
  "packVersion",
  "pass | deferred | not-run",
  "project-config",
  "question",
  "read",
  "recommendation",
  "recorded-late",
  "references/artifact-intake.md",
  "references/contracts/issue.md",
  "references/orchestration.md",
  "references/task.md",
  "skills/idea/references/task.md",
  "skills/orchestrator/references/dispatch.md",
  "references/worker-contract.md",
  "references/repair-machine.md",
  "repair", "artifact", "code",
  "required_artifacts",
  "result",
  "risk_class",
  "risky",
  "route_revision",
  "run",
  "scope-drift-needs-handoff",
  "second-voice.md",
  "separate-follow-up-project",
  "ship-unchanged-or-cancel",
  "sourceCommit",
  "stage",
  "stale_or_ignored",
  "standard",
  "status",
  "surfaceRevision",
  "templates/orchestrator-brief.md",
  "templates/orchestrator-report.md",
  "templates/ship-status-ux.md",
  "test-account",
  "tests",
  "thread.started",
  "tiny",
  "unavailable",
  "unavailable: <reason>",
  "verification_items",
  "verify-pack-state.mjs",
  "verify-pack-state.mjs identity",
  "workers.json",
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
  "Что разблокирует:",
  "Следующий контакт:",
  "Смысл:",
  "Статус ревью:",
  "Тематический проект:",
  "Техника (можно не читать):",
  "Цена волны:",
  "Чего не хватает:",
  "Чем рискуем:",
  "Что пошло не так:",
  "Что решаем:",
  "Что уже доказано:",
  // MONO-549 (U16, S12): the settings check every entry with a person runs, its reference and the full-set marker.
  "scripts/settings-check.mjs", "references/settings-check.md", "scripts/settings-check.test.mjs", "\"fullSet\": true",
  "orchestration.ship.greptile", "--greptile", "--branch-consent", "autoReview: []"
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
function validateDocumentSkeleton() {
  // Agent rules remain prose/review; verify only changed section step skeletons.
  for (const [file, section, count] of [
    ["skills/implementation/SKILL.md", "Порядок работы", 3],
    ["skills/delivery/SKILL.md", "Порядок работы", 4],
  ]) {
    const steps = (documentSection(read(file), section) ?? []).flatMap(line => {
      const step = /^(\d+)\. /.exec(line); return step ? [Number(step[1])] : [];
    });
    if (JSON.stringify(steps) !== JSON.stringify(Array.from({length: count}, (_, i) => i + 1)))
      fail(`${file}: changed section step skeleton ${section}`);
  }
  for (const [file, tokens] of [
    ["templates/issue.md", ["# Предприменение", "sha256 `", "```text"]],
    ["templates/tech-spec.md", ["Предприменение:", "sha256 `", "```text"]],
  ]) for (const token of tokens) assertIncludes(file, token);
  for (const [file, token] of STRING_PINS) assertIncludes(file, token);
  for (const [file, heading] of REQUIRED_HEADINGS) {
    if (!read(file).split("\n").some((line) => /^#{1,6}\s+/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === heading)) fail(`${file}: missing required heading ${heading}`);
  }
  // MONO-1499: check risk, size, dependencies and folded agent block inside the first markdown block of templates/issue.md.
  const issueFence = /^```markdown\r?\n([\s\S]*?)^```[ \t]*$/m.exec(read("templates/issue.md"))?.[1] ?? "";
  if (!issueFence) fail("templates/issue.md: missing markdown template block");
  else {
    for (const token of ["Риск:", "tiny|standard|deep|risky", "Размер:", "Зависимости:", ">>> **Для агента**"]) {
      if (requireMachineToken(token) && !issueFence.includes(token))
        fail(`templates/issue.md: markdown template block missing ${token}`);
    }
    const foldStart = issueFence.indexOf(">>> **Для агента**");
    const hasClose = foldStart >= 0 && issueFence.slice(foldStart).split(/\r?\n/).some((line) => line.trim() === ">>>");
    if (!hasClose) fail("templates/issue.md: markdown template block missing closing >>>");
  }
  // MONO-481: the screen check section names the pin and the host result it waits for.
  const screenSection = documentSection(read("skills/orchestrator/references/delivery.md"), "Сверка экранов до ревью");
  for (const token of ["screenCheck", "screen-check/<head>.json"])
    if (requireMachineToken(token) && !(screenSection ?? []).join("\n").includes(token)) fail(`skills/orchestrator/references/delivery.md: Сверка экранов до ревью missing ${token}`);
  validateSettingsCheckEntries();
  console.log(`Prose-pin counter = ${rejectedStringPins}; machine-token list self-check ${rejectedStringPins ? "red" : "green"}.`);
}
// MONO-549 (U16): orchestrator start and every stage entry with a person run the settings check, through its
// reference or (implement, inside the delivery read budget) the command itself; later releases keep the marker (U17).
function validateSettingsCheckEntries() {
  assertIncludes("references/settings-check.md", "scripts/settings-check.mjs");
  assertIncludes("scripts/settings-defaults.json", "\"fullSet\": true");
  const modes = packDefaults().greptileModes;
  if (!Array.isArray(modes) || modes.length !== GREPTILE_MODES.length || !GREPTILE_MODES.every(mode => modes.includes(mode)))
    fail("scripts/settings-defaults.json: greptileModes must advertise every supported mode");
  for (const token of ["orchestration.ship.greptile", "--greptile", "--branch-consent", "autoReview: []", "orchestration.delivery.ciVerification"])
    assertIncludes("references/settings-check.md", token);
  assertIncludes("scripts/verify.mjs", "scripts/settings-check.test.mjs");
  for (const skill of ["orchestrator", "idea", "research", "discovery", "design", "tech-evaluation", "handoff"])
    assertIncludes(`skills/${skill}/SKILL.md`, "references/settings-check.md");
  assertIncludes("skills/implementation/SKILL.md", "scripts/settings-check.mjs");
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
  assertIncludes("HANDBOOK.md", "checkReadyChecks");
  assertIncludes("scripts/settings-defaults.json", "\"releaseVerification\": false");
  assertIncludes("scripts/settings-defaults.json", "\"ciVerification\": null");
  for (const file of ["references/worker-contract.md", "skills/delivery/SKILL.md", "skills/implementation/SKILL.md", "skills/ship/SKILL.md"]) {
    const target = file.startsWith("references/") ? "landing.md" : "references/landing.md";
    requireMachineToken(target);
    const targets = isRussianStage(file) ? [target, `<корень>/${target}`] : [target, `../../${target}`];
    if (targets.reduce((count, link) => count + read(file).split(`](${link})`).length - 1, 0) !== 1) fail(`${file}: expected one landing reference`);
  }
  for (const heading of ["Правила слияния и релиза", "Общие файлы", "Конфигурация", "Фрагмент задачи", "Задача выпуска", "Сборка changelog", "Проверка слияния", "Установка", "Порядок слияния", "Журнал слияний"])
    if (documentSection(read("references/landing.md"), heading) === null) fail(`landing reference: missing or duplicate section ${heading}`);
  if (documentSection(read("HANDBOOK.md"), "Landing") === null) fail("HANDBOOK: missing Landing section");
  for (const token of ["landing", "serialPaths", "changelog", "fragmentDir", "target", "heading", "validation", "check", "timeoutSec", "install", "per-merge", "wave-drain", "release", "--no-renames", "landing.serialPaths", "serial path touched: <path>", "landing policy requires pinned dispatch"])
    assertIncludes("references/landing.md", token);
  for (const [file, targets] of [["skills/handoff/SKILL.md", ["references/landing.md#порядок-слияния"]], ["skills/orchestrator/SKILL.md", ["references/landing.md#порядок-слияния"]]])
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
  for (const token of ["landing-guard.mjs", "requireQaPassed"])
    assertIncludes("scripts/deploy.mjs", token);
  if (documentSection(read("skills/orchestrator/references/delivery.md"), "Выкладка и закрытие") === null) fail("orchestration: missing Выкладка и закрытие section");
  if (documentSection(read("AGENTS.md"), "Change Discipline") === null) fail("AGENTS: missing Change Discipline section");
  assertIncludes("AGENTS.md", "changelog.d/<ISSUE-KEY>.md");
}
function validateCheckModeDeclaration() {
  requireMachineToken("Режимы:");
  const lines = documentSection(read("skills/review/SKILL.md"), "Вход и границы") || [];
  const starts = lines.flatMap((line, index) => line === "Режимы:" ? [index] : []);
  const modes = [];
  if (starts.length === 1) for (const line of lines.slice(starts[0] + 1)) {
    if (!line.trim()) continue;
    if (/^\|\s*(?:Режим|---)/.test(line)) continue;
    const entry = /^(?:- `([^`]+)`$|\|\s*`([^`]+)`\s*\|.+\|$)/.exec(line);
    if (!entry) break;
    modes.push(entry[1] ?? entry[2]);
  }
  for (const mode of ["repair", "tech", "design", "artifact", "code"]) {
    requireMachineToken(mode);
    if (modes.filter(value => value === mode).length !== 1) fail(`mono:review Modes: missing or duplicate ${mode} declaration`);
  }
}
function readTierBounds(text) {
  const now = /^(?:Read now|Прочитай сразу)(?:\s|:|$).*$/m.exec(text);
  const when = /^(?:Read when|Прочитай, когда)(?:\s|:|$).*$/m.exec(text);
  if (!when || (now && when.index <= now.index)) return null;
  const start = when.index + when[0].length;
  let end = start, started = false;
  for (const line of text.slice(start).split("\n")) {
    if (/^(?:- |\d+\. )/.test(line)) started = true;
    else if (started && line.trim() && !/^\s/.test(line)) break;
    end += line.length + 1;
  }
  return { now: now ? now.index : -1, start, end: Math.min(end, text.length) };
}
function validateReadFirstTierContract() {
  for (const skill of RUSSIAN_STAGES) {
    if (!listSkillNames().includes(skill)) fail(`Russian stage list names missing skill ${skill}`);
  }
  for (const skill of listSkillNames()) {
    const file = `skills/${skill}/SKILL.md`, text = read(file);
    const tier = readTierBounds(text, file);
    if (!tier) { fail(`${file}: missing or unordered read tiers`); continue; }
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
  const tiered = ["Read first:", "Read now:", "1. `AGENTS.md`", "2. `references/lifecycle.md`", "Read when:", "- `skills/idea/references/task.md` — fixture `kind=standalone`", "", "End."].join("\n");
  if (extractReadFirstEntries(tiered).paths.join("|") !== "AGENTS.md|references/lifecycle.md") fail("read-tier fixture: conditional path leaked into eager reads");
  const misplaced = tiered.replace("2. `references/lifecycle.md`", "2. `references/lifecycle.md` — fixture `kind=standalone`");
  if (!extractReadFirstEntries(misplaced).paths.includes("kind=standalone") || validateReadFirstPath("kind=standalone")) fail("read-tier fixture: eager condition must fail path validation");
  for (const field of ["Статус ревью:", "Хронология ревью:"]) {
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
  const bannedHeadings = {
    "templates/project.md": ["Lifecycle", "Документы", "План задач", "Ревью-гейт", "Текущий статус"],
    "templates/tech-spec.md": ["Skill contracts", "mono:check design", "Дизайн mono:check", "Дизайн mono:review"],
  };
  for (const [file, headings] of Object.entries(bannedHeadings)) for (const heading of headings) {
    if (read(file).split("\n").some((line) => /^#{1,6}\s+/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === heading)) fail(`${file}: forbidden workflow heading ${heading}`);
  }
  for (const file of ["skills/ship/SKILL.md", "skills/ship/templates/ship-output.md"]) if (read(file).includes("pr-created")) fail(`${file}: retired terminal status pr-created`);
  for (const file of ["skills/delivery/SKILL.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "CHANGELOG.md"]) if (read(file).includes("`tiny` ->")) fail(`${file}: duplicate canonical review route`);
  const report = read("skills/orchestrator/templates/orchestrator-report.md") + read("references/worker-contract.md");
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

function validateCostCommandStructure() {
  const status = read("skills/orchestrator/SKILL.md");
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
  fields(report, ["issue", "stage", "head", "phase_result", "status", "packVersion", "sourceCommit", "surfaceRevision", "branch", "changed_files", "tests", "verification_items", "question", "recommendation", "linear_mutations_pending", "prReport", "notes", "next"], "worker report");
  if (report) {
    fields(report.tests, ["run", "result"], "report tests");
    fields(report.verification_items?.[0], ["item", "status", "evidence"], "verification item");
    const status = report.verification_items?.[0]?.status;
    requireMachineToken("pass | deferred | not-run");
    if (status !== "pass | deferred | not-run") fail("verification item: closed status dictionary changed");
  }
}

function runDocumentSkeletonChecks(targetRoot = root, { quiet = false } = {}) {
  const prevRoot = root;
  const prevFailures = failures;
  const prevLog = console.log;
  const prevWarn = console.warn;
  const localFailures = [];
  root = targetRoot;
  failures = localFailures;
  if (quiet) {
    console.log = () => {};
    console.warn = () => {};
  }
  try {
    validateReadme();
    failures.push(...checkModelPolicy(root));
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
    validateSkills();
    validateReadFirstTierContract();
    validateProjectUpdateSurface();
    validateArtifactContractParity();
    validateRepairAndRoutingContract();
    validateCostTemplateFields();
    validateStatusTemplateFields();
  } finally {
    root = prevRoot;
    failures = prevFailures;
    console.log = prevLog;
    console.warn = prevWarn;
  }
  return localFailures;
}

function validateAe6Fixtures(mode = "all", sourceRoot = root) {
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
  const check = () => {
    // Mutations to JS modules loaded by this validator must run in a child Node process
    // so Node evaluates the mutated module code; pure document mutations run in-process.
    if (originals.has("scripts/validate-workflow.mjs") || originals.has("scripts/russian-stages.mjs")) {
      return runNode([file("scripts/validate-workflow.mjs"), "--document-skeleton-only"], {
        cwd: scratch, stdio: ["pipe", "pipe", "pipe"],
      });
    }
    const found = runDocumentSkeletonChecks(scratch, { quiet: true });
    if (found.length) {
      const error = new Error(found.join("\n"));
      error.stdout = "";
      error.stderr = found.join("\n");
      throw error;
    }
    return "";
  };
  function negative(label, mutate, expected) {
    const before = failures.length;
    try { mutate(); expectCommandFailure(label, check, expected); }
    finally { restore(); check(); }
    if (failures.length === before) console.log(`PASS AE6 ${label}: red, restored green`);
  }
  try {
    for (const name of ["skills", "agents", "references", "templates", "scripts", "AGENTS.md", "README.md", "HANDBOOK.md", "UPGRADING.md", "CHANGELOG.md", "examples", "VERSION", ".claude-plugin", ".codex-plugin"]) {
      fs.cpSync(path.join(sourceRoot, name), file(name), { recursive: true });
    }
    check();
    // Select prose by its section and paragraph shape, never its wording.
    // Prefixing contextual wording preserves the rule and works after a prior
    // editorial rewrite too; no baseline sentence is required by the fixture.
    for (const [name, heading] of [
      ["skills/implementation/SKILL.md", "mono:implementation"],
      ["skills/idea/references/task.md", "Прежние задачи"],
      ["skills/orchestrator/references/orchestration.md", "Учёт цены"],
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
    // Re-run the entire AE6 suite against already reworded documents.
    // Every positive and negative fixture still runs; only recursive rehearsal stops.
    if (mode !== "source" && !process.argv.includes("--ae6-reworded-tree")) {
      validateAe6Fixtures("source", scratch);
      console.log("PASS AE6 reworded tree: complete AE6 suite green");
    }
    restore(); check();
    if (mode === "reworded") return;
    console.log("PASS AE6 equivalent prose: skill, lane and cost rewordings green");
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
    negative("Handoff conditional Issue contract removed", () => change("skills/handoff/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/issue\.md`:[^\n]+\n/m, "")), "must read references/contracts/issue.md as its normative artifact source");
    negative("Discovery conditional PRD contract removed", () => change("skills/discovery/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/prd\.md`:[^\n]+\n/m, "")), "must read references/contracts/prd.md as its normative artifact source");
    negative("Idea conditional Project contract removed", () => change("skills/idea/SKILL.md", text => text.replace(/^- `<корень>\/references\/contracts\/project\.md`:[^\n]+\n/m, "")), "must read references/contracts/project.md as its normative artifact source");
    negative("arbitrary sentence pin", () => change("scripts/validate-workflow.mjs", (text) => text.replace(
      "\n    validateDocumentSkeleton();", '\n    assertIncludes("README.md", "This arbitrary sentence must never become a pin.");\n    validateDocumentSkeleton();')), "String pin outside MACHINE_TOKENS");
    negative("contract edited without fingerprint refresh", () => change("references/contracts/issue.md", (text) => text + "\nFixture edit.\n"), "fingerprint");
    negative("issue template risk line and closing agent fold removed", () => change("templates/issue.md", (text) => text
      .replace(/^Риск:[^\n]*\n/m, "").replace(/\n>>>\n```/m, "\n```")), "markdown template block missing");
    negative("forbidden template heading", () => change("templates/project.md", (text) => text.replace(
      "# Что\n", "# Lifecycle\n\n# Что\n")), "forbidden workflow heading Lifecycle");
    negative("report field removed", () => change("references/worker-contract.md", (text) => text.replace(
      /"question"\s*:\s*(?:null|"(?:[^"\\]|\\.)*")\s*,/u, "")), "missing mandatory machine field");
    negative("repair mode declaration removed with prose intact", () => change("skills/review/SKILL.md", (text) => text.replace(
      /^\| `repair` \|[^\n]+\n/m, "")), "Modes: missing or duplicate repair declaration");
    negative("tech mode declaration removed with prose intact", () => change("skills/review/SKILL.md", (text) => text.replace(
      /^\| `tech` \|[^\n]+\n/m, "")), "Modes: missing or duplicate tech declaration");
  } catch (error) {
    fail(`AE6 fixtures failed: ${error.message}\n${error.stdout || ""}\n${error.stderr || ""}`);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

if (process.argv.includes("--handbook-only")) {
  validateReadme();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Handbook sections and 34 rule links passed.");
  process.exit(0);
}

if (process.argv.includes("--retired-adapters-only")) {
  validateRetiredAdapterReferenceAllowlist();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Retired adapter reference validation passed."); process.exit(0);
}

// Partial modes run their own subset in the original order and always exit.
const PARTIAL_MODES = ["--ae6-fixtures", "--document-skeleton-only", "--model-policy-only", "--model-policy-fixtures"];
if (PARTIAL_MODES.some((flag) => process.argv.includes(flag))) {
  if (process.argv.includes("--model-policy-only") || process.argv.includes("--model-policy-fixtures")) {
    failures.push(...checkModelPolicy(root));
    if (process.argv.includes("--model-policy-fixtures") && failures.length === 0) await validateModelPolicyFixtures();
    if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
    console.log("Model policy validation passed.");
    process.exit(0);
  }

  failures.push(...runDocumentSkeletonChecks(root));
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  if (process.argv.includes("--ae6-fixtures")) validateAe6Fixtures();
  if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
  console.log("Document skeleton validation passed."); process.exit(0);
}

// The full validation is a list of independent sections. Under MONO_TEST_SHARD
// (scripts/verify.mjs splits this check) a process runs its weighted share and
// records it, so the run can prove every section ran exactly once. Weights are
// seconds on a GitHub runner; MONO_SECTION_TIMINGS=<file> records actual ones.
// Duplicate test suites (gate, project-config, delivery-runtime, landing*,
// skills-records) run in verify.mjs directly rather than being repeated here.
const SECTIONS = [
  ["handbook", 0.1, validateReadme],
  ["read-budget", 1, () => { validateReadBudget(); validateReadBudgetFixtures(); }],
  // Fixtures assume a policy that already passes its own check.
  ["model-policy", 6, async () => { const before = failures.length; failures.push(...checkModelPolicy(root)); if (failures.length === before) await validateModelPolicyFixtures(); }],
  ["plugin", 0.1, () => failures.push(...checkPlugin(root))],
  ["plugin-agents", 0.1, validatePluginAgents],
  ["stage-delegation", 0.3, validateStageDelegation],
  ["stage-dialogue", 0.1, validateStageDialogueRules],
  ["landing-surface", 0.1, validateLandingSurface],
  ["document-skeleton", 0.1, validateDocumentSkeleton],
  ["check-mode", 0.1, validateCheckModeDeclaration],
  ["document-boundaries", 0.1, validateDocumentBoundaries],
  ["cost-command", 0.1, validateCostCommandStructure],
  ["machine-shapes", 0.1, validateMachineShapes],
  // Partial modes above intentionally do not load the scenario corpus.
  ["scenario-catalog", 0.1, () => { try { loadCatalog(path.join(root, "evals/scenarios/index.json")); } catch (error) { failures.push(error.message); } }],
  ["skills", 0.1, validateSkills],
  ["read-first-tier", 0.1, validateReadFirstTierContract],
  ["project-update", 0.1, validateProjectUpdateSurface],
  ["retired-adapters", 0.1, validateRetiredAdapterReferenceAllowlist],
  ["artifact-parity", 0.1, validateArtifactContractParity],
  ["repair-routing", 0.1, validateRepairAndRoutingContract],
  ["project-config-behavior", 2, validateProjectConfigBehavior],
  ["cost-template", 0.1, validateCostTemplateFields],
  ["wave-cost", 0.5, validateWaveCostBehavior],
  ["status-template", 0.1, validateStatusTemplateFields],
  ["ae6", 10, () => validateAe6Fixtures("source")],
  ["ae6-reworded", 9, () => validateAe6Fixtures("reworded")],
];
const DOC_ONLY_DIFF_PATH = /^(?:AGENTS\.md|HANDBOOK\.md|README\.md|UPGRADING\.md|CHANGELOG\.md|SECURITY\.md|docs\/(?:.+\.md|sources\.lock\.json)|changelog\.d\/[^/]+\.md|plans\/.+\.md|references\/.+\.md|skills\/.+\.md|templates\/.+\.md|examples\/.+\.md|agents\/.+\.md)$/;
const FAST_SECTION_NAMES = new Set([
  "handbook",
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
const inShardOrCi = Boolean(isShard || SECTION_TIMINGS || process.env.CI);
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
  await runParallelLocalShards(3);
}

const activeDir = process.env.MONO_VERIFY_ACTIVE_DIR;
const activeStep = process.env.MONO_VERIFY_ACTIVE_STEP;
const activeRecord = activeDir && activeStep ? path.join(activeDir, `${activeStep}.${process.pid}.json`) : null;
if (activeRecord) {
  delete process.env.MONO_VERIFY_ACTIVE_DIR;
  delete process.env.MONO_VERIFY_ACTIVE_STEP;
  process.on("exit", () => { try { fs.unlinkSync(activeRecord); } catch {} });
}
const sectionTimings = {};
for (const { name, run } of shardSections(SECTIONS.map(([name, weight, run]) => ({ name, weight, run })))) {
  const started = Date.now();
  if (activeRecord) {
    try { fs.writeFileSync(activeRecord, JSON.stringify({ step: activeStep, pid: process.pid, file: "scripts/validate-workflow.mjs", test: name, startedAt: started })); } catch {}
  }
  await run();
  sectionTimings[name] = Date.now() - started;
}
if (activeRecord) { try { fs.unlinkSync(activeRecord); } catch {} }
if (SECTION_TIMINGS) fs.writeFileSync(SECTION_TIMINGS, `${JSON.stringify(sectionTimings, null, 2)}\n`);

if (failures.length > 0) {
  console.error("Mono workflow validation failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`Mono workflow validation passed (${listSkillNames().length} skills checked).`);

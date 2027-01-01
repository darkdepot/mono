#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { deliveryConfig, shipBotMode, validateModels, validateLanding, isMain } from "./runtime.mjs";
import { choicesFileOf, configFile, duplicateConfigWarning, orchestrationTools, toolConfigWarning, deprecatedFields, overlayChoices, releasePolicy, sectionLabel, smallFixPermission, unknownSections, validateDesignConfig } from "./settings.mjs";
import { settingsView, renderText } from "./settings-show.mjs";
import { activeProfile } from "./model-profiles.mjs";
import { validateIdeaGate, validateResearchGate } from "./idea-gate.mjs";

import { validateQaConfig } from "./qa-recipe.mjs";
import { validateDeployConfig } from './deploy-config.mjs';
import { validateLinearEstimatesConfig } from './linear-estimates.mjs';
import { validateProjectLabelsConfig } from './project-labels.mjs';
import { deliveryCapability, workerRoleSpec } from "./model-routing.mjs";

function preapplyMandate(config) {
  const preapply = config.orchestration?.preapply;
  if (preapply === undefined) return null;
  if (!preapply || typeof preapply !== "object" || Array.isArray(preapply) || (preapply.mandate !== undefined && typeof preapply.mandate !== "string"))
    throw new Error("orchestration.preapply.mandate must be a URL string");
  const mandate = preapply.mandate?.trim();
  if (!mandate) return null;
  let url;
  try { url = new URL(mandate); } catch { throw new Error("orchestration.preapply.mandate must be a comment URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || /\s/u.test(mandate))
    throw new Error("orchestration.preapply.mandate must be a comment URL");
  return mandate;
}

const configPathIn = (repo) => path.relative(repo, configFile(repo));
const LEGACY_CONFIG_RELATIVE_PATH = ".agents/mono-workflow.config.md";
const PREVIOUS_CONFIG_RELATIVE_PATH = ".agents/linear-workflow.config.json";
const PREVIOUS_LEGACY_CONFIG_RELATIVE_PATH = ".agents/linear-workflow.config.md";
const LEGACY_FILES = [
  ".agents/mono-workflow-check.mjs",
  ".agents/mono-workflow.lock.json",
  LEGACY_CONFIG_RELATIVE_PATH,
  ".github/workflows/update-mono-workflow.yml",
  ".github/workflows/update-mono-agent-workflow.yml",
  PREVIOUS_CONFIG_RELATIVE_PATH,
  PREVIOUS_LEGACY_CONFIG_RELATIVE_PATH,
  ".agents/linear-workflow-check.mjs",
  ".agents/linear-workflow.lock.json",
  ".github/workflows/update-linear-workflow.yml",
  ".github/workflows/update-linear-agent-workflow.yml",
];

function usage() {
  console.error(
    "Usage: node scripts/project-config.mjs --repo /path/to/project [--project-name Name] [--consumer-name LegacyName] [--write] [--clean] [--check] [--print] [--show [--json]]"
  );
  process.exit(2);
}

// A flag's value is never another flag.
function value(next) {
  if (!next || next.startsWith("--")) usage();
  return next;
}

function parseArgs(argv) {
  const args = {
    check: false,
    clean: false,
    projectName: "",
    print: false,
    json: false,
    repo: "",
    show: false,
    write: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--repo") {
      args.repo = value(argv[++index]);
    } else if (arg === "--project-name" || arg === "--consumer-name") {
      args.projectName = value(argv[++index]);
    } else if (arg === "--write") {
      args.write = true;
    } else if (arg === "--clean") {
      args.clean = true;
    } else if (arg === "--check") {
      args.check = true;
    } else if (arg === "--print") {
      args.print = true;
    } else if (arg === "--show") {
      args.show = true;
    } else if (arg === "--json") {
      args.json = true;
    } else if (arg === "--help" || arg === "-h") {
      usage();
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
    }
  }

  if (!args.repo) usage();
  if (!args.write && !args.clean && !args.check && !args.print && !args.show) usage();
  // --json belongs to --show, and --show --json is the only stdout producer of its run.
  if (args.json && !args.show) usage();
  if (args.show && args.json && (args.print || args.write || args.clean || args.check)) usage();
  // --show is read only: it never runs together with a writing action.
  if (args.show && (args.write || args.clean)) usage();
  args.repo = path.resolve(args.repo);
  return args;
}

function titleize(value) {
  return value
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.slice(0, 1).toUpperCase() + part.slice(1))
    .join(" ");
}

// Ship and review feedback run inside mono:ship; these names keep older configs valid.
const BUILT_IN_SHIP_ALIASES = {
  ship: ["mono", "gstack ship"],
  reviewFeedback: ["mono", "compound-engineering:ce-resolve-pr-feedback"],
};

function normalizeOptionalWorkflow(value) {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || /^none$/i.test(trimmed)) return null;
  return trimmed;
}

function parseList(value) {
  const normalized = normalizeOptionalWorkflow(value);
  if (!normalized) return [];
  return normalized
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// MONO-545: a new product's file holds only its explicit choices (name, Linear team, languages); everything else
// comes from the pack's defaults (scripts/settings-defaults.json) through scripts/settings.mjs.
function defaultConfig(projectName) {
  return {
    schemaVersion: 1,
    projectName,
    linearTeam: projectName,
    languages: {
      linear: "Russian",
      repo: "English",
    },
  };
}

function parseLegacyMarkdownConfig(text, projectName) {
  // A migrated legacy file keeps what it carried, in its old shape.
  const config = {
    ...defaultConfig(projectName),
    artifactRoots: [],
    workflows: { implementation: null, ship: null, documentation: null, reviewFeedback: null },
  };
  for (const line of text.split("\n")) {
    const match = line.match(/^\s*-\s*([^:]+):\s*(.*)$/);
    if (!match) continue;
    const key = match[1].trim();
    const value = match[2].trim();

    if (key === "Consumer") config.projectName = value || config.projectName;
    if (key === "Linear team") config.linearTeam = value || config.linearTeam;
    if (key === "Linear-facing Project, PRD, Tech Spec, Issue, and comment language") {
      config.languages.linear = value || config.languages.linear;
    }
    if (key === "Repo docs and code comments language") {
      config.languages.repo = value || config.languages.repo;
    }
    if (key === "Artifact roots") config.artifactRoots = parseList(value);
    if (key === "Implementation workflow") config.workflows.implementation = normalizeOptionalWorkflow(value);
    if (key === "Ship workflow") config.workflows.ship = normalizeOptionalWorkflow(value);
    if (key === "Documentation workflow") config.workflows.documentation = normalizeOptionalWorkflow(value);
    if (key === "Review feedback workflow") config.workflows.reviewFeedback = normalizeOptionalWorkflow(value);
    if (key === "Deploy workflow") config.workflows.deploy = normalizeOptionalWorkflow(value);
  }
  return config;
}

function readJsonConfig(configPath, failures = []) {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    failures.push(`Project config is not valid JSON: ${path.join(".agents", path.basename(configPath))} (${error.message})`);
    return null;
  }
}

function configFromRepo(repo, projectName) {
  const jsonPath = configFile(repo);
  const legacyPath = path.join(repo, LEGACY_CONFIG_RELATIVE_PATH);
  const previousJsonPath = path.join(repo, PREVIOUS_CONFIG_RELATIVE_PATH);
  const previousLegacyPath = path.join(repo, PREVIOUS_LEGACY_CONFIG_RELATIVE_PATH);
  if (fs.existsSync(jsonPath)) {
    const failures = [];
    const config = readJsonConfig(jsonPath, failures);
    if (!config) throw new Error(failures.join("\n"));
    return config;
  }
  if (fs.existsSync(previousJsonPath)) {
    const failures = [];
    const config = readJsonConfig(previousJsonPath, failures);
    if (!config) throw new Error(failures.join("\n"));
    return config;
  }
  if (fs.existsSync(legacyPath)) {
    return parseLegacyMarkdownConfig(fs.readFileSync(legacyPath, "utf8"), projectName);
  }
  if (fs.existsSync(previousLegacyPath)) {
    return parseLegacyMarkdownConfig(fs.readFileSync(previousLegacyPath, "utf8"), projectName);
  }
  return defaultConfig(projectName);
}

// MONO-564: the closed list of placeholders a config generator wrote (the old markdown generator); only a whole
// trimmed field value counts, so free text such as "--run-id <own id>" passes. A new entry comes with its generator.
const GENERATOR_PLACEHOLDERS = new Set([
  "<set team name>",
  "<set language>",
  "<set consumer ship workflow>",
  "<optional review feedback workflow>",
]);

function hasPlaceholder(value) {
  if (typeof value === "string") return GENERATOR_PLACEHOLDERS.has(value.trim());
  if (Array.isArray(value)) return value.some((entry) => hasPlaceholder(entry));
  if (value && typeof value === "object") return Object.values(value).some((entry) => hasPlaceholder(entry));
  return false;
}

// The product file check without the repository scan; settings-check.mjs compares it before and after a rewrite.
export function validateConfig(config, failures) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    failures.push("Project config must be a JSON object");
    return;
  }
  if (config.schemaVersion !== 1) failures.push("Project config schemaVersion must be 1");
  for (const field of ["projectName", "linearTeam"]) {
    if (typeof config[field] !== "string" || config[field].trim().length === 0) {
      failures.push(`Project config missing ${field}`);
    }
  }
  if (!config.languages || typeof config.languages !== "object") {
    failures.push("Project config missing languages");
  } else {
    for (const field of ["linear", "repo"]) {
      if (typeof config.languages[field] !== "string" || config.languages[field].trim().length === 0) {
        failures.push(`Project config missing languages.${field}`);
      }
    }
  }
  // artifactRoots and workflows are optional (MONO-545); a value present is still checked.
  if (!("artifactRoots" in config)) {
    // absent: no artifact roots
  } else if (!Array.isArray(config.artifactRoots)) {
    failures.push("Project config artifactRoots must be an array");
  } else if (!config.artifactRoots.every((entry) => typeof entry === "string" && entry.trim().length > 0)) {
    failures.push("Project config artifactRoots entries must be non-empty strings");
  }
  if (!("workflows" in config)) {
    // absent: built-in workflows
  } else if (!config.workflows || typeof config.workflows !== "object" || Array.isArray(config.workflows)) {
    failures.push("Project config workflows must be an object");
  } else {
    // implementation, ship and reviewFeedback are deprecated (MONO-545): a warning, never a failure.
    for (const field of ["documentation"]) {
      if (!(field in config.workflows)) continue;
      const value = config.workflows[field];
      if (value !== null && (typeof value !== "string" || value.trim().length === 0)) {
        failures.push(`Project config workflows.${field} must be a string or null`);
      } else if (field in BUILT_IN_SHIP_ALIASES && value !== null && !BUILT_IN_SHIP_ALIASES[field].includes(value.trim())) {
        failures.push(`Project config workflows.${field} "${value}" is not supported: Ship is built in; use null, "mono" or ${BUILT_IN_SHIP_ALIASES[field].filter((name) => name !== "mono").map((name) => `"${name}"`).join(", ")}`);
      }
    }
    if ("qa" in config.workflows) {
      const value = config.workflows.qa;
      if (value !== null && (typeof value !== "string" || value.trim().length === 0)) {
        failures.push("Project config workflows.qa must be a string or null");
      }
    }
  }
  // prerequisites (the old review helper flag) is no longer required; an existing value is accepted silently.
  // Legacy workflows.deploy and deployApproval are accepted and ignored.
  if ('deploy' in config) try { validateDeployConfig(config.deploy); } catch (error) { failures.push(error.message); }
  try { validateDesignConfig(config.design); } catch (error) { failures.push(error.message); }
  try { validateLinearEstimatesConfig(config.linearEstimates); } catch (error) { failures.push(error.message); }
  try { validateProjectLabelsConfig(config.projectLabels); } catch (error) { failures.push(error.message); }
  if ("issueOnlyLane" in config) {
    const lane = config.issueOnlyLane;
    // The lane has no switch: `enabled` is accepted silently and ignored.
    if (typeof lane !== "object" || lane === null || Array.isArray(lane)) {
      failures.push("Project config issueOnlyLane must be an object");
    } else if (
      "ownerPrincipal" in lane &&
      (typeof lane.ownerPrincipal !== "string" || lane.ownerPrincipal.trim().length === 0)
    ) {
      failures.push("Project config issueOnlyLane.ownerPrincipal must be a non-empty stable Linear user ID when set");
    }
  }
  if ("qa" in config) {
    try { validateQaConfig(config.qa, config); } catch (error) { failures.push(error.message); }
  }
  if ("qaAuth" in config) {
    const allowed = ["cookie-import", "test-account", "owner-session"];
    if (config.qaAuth !== null && !allowed.includes(config.qaAuth)) {
      failures.push(`Project config qaAuth must be one of: ${allowed.join(", ")}`);
    }
  }
  if ("orchestration" in config) {
    const orchestration = config.orchestration;
    if (!orchestration || typeof orchestration !== "object" || Array.isArray(orchestration)) {
      failures.push("Project config orchestration must be an object");
    } else {
      const allowedTransports = ["codex-cli", "claude-cli", "agy-cli", "claude-code-desktop", "fallback"];
      if ("transport" in orchestration && orchestration.transport !== null && !allowedTransports.includes(orchestration.transport)) {
        failures.push(`Project config orchestration.transport must be one of: ${allowedTransports.join(", ")}`);
      }
      // MONO-572: a managed worker transport that declares it cannot deliver is refused when the settings are saved.
      if (workerRoleSpec(orchestration.transport) && !deliveryCapability(orchestration.transport).ok)
        failures.push(`Project config orchestration.transport: ${deliveryCapability(orchestration.transport).reason}`);
      const allowedWorkerAudiences = ["gpt-worker", "claude-5"];
      if (
        "workerAudience" in orchestration &&
        orchestration.workerAudience !== null &&
        !allowedWorkerAudiences.includes(orchestration.workerAudience)
      ) {
        failures.push(
          `Project config orchestration.workerAudience must be one of: ${allowedWorkerAudiences.join(", ")}`
        );
      }
      try { preapplyMandate(config); } catch (error) { failures.push(error.message); }
      try { smallFixPermission(config); } catch (error) { failures.push(error.message); }
      try { releasePolicy(config); } catch (error) { failures.push(error.message); }
      try { deliveryConfig(config); } catch (error) { failures.push(`Project config orchestration.delivery: ${error.message}`); }
      try { orchestrationTools(config); } catch (error) { failures.push(`Project config ${error.message}`); }
      try { shipBotMode(config); } catch (error) { failures.push(`Project config ${error.message}`); }
    }
  }
  // Deprecated fields only warn (MONO-545): their old text is not scanned for placeholders.
  const currentFields = structuredClone(config);
  for (const { field } of deprecatedFields(config)) {
    const keys = field.split("."), parent = keys.slice(0, -1).reduce((at, key) => at?.[key], currentFields);
    if (parent && typeof parent === "object") delete parent[keys.at(-1)];
  }
  if (hasPlaceholder(currentFields)) {
    failures.push("Project config contains unresolved <...> placeholder");
  }
  // Resolve aliases as launches do and validate the review pair's native routes.
  try { validateModels(config, { reviewerRole: "code-review" }); } catch (error) { failures.push(error.message); }
  try { validateLanding(config); } catch (error) { failures.push(error.message); }
  try { validateIdeaGate(config.ideaGate, config.languages?.linear); } catch (error) { failures.push(error.message); }
  try { validateResearchGate(config.researchGate); } catch (error) { failures.push(error.message); }
  try { validateResearchGate(config.discoveryGate); } catch (error) { failures.push(`${error.code ? `${error.code}: ` : ""}${error.message.replaceAll("researchGate", "discoveryGate")}`); }
  if ("landWorkflow" in config || config.workflows?.land) {
    failures.push("Project config must use deploy.targets, not Land workflow compatibility fields");
  }
}

function scanLegacyProjectFiles(repo) {
  const legacy = [];
  for (const relativePath of LEGACY_FILES) {
    if (fs.existsSync(path.join(repo, relativePath))) legacy.push(relativePath);
  }

  for (const skillsRoot of [".agents/skills", ".claude/skills"]) {
    const absoluteRoot = path.join(repo, skillsRoot);
    if (!fs.existsSync(absoluteRoot)) continue;
    for (const entry of fs.readdirSync(absoluteRoot, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        (entry.name.startsWith("mono-") || entry.name.startsWith("linear-"))
      ) {
        legacy.push(path.join(skillsRoot, entry.name));
      }
    }
  }

  return legacy.sort();
}

function removeEmptyDir(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.rmdirSync(dir);
  } catch {
    // Directory still has project-owned files.
  }
}

function cleanLegacyProjectFiles(repo) {
  for (const relativePath of LEGACY_FILES) {
    fs.rmSync(path.join(repo, relativePath), { recursive: true, force: true });
  }

  for (const skillsRoot of [".agents/skills", ".claude/skills"]) {
    const absoluteRoot = path.join(repo, skillsRoot);
    if (!fs.existsSync(absoluteRoot)) continue;
    for (const entry of fs.readdirSync(absoluteRoot, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        (entry.name.startsWith("mono-") || entry.name.startsWith("linear-"))
      ) {
        fs.rmSync(path.join(absoluteRoot, entry.name), { recursive: true, force: true });
      }
    }
    removeEmptyDir(absoluteRoot);
  }

  removeEmptyDir(path.join(repo, ".github", "workflows"));
  removeEmptyDir(path.join(repo, ".github"));
  removeEmptyDir(path.join(repo, ".claude", "skills"));
  removeEmptyDir(path.join(repo, ".claude"));
}

function writeConfig(repo, config) {
  const configPath = configFile(repo);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

function checkProject(repo) {
  const failures = [];
  const warnings = [];
  const configPath = configFile(repo);
  if (!fs.existsSync(configPath)) {
    failures.push(`Missing project config: ${configPathIn(repo)}`);
  } else {
    const duplicateWarning = duplicateConfigWarning(repo);
    if (duplicateWarning) warnings.push(`Warning: ${duplicateWarning}`);
    const config = readJsonConfig(configPath, failures);
    // The pack's own choices for an old-shape file live next to it (MONO-545, U9); the check covers both together.
    const choicesPath = choicesFileOf(configPath), choicesName = path.relative(repo, choicesPath);
    let choices = null;
    if (config && fs.existsSync(choicesPath)) {
      try { choices = JSON.parse(fs.readFileSync(choicesPath, "utf8")); } catch (error) { failures.push(`Choices file is not valid JSON: ${choicesName} (${error.message})`); }
      if (choices !== null && (typeof choices !== "object" || Array.isArray(choices))) { failures.push(`Choices file must be a JSON object: ${choicesName}`); choices = null; }
    }
    let checked = config;
    if (config && choices) {
      try { checked = overlayChoices(config, choices); } catch (error) { failures.push(error.message); checked = null; }
    }
    if (checked) validateConfig(checked, failures);
    // Deprecated fields are accepted with one warning line each; pairingAccepted and issueOnlyLane.enabled quietly.
    if (checked && typeof checked === "object" && !Array.isArray(checked)) {
      const warning = toolConfigWarning(checked);
      if (warning) warnings.push(`Warning: ${warning}`);
      for (const { field, kind } of deprecatedFields(checked)) {
        if (kind !== "silent") warnings.push(`Warning: ${field} is deprecated${kind === "humanText" ? "; its text stays until you move it" : ""}`);
      }
    }
    // MONO-566: an unknown top-level section of either file warns (with a close known name), never fails.
    for (const { field, file, suggestion } of unknownSections(config, choices)) {
      warnings.push(`Warning: unknown field ${sectionLabel(field)}${file === "choices" ? ` in ${choicesName}` : ""}${suggestion ? ` (did you mean ${suggestion}?)` : ""}`);
    }
  }
  for (const warning of warnings) console.log(warning);

  const legacyFiles = scanLegacyProjectFiles(repo);
  for (const relativePath of legacyFiles) {
    failures.push(`Legacy Mono workflow project install file must be removed: ${relativePath}`);
  }

  if (failures.length > 0) {
    console.error("Mono workflow project config check failed:");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }

  console.log(`Mono workflow project config check passed for ${repo}`);
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(args.repo) || !fs.statSync(args.repo).isDirectory()) {
    console.error(`Project repo does not exist: ${args.repo}`);
    process.exit(1);
  }

  const projectName = args.projectName || titleize(path.basename(args.repo));
  const monoConfigPath = configFile(args.repo);
  const migratableConfigPaths = [
    LEGACY_CONFIG_RELATIVE_PATH,
    PREVIOUS_CONFIG_RELATIVE_PATH,
    PREVIOUS_LEGACY_CONFIG_RELATIVE_PATH,
  ].map((relativePath) => path.join(args.repo, relativePath));

  if (args.write) {
    let config = null;
    try {
      config = configFromRepo(args.repo, projectName);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    writeConfig(args.repo, config);
    console.log(`Wrote ${configPathIn(args.repo)} for ${args.repo}`);
  }

  if (args.clean) {
    if (
      !args.write &&
      !fs.existsSync(monoConfigPath) &&
      migratableConfigPaths.some((configPath) => fs.existsSync(configPath))
    ) {
      console.error(
        `Refusing to clean the only project config. Run with --write --clean to migrate it to ${configPathIn(args.repo)}.`
      );
      process.exit(1);
    }
    cleanLegacyProjectFiles(args.repo);
    console.log(`Cleaned legacy Mono workflow files for ${args.repo}`);
  }

  if (args.print) {
    try {
      console.log(JSON.stringify(configFromRepo(args.repo, projectName), null, 2));
      // --print shows the file as it is; the effective settings with the source of each value: --show.
      console.error(`Effective settings with sources: node scripts/settings-show.mjs --repo ${args.repo}`);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }

  // The effective settings and where each value comes from (MONO-546): the same view as settings-show.mjs.
  if (args.show) {
    try {
      const view = settingsView({ file: monoConfigPath, profile: activeProfile() });
      console.log(args.json ? JSON.stringify(view, null, 2) : renderText(view));
      if (view.errors.length) process.exitCode = 1;
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  }

  if (args.check) {
    checkProject(args.repo);
  }
}

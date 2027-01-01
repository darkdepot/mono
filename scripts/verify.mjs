#!/usr/bin/env node

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DOCS_ONLY_PATH, disableGitAutoMaintenance, isDocsOnlyDiff, isMain, verificationEnvironment } from "./runtime.mjs";
export { DOCS_ONLY_PATH, isDocsOnlyDiff };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_LOCAL_JOBS = 12;
const GIB = 1024 ** 3;
// macOS APFS fsync and subprocess overhead make these suites run much longer than their
// Ubuntu CI weights. Lift only their low-weight tail shards on local Darwin runs so they
// finish in the middle without bunching up at t=0 (CI plan and digest stay unchanged).
const DARWIN_LOCAL_WEIGHT_FLOOR = new Map([
  ["pack-install", 14], ["delivery-runtime", 14], ["code-review", 14],
  ["deploy", 14], ["agent-launch", 14], ["validate-workflow", 14],
  ["claude-worker", 14], ["skills", 14], ["fast-review-auto-merge", 14],
  ["workbench-deploy-readiness", 14],
  ["workbench-agent", 14], ["workbench-rollback", 14],
]);

function macPerfCores() {
  try {
    const value = Number(execFileSync("/usr/sbin/sysctl", ["-n", "hw.perflevel0.logicalcpu"], { encoding: "utf8" }).trim());
    return Number.isInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

// On macOS, /usr/bin/git and /usr/bin/python3 are xcrun shims that add an extra
// exec and contend on xcrun_db. Insert Xcode's direct usr/bin right before
// /usr/bin so fixture stubs and Homebrew binaries earlier in PATH still win.
export function directToolPath(currentPath, { platform = process.platform, resolveGit } = {}) {
  if (platform !== "darwin" || !currentPath) return currentPath;
  try {
    const gitPath = (resolveGit
      ? resolveGit()
      : execFileSync("/usr/bin/xcrun", ["-f", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
    const binDir = gitPath ? path.dirname(gitPath) : "";
    if (!binDir || binDir === "/usr/bin") return currentPath;
    const parts = currentPath.split(path.delimiter);
    const usrBin = parts.indexOf("/usr/bin");
    if (usrBin === -1 || parts.slice(0, usrBin).includes(binDir)) return currentPath;
    parts.splice(usrBin, 0, binDir);
    return parts.join(path.delimiter);
  } catch {
    return currentPath;
  }
}

// Scale local parallelism with hardware: count performance cores at full weight
// and remaining cores at half, bounded by memory (4 GiB per job) and MAX_LOCAL_JOBS.
// MONO_VERIFY_JOBS always overrides; MONO_VERIFY_JOBS=1 runs one check at a time.
export function localJobs({
  env = process.env,
  cores = os.availableParallelism(),
  memBytes = os.totalmem(),
  platform = process.platform,
  perfCores,
} = {}) {
  const requested = Number(env.MONO_VERIFY_JOBS);
  if (Number.isInteger(requested) && requested > 0) return requested;
  const perf = perfCores ?? (platform === "darwin" ? macPerfCores() : 0);
  const cpuCap = perf > 0 && perf <= cores
    ? perf + Math.floor((cores - perf) / 2)
    : Math.floor(cores / 2);
  const memCap = Math.floor(memBytes / (4 * GIB));
  return Math.max(1, Math.min(MAX_LOCAL_JOBS, cores, cpuCap, memCap));
}

// Cap nested `node --test` file concurrency on local runs so unsharded and
// large multi-file suites stay concurrent without letting sharded 2-4 file
// steps double total process count past the host core budget.
export function localFileConcurrency(cores, jobs, testFiles = 2, sharded = true) {
  const base = Math.max(1, Math.min(4, Math.floor(cores / jobs)));
  return (!sharded || testFiles >= 5) && cores >= 8 ? Math.max(2, base) : base;
}

// --timings adds a JUnit reporter next to the usual one; node --test options
// must come before the test files. activeTracker preloads active-test tracking
// via `--import=<url>?mono-active` (which does not end in `.mjs`) so hanging or
// cancelled runs can report the exact active test without changing normal output.
export function stepCommandArgs(step, { machine, timings, cores, jobs, fileConcurrency, activeTracker } = {}) {
  if (step.cmd !== "node" || step.cmdArgs[0] !== "--test") return step.cmdArgs;
  let args = step.cmdArgs;
  if (machine === undefined) {
    const testFiles = args.filter((arg) => !arg.startsWith("-") && arg.endsWith(".mjs")).length;
    const cap = fileConcurrency > 0 ? fileConcurrency : (cores > 0 && jobs > 0 ? localFileConcurrency(cores, jobs, testFiles, Boolean(step.shard)) : 0);
    if (testFiles > 1 && cap > 0) {
      const explicitArg = args.find((arg) => arg.startsWith("--test-concurrency="));
      const explicit = explicitArg ? Number(explicitArg.slice("--test-concurrency=".length)) : Infinity;
      const limit = Number.isInteger(explicit) && explicit > 0 ? Math.min(explicit, cap) : cap;
      args = ["--test", `--test-concurrency=${limit}`, ...args.slice(1).filter((arg) => !arg.startsWith("--test-concurrency="))];
    }
  }
  if (timings) {
    args = ["--test", "--test-reporter=spec", "--test-reporter-destination=stdout",
      "--test-reporter=junit", `--test-reporter-destination=${path.join(timings, `${step.id}.xml`)}`, ...args.slice(1)];
  }
  return activeTracker ? [`--import=${activeTracker}`, ...args] : args;
}

function usage(exitCode = 2) {
  console.error("Usage: node scripts/verify.mjs [--machine <i>/<n> [--report <file>]] [--timings <dir>] [--pr-scope | --scope <full|docs-only>]");
  console.error("       node scripts/verify.mjs --list [--machines <n>] [--pr-scope | --scope <full|docs-only>]");
  console.error("       node scripts/verify.mjs --collect <dir> --machines <n> [--pr-scope | --scope <full|docs-only>]");
  console.error("");
  console.error("Without options every check runs on this machine.");
  console.error("Options:");
  console.error("  --machine <i>/<n>  Run only the checks the plan assigns to machine i of n");
  console.error("  --report <file>    Write local or machine results as JSON");
  console.error("  --rerun-failed <file>  Retry failed units from a local report on this clean HEAD");
  console.error("  --timings <dir>    Write per-test JUnit timings of node --test checks");
  console.error("  --pr-scope         Infer docs-only vs full scope from PR diff against origin/$GITHUB_BASE_REF");
  console.error("  --scope <name>     Use an explicit scope (full or docs-only) without re-inspecting git diff");
  console.error("  --list             Print the plan as JSON (with --machines: the machine split)");
  console.error("  --collect <dir>    Check that the part reports in <dir> cover the whole plan");
  console.error("                     for this commit, once each, all green");
  console.error("  --help, -h         Show this help and exit");
  process.exit(exitCode);
}

function parseCount(value, name) {
  if (!/^[1-9][0-9]*$/.test(value ?? "")) { console.error(`${name} needs a positive integer`); usage(); }
  return Number(value);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      if (index + 1 >= argv.length) { console.error(`${arg} needs a value`); usage(); }
      return argv[++index];
    };
    if (arg === "--help" || arg === "-h") {
      usage(0);
    } else if (arg === "--machine") {
      const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value());
      if (!match || Number(match[1]) > Number(match[2])) { console.error("--machine needs <i>/<n> with 1 <= i <= n"); usage(); }
      options.machine = Number(match[1]);
      options.machines = Number(match[2]);
    } else if (arg === "--machines") {
      options.machinesFlag = parseCount(value(), "--machines");
    } else if (arg === "--report") {
      options.report = path.resolve(value());
    } else if (arg === "--rerun-failed") {
      options.retry = path.resolve(value());
    } else if (arg === "--timings") {
      options.timings = path.resolve(value());
    } else if (arg === "--pr-scope") {
      options.prScope = true;
    } else if (arg === "--scope") {
      const scope = value();
      if (scope !== "full" && scope !== "docs-only") { console.error("--scope must be full or docs-only"); usage(); }
      options.scope = scope;
    } else if (arg === "--list") {
      options.list = true;
    } else if (arg === "--collect") {
      options.collect = path.resolve(value());
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
    }
  }
  if (options.machinesFlag !== undefined) {
    if (options.machine !== undefined) { console.error("--machines conflicts with --machine"); usage(); }
    if (!options.list && !options.collect) { console.error("--machines needs --list or --collect"); usage(); }
    options.machines = options.machinesFlag;
  }
  if (options.collect && !options.machines) { console.error("--collect needs --machines"); usage(); }
  if (options.scope && options.prScope) { console.error("--scope conflicts with --pr-scope"); usage(); }
  if (options.report && (options.list || options.collect)) usage();
  if (options.retry && (options.report || options.machine || options.list || options.collect)) usage();
  if ([options.list, options.collect, options.machine !== undefined].filter(Boolean).length > 1) {
    console.error("--list, --collect and --machine are separate modes");
    usage();
  }
  return options;
}

const verificationEnv = {
  ...disableGitAutoMaintenance(verificationEnvironment()),
  MONO_HOUSEKEEP_BACKGROUND: "0",
};

// In CI (GITHUB_BASE_REF set, base ref fetched) the working tree is clean, so a
// bare `git diff --check` is a no-op; check the committed PR range instead.
function whitespaceCheckArgs() {
  const baseRef = process.env.GITHUB_BASE_REF;
  if (baseRef) {
    try {
      execFileSync("git", ["rev-parse", "--verify", `origin/${baseRef}`], { cwd: root, env: verificationEnv, stdio: "ignore" });
      return ["diff", "--check", `origin/${baseRef}...HEAD`];
    } catch {
      // base ref not fetched — fall back to the working-tree check
    }
  }
  return ["diff", "--check"];
}

const whitespaceArgs = whitespaceCheckArgs();

// Fail-closed PR scope: only a PR whose diff against origin/$GITHUB_BASE_REF
// stays strictly inside docs/, plans/ or changelog.d/ files that no other test
// suite reads uses the docs-only plan (DOCS_ONLY_PATH / isDocsOnlyDiff live in
// scripts/runtime.mjs so scripts/gate.mjs enforces the exact same allowlist).
const DOCS_ONLY_STEPS = new Set([
  "whitespace", "lint-artifacts", "docs-check", "docs-check-test",
  "prose-check", "wiki-sync", "read-budget", "release-notes",
]);
const docsOnlyExtraUnits = [
  { id: "validate-workflow-fast", step: "validate-workflow-fast", weight: 2, label: "node scripts/validate-workflow.mjs --fast", cmd: "node", cmdArgs: ["scripts/validate-workflow.mjs", "--fast"] },
];
function resolveScope(options) {
  if (options.scope) return options.scope;
  if (!options.prScope) return "full";
  const baseRef = process.env.GITHUB_BASE_REF;
  if (!baseRef) return "full";
  try {
    execFileSync("git", ["rev-parse", "--verify", `origin/${baseRef}`], { cwd: root, env: verificationEnv, stdio: "ignore" });
    const raw = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", `origin/${baseRef}...HEAD`], {
      cwd: root, env: verificationEnv, encoding: "utf8",
    });
    const files = raw.split("\0").filter(Boolean);
    if (isDocsOnlyDiff(files)) return "docs-only";
  } catch {
    // Missing base ref or unreadable diff fails closed to the full suite.
  }
  return "full";
}

const steps = [
  { id: "deploy", weight: [4, 20, 12, 7, 10, 11, 19, 13, 19, 19, 13, 19], shards: 12, label: "node --test deploy", cmd: "node", cmdArgs: ["--test", "scripts/deploy.test.mjs"] },
  // A green run still shows both budget lines: bytes, ceiling and what remains.
  { id: "read-budget", weight: 1, label: "bin/mono read-budget", cmd: "bin/mono", cmdArgs: ["read-budget", "--advisory"], echo: /^(?:Read budget|Deploy):/ },
  { id: "pack-install", weight: [31, 12, 22, 30, 12, 30, 13, 9, 16, 6, 11, 14, 9, 13, 10, 14, 7, 18, 15, 10, 10, 21, 31, 31, 17], shards: 25, label: "node --test pack installation", cmd: "node", cmdArgs: ["--test", "scripts/pack-install.test.mjs"] },
  { id: "codex-entry", weight: 2, label: "node --test Codex stable entrypoint", cmd: "node", cmdArgs: ["--test", "scripts/codex-entry.test.mjs"] },
  { id: "host-entry", weight: 2, label: "node --test Claude and Antigravity stable entrypoints", cmd: "node", cmdArgs: ["--test", "scripts/host-entry.test.mjs"] },
  { id: "wiki-sync", weight: 8, label: "node --test wiki sync program", cmd: "node", cmdArgs: ["--test", "scripts/wiki-sync.test.mjs"] },
  { id: "code-review", weight: [6, 8, 11, 5, 4, 7, 5], shards: 7, label: "node --test code review rounds and dataset", cmd: "node", cmdArgs: ["--test", "scripts/code-review.test.mjs", "scripts/code-review-eval.test.mjs", "scripts/code-review-login.test.mjs", "scripts/code-review-agy.test.mjs", "scripts/code-review-chunked.test.mjs", "scripts/code-review-cause.test.mjs", "scripts/host-slots.test.mjs", "scripts/review-groups.test.mjs", "scripts/login-preflight.test.mjs"] },
  // Reads 20 historical commits from evals/code-review/real-changes.json; CI unshallows only this machine.
  { id: "code-review-real", weight: 18, label: "node --test code review real pack changes", cmd: "node", cmdArgs: ["--test", "scripts/code-review-real.test.mjs"] },
  // Kept whole until MONO-713 settles its timing fixes in this file.
  { id: "claude-login", weight: 1, label: "node --test Claude login", cmd: "node", cmdArgs: ["--test", "scripts/claude-login.test.mjs"] },
  { id: "skills", weight: [13, 15, 11, 13, 16], shards: 5, label: "node --test skills probe samples", cmd: "node", cmdArgs: ["--test", "scripts/skills-probe.test.mjs", "scripts/skills-owner.test.mjs", "scripts/skills-run.test.mjs", "scripts/skills-trace.test.mjs", "scripts/skills-proof.test.mjs", "scripts/skills-records.test.mjs", "scripts/skills-process.test.mjs", "scripts/skills-catalog.test.mjs", "scripts/skills-dialogue.test.mjs", "scripts/skills-release.test.mjs", "scripts/skills-live.test.mjs"] },
  { id: "skills-continuation", weight: 2, label: "node --test skills continuation", cmd: "node", cmdArgs: ["--test", "scripts/skills-continuation.test.mjs"] },
  { id: "sim-seats", weight: [10, 7, 10], shards: 3, label: "node --test simulator seats", cmd: "node", cmdArgs: ["--test", "--test-timeout=120000", "scripts/sim-seats.test.mjs"] },
  { id: "qa", weight: 6, label: "node --test QA fixtures", cmd: "node", cmdArgs: ["--test", "scripts/qa-screen.test.mjs", "scripts/qa-certificate.test.mjs", "scripts/qa-evals.test.mjs", "scripts/ship-evals.test.mjs", "scripts/qa-gate.test.mjs", "scripts/qa-setup.test.mjs", "scripts/qa-publication.test.mjs", "scripts/qa-workspace.test.mjs"] },
  { id: "qa-stand", weight: 12, label: "node --test QA stand", cmd: "node", cmdArgs: ["--test", "scripts/qa-stand.test.mjs"] },
  { id: "qa-gpt-launch", weight: [5, 2, 6, 6], shards: 4, label: "node --test QA GPT launch", cmd: "node", cmdArgs: ["--test", "scripts/qa-gpt-launch.test.mjs"] },
  { id: "whitespace", weight: 1, label: `git ${whitespaceArgs.join(" ")}`, cmd: "git", cmdArgs: whitespaceArgs },
  { id: "check-project-config", weight: 1, label: "node --check scripts/project-config.mjs", cmd: "node", cmdArgs: ["--check", "scripts/project-config.mjs"] },
  { id: "check-lint-artifacts", weight: 1, label: "node --check scripts/lint-mono-artifacts.mjs", cmd: "node", cmdArgs: ["--check", "scripts/lint-mono-artifacts.mjs"] },
  { id: "check-validate-workflow", weight: 1, label: "node --check scripts/validate-workflow.mjs", cmd: "node", cmdArgs: ["--check", "scripts/validate-workflow.mjs"] },
  { id: "check-verify-pack-state", weight: 1, label: "node --check scripts/verify-pack-state.mjs", cmd: "node", cmdArgs: ["--check", "scripts/verify-pack-state.mjs"] },
  { id: "check-watch-workers", weight: 1, label: "node --check scripts/watch-workers.mjs", cmd: "node", cmdArgs: ["--check", "scripts/watch-workers.mjs"] },
  { id: "check-late-pr-remarks", weight: 1, label: "node --check scripts/late-pr-remarks.mjs", cmd: "node", cmdArgs: ["--check", "scripts/late-pr-remarks.mjs"] },
  { id: "check-cleanup", weight: 1, label: "node --check scripts/cleanup.mjs", cmd: "node", cmdArgs: ["--check", "scripts/cleanup.mjs"] },
  { id: "check-cleanup-sweep", weight: 1, label: "node --check scripts/cleanup-sweep.mjs", cmd: "node", cmdArgs: ["--check", "scripts/cleanup-sweep.mjs"] },
  { id: "check-linear-sync", weight: 1, label: "node --check scripts/linear-sync.mjs", cmd: "node", cmdArgs: ["--check", "scripts/linear-sync.mjs"] },
  { id: "check-verify", weight: 1, label: "node --check scripts/verify.mjs", cmd: "node", cmdArgs: ["--check", "scripts/verify.mjs"] },
  { id: "lint-artifacts", weight: 1, label: "node scripts/lint-mono-artifacts.mjs", cmd: "node", cmdArgs: ["scripts/lint-mono-artifacts.mjs"] },
  { id: "release-notes", weight: 3, label: "node --test release notes fixtures", cmd: "node", cmdArgs: ["--test", "scripts/release-notes.test.mjs", "scripts/worktree-fingerprint.test.mjs"] },
  { id: "pack-release", weight: 8, label: "node --test pack release and CI verification", cmd: "node", cmdArgs: ["--test", "scripts/pack-release.test.mjs", "scripts/ci-verification-pin.test.mjs", "scripts/verification-judge.test.mjs", "scripts/ci-verification-collector.test.mjs", "scripts/wait-round-quiet.test.mjs"] },
  { id: "pack-update", weight: 25, label: "node --test background pack update", cmd: "node", cmdArgs: ["--test", "scripts/pack-update.test.mjs", "scripts/mono-1090.test.mjs"] },
  { id: "pack-releases", weight: 2, label: "node --test side-by-side pack releases", cmd: "node", cmdArgs: ["--test", "scripts/pack-releases.test.mjs", "scripts/pack-machines.test.mjs", "scripts/compact-hint.test.mjs"] },
  { id: "decision-storage", weight: 3, label: "node --test decision storage and pack tree, Mono folder", cmd: "node", cmdArgs: ["--test", "scripts/decision-storage.test.mjs", "scripts/decision-home.test.mjs", "scripts/mono-home.test.mjs"] },
  { id: "rounds", weight: 2, label: "node --test countercheck rounds", cmd: "node", cmdArgs: ["--test", "scripts/rounds.test.mjs"] },
  { id: "speed-report", weight: 1, label: "node --test speed report", cmd: "node", cmdArgs: ["--test", "scripts/speed-report.test.mjs"] },
  { id: "linear-sync", weight: 5, label: "node --test Linear auto-sync and reconcile", cmd: "node", cmdArgs: ["--test", "scripts/linear-sync.test.mjs"] },
  { id: "remark-check", weight: 2, label: "node --test remark inputs and protected receipts", cmd: "node", cmdArgs: ["--test", "scripts/remark-check.test.mjs"] },
  { id: "fast-review-auto-merge", weight: [8, 2], shards: 2, label: "node --test fast review and auto-merge", cmd: "node", cmdArgs: ["--test", "scripts/fast-review-auto-merge.test.mjs"] },
  { id: "model-routes", weight: 1, label: "node --test model routes and Codex warnings", cmd: "node", cmdArgs: ["--test", "scripts/model-routes.test.mjs", "scripts/model-profiles.test.mjs", "scripts/codex-warnings.test.mjs"] },
  { id: "orphan-guard", weight: 2, label: "node --test orphan process guard", cmd: "node", cmdArgs: ["--test", "scripts/orphan-guard.test.mjs"] },
  { id: "verify-plan", weight: 13, label: "node --test verification plan", cmd: "node", cmdArgs: ["--test", "scripts/verify-plan.test.mjs"] },
  // A green run still names the wiki pages whose sources changed since they were last read.
  { id: "docs-check", weight: 1, label: "bin/mono docs-check", cmd: "bin/mono", cmdArgs: ["docs-check"], echo: /^Docs:/ },
  { id: "validate-plugin", weight: 1, label: "bin/mono validate-plugin", cmd: "bin/mono", cmdArgs: ["validate-plugin"] },
  { id: "docs-check-test", weight: 1, label: "node --test docs check", cmd: "node", cmdArgs: ["--test", "scripts/docs-check.test.mjs", "scripts/mono-docs-check-parity.test.mjs"] },
  { id: "mono-checks-parity", weight: 1, label: "node --test native read-budget and validate-plugin parity", cmd: "node", cmdArgs: ["--test", "scripts/mono-checks-parity.test.mjs"] },
  { id: "bin-mono", weight: 2, label: "node --test POSIX bin/mono launcher", cmd: "node", cmdArgs: ["--test", "scripts/bin-mono.test.mjs"] },
  { id: "prose-check", weight: 1, label: "node --test prose check", cmd: "node", cmdArgs: ["--test", "scripts/prose-check.test.mjs"] },
  { id: "settings", weight: 8, label: "node --test settings reader", cmd: "node", cmdArgs: ["--test", "scripts/settings.test.mjs", "scripts/settings-show.test.mjs", "scripts/settings-check.test.mjs", "scripts/project-labels.test.mjs", "scripts/design-tool.test.mjs"] },
  { id: "agent-launch", weight: [21, 12, 9, 13], shards: 4, label: "node --test stage and scout launch", cmd: "node", cmdArgs: ["--test", "scripts/agent-launch.test.mjs", "scripts/workbench-roles.test.mjs"] },
  { id: "web-scout-quarantine", weight: 3, label: "node --test web scout quarantine", cmd: "node", cmdArgs: ["--test", "scripts/web-scout-quarantine.test.mjs"] },
  { id: "idea-gates", weight: [16, 14, 18], shards: 3, label: "node --test idea gate fixtures", cmd: "node", cmdArgs: ["--test", "scripts/idea-gate.test.mjs", "scripts/idea-record.test.mjs", "scripts/research-gate.test.mjs", "scripts/tech-gate.test.mjs", "scripts/initiative-gate.test.mjs", "scripts/route-gate.test.mjs", "scripts/design-gate.test.mjs", "scripts/one-consent.test.mjs"] },
  { id: "watcher-launch", weight: [7, 8, 11, 12, 16], shards: 5, label: "node --test watcher launch fixtures", cmd: "node", cmdArgs: ["--test", "scripts/watcher-launch.test.mjs", "scripts/design-snapshot.test.mjs", "scripts/chain-snapshot.test.mjs", "scripts/start-dispatch.test.mjs", "scripts/prepare-snapshot.test.mjs"] },
  { id: "orchestrator-control", weight: 1, label: "node --test orchestrator control and project place", cmd: "node", cmdArgs: ["--test", "scripts/control.test.mjs", "scripts/project-place.test.mjs"] },
  { id: "capy-chat", weight: 1, label: "node --test Capy Captain chat", cmd: "node", cmdArgs: ["--test", "scripts/capy-chat.test.mjs"] },
  { id: "orchestrator-stop", weight: 4, label: "node --test watcher crash vs finished turn and stop", cmd: "node", cmdArgs: ["--test", "scripts/watcher-stop.test.mjs"] },
  { id: "orchestrator-wait", weight: 13, label: "node --test orchestrator waits with deadline", cmd: "node", cmdArgs: ["--test", "scripts/orchestrator-wait.test.mjs"] },
  { id: "watcher-sleep", weight: 2, label: "node --test sleep and battery handling", cmd: "node", cmdArgs: ["--test", "scripts/watcher-sleep.test.mjs"] },
  { id: "watcher-late-remarks", weight: 9, label: "node --test watcher late merged-PR remarks", cmd: "node", cmdArgs: ["--test", "scripts/watcher-late-remarks.test.mjs"] },
  { id: "cleanup", weight: 1, label: "node --test attempt cleanup", cmd: "node", cmdArgs: ["--test", "scripts/cleanup.test.mjs"] },
  { id: "cleanup-sweep", weight: 1, label: "node --test leftover sweep", cmd: "node", cmdArgs: ["--test", "scripts/cleanup-sweep.test.mjs"] },
  // Run the installed command scenarios immediately. In the delivery group
  // Node queued this file behind shorter files even on an otherwise idle host.
  { id: "orchestrator-commands", weight: [23, 10, 8, 5, 33, 3, 12, 6, 8, 28], shards: 10, label: "node --test orchestrator commands", cmd: "node", cmdArgs: ["--test", "scripts/orchestrator-commands.test.mjs"] },
  { id: "delivery-runtime", weight: [37, 39, 24, 17, 19, 11, 11, 16], shards: 8, label: "node --test delivery runtime fixtures", cmd: "node", cmdArgs: ["--test", "--test-concurrency=4", "scripts/changelog-assemble.test.mjs", "scripts/landing-guard.test.mjs", "scripts/landing-drain.test.mjs", "scripts/project-config.test.mjs", "scripts/gate.test.mjs", "scripts/host-verification-sandbox.test.mjs", "scripts/collection-retry.test.mjs", "scripts/landing.test.mjs", "scripts/fixture-processes.test.mjs", "scripts/delivery-state.test.mjs", "scripts/review-rounds.test.mjs", "scripts/implementation-report.test.mjs", "scripts/implement-evals.test.mjs", "scripts/delivery-runtime.test.mjs", "scripts/retire.test.mjs", "scripts/attempt-cap.test.mjs", "scripts/codex-linear.test.mjs", "scripts/plugin-layout.test.mjs", "scripts/wave-cost.test.mjs", "scripts/ship-pr.test.mjs", "scripts/ship-fix.test.mjs"] },
  { id: "claude-worker", weight: [6, 10, 7, 5], shards: 4, label: "node --test Claude worker fixtures", cmd: "node", cmdArgs: ["--test", "scripts/claude-worker.test.mjs", "scripts/claude-delivery.test.mjs"] },
  { id: "agy-worker", weight: 23, label: "node --test Antigravity worker fixtures", cmd: "node", cmdArgs: ["--test", "scripts/agy-worker.test.mjs"] },
  { id: "linear-tools", weight: 1, label: "node --test Linear tool registry", cmd: "node", cmdArgs: ["--test", "scripts/linear-tools.test.mjs"] },
  { id: "workbench-deploy-readiness", weight: [7, 9, 22, 19, 10], shards: 5, label: "node --test Workbench deploy readiness", cmd: "node", cmdArgs: ["--test", "scripts/workbench-deploy-readiness.test.mjs"] },
  { id: "workbench-agent", weight: [20, 17], shards: 2, label: "node --test Workbench agent", cmd: "node", cmdArgs: ["--test", "scripts/workbench-agent.test.mjs"] },
  { id: "workbench-rollback", weight: [5, 11], shards: 2, label: "node --test Workbench rollback", cmd: "node", cmdArgs: ["--test", "scripts/workbench-rollback.test.mjs"] },
  { id: "validate-workflow", weight: [24, 24, 24], shards: 3, label: "node scripts/validate-workflow.mjs", cmd: "node", cmdArgs: ["scripts/validate-workflow.mjs"] },
];

// Host-only checks run separately outside the portable CI suite (HANDBOOK.md).
const HOST_ONLY_TESTS = new Set(["scripts/worktree-sandbox.test.mjs"]);
const explicitTests = new Set(steps.flatMap((step) => step.cmdArgs));
const allScriptTests = fs.readdirSync(path.join(root, "scripts"), { withFileTypes: true })
  .filter((file) => file.isFile() && file.name.endsWith(".test.mjs"))
  .map((file) => "scripts/" + file.name)
  .sort();
const workbenchTests = allScriptTests
  .filter((file) => /^scripts\/workbench-.*\.test\.mjs$/.test(file) && !explicitTests.has(file));
steps.push({
  id: "workbench",
  weight: 5,
  label: "node --test Workbench",
  cmd: "node",
  cmdArgs: workbenchTests.length
    ? ["--test", ...workbenchTests]
    : ["-e", 'console.error("no unassigned scripts/workbench-*.test.mjs"); process.exit(1);'],
});
// Auto-discover any new scripts/*.test.mjs not explicitly assigned to a step,
// so newly added test files are never silently skipped by CI.
const assignedTests = new Set([...explicitTests, ...workbenchTests, ...HOST_ONLY_TESTS]);
const extraTests = allScriptTests.filter((file) => !assignedTests.has(file));
if (extraTests.length) {
  steps.push({
    id: "other-tests",
    weight: Math.max(2, extraTests.length * 2),
    label: "node --test unassigned scripts tests",
    cmd: "node",
    cmdArgs: ["--test", ...extraTests],
  });
}

// Each check has a stable id. Weights estimate seconds on GitHub Ubuntu ARM64
// (measured from run 51304265763 across 24 runners). Stale weights never drop checks.
for (const [index, step] of steps.entries()) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(step.id ?? "")) throw new Error(`check ${index} needs an id`);
  const weights = Array.isArray(step.weight) ? step.weight : [step.weight];
  if (weights.length !== (step.shards ?? 1) || weights.some(value => !Number.isFinite(value) || value <= 0))
    throw new Error(`check ${step.id} needs a positive weight for each part`);
  if (steps.findIndex((other) => other.id === step.id) !== index) throw new Error(`duplicate check id ${step.id}`);
  if (step.shards !== undefined && !(Number.isInteger(step.shards) && step.shards > 1)) throw new Error(`check ${step.id}: shards must be an integer above 1`);
}

// A check with `shards: n` runs as n separate processes; each keeps every n-th
// top-level test of its files (scripts/test-fixtures/shard.mjs) and records
// what it kept, so --collect can prove the n parts covered every test once.
// The weights are measured seconds per shard including its own startup.
// The independent shard count means a missing weight cannot remove tests.
const units = steps.flatMap((step) => step.shards === undefined
  ? [{ ...step, step: step.id }]
  : Array.from({ length: step.shards }, (_, index) => ({
    ...step,
    id: `${step.id}-${index + 1}`,
    step: step.id,
    label: `${step.label} [${index + 1}/${step.shards}]`,
    weight: step.weight[index],
    shard: { k: index + 1, n: step.shards },
  })));

// The busiest groups start several CPU-bound children on their own or sit on
// the single-test critical path. Place them first on different runners and
// leave one of the three outer queues free there. The plan never depends on the
// CPU count of the calculating host.
const PLAN_QUEUES = 3;
const busy = new Set(["orchestrator-commands-5", "delivery-runtime-2", "delivery-runtime-1", "pack-install-23", "pack-install-24", "pack-install-1", "pack-install-6", "pack-install-4"]);
// Several files run concurrently inside one Node test step. When two runners
// could both start it immediately, prefer the one launching fewer such groups.
const nested = new Set(["delivery-runtime", "code-review", "skills", "idea-gates", "settings", "qa"]);
function plan(machines = 1, scope = "full") {
  const active = scope === "docs-only"
    ? [...units.filter((unit) => DOCS_ONLY_STEPS.has(unit.step)), ...docsOnlyExtraUnits]
    : units;
  const order = [...active].sort((left, right) =>
    Number(busy.has(right.id)) - Number(busy.has(left.id)) ||
    right.weight - left.weight || left.id.localeCompare(right.id));
  const queues = Array.from({ length: machines }, () => Array(PLAN_QUEUES).fill(0));
  const launching = Array(machines).fill(0);
  const busyMachines = new Set();
  const total = (loads) => loads.reduce((sum, load) => sum + load, 0);
  const machineOf = new Map();
  for (const step of order) {
    const parallel = busy.has(step.id) || nested.has(step.step);
    let best = 0;
    for (let machine = 1; machine < machines; machine += 1) {
      const [low, bestLow] = [Math.min(...queues[machine]), Math.min(...queues[best])];
      const [busyNested, bestBusyNested] = [
        nested.has(step.step) && low === 0 && busyMachines.has(machine),
        nested.has(step.step) && bestLow === 0 && busyMachines.has(best),
      ];
      if (busyNested !== bestBusyNested) {
        if (!busyNested) best = machine;
      } else if (low === 0 && bestLow === 0 && parallel && launching[machine] !== launching[best]) {
        if (launching[machine] < launching[best]) best = machine;
      } else if (low < bestLow || (low === bestLow && total(queues[machine]) < total(queues[best]))) best = machine;
    }
    const loads = queues[best];
    if (parallel && Math.min(...loads) === 0) launching[best] += busy.has(step.id) ? 2 : 1;
    if (busy.has(step.id) && total(loads) === 0) { loads.pop(); busyMachines.add(best); }
    loads[loads.indexOf(Math.min(...loads))] += step.weight;
    machineOf.set(step.id, best + 1);
  }
  const planned = order.map((unit) => ({
    id: unit.id, label: unit.label, weight: unit.weight, machine: machineOf.get(unit.id),
    ...(unit.shard ? { step: unit.step, shard: `${unit.shard.k}/${unit.shard.n}`, files: unit.cmdArgs.filter((arg) => arg.endsWith(".mjs")).length } : {}),
  }));
  const parallelism = queues.map(loads => loads.length);
  const digest = crypto.createHash("sha256")
    .update(JSON.stringify({ machines, scope, parallelism, units: planned.map((unit) => [unit.id, unit.machine]) }))
    .digest("hex");
  return { machines, scope, parallelism, digest, units: planned };
}

// Every shard of a check must report each of the check's files with the same
// registration count, and together the shards must keep each test once.
// strict: a shard without a report is a problem too. A local run passes
// strict=false: such a shard ran its whole file, a duplicate but no gap.
function shardProblems(plannedUnits, seenUnits, { strict = true } = {}) {
  const problems = [];
  const shardGroups = new Map();
  for (const unit of plannedUnits.filter((planned) => planned.shard)) {
    if (!shardGroups.has(unit.step)) shardGroups.set(unit.step, []);
    shardGroups.get(unit.step).push(unit);
  }
  for (const [step, group] of shardGroups) {
    const files = new Map();
    let missingReports = false;
    for (const unit of group) {
      const seen = seenUnits.get(unit.id);
      if (!seen?.ok) continue;
      const reports = Array.isArray(seen.shards) ? seen.shards : [];
      if (!reports.length && strict) problems.push(`check ${unit.id}: no shard report, its tests did not split`);
      if (!reports.length) missingReports = true;
      for (const report of reports) {
        if (report.shard !== unit.shard) problems.push(`check ${unit.id}: ${report.file} ran as shard ${report.shard}`);
        if (!files.has(report.file)) files.set(report.file, []);
        files.get(report.file).push({ unit: unit.id, total: report.total, kept: report.kept });
      }
    }
    if (group.some((unit) => !seenUnits.get(unit.id)?.ok) || (missingReports && !strict)) continue;
    if (files.size !== group[0].files) problems.push(`check ${step}: ${files.size} of ${group[0].files} test files reported a shard split`);
    for (const [file, parts] of files) {
      const totals = new Set(parts.map((part) => part.total));
      const kept = parts.reduce((sum, part) => sum + part.kept, 0);
      if (parts.length !== group.length) problems.push(`check ${step}: ${file} reported by ${parts.length} of ${group.length} shards`);
      else if (totals.size !== 1) problems.push(`check ${step}: ${file} registered ${[...totals].join(" vs ")} tests in different shards`);
      else if (kept !== parts[0].total) problems.push(`check ${step}: ${file} shards kept ${kept} of ${parts[0].total} tests`);
    }
  }
  return problems;
}

function headSha() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, env: verificationEnv, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

async function main() {
const options = parseArgs(process.argv.slice(2));
const runScope = resolveScope(options);

if (options.list) {
  console.log(JSON.stringify(plan(options.machines ?? 1, runScope), null, 2));
  process.exit(0);
}

// The final CI check: every part report must belong to this commit and this
// plan, every machine reports once, every check of the plan appears exactly
// once and passed. A missing, foreign, duplicated or red part fails the check.
if (options.collect) {
  const expected = plan(options.machines, runScope);
  const sha = headSha();
  const problems = [];
  let files = [];
  try {
    files = fs.readdirSync(options.collect).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    problems.push(`cannot read ${options.collect}: ${error.message}`);
  }
  const seenMachines = new Map();
  const seenUnits = new Map();
  for (const name of files) {
    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.join(options.collect, name), "utf8"));
    } catch (error) {
      problems.push(`${name}: unreadable report: ${error.message}`);
      continue;
    }
    if (report?.schema !== 1) { problems.push(`${name}: unknown report schema`); continue; }
    if (!sha || report.sha !== sha) problems.push(`${name}: commit ${report.sha} is not ${sha}`);
    if (report.digest !== expected.digest || report.machines !== expected.machines) problems.push(`${name}: plan differs from this commit's plan`);
    if (seenMachines.has(report.machine)) problems.push(`${name}: machine ${report.machine} reported twice`);
    seenMachines.set(report.machine, name);
    for (const unit of Array.isArray(report.units) ? report.units : []) {
      if (seenUnits.has(unit.id)) problems.push(`${name}: check ${unit.id} also reported by ${seenUnits.get(unit.id).file}`);
      seenUnits.set(unit.id, { ...unit, file: name, machine: report.machine });
    }
  }
  for (let machine = 1; machine <= expected.machines; machine += 1) {
    if (!seenMachines.has(machine)) problems.push(`machine ${machine}/${expected.machines}: report missing`);
  }
  for (const unit of expected.units) {
    const seen = seenUnits.get(unit.id);
    if (!seen) problems.push(`check ${unit.id} (${unit.label}): no result`);
    else if (seen.machine !== unit.machine) problems.push(`check ${unit.id}: ran on machine ${seen.machine}, planned for ${unit.machine}`);
    else if (seen.ok !== true) problems.push(`check ${unit.id} (${unit.label}): failed`);
  }
  for (const id of seenUnits.keys()) if (!expected.units.some((unit) => unit.id === id)) problems.push(`check ${id}: not in the plan`);
  problems.push(...shardProblems(expected.units, seenUnits));
  const timed = [...seenUnits.values()].filter((unit) => Number.isFinite(unit.ms)).sort((left, right) => right.ms - left.ms);
  const outputLines = timed.map((unit) => `${(unit.ms / 1000).toFixed(1).padStart(7)}s  machine ${unit.machine}  ${unit.id}`);
  if (problems.length) {
    outputLines.push(`Verification failed: ${problems.length} problem(s) across ${expected.machines} machines.`);
    for (const problem of problems) outputLines.push(`  ${problem}`);
    fs.writeSync(1, `${outputLines.join("\n")}\n`);
    process.exit(1);
  }
  outputLines.push(`Verification passed (${expected.units.length} checks on ${expected.machines} machines${expected.scope === "docs-only" ? ", scope docs-only" : ""}, commit ${sha}).`);
  fs.writeSync(1, `${outputLines.join("\n")}\n`);
  process.exit(0);
}

const currentPlan = plan(options.machines ?? 1, runScope);
let selected = options.machine === undefined
  ? currentPlan.units
  : currentPlan.units.filter((unit) => unit.machine === options.machine);
// Local retries are a diagnostic convenience, never input to CI or the gate.
const localReport = !options.machine && (options.retry || options.report);
function cleanHead() {
  const sha = headSha();
  if (!sha || execFileSync("git", ["status", "--porcelain"], { cwd: root, env: verificationEnv, encoding: "utf8" }))
    throw new Error("local reports need a clean checkout; keep the report outside it");
  return sha;
}
const reportHead = localReport && cleanHead();
const results = [];
if (options.retry) {
  const prior = JSON.parse(fs.readFileSync(options.retry, "utf8"));
  const seen = new Map(prior.units.map(unit => [unit.id, unit]));
  if (prior.schema !== 1 || prior.sha !== reportHead || prior.digest !== currentPlan.digest || prior.machine !== undefined ||
      prior.machines !== 1 || prior.units.length !== selected.length || selected.some(unit => typeof seen.get(unit.id)?.ok !== "boolean"))
    throw new Error("retry requires a complete local report for this commit and plan");
  results.push(...prior.units.filter(unit => unit.ok));
  selected = selected.filter(unit => !seen.get(unit.id).ok);
  if (!selected.length) throw new Error("no failed checks to retry");
  options.report = options.retry;
}
const byId = new Map([...units, ...docsOnlyExtraUnits].map((unit) => [unit.id, unit]));

// Steps do not depend on each other, so they run side by side, heaviest
// first; a step keeps its own --test-concurrency for the files inside it.
// MONO_VERIFY_JOBS=1 brings back one step at a time.
// MONO-507: test steps use their own host slots, never the real ones live reviews hold.
const hostSlotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-host-slots-"));
process.on("exit", () => fs.rmSync(hostSlotsDir, { recursive: true, force: true }));
const cores = os.availableParallelism();
const requestedJobs = Number(verificationEnv.MONO_VERIFY_JOBS);
const jobs = Number.isInteger(requestedJobs) && requestedJobs > 0
  ? requestedJobs
  : options.machine !== undefined ? Math.min(currentPlan.parallelism[options.machine - 1], cores)
  : localJobs({ env: verificationEnv, cores });
// Checks use isolated slots and never run the real Claude login probe.
const stepPath = directToolPath(verificationEnv.PATH);
const stepEnv = {
  ...verificationEnv,
  ...(stepPath ? { PATH: stepPath } : {}),
  MONO_CLAUDE_LOGIN_CHECK: "off",
  MONO_HOST_SLOTS_DIR: hostSlotsDir,
  MONO_HOST_SLOTS: verificationEnv.MONO_HOST_SLOTS ?? "64",
};
if (options.timings) fs.mkdirSync(options.timings, { recursive: true });
const shardReports = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-shards-"));
process.on("exit", () => fs.rmSync(shardReports, { recursive: true, force: true }));
const activeTestsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-active-"));
process.on("exit", () => fs.rmSync(activeTestsDir, { recursive: true, force: true }));
const activeTrackerUrl = `${pathToFileURL(path.join(root, "scripts/test-fixtures/active-test-tracker.mjs")).href}?mono-active`;
const requestedSlowSec = Number(verificationEnv.MONO_VERIFY_SLOW_SEC);
const slowReportMs = (Number.isFinite(requestedSlowSec) && requestedSlowSec > 0 ? requestedSlowSec : 60) * 1000;
const runningSteps = new Map();

function readActiveStepTests(stepId, nowMs = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(activeTestsDir).filter((name) => name.startsWith(`${stepId}.`) && name.endsWith(".json")).sort(); }
  catch { return []; }
  const entries = [];
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(activeTestsDir, name), "utf8"));
      if (record && typeof record.test === "string") entries.push(record);
    } catch {}
  }
  entries.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0));
  return entries.map((entry) => {
    const age = Number.isFinite(entry.startedAt) ? `${Math.max(0, Math.round((nowMs - entry.startedAt) / 1000))}s` : "?s";
    return `${entry.file} :: ${entry.test} (${age}, pid ${entry.pid})`;
  });
}

function clearActiveStepTests(stepId) {
  try {
    for (const name of fs.readdirSync(activeTestsDir)) {
      if (name.startsWith(`${stepId}.`) && name.endsWith(".json")) {
        try { fs.unlinkSync(path.join(activeTestsDir, name)); } catch {}
      }
    }
  } catch {}
}

function formatRunningStep(entry, nowMs = Date.now()) {
  const sec = Math.max(0, Math.round((nowMs - entry.started) / 1000));
  const active = readActiveStepTests(entry.step.id, nowMs);
  const detail = active.length ? active.join("; ") : `pid ${entry.child.pid ?? "?"}`;
  return `SLOW ${entry.step.label} (${sec}s): ${detail}`;
}

let interrupted = false;
function handleInterrupt(signal, code) {
  if (interrupted) return;
  interrupted = true;
  const nowMs = Date.now();
  const lines = [];
  for (const entry of runningSteps.values()) {
    lines.push(`INTERRUPTED (${signal}) ${formatRunningStep(entry, nowMs)}`);
    try { entry.child.kill("SIGTERM"); } catch {}
  }
  if (lines.length) {
    try { fs.writeSync(1, `${lines.join("\n")}\n`); } catch {}
  }
  process.exit(code);
}
process.on("SIGTERM", () => handleInterrupt("SIGTERM", 143));
process.on("SIGINT", () => handleInterrupt("SIGINT", 130));

function readShardReports(dir) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); } catch { return []; }
  return names.flatMap((name) => {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      return [{ file: String(report.file), shard: report.shard, total: report.total, kept: report.kept }];
    } catch {
      return [];
    }
  });
}

function runStep(step) {
  return new Promise((resolve) => {
    const out = [], err = [];
    const started = Date.now();
    const reportDir = step.shard ? path.join(shardReports, step.id) : null;
    const env = {
      ...stepEnv,
      ...(step.shard ? { MONO_TEST_SHARD: `${step.shard.k}/${step.shard.n}`, MONO_TEST_SHARD_REPORT: reportDir } : {}),
      MONO_VERIFY_ACTIVE_DIR: activeTestsDir,
      MONO_VERIFY_ACTIVE_STEP: step.id,
    };
    delete env.NODE_TEST_CONTEXT;
    // A script that splits into named sections records their seconds next to the test timings.
    if (options.timings) env.MONO_SECTION_TIMINGS = path.join(options.timings, `${step.id}.sections.json`);
    const cmd = step.cmd === "bin/mono" ? path.join(root, "bin/mono") : step.cmd;
    const child = spawn(
      cmd,
      stepCommandArgs(step, { machine: options.machine, timings: options.timings, cores, jobs, activeTracker: activeTrackerUrl }),
      { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const entry = { step, started, child };
    runningSteps.set(step.id, entry);
    const slowTimer = setInterval(() => {
      if (!runningSteps.has(step.id)) return;
      console.log(formatRunningStep(entry));
    }, slowReportMs);
    slowTimer.unref?.();
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    let settled = false;
    const finish = (ok, extra = "") => {
      if (settled) return;
      settled = true;
      clearInterval(slowTimer);
      runningSteps.delete(step.id);
      clearActiveStepTests(step.id);
      resolve({
        ok,
        ms: Date.now() - started,
        ...(reportDir ? { shards: readShardReports(reportDir) } : {}),
        output: [Buffer.concat(out).toString().trimEnd(), Buffer.concat(err).toString().trimEnd(), extra].filter(Boolean).join("\n"),
      });
    };
    child.on("error", (error) => finish(false, String(error)));
    child.on("close", (code) => finish(code === 0));
  });
}

const failures = [];
const skipped = [];
const queue = selected.map((unit) => byId.get(unit.id));
if (options.machine === undefined && process.platform === "darwin") {
  const rank = (step) => Math.max(step.weight, DARWIN_LOCAL_WEIGHT_FLOOR.get(step.step) ?? 0);
  queue.sort((left, right) => rank(right) - rank(left));
}

const isNativeStep = (step) => step.cmd === "bin/mono";
const isNativeParityStep = (step) => step.id === "docs-check-test" || step.id === "mono-checks-parity";
const needsNativeWarmup = (step) => isNativeStep(step) || isNativeParityStep(step);
const isCiRun = Boolean(verificationEnv.CI && verificationEnv.CI !== "0" && verificationEnv.CI !== "false") || options.machine !== undefined;

function findBlood(env) {
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const candidates = dirs.map((dir) => path.join(dir, "blood"));
  if (env.HOME) candidates.push(path.join(env.HOME, ".blood", "bin", "blood"));
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

if (isCiRun) stepEnv.MONO_REQUIRE_NATIVE_PARITY = "1";
else delete stepEnv.MONO_REQUIRE_NATIVE_PARITY;
let missingNativeToolchain = false;

if (!stepEnv.MONO_BIN && queue.some(needsNativeWarmup)) {
  const bloodCompiler = findBlood(stepEnv);
  if (bloodCompiler) {
    // Pre-warm the local dev binary cache once before parallel workers start.
    const warmStart = Date.now();
    const warm = spawnSync(path.join(root, "bin/mono"), ["--version"], {
      cwd: root,
      env: stepEnv,
      encoding: "utf8",
    });
    if (warm.status !== 0) {
      const detail = [warm.stdout?.trimEnd(), warm.stderr?.trimEnd(), warm.error ? String(warm.error) : ""].filter(Boolean).join("\n");
      console.log(`FAIL warm up bin/mono (${((Date.now() - warmStart) / 1000).toFixed(1)}s)`);
      if (detail) for (const line of detail.split("\n")) console.log(`  ${line}`);
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (!isNativeStep(queue[i])) continue;
        const step = queue.splice(i, 1)[0];
        results.push({ id: step.id, ok: false, ms: 0 });
        failures.push(step.label);
      }
    }
  } else {
    missingNativeToolchain = true;
    const reason = isCiRun
      ? "blood compiler not found and MONO_BIN is not set (required in CI)"
      : "skipped: blood compiler not found and MONO_BIN is not set";
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      if (!isNativeStep(queue[i])) continue;
      const step = queue.splice(i, 1)[0];
      if (isCiRun) {
        results.push({ id: step.id, ok: false, ms: 0 });
        console.log(`FAIL ${step.label} (${reason})`);
        failures.push(step.label);
      } else {
        results.push({ id: step.id, ok: false, skipped: true, ms: 0 });
        console.log(`SKIP ${step.label} (${reason})`);
        skipped.push(step.label);
      }
    }
  }
}

// Each result prints as soon as its step ends, so a long step never hides a
// finished one or delays a failure message.
async function worker() {
  while (queue.length) {
    const step = queue.shift();
    const result = await runStep(step);
    // When Blood and MONO_BIN are absent locally, parity suites still execute their ordinary Node tests,
    // but skipped native parity comparisons must not record ok: true and must re-enter --rerun-failed.
    if (result.ok && missingNativeToolchain && !isCiRun && isNativeParityStep(step)) {
      results.push({ id: step.id, ok: false, skipped: true, ms: result.ms, ...(result.shards ? { shards: result.shards } : {}) });
      console.log(`SKIP ${step.label} (${(result.ms / 1000).toFixed(1)}s; ordinary tests passed, native parity skipped: blood compiler not found and MONO_BIN is not set)`);
      skipped.push(step.label);
      continue;
    }
    results.push({ id: step.id, ok: result.ok, ms: result.ms, ...(result.shards ? { shards: result.shards } : {}) });
    console.log(`${result.ok ? "PASS" : "FAIL"} ${step.label} (${(result.ms / 1000).toFixed(1)}s)`);
    if (result.ok) {
      if (step.echo) for (const line of result.output.split("\n")) if (step.echo.test(line)) console.log(`  ${line}`);
      continue;
    }
    if (result.output) for (const line of result.output.split("\n")) console.log(`  ${line}`);
    failures.push(step.label);
  }
}

await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker));

// A local run of the whole plan proves the shard split the same way --collect does.
if (options.machine === undefined) {
  for (const problem of shardProblems(currentPlan.units, new Map(results.map((result) => [result.id, result])), { strict: false })) {
    console.log(`FAIL ${problem}`);
    failures.push(problem);
  }
}
const where = options.retry ? ", failed checks only" : options.machine === undefined ? "" : `, machine ${options.machine}/${options.machines}`;
if (options.report) {
  if (localReport && reportHead !== cleanHead()) throw new Error("HEAD changed during verification");
  fs.mkdirSync(path.dirname(options.report), { recursive: true });
  fs.writeFileSync(options.report, `${JSON.stringify({
    schema: 1, sha: reportHead || headSha(), digest: currentPlan.digest, machines: currentPlan.machines, machine: options.machine, units: results,
  }, null, 2)}\n`);
}
const total = selected.length;
if (failures.length === 0 && skipped.length === 0) {
  console.log(`Verification passed (${total} checks${where}).`);
  process.exit(0);
} else if (failures.length === 0 && skipped.length > 0) {
  console.log(`Verification incomplete: ${total - skipped.length} of ${total} checks passed, ${skipped.length} skipped because blood compiler is not installed and MONO_BIN is not set${where}.`);
  process.exit(1);
} else {
  const skipNote = skipped.length ? `, ${skipped.length} skipped` : "";
  console.log(`Verification failed: ${failures.length} of ${total} checks failed${skipNote}${where}.`);
  process.exit(1);
}
}

if (isMain(import.meta.url)) await main();

#!/usr/bin/env node

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { verificationEnvironment } from "./runtime.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_JOBS = 4;

function usage(exitCode = 2) {
  console.error("Usage: node scripts/verify.mjs [--help|-h]");
  console.error("");
  console.error("Options:");
  console.error("  --help, -h       Show this help and exit");
  process.exit(exitCode);
}

function parseArgs(argv) {
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      usage(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      usage();
    }
  }
}

parseArgs(process.argv.slice(2));
const verificationEnv = verificationEnvironment();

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

// The project skill .claude/skills/session-audit keeps its tests next to its
// scripts; the step finds every *.test.mjs there, so new test files need no edit
// here. No test file found is a failure, not a silent pass.
function sessionAuditTestStep() {
  const dir = ".claude/skills/session-audit/scripts";
  let files = [];
  try {
    files = fs.readdirSync(path.join(root, dir)).filter((name) => name.endsWith(".test.mjs")).sort();
  } catch {
    files = [];
  }
  const label = "node --test session-audit skill";
  if (files.length === 0) {
    return { label, cmd: "node", cmdArgs: ["-e", `console.error("no *.test.mjs in ${dir}"); process.exit(1);`] };
  }
  return { label, cmd: "node", cmdArgs: ["--test", ...files.map((name) => path.posix.join(dir, name))] };
}

const steps = [
  { label: "node --test deploy", cmd: "node", cmdArgs: ["--test", "scripts/deploy.test.mjs"] },
  // A green run still shows both budget lines: bytes, ceiling and what remains.
  { label: "node scripts/read-budget.mjs", cmd: "node", cmdArgs: ["scripts/read-budget.mjs", "--advisory"], echo: /^(?:Read budget|Deploy):/ },
  { label: "node --test pack installation", cmd: "node", cmdArgs: ["--test", "scripts/pack-install.test.mjs"] },
  { label: "node --test Codex GPT rights probe", cmd: "node", cmdArgs: ["--test", "scripts/codex-gpt-rights-probe.test.mjs"] },
  { label: "node --test wall channels probe", cmd: "node", cmdArgs: ["--test", "scripts/wall-channels-probe.test.mjs"] },
  { label: "node --test Claude wall probe", cmd: "node", cmdArgs: ["--test", "scripts/wall-claude-probe.test.mjs"] },
  { label: "node --test Codex wall probe", cmd: "node", cmdArgs: ["--test", "scripts/wall-codex-probe.test.mjs"] },
  { label: "node --test code review rounds and dataset", cmd: "node", cmdArgs: ["--test", "scripts/code-review.test.mjs", "scripts/code-review-eval.test.mjs", "scripts/code-review-real.test.mjs", "scripts/code-review-login.test.mjs", "scripts/code-review-chunked.test.mjs", "scripts/code-review-cause.test.mjs", "scripts/host-slots.test.mjs", "scripts/review-groups.test.mjs", "scripts/claude-login.test.mjs", "scripts/login-preflight.test.mjs"] },
  { label: "node --test skills probe samples", cmd: "node", cmdArgs: ["--test", "scripts/skills-probe.test.mjs", "scripts/skills-owner.test.mjs", "scripts/skills-run.test.mjs", "scripts/skills-trace.test.mjs", "scripts/skills-proof.test.mjs", "scripts/skills-records.test.mjs", "scripts/skills-process.test.mjs", "scripts/skills-catalog.test.mjs", "scripts/skills-dialogue.test.mjs", "scripts/skills-window-roles.test.mjs", "scripts/skills-release.test.mjs"] },
  { label: "node --test simulator seats", cmd: "node", cmdArgs: ["--test", "--test-timeout=120000", "scripts/sim-seats.test.mjs"] },
  { label: "node --test QA fixtures", cmd: "node", cmdArgs: ["--test", "scripts/qa-screen.test.mjs", "scripts/qa-certificate.test.mjs", "scripts/qa-evals.test.mjs", "scripts/ship-evals.test.mjs", "scripts/qa-gate.test.mjs", "scripts/qa-setup.test.mjs", "scripts/qa-publication.test.mjs", "scripts/qa-gpt-launch.test.mjs"] },
  { label: `git ${whitespaceArgs.join(" ")}`, cmd: "git", cmdArgs: whitespaceArgs },
  { label: "node --check scripts/project-config.mjs", cmd: "node", cmdArgs: ["--check", "scripts/project-config.mjs"] },
  { label: "node --check scripts/lint-mono-artifacts.mjs", cmd: "node", cmdArgs: ["--check", "scripts/lint-mono-artifacts.mjs"] },
  { label: "node --check scripts/validate-workflow.mjs", cmd: "node", cmdArgs: ["--check", "scripts/validate-workflow.mjs"] },
  { label: "node --check scripts/verify-pack-state.mjs", cmd: "node", cmdArgs: ["--check", "scripts/verify-pack-state.mjs"] },
  { label: "node --check scripts/watch-workers.mjs", cmd: "node", cmdArgs: ["--check", "scripts/watch-workers.mjs"] },
  { label: "node --check scripts/verify.mjs", cmd: "node", cmdArgs: ["--check", "scripts/verify.mjs"] },
  { label: "node scripts/lint-mono-artifacts.mjs", cmd: "node", cmdArgs: ["scripts/lint-mono-artifacts.mjs"] },
  { label: "node --test release notes fixtures", cmd: "node", cmdArgs: ["--test", "scripts/release-notes.test.mjs", "scripts/worktree-fingerprint.test.mjs"] },
  // A green run still names the wiki pages whose sources changed since they were last read.
  { label: "node scripts/docs-check.mjs", cmd: "node", cmdArgs: ["scripts/docs-check.mjs"], echo: /^Docs:/ },
  { label: "node --test docs check", cmd: "node", cmdArgs: ["--test", "scripts/docs-check.test.mjs"] },
  { label: "node --test prose check", cmd: "node", cmdArgs: ["--test", "scripts/prose-check.test.mjs"] },
  { label: "node --test settings reader", cmd: "node", cmdArgs: ["--test", "scripts/settings.test.mjs", "scripts/settings-show.test.mjs", "scripts/settings-check.test.mjs", "scripts/design-tool.test.mjs"] },
  { label: "node --test stage and scout launch", cmd: "node", cmdArgs: ["--test", "scripts/agent-launch.test.mjs"] },
  { label: "node --test idea gate fixtures", cmd: "node", cmdArgs: ["--test", "scripts/idea-gate.test.mjs", "scripts/idea-record.test.mjs", "scripts/research-gate.test.mjs", "scripts/tech-gate.test.mjs", "scripts/initiative-gate.test.mjs", "scripts/route-gate.test.mjs", "scripts/design-gate.test.mjs", "scripts/polish-gate.test.mjs"] },
  { label: "node --test watcher launch fixtures", cmd: "node", cmdArgs: ["--test", "scripts/watcher-launch.test.mjs", "scripts/design-snapshot.test.mjs", "scripts/chain-snapshot.test.mjs", "scripts/start-dispatch.test.mjs"] },
  { label: "node --test delivery runtime fixtures", cmd: "node", cmdArgs: ["--test", "--test-concurrency=4", "scripts/changelog-assemble.test.mjs", "scripts/landing-guard.test.mjs", "scripts/landing-drain.test.mjs", "scripts/project-config.test.mjs", "scripts/gate.test.mjs", "scripts/host-verification-sandbox.test.mjs", "scripts/collection-retry.test.mjs", "scripts/landing.test.mjs", "scripts/fixture-processes.test.mjs", "scripts/delivery-state.test.mjs", "scripts/review-rounds.test.mjs", "scripts/implementation-report.test.mjs", "scripts/implement-evals.test.mjs", "scripts/delivery-runtime.test.mjs", "scripts/orchestrator-commands.test.mjs", "scripts/retire.test.mjs", "scripts/attempt-cap.test.mjs", "scripts/codex-linear.test.mjs", "scripts/plugin-layout.test.mjs", "scripts/wave-cost.test.mjs", "scripts/ship-pr.test.mjs", "scripts/ship-fix.test.mjs"] },
  { label: "node --test Claude worker fixtures", cmd: "node", cmdArgs: ["--test", "--test-concurrency=1", "scripts/claude-worker.test.mjs", "scripts/claude-delivery.test.mjs", "scripts/claude-linear.test.mjs"] },
  { label: "node scripts/validate-workflow.mjs", cmd: "node", cmdArgs: ["scripts/validate-workflow.mjs"] },
  sessionAuditTestStep(),
];

// Steps do not depend on each other, so they run side by side; a step keeps
// its own --test-concurrency for the files inside it. Those long steps start
// first so the short ones fill the gaps. MONO_VERIFY_JOBS=1 brings back one
// step at a time.
// MONO-507: test steps use their own host slots, never the real ones live reviews hold.
const hostSlotsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-verify-host-slots-"));
process.on("exit", () => fs.rmSync(hostSlotsDir, { recursive: true, force: true }));
const requestedJobs = Number(verificationEnv.MONO_VERIFY_JOBS);
const jobs = Number.isInteger(requestedJobs) && requestedJobs > 0
  ? requestedJobs
  : Math.max(1, Math.min(DEFAULT_JOBS, Math.floor(os.availableParallelism() / 2)));
// Checks use isolated slots and never run the real Claude login probe.
const stepEnv = { ...verificationEnv, MONO_CLAUDE_LOGIN_CHECK: "off", MONO_HOST_SLOTS_DIR: hostSlotsDir, MONO_HOST_SLOTS: verificationEnv.MONO_HOST_SLOTS ?? "64" };

function runStep(step) {
  return new Promise((resolve) => {
    const out = [], err = [];
    const child = spawn(step.cmd, step.cmdArgs, { cwd: root, env: stepEnv, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    const finish = (ok, extra = "") => resolve({
      ok,
      output: [Buffer.concat(out).toString().trimEnd(), Buffer.concat(err).toString().trimEnd(), extra].filter(Boolean).join("\n"),
    });
    child.on("error", (error) => finish(false, String(error)));
    child.on("close", (code) => finish(code === 0));
  });
}

const failures = [];
const isLong = (step) => step.cmdArgs.some((arg) => arg.startsWith("--test-concurrency="));
const queue = [...steps].sort((left, right) => Number(isLong(right)) - Number(isLong(left)));

// Each result prints as soon as its step ends, so a long step never hides a
// finished one or delays a failure message.
async function worker() {
  while (queue.length) {
    const step = queue.shift();
    const result = await runStep(step);
    console.log(`${result.ok ? "PASS" : "FAIL"} ${step.label}`);
    if (result.ok) {
      if (step.echo) for (const line of result.output.split("\n")) if (step.echo.test(line)) console.log(`  ${line}`);
      continue;
    }
    if (result.output) for (const line of result.output.split("\n")) console.log(`  ${line}`);
    failures.push(step.label);
  }
}

await Promise.all(Array.from({ length: Math.min(jobs, steps.length) }, worker));

const total = steps.length;
if (failures.length === 0) {
  console.log(`Verification passed (${total} checks).`);
  process.exit(0);
} else {
  console.log(`Verification failed: ${failures.length} of ${total} checks failed.`);
  process.exit(1);
}

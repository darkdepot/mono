#!/usr/bin/env node

// The final `validate` job starts with the run and waits here until every
// `verify <i>/<n>` part of the same run finished. Starting early keeps the
// `validate` check visible on the commit for the whole run, so no reader sees
// green parts before the final check exists. A red, cancelled or skipped part
// fails at once; a part that never appears fails once nothing else is running.
// Usage: node scripts/ci-wait-parts.mjs --machines <n> [--timeout-sec <s>] [--require-scope]
// Reads GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_TOKEN.

import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { isMain } from "./runtime.mjs";

const FINAL = "validate";
const SCOPE = "scope";

export function partNames(machines) {
  return Array.from({ length: machines }, (_, index) => `verify ${index + 1}/${machines}`);
}

// Pure decision over the run's latest jobs: done, failed (with reasons) or pending.
export function decide(jobs, machines, { requireScope = false } = {}) {
  const expected = partNames(machines);
  const failed = [];
  let pending = false;
  for (const job of jobs) {
    if (job.name !== FINAL && job.name.startsWith("verify ") && !expected.includes(job.name)) failed.push(`${job.name}: not in the plan of ${machines} machines`);
  }
  const scopeMatches = jobs.filter((job) => job.name === SCOPE);
  if (scopeMatches.length > 1) {
    failed.push(`${SCOPE}: ${scopeMatches.length} jobs with this name`);
  } else if (scopeMatches.length === 1) {
    const scopeJob = scopeMatches[0];
    if (scopeJob.status !== "completed") {
      pending = true;
    } else if (requireScope) {
      if (scopeJob.conclusion !== "success") failed.push(`${SCOPE}: ${scopeJob.conclusion ?? "no conclusion"}`);
    } else if (scopeJob.conclusion !== "success" && scopeJob.conclusion !== "skipped") {
      failed.push(`${SCOPE}: ${scopeJob.conclusion ?? "no conclusion"}`);
    }
  } else if (requireScope) {
    pending = true;
  }
  for (const name of expected) {
    const matches = jobs.filter((job) => job.name === name);
    if (matches.length > 1) failed.push(`${name}: ${matches.length} jobs with this name`);
    const job = matches[0];
    if (!job) { pending = true; continue; }
    if (job.status !== "completed") { pending = true; continue; }
    if (job.conclusion !== "success") failed.push(`${name}: ${job.conclusion ?? "no conclusion"}`);
  }
  if (failed.length) return { state: "failed", reasons: failed };
  if (!pending) return { state: "done", reasons: [] };
  const others = jobs.filter((job) => job.name !== FINAL && job.name.startsWith("verify "));
  const missing = expected.filter((name) => !jobs.some((job) => job.name === name));
  if (requireScope && scopeMatches.length === 0 && others.length && others.every((job) => job.status === "completed")) {
    return { state: "failed", reasons: [`${SCOPE}: missing from the run`] };
  }
  if (missing.length && others.length && others.every((job) => job.status === "completed")) {
    return { state: "failed", reasons: missing.map((name) => `${name}: missing from the run`) };
  }
  return { state: "pending", reasons: [] };
}

// Spend the first two minutes' polling budget near completion. Even if every
// response is instantaneous we issue at most 1 + floor(elapsed / 2000) polls.
export function nextPoll(elapsed, polls, completed, machines) {
  const normal = Math.min(10000, Math.max(2000, elapsed / 30));
  if (elapsed >= 120000 || completed === null) return normal;
  if (completed === 0 && elapsed < 24000) return 4000;
  if (completed < Math.ceil(machines * 0.75)) return normal;
  return Math.max(600, polls * 2000 - elapsed);
}

async function latestJobs({ api, repo, run, token }) {
  const jobs = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`${api}/repos/${repo}/actions/runs/${run}/jobs?filter=latest&per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`GitHub jobs API answered ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data.jobs) || !Number.isInteger(data.total_count)) throw new Error("invalid GitHub jobs response");
    jobs.push(...data.jobs.map((job) => ({ name: String(job.name), status: job.status, conclusion: job.conclusion ?? null })));
    if (jobs.length >= data.total_count || data.jobs.length < 100) return jobs;
  }
  throw new Error("GitHub jobs pagination exceeds 10 pages");
}

async function main(argv) {
  let machines = null, timeoutSec = 2400, requireScope = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--machines" && /^[1-9][0-9]*$/.test(argv[index + 1] ?? "")) machines = Number(argv[++index]);
    else if (argv[index] === "--timeout-sec" && /^[1-9][0-9]*$/.test(argv[index + 1] ?? "")) timeoutSec = Number(argv[++index]);
    else if (argv[index] === "--require-scope") requireScope = true;
    else { console.error("Usage: node scripts/ci-wait-parts.mjs --machines <n> [--timeout-sec <s>] [--require-scope]"); return 2; }
  }
  if (!machines) { console.error("--machines is required"); return 2; }
  const context = {
    api: process.env.GITHUB_API_URL ?? "https://api.github.com",
    repo: process.env.GITHUB_REPOSITORY, run: process.env.GITHUB_RUN_ID, token: process.env.GITHUB_TOKEN,
  };
  if (!context.repo || !/^[0-9]+$/.test(context.run ?? "") || !context.token) {
    console.error("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_TOKEN are required");
    return 2;
  }
  const started = Date.now();
  let lastError = null, polls = 0;
  while (Date.now() - started < timeoutSec * 1000) {
    let completed = null;
    polls++;
    try {
      const jobs = await latestJobs(context);
      const verdict = decide(jobs, machines, { requireScope });
      completed = jobs.filter(job => job.name.startsWith("verify ") && job.status === "completed").length;
      lastError = null;
      if (verdict.state === "done") {
        console.log(`All ${machines} parts passed after ${((Date.now() - started) / 1000).toFixed(1)}s of waiting.`);
        return 0;
      }
      if (verdict.state === "failed") {
        console.log("Verification parts did not pass:");
        for (const reason of verdict.reasons) console.log(`  ${reason}`);
        return 1;
      }
    } catch (error) {
      // A rate limit or a network error is not a verdict; keep asking until the deadline.
      if (error.message !== lastError) console.log(`waiting: ${error.message}`);
      lastError = error.message;
    }
    await sleep(nextPoll(Date.now() - started, polls, completed, machines));
  }
  console.log(`Verification parts unfinished after ${timeoutSec}s${lastError ? ` (last error: ${lastError})` : ""}.`);
  return 1;
}

if (isMain(import.meta.url)) process.exit(await main(process.argv.slice(2)));

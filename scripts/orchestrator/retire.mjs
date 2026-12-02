#!/usr/bin/env node
// MONO-542: one command retires an attempt of an Issue. The order is fixed: mode check, stop, plan, move,
// receipt, registry entry removed last. Everything from the mode check to the entry removal runs under
// deploy.lock, dispatch.lock and launch.lock (the order of deploy and landing bookkeeping).
import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicJson, canonical, readJson, withLock, reclaimLock, lockTreeDead, processTable, syncDir, isMain } from "../runtime.mjs";
import { commandFlags, allowedFlags, confirmedShip, retireFiles } from "./command-state.mjs";
import { collectorStop } from "./collector.mjs";
import { collectorLock, hostRunsInProgress, stopHostGroup } from "../review-rounds.mjs";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/u;
const LINEAR_URL = /^https:\/\/linear\.app\/\S+$/u;
const ROLLED_BACK = "откатили";
export class NotComplete extends Error {}
const refuse = reason => { throw new NotComplete(reason); };
const sameStart = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
const crashPoint = point => { if (process.env.MONO_RETIRE_CRASH === point) process.kill(process.pid, "SIGKILL"); };
const waits = () => {
  const ms = Number(process.env.MONO_RETIRE_WAIT_MS);
  return Number.isFinite(ms) && ms >= 0 ? { graceMs: ms, killMs: ms } : { graceMs: 3000, killMs: 5000 };
};

export function parseRetireArgs(argv) {
  const args = commandFlags(argv, ["inner"]);
  allowedFlags(args, ["root", "issue", "attempt", "mode", "closeout", "repair", "inner"]);
  const attempt = Number(args.attempt);
  if (!path.isAbsolute(args.root ?? "") || !KEY.test(args.issue ?? "") || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new Error("absolute --root, --issue KEY and positive --attempt N required");
  if (!["retry", "closeout"].includes(args.mode)) throw new Error("--mode retry|closeout required");
  if (args.mode === "closeout" ? !LINEAR_URL.test(args.closeout ?? "") : args.closeout !== undefined)
    throw new Error("--closeout <Linear link> is required with --mode closeout and only there");
  if (args.repair !== undefined && !KEY.test(args.repair)) throw new Error("--repair takes an Issue key");
  return { root: args.root, issue: args.issue, attempt, mode: args.mode, closeout: args.closeout ?? null, repair: args.repair ?? null, inner: !!args.inner };
}

// ---- mode (U4) -------------------------------------------------------------------------------------------
const jsonFiles = directory => fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith(".json")).sort().map(name => path.join(directory, name)) : [];
function deployRuns(root, issue) {
  // A head superseded before it merged is not a run of this Issue any more.
  return jsonFiles(path.join(root, "landing/deploy")).map(file => readJson(file)).filter(run => run?.issue === issue && !(run.supersededBy && !run.merge));
}
function installWave(root, issue, attempt) {
  const named = row => row?.issue === issue && row.attempt === attempt;
  const batches = fs.existsSync(path.join(root, "landing")) ? fs.readdirSync(path.join(root, "landing")).filter(name => /^batch-[a-f0-9]{40}\.json$/u.test(name)) : [];
  const started = batches.some(name => (readJson(path.join(root, "landing", name)).records ?? []).some(named));
  const closed = jsonFiles(path.join(root, "landing/installed")).some(file => (readJson(file).records ?? []).some(named));
  return started && !closed;
}
function rollbackRecord(root, key, head) {
  const live = path.join(root, "landing/rollback", `${key}.json`), archived = path.join(root, "landing/rollback/archive", `${key}-${head}.json`);
  for (const file of [live, archived]) if (fs.existsSync(file)) { const record = readJson(file); if (record.head === head) return record; }
  return null;
}
export function checkMode(options, entry) {
  const { root, issue, mode, repair } = options;
  if (installWave(root, issue, options.attempt)) refuse(`a${options.attempt} is in a started installation wave; retire after the wave closes`);
  const runs = deployRuns(root, issue);
  if (mode === "retry") {
    const blocking = runs.find(run => !run.closedAt || run.merge);
    if (blocking) refuse(`retry: deploy run ${blocking.head} is ${blocking.merge ? "merged" : "open"}; a new attempt is possible only before the merge`);
    let head = null; try { head = confirmedShip(root, entry).report.head; } catch {}
    return { mode, head, run: null, rolledBack: [] };
  }
  let head;
  try { head = confirmedShip(root, entry).report.head; } catch (error) { refuse(`closeout: no confirmed green Ship of this attempt: ${error.message}`); }
  const run = runs.find(row => row.head === head);
  if (!run?.merge || !run.closedAt || !run.outcome) refuse(`closeout: the deploy run of the Ship head ${head} is ${!run ? "absent" : !run.merge ? "not merged" : "not closed with an outcome"}`);
  const rolledBack = [];
  for (const row of run.outcome.targets ?? []) {
    if (row.outcome !== ROLLED_BACK) continue;
    const target = (run.targets ?? []).find(item => item.index === row.target);
    if (!target) refuse(`closeout: rolled back target ${row.target} absent from the run`);
    if (!repair) refuse(`closeout: target ${row.target} rolled back; --repair <KEY> of the repair Issue required`);
    if (target.recipe?.kind !== "pack") {
      const record = rollbackRecord(root, target.key, run.head);
      if (!record) refuse(`closeout: no rollback record of target ${row.target} for ${run.head}`);
      if (record.issue !== repair) refuse(`closeout: rollback record of target ${row.target} names repair ${record.issue ?? "none"}, not ${repair}`);
    }
    rolledBack.push({ target: row.target, key: target.key, kind: target.recipe?.kind ?? null });
  }
  if (run.outcome.outcome === ROLLED_BACK && !rolledBack.length) refuse("closeout: run rolled back without a target row");
  return { mode, head, run: { head: run.head, pr: run.pr, merge: run.merge, closedAt: run.closedAt, outcome: run.outcome.outcome ?? null }, rolledBack };
}

// ---- processes (U3) --------------------------------------------------------------------------------------
// A group is stopped when no live member carries its id. A live leader with the recorded start identity confirms
// the group; a live pid with another start identity is not ours (ours is stopped); a dead leader with a live group
// cannot be confirmed.
export function groupState(record, table) {
  const live = table.filter(row => !row.state.startsWith("Z"));
  const members = live.filter(row => row.group === record.group);
  const leader = live.find(row => row.pid === record.pid);
  if (leader) {
    if (!record.procStart) return "unconfirmed";
    if (sameStart(leader.procStart, record.procStart)) return "live";
    return members.some(row => row.pid !== record.pid) ? "unconfirmed" : "stopped";
  }
  return members.length ? "unconfirmed" : "stopped";
}
function attemptProcesses(root, issue, attempt, entry) {
  const found = [], seen = new Set();
  const add = (name, record) => {
    const id = `${record.pid}:${record.procStart}`;
    if (seen.has(id)) return; seen.add(id); found.push({ name, ...record });
  };
  if (Number.isSafeInteger(entry.pid) && entry.pid > 0)
    add("worker", { pid: entry.pid, procStart: entry.procStart ?? null, group: entry.processGroup ?? entry.pid });
  const collections = path.join(root, "consumed", `${issue}-a${attempt}`, "collections");
  for (const file of jsonFiles(collections)) {
    const started = readJson(file), id = path.basename(file, ".json");
    if (started.gate) add(`gate ${id}`, { pid: started.gate.pid, procStart: started.gate.procStart ?? null, group: started.gate.processGroup ?? started.gate.pid });
    for (const reviewer of started.reviewers ?? []) add(`reviewer ${id} ${reviewer.pid}`, { pid: reviewer.pid, procStart: reviewer.procStart ?? null, group: reviewer.group ?? reviewer.pid });
  }
  return found;
}
function hostRuns(root, issue, attempt) {
  const pins = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
  return hostRunsInProgress(root).map(marker => ({ marker, state: readJson(marker) })).filter(({ state }) => state.pinsFile === pins && state.group !== null)
    .map(({ marker, state }) => ({ name: `host check ${path.basename(marker, ".running")}`, group: state.group, procStart: state.procStart ?? null }));
}
function collectorHolder(root, issue, attempt) {
  const file = collectorLock(root, issue, attempt);
  return fs.existsSync(file) ? readJson(file) : null;
}
const table = () => { try { return processTable(); } catch (error) { refuse(`process table unavailable: ${error.message}`); } };
const until = async (done, ms) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() >= deadline) return false; await new Promise(resolve => setTimeout(resolve, 100)); }
  return true;
};
async function stopGroup(record) {
  const { graceMs, killMs } = waits();
  const stopped = () => groupState(record, table()) === "stopped";
  for (const [signal, ms] of [["SIGTERM", graceMs], ["SIGKILL", killMs]]) {
    if (stopped()) return true;
    try { process.kill(-record.group, signal); } catch (error) { if (!["ESRCH", "EPERM"].includes(error.code)) throw error; }
    if (await until(stopped, ms)) return true;
  }
  return false;
}
// Identity of every process is checked before the first signal; the collector stops first so it launches no new gate.
export async function stopAttempt(root, issue, attempt, entry) {
  const named = [], failed = [];
  const verify = list => {
    if (!list.length) return;
    const rows = table();
    for (const record of list) {
      if (!Number.isSafeInteger(record.pid) || record.pid <= 0 || !Number.isSafeInteger(record.group) || record.group <= 0) refuse(`${record.name}: identity unavailable`);
      if (groupState(record, rows) === "unconfirmed") refuse(`${record.name} ${record.pid}: identity not confirmed`);
    }
  };
  const holder = collectorHolder(root, issue, attempt);
  let collector = null;
  if (holder) {
    let dead; try { dead = lockTreeDead(holder); } catch (error) { refuse(`collector: process state unavailable: ${error.message}`); }
    if (!dead) collector = { name: "collector", pid: holder.pid, procStart: holder.procStart ?? null, group: holder.processGroup ?? holder.pid, gate: holder.gate ?? null };
  }
  const first = attemptProcesses(root, issue, attempt, entry);
  if (collector?.gate) first.push({ name: "gate", pid: collector.gate.pid, procStart: collector.gate.procStart ?? null, group: collector.gate.processGroup ?? collector.gate.pid });
  const hosts = hostRuns(root, issue, attempt);
  verify([...(collector ? [collector] : []), ...first]);
  for (const host of hosts) if (!Number.isSafeInteger(host.group) || host.group <= 0 || !host.procStart) refuse(`${host.name}: group without a start identity`);
  if (collector) {
    try { collectorStop({ root, issue, attempt }); } catch (error) { refuse(`collector: ${error.message}`); }
    crashPoint("after-first-stop");
    if (await stopGroup(collector)) named.push("collector"); else failed.push("collector");
  }
  if (failed.length) refuse(`not stopped within the wait: ${failed.join(", ")}${named.length ? `; stopped: ${named.join(", ")}` : ""}`);
  // The collector is gone: what it launched is final now. Read again, verify what is new, then stop all of it.
  const known = new Set(first.map(record => `${record.pid}:${record.procStart}`));
  const all = [...first, ...attemptProcesses(root, issue, attempt, entry).filter(record => !known.has(`${record.pid}:${record.procStart}`))];
  verify(all.filter(record => !known.has(`${record.pid}:${record.procStart}`)));
  for (const record of all) {
    if (groupState(record, table()) === "stopped") continue;
    if (await stopGroup(record)) named.push(record.name); else failed.push(record.name);
    if (!collector) crashPoint("after-first-stop");
  }
  for (const host of hostRuns(root, issue, attempt)) {
    const failure = await stopHostGroup(host.group, host.procStart);
    if (failure) failed.push(`${host.name}: ${failure}`); else named.push(host.name);
  }
  if (failed.length) refuse(`not stopped within the wait: ${failed.join(", ")}${named.length ? `; stopped: ${named.join(", ")}` : ""}`);
  return named;
}

// ---- moves -----------------------------------------------------------------------------------------------
// Files and folders KEY-…: every attempt token (a word a<number>) equals N, or there is none and the report
// inside names this issue and attempt. Anything else stays and is named.
function belongs(file, name, issue, attempt) {
  const tokens = name.slice(issue.length + 1).split(/[^A-Za-z0-9]+/u).filter(token => /^a\d+$/u.test(token));
  if (tokens.length) return tokens.every(token => token === `a${attempt}`);
  try {
    if (!fs.lstatSync(file).isFile() || !name.endsWith(".json")) return false;
    const report = readJson(file);
    return report?.issue === issue && report.attempt === attempt;
  } catch { return false; }
}
function composeMoves(root, issue, attempt, entry) {
  const archive = retireFiles(root, issue, attempt).archive, moves = [], left = [];
  const sources = [["reports", path.join(root, "reports")]];
  if (path.isAbsolute(entry.worktree ?? "")) sources.push(["fallback", path.join(entry.worktree, ".orchestrator")]);
  for (const [place, directory] of sources) {
    for (const name of fs.existsSync(directory) ? fs.readdirSync(directory).sort() : []) {
      if (!name.startsWith(`${issue}-`)) continue;
      const from = path.join(directory, name);
      if (belongs(from, name, issue, attempt)) moves.push({ from, to: path.join(archive, place, name) });
      else left.push(path.join(place, name));
    }
  }
  return { moves, left };
}
function moveOne({ from, to }) {
  if (fs.existsSync(to)) { fs.rmSync(from, { recursive: true, force: true }); return; } // A move finished before a crash.
  if (!fs.existsSync(from)) throw new NotComplete(`planned file vanished: ${from}`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try { fs.renameSync(from, to); }
  catch (error) {
    if (error.code !== "EXDEV") throw error;
    // Another volume (the worktree's mailbox): copy beside the target, then rename into place, then remove the source.
    const temp = `${to}.${process.pid}.tmp`;
    fs.rmSync(temp, { recursive: true, force: true });
    fs.cpSync(from, temp, { recursive: true, preserveTimestamps: true });
    fs.renameSync(temp, to);
    fs.rmSync(from, { recursive: true, force: true });
  }
  syncDir(path.dirname(to));
}

// ---- journal ---------------------------------------------------------------------------------------------
function journal(root, value) {
  const file = path.join(root, "ledger.md");
  const rows = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : [];
  if (rows.some(row => { const match = /^- \S+ RETIRED (.+)$/u.exec(row); return match && canonical(JSON.parse(match[1])) === canonical(value); })) return;
  const stamp = execFileSync("date", ["-u", "+%Y-%m-%dT%H:%M:%SZ"], { encoding: "utf8" }).trim();
  const fd = fs.openSync(file, "a", 0o600);
  try { fs.writeSync(fd, `- ${stamp} RETIRED ${JSON.stringify(value)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
const summary = receipt => `retire: ${receipt.issue} a${receipt.attempt} retired (${receipt.mode})` +
  `${receipt.deployHead ? `, deploy head ${receipt.deployHead}` : ""}${receipt.repair ? `, repair ${receipt.repair}` : ""}` +
  `; stopped: ${receipt.stopped.length ? receipt.stopped.join(", ") : "nothing live"}; moved ${receipt.moved.length}` +
  `; left: ${receipt.left.length ? receipt.left.join(", ") : "none"}`;

// ---- the transaction -------------------------------------------------------------------------------------
// Only locks left by a dead retire run are reclaimed; any other holder refuses.
async function underLocks(root, action, index = 0) {
  const names = ["deploy.lock", "dispatch.lock", "launch.lock"];
  if (index === names.length) return action();
  const file = path.join(root, names[index]);
  if (fs.existsSync(file)) {
    let holder = null; try { holder = readJson(file); } catch {}
    if (holder?.retire === true && lockTreeDead(holder)) reclaimLock(file);
  }
  return withLock(file, async () => {
    atomicJson(file, { ...readJson(file), retire: true });
    return underLocks(root, action, index + 1);
  });
}
async function finish(options, plan) {
  const { root, issue, attempt } = options, files = retireFiles(root, issue, attempt);
  if (!fs.existsSync(path.join(files.archive, "entry.json"))) atomicJson(path.join(files.archive, "entry.json"), plan.entry);
  plan.moves.forEach((move, index) => { moveOne(move); if (index === 0) crashPoint("after-first-move"); });
  const receipt = fs.existsSync(files.receipt) ? readJson(files.receipt) : {
    issue, attempt, mode: plan.mode, retiredAt: new Date().toISOString(), stopped: plan.stopped,
    moved: plan.moves.map(move => path.relative(files.archive, move.to)), left: plan.left, deployHead: plan.verdict.head,
    deployRun: plan.verdict.run, rolledBack: plan.verdict.rolledBack, repair: plan.repair,
    links: { ...(plan.closeout ? { closeout: plan.closeout } : {}) }
  };
  if (!fs.existsSync(files.receipt)) atomicJson(files.receipt, receipt);
  journal(root, { issue, attempt, mode: receipt.mode, deployHead: receipt.deployHead, repair: receipt.repair });
  crashPoint("after-receipt");
  const registryFile = path.join(root, "workers.json"), registry = readJson(registryFile);
  if (registry[issue]?.attempt === attempt) { delete registry[issue]; atomicJson(registryFile, registry); }
  atomicJson(files.plan, { ...plan, completedAt: new Date().toISOString() });
  return summary(receipt);
}
export async function retire(options) {
  const { root, issue, attempt } = options, files = retireFiles(root, issue, attempt);
  return underLocks(root, async () => {
    const plan = fs.existsSync(files.plan) ? readJson(files.plan) : null;
    if (plan && !plan.completedAt) {
      if (plan.issue !== issue || plan.attempt !== attempt) refuse("retire plan names another attempt");
      return finish(options, plan); // The mode was checked before the plan; it is not checked again.
    }
    const entry = (fs.existsSync(path.join(root, "workers.json")) ? readJson(path.join(root, "workers.json")) : {})[issue];
    if (entry?.attempt !== attempt) {
      if (fs.existsSync(files.receipt)) return summary(readJson(files.receipt));
      return `retire: ${issue} a${attempt} is not in the registry; nothing changed`;
    }
    if (entry.stage !== "mono-deliver") refuse(`registry entry of ${issue} is not a delivery attempt`);
    const verdict = checkMode(options, entry);
    const stopped = await stopAttempt(root, issue, attempt, entry);
    const { moves, left } = composeMoves(root, issue, attempt, entry);
    const next = { issue, attempt, mode: options.mode, verdict, closeout: options.closeout, repair: options.repair, entry, stopped, moves, left, createdAt: new Date().toISOString() };
    atomicJson(files.plan, next);
    return finish(options, next);
  });
}

const self = fileURLToPath(import.meta.url);
const USAGE = "Usage: retire.mjs --root DIR --issue KEY --attempt N --mode retry|closeout [--closeout <Linear link>] [--repair KEY]\n" +
  "Retires attempt N of KEY: stops its worker, collector, gate, reviewers and host checks, moves its reports to " +
  "consumed/KEY-aN/retired/, writes consumed/KEY-aN/retired.json and removes the registry entry last. attempts.json and logs/ stay. " +
  "Exit 0: retired, already retired or not in the registry; 2: not complete, nothing changed or the same command finishes it.";
if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) console.log(USAGE);
  else {
    let options;
    try { options = parseRetireArgs(argv); } catch (error) { console.error(`retire: ${error.message}`); process.exitCode = 1; }
    if (options && !options.inner) {
      // The process that holds the retire locks runs in its own process group, so a later run can reclaim its
      // locks by pid and start time while the caller is still alive.
      const child = spawn(process.execPath, [self, ...argv, "--inner"], { detached: true, stdio: "inherit" });
      child.once("exit", (code, signal) => {
        if (signal) { console.log(`retire: снятие не завершено: the retire process ended by ${signal}; run the same command again`); process.exitCode = 2; }
        else process.exitCode = code ?? 2;
      });
    } else if (options) {
      try { console.log(await retire(options)); }
      catch (error) { console.log(`retire: снятие не завершено: ${error.message}`); process.exitCode = 2; }
    }
  }
}

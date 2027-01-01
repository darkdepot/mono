#!/usr/bin/env node
// MONO-542: one command retires an attempt of an Issue. The order is fixed: mode check, stop, plan, move,
// receipt, registry entry removed last. Everything from the mode check to the entry removal runs under
// deploy.lock, dispatch.lock and launch.lock (the order of deploy and landing bookkeeping).
import fs from "node:fs";
import path from "node:path";
import { currentName, sameBinding, sameProduct } from "../mono-home.mjs";
import { configRepo, settingsFile } from "../settings.mjs";
import crypto from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicJson, canonical, readJson, reclaimLock, lockTreeDead, processGroupOf, processInfo, processTable, processStart, processStartEpoch, readProcessAttemptReference, syncDir, isMain } from "../runtime.mjs";
import { commandFlags, allowedFlags, confirmedShip, retireFiles, attemptDeployContext } from "./command-state.mjs";
import { collectorStop, CollectorChanged } from "./collector.mjs";
import { collectorLock, hostGroupState, hostRunsInProgress, stopHostGroup } from "../review-rounds.mjs";
import { readRegistrySafe, updateRegistryFiles, assertNoLivePendingSpawn } from "./launch.mjs";
import { stampStopRequested } from "./stop.mjs";
import { removeReviewSessions, spawnWorktreeCleanup } from "../cleanup.mjs";
import { enqueueIssueCanceled } from "../linear-sync.mjs";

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
  allowedFlags(args, ["root", "issue", "attempt", "mode", "closeout", "repair", "reason", "inner"]);
  const attempt = Number(args.attempt);
  if (!path.isAbsolute(args.root ?? "") || !KEY.test(args.issue ?? "") || !Number.isSafeInteger(attempt) || attempt < 1)
    throw new Error("absolute --root, --issue KEY and positive --attempt N required");
  if (!["retry", "closeout", "cancel"].includes(args.mode)) throw new Error("--mode retry|closeout|cancel required");
  if (args.mode === "closeout" ? !LINEAR_URL.test(args.closeout ?? "") : args.closeout !== undefined)
    throw new Error("--closeout <Linear link> is required with --mode closeout and only there");
  if (args.repair !== undefined && !KEY.test(args.repair)) throw new Error("--repair takes an Issue key");
  if (args.reason !== undefined && (typeof args.reason !== "string" || !args.reason.trim()))
    throw new Error("--reason requires non-empty text");
  return { root: args.root, issue: args.issue, attempt, mode: args.mode, closeout: args.closeout ?? null, repair: args.repair ?? null, reason: args.reason ? args.reason.trim() : null, inner: !!args.inner };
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
const DEPLOY_SCRIPT = fileURLToPath(new URL("../deploy.mjs", import.meta.url));
const shellQuote = value => /^[A-Za-z0-9_./:@%+=,-]+$/u.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
function missingDeployRunMessage(options, entry, report, run, context) {
  const root = path.resolve(options.root);
  const { issue, attempt } = options;
  const head = report.head;
  const state = !run ? "absent" : !run.merge ? "not merged" : "not closed with an outcome";
  const args = [`--root ${shellQuote(root)}`, `--issue ${issue}`, `--attempt ${attempt}`];
  if (!context.config) args.push("--config <config-file>");
  if (!context.repo) args.push("--repo <owner/repo>");
  const base = `node ${shellQuote(DEPLOY_SCRIPT)}`;
  const mergeCmd = `${base} merge ${args.join(" ")} --already-merged`;
  const outcomeCmd = `${base} outcome ${args.join(" ")}`;
  const isRelease = Boolean(context.release || run?.release);
  const releaseCloseHint = "для релизного PR закройте выкладку через mono:deploy (`deploy.mjs outcome --request <file>` с подтверждённым `packResult` после установки/проверки Workbench или отката)";
  if (!run) {
    return isRelease
      ? `closeout: the deploy run of the Ship head ${head} is ${state} — нет записи выкладки для коммита Ship (например, PR влит напрямую мимо mono:deploy). Если PR уже влит (с этой же головой или с коммитом-потомком Ship), допишите факт вливания через mono:deploy: выполните \`${mergeCmd}\`, затем ${releaseCloseHint}, и повторите снятие`
      : `closeout: the deploy run of the Ship head ${head} is ${state} — нет записи выкладки для коммита Ship (например, PR влит напрямую мимо mono:deploy). Если PR уже влит (с этой же головой или с коммитом-потомком Ship), допишите выкладку через mono:deploy: выполните \`${mergeCmd}\`, затем (при необходимости после проверки затронутых целей) \`${outcomeCmd}\`, и повторите снятие`;
  }
  if (!run.merge) {
    return isRelease
      ? `closeout: the deploy run of the Ship head ${head} is ${state} — вливание PR для коммита Ship не записано в выкладке (например, PR влили напрямую мимо mono:deploy). Если PR уже влит (с этой же головой или с коммитом-потомком Ship), допишите факт вливания через mono:deploy: выполните \`${mergeCmd}\`, затем ${releaseCloseHint}, и повторите снятие`
      : `closeout: the deploy run of the Ship head ${head} is ${state} — вливание PR для коммита Ship не записано в выкладке (например, PR влили напрямую мимо mono:deploy). Если PR уже влит (с этой же головой или с коммитом-потомком Ship), допишите выкладку через mono:deploy: выполните \`${mergeCmd}\`, затем (при необходимости после проверки затронутых целей) \`${outcomeCmd}\`, и повторите снятие`;
  }
  if (isRelease) {
    const stopNote = run.stop?.reason ? ` (стоп: ${run.stop.reason})` : "";
    return `closeout: the deploy run of the Ship head ${head} is ${state} — запись выкладки релизного PR не закрыта итогом${stopNote}. Не закрывайте релиз пустым outcome без packResult: ${releaseCloseHint}, затем повторите снятие`;
  }
  return `closeout: the deploy run of the Ship head ${head} is ${state} — запись выкладки не закрыта итогом. Закройте выкладку через mono:deploy: выполните \`${outcomeCmd}\` (после проверки затронутых целей, если они есть), затем повторите снятие`;
}
export function checkMode(options, entry) {
  const { root, issue, mode, repair } = options;
  if (installWave(root, issue, options.attempt)) refuse(`a${options.attempt} is in a started installation wave; retire after the wave closes`);
  const runs = deployRuns(root, issue);
  if (mode === "retry" || mode === "cancel") {
    const blocking = runs.find(run => !run.closedAt || run.merge);
    if (blocking) refuse(`${mode}: deploy run ${blocking.head} is ${blocking.merge ? "merged" : "open"}; a ${mode === "cancel" ? "cancel" : "new attempt"} is possible only before the merge`);
    let head = null; try { head = confirmedShip(root, entry).report.head; } catch {}
    return { mode, head, run: null, rolledBack: [] };
  }
  let report;
  try { ({ report } = confirmedShip(root, entry)); } catch (error) { refuse(`closeout: no confirmed green Ship of this attempt: ${error.message}`); }
  const head = report.head;
  let context;
  try { context = attemptDeployContext(root, entry, report); }
  catch (error) { refuse(`closeout: ${error.message.replace(/^deploy:\s*/u, "")}`); }
  const matchingRuns = runs.filter(row => row.head === head || row.shipHead === head);
  const exactRun = matchingRuns.find(row => row.head === head);
  const candidateRuns = exactRun ? [exactRun] : matchingRuns;
  const matchingPrRuns = candidateRuns.filter(row => row.pr === context.pr && (!context.repo || row.repo === context.repo));
  if (!matchingPrRuns.length && candidateRuns.length) {
    const wrong = candidateRuns[0];
    refuse(`closeout: the deploy run of the Ship head ${head} belongs to ${wrong.repo ?? "unknown repo"} PR #${wrong.pr ?? "unknown"}, not Ship certificate ${context.repo ?? wrong.repo ?? "unknown repo"} PR #${context.pr}`);
  }
  if (matchingPrRuns.length > 1) {
    refuse(`closeout: multiple deploy runs exist for Ship head ${head} (${matchingPrRuns.map(row => row.head).join(", ")})`);
  }
  const run = matchingPrRuns[0] ?? null;
  if (!run?.merge || !run.closedAt || !run.outcome) refuse(missingDeployRunMessage(options, entry, report, run, context));
  if (context.release || run.release) {
    for (const target of run.targets ?? []) {
      if (target.recipe?.kind !== "pack") continue;
      const row = (run.outcome.targets ?? []).find(item => item.target === target.index);
      if (!row || !["выкатили и проверили", ROLLED_BACK].includes(row.outcome)) {
        refuse(`closeout: pack release target ${target.index} of ${run.head} cannot close out with «${row?.outcome ?? "none"}»; verified installation or rollback outcome required`);
      }
    }
    if (run.outcome.outcome === "влито, ждёт выпуска") {
      refuse(`closeout: pack release run of ${run.head} cannot close out with «влито, ждёт выпуска»; verified installation or rollback outcome required`);
    }
  }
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
  return { mode, head: run.head, run: { head: run.head, ...(run.shipHead ? { shipHead: run.shipHead } : {}), pr: run.pr, merge: run.merge, closedAt: run.closedAt, outcome: run.outcome.outcome ?? null }, rolledBack };
}

// ---- processes (U3) --------------------------------------------------------------------------------------
// Start identity: the UTC epoch when both sides have it (a different TZ never looks like pid reuse), else the ps text.
const sameIdentity = (row, record) => Number.isFinite(record.procStartEpoch) && Number.isFinite(row.procStartEpoch)
  ? row.procStartEpoch === record.procStartEpoch : sameStart(row.procStart, record.procStart);
const isLive = row => !row.state.startsWith("Z");
function possibleMembers(record, live, leader) {
  // ps reports whole seconds. A start in the same second as the empty-group observation is ambiguous.
  const stoppedSecond = Math.floor(record.stoppedEpoch / 1000) * 1000;
  return live.filter(row => row.group === record.group && (leader || !Number.isFinite(row.procStartEpoch) ||
    !(Number.isFinite(record.procStartEpoch) && row.procStartEpoch < record.procStartEpoch ||
      Number.isFinite(record.stoppedEpoch) && row.procStartEpoch > stoppedSecond)));
}
function memberDetails(record, table) {
  const live = table.filter(isLive);
  const members = possibleMembers(record, live, live.find(row => row.pid === record.pid));
  return members.map(row => `; pid=${row.pid} start=${JSON.stringify(row.procStart ?? row.procStartEpoch ?? null)} command=${JSON.stringify(row.command ?? "")}`).join("");
}
// Every recorded group is led by its recorded pid (all of them are spawned detached).
export function groupState(record, table) {
  const live = table.filter(isLive);
  const leader = live.find(row => row.pid === record.pid);
  if (leader) {
    if (!record.procStart || record.pid !== record.group) return "unconfirmed";
    if (!sameIdentity(leader, record)) return "stopped"; // The kernel can reuse this pid only once the group ends.
    return leader.group === record.group ? "live" : "unconfirmed";
  }
  return possibleMembers(record, live).length ? "unconfirmed" : "stopped";
}
// Light single-group probe avoiding full processTable() + python3 on the common paths
// (dead/empty group -> 0 spawns via kill(0); live leader -> single `ps -p`).
export function probeGroupState(record) {
  const pid = record?.pid;
  const group = record?.group;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(group) || group <= 0) {
    return groupState(record, processTable({ commands: false, epochs: true }));
  }
  let info;
  try {
    info = processInfo(pid, { epoch: Number.isFinite(record.procStartEpoch) });
  } catch (error) {
    // Some ps wrappers (e.g. test stubs) only implement `-p <pid> -o lstart=` and `-axo ...`;
    // fall back to command-less processTable() on format mismatch while still failing closed on ps errors.
    if (error?.code === "EFORMAT") {
      return groupState(record, processTable({ commands: false, epochs: true }));
    }
    throw error;
  }
  if (info && !info.state.startsWith("Z")) {
    if (!record.procStart || pid !== group) return "unconfirmed";
    if (!sameIdentity(info, record)) return "stopped";
    return info.group === group ? "live" : "unconfirmed";
  }
  if (group > 1) {
    try { process.kill(-group, 0); }
    catch (error) {
      if (error.code === "ESRCH") return "stopped";
    }
  }
  return groupState(record, processTable({ commands: false, epochs: true }));
}
// A record known only from the worker-writable reports/ (a collector lock without its host-owned record, the gate of a
// reconciliation run) is confirmed only when the live process's arguments name the given path of this root or attempt.
const referenced = (record, table) => !record.reference ||
  readProcessAttemptReference(table.find(row => row.pid === record.pid) ?? {}, record.reference) === "matched";
const gateRecord = (name, gate, reference) => ({ name, pid: gate.pid, procStart: gate.procStart ?? null, procStartEpoch: gate.procStartEpoch ?? null,
  group: gate.processGroup ?? gate.pid, ...(reference ? { reference } : {}) });
// Host-owned records first (registry, consumed/KEY-aN/collections/), then the collector lock in reports/.
function attemptProcesses(root, issue, attempt, entry) {
  const found = [], seen = new Set();
  const add = record => {
    const id = `${record.pid}:${record.procStart}`;
    if (!seen.has(id)) { seen.add(id); found.push(record); }
  };
  if (Number.isSafeInteger(entry.pid) && entry.pid > 0)
    add({ name: "worker", pid: entry.pid, procStart: entry.procStart ?? null, procStartEpoch: entry.procStartEpoch ?? null, group: entry.processGroup ?? entry.pid });
  for (const file of jsonFiles(path.join(root, "consumed", `${issue}-a${attempt}`, "collections"))) {
    const started = readJson(file), id = path.basename(file, ".json");
    if (started.gate) add(gateRecord(`gate ${id}`, started.gate));
    for (const reviewer of started.reviewers ?? []) add({ name: `reviewer ${id} ${reviewer.pid}`, pid: reviewer.pid, procStart: reviewer.procStart ?? null,
      procStartEpoch: reviewer.procStartEpoch ?? null, group: reviewer.group ?? reviewer.pid, stoppedEpoch: reviewer.stoppedEpoch });
  }
  // The collector publishes its identity in the attempt directory when it becomes ready; its lock lives in reports/.
  const hostFile = path.join(root, "consumed", `${issue}-a${attempt}`, "collector.json");
  const host = fs.existsSync(hostFile) ? readJson(hostFile) : null, holder = collectorHolder(root, issue, attempt);
  const collector = (record, reference) => add({ name: "collector", collector: true, pid: record.pid, procStart: record.procStart ?? null,
    procStartEpoch: record.procStartEpoch ?? null, group: record.processGroup ?? record.pid, ...(reference ? { reference } : {}) });
  if (host) collector(host);
  if (holder && !(host && holder.pid === host.pid && holder.procStart === host.procStart)) collector(holder, [root]);
  if (holder?.gate) add(gateRecord("gate", holder.gate, [path.join(root, "reports", `${issue}-collector-a${attempt}-request.json`)]));
  return found;
}
function hostRuns(root, issue, attempt) {
  const pins = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
  return hostRunsInProgress(root).map(marker => ({ marker, state: readJson(marker) })).filter(({ state }) => currentName(state.pinsFile) === pins && state.group !== null)
    .map(({ marker, state }) => ({ name: `host check ${path.basename(marker, ".running")}`, host: true, group: state.group, procStart: state.procStart ?? null, procStartEpoch: state.procStartEpoch ?? null }));
}
function collectorHolder(root, issue, attempt) {
  const file = collectorLock(root, issue, attempt);
  return fs.existsSync(file) ? readJson(file) : null;
}
const until = async (done, ms) => {
  const deadline = Date.now() + ms;
  while (!done()) { if (Date.now() >= deadline) return false; await new Promise(resolve => setTimeout(resolve, 100)); }
  return true;
};
// Every signal follows a fresh identity check of the same group; an identity that stops being confirmed is never signalled.
async function stopGroup(record, checkState, signals = ["SIGTERM", "SIGKILL"]) {
  const { graceMs, killMs } = waits();
  for (const [index, signal] of signals.entries()) {
    const state = checkState(record);
    if (state === "stopped") return true;
    if (state !== "live") return false;
    try { process.kill(-record.group, signal); } catch (error) { if (!["ESRCH", "EPERM"].includes(error.code)) throw error; }
    if (await until(() => checkState(record) === "stopped", index ? killMs : graceMs)) return true;
  }
  return checkState(record) === "stopped";
}
// Identity of every process is checked before the first signal. The collector is stopped first (SIGKILL through
// collectorStop, so its own cleanup never touches reports/ and it launches no new gate), then gates, then reviewers
// read again after the gates are gone, host checks and the worker. Passes repeat until one finds nothing live, so a
// process registered meanwhile (a collector started by an earlier resume, a reviewer of a dying gate) is caught too.
export async function stopAttempt(root, issue, attempt, entry, { readProcessTable = processTable, beforeSignal = null } = {}) {
  const defaultTable = readProcessTable === processTable;
  const table = () => {
    try { return defaultTable ? processTable({ commands: false, epochs: true }) : readProcessTable(); }
    catch (error) { refuse(`process table unavailable: ${error.message}`); }
  };
  const detailTable = () => {
    try { return defaultTable ? processTable({ commands: true, epochs: true }) : readProcessTable(); }
    catch { return []; }
  };
  const checkGroup = record => {
    try { return defaultTable ? probeGroupState(record) : groupState(record, readProcessTable()); }
    catch (error) { refuse(`process table unavailable: ${error.message}`); }
  };
  const stopped = new Map();
  const state = (record, rows) => record.host ? hostState(record, rows) : groupState(record, rows);
  const named = () => stopped.size ? `; stopped: ${[...stopped.keys()].join(", ")}` : "";
  let first = true;
  let stamped = false;
  for (let pass = 0; pass < 4; pass++) {
    const records = [...attemptProcesses(root, issue, attempt, entry), ...hostRuns(root, issue, attempt)].sort((a, b) => rank(a) - rank(b));
    const rows = records.length ? table() : [];
    for (const record of records) if (state(record, rows) === "stopped" && !stopped.has(record.name)) stopped.set(record.name, "already stopped");
    const live = records.filter(record => state(record, rows) !== "stopped");
    if (!live.length) return [...stopped.keys()];
    for (const record of live) {
      if (record.host ? !Number.isSafeInteger(record.group) || record.group <= 0 || !record.procStart :
        !Number.isSafeInteger(record.pid) || record.pid <= 0 || !Number.isSafeInteger(record.group) || record.group <= 0) refuse(`${record.name}: identity unavailable`);
      if (state(record, rows) === "unconfirmed" || !referenced(record, rows)) {
        const details = record.host ? "" : memberDetails(record, defaultTable ? detailTable() : rows);
        refuse(`${record.name} ${record.pid ?? record.group}: identity not confirmed${details}${named()}`);
      }
    }
    if (!stamped && typeof beforeSignal === "function") {
      stamped = true;
      await beforeSignal();
    }
    for (const record of live) {
      let done;
      if (record.host) done = !(await stopHostGroup(record.group, record.procStart, { procStartEpoch: record.procStartEpoch, leaderConfirmed: true, readProcessTable }));
      else {
        // A collector that died since the scan is stopped; its lock stays for the planned move (no reclaim).
        // collectorStop signals only the identity verified here: a lock replaced in reports/ since then refuses before
        // any signal. Without a lock the verified host record alone is signalled below.
        if (record.collector && checkGroup(record) === "live")
          try { collectorStop({ root, issue, attempt }, "SIGKILL", { reclaimStale: false, expect: { pid: record.pid, procStart: record.procStart } }); }
          catch (error) {
            if (error instanceof CollectorChanged) { if (collectorHolder(root, issue, attempt)) refuse(`collector: ${error.message}${named()}`); }
            else if (checkGroup(record) !== "stopped") refuse(`collector: ${error.message}${named()}`);
          }
        done = await stopGroup(record, checkGroup, record.collector ? ["SIGKILL"] : undefined);
      }
      if (first) { first = false; crashPoint("after-first-stop"); }
      // A later record may depend on this one being gone (gates after the collector, reviewers after their gate).
      if (!done) {
        const details = record.host ? "" : memberDetails(record, detailTable());
        refuse(`not stopped within the wait: ${record.name}${details}${named()}`);
      }
      stopped.set(record.name, "stopped");
    }
  }
  refuse(`attempt processes keep appearing after four passes${named()}`);
}
const rank = record => record.collector ? 0 : record.name.startsWith("gate") ? 1 : record.name.startsWith("reviewer") ? 2 : record.host ? 3 : 4;
// Delegates to hostGroupState so retire and stopHostGroup share the same PGID reuse and epoch checks.
function hostState(record, rows) {
  return hostGroupState(rows, record.group, { procStart: record.procStart, procStartEpoch: record.procStartEpoch });
}

// ---- worktree ownership (MONO-862) -----------------------------------------------------------------------
const GIT_SAFE = ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const gitEnv = () => ({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" });
function gitRevParse(cwd, ...args) {
  const result = spawnSync("git", [...GIT_SAFE, "-C", cwd, "rev-parse", "--path-format=absolute", ...args], {
    encoding: "utf8", env: gitEnv(), stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  });
  return result.status === 0 ? result.stdout.trimEnd().split("\n") : null;
}
function readGitFileLine(file) {
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1) return null;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size <= 0 || stat.size > 65536) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes) !== stat.size) return null;
    const value = bytes.subarray(0, stat.size).toString("utf8").replace(/\r?\n$/u, "");
    return value && !/[\0\r\n]/u.test(value) ? value : null;
  } finally { fs.closeSync(fd); }
}
export function isRepoWorktree(repo, worktree) {
  try {
    repo = path.resolve(repo);
    worktree = path.resolve(worktree);
    if (!fs.statSync(repo).isDirectory() || !fs.lstatSync(worktree).isDirectory()) return false;
    const realRepo = fs.realpathSync(repo), realWorktree = fs.realpathSync(worktree);
    const repoInfo = gitRevParse(realRepo, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    const wtInfo = gitRevParse(realWorktree, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    if (!repoInfo || repoInfo.length !== 3 || !wtInfo || wtInfo.length !== 3) return false;
    const [repoTop, repoGitDir, repoCommon] = repoInfo.map(p => fs.realpathSync(p));
    const [wtTop, wtGitDir, wtCommon] = wtInfo.map(p => fs.realpathSync(p));
    if (repoTop !== realRepo || wtTop !== realWorktree || wtCommon !== repoCommon) return false;
    if (realWorktree === realRepo) return wtGitDir === repoGitDir;
    const dotGit = path.join(realWorktree, ".git");
    const link = readGitFileLine(dotGit);
    if (!link?.startsWith("gitdir: ") || link.length <= 8) return false;
    const adminDir = path.resolve(realWorktree, link.slice(8));
    if (!fs.lstatSync(adminDir).isDirectory()) return false;
    const realAdmin = fs.realpathSync(adminDir);
    const worktreesDir = path.join(repoCommon, "worktrees");
    if (realAdmin !== wtGitDir || !fs.lstatSync(worktreesDir).isDirectory() || path.dirname(realAdmin) !== worktreesDir) return false;
    const commonLine = readGitFileLine(path.join(realAdmin, "commondir"));
    const reverseLine = readGitFileLine(path.join(realAdmin, "gitdir"));
    if (!commonLine || !reverseLine) return false;
    const linkedCommon = fs.realpathSync(path.resolve(realAdmin, commonLine));
    const reverseTarget = path.resolve(realAdmin, reverseLine);
    return linkedCommon === repoCommon &&
      path.basename(reverseTarget) === ".git" &&
      fs.realpathSync(path.dirname(reverseTarget)) === realWorktree &&
      fs.realpathSync(reverseTarget) === dotGit;
  } catch { return false; }
}
function expectedRepo(entry) {
  if (typeof entry?.config === "string" && path.isAbsolute(entry.config)) {
    const repo = configRepo(path.resolve(entry.config));
    if (repo) return repo;
  }
  if (typeof entry?.worktree === "string" && path.isAbsolute(entry.worktree)) {
    const wt = path.resolve(entry.worktree);
    if (path.basename(path.dirname(wt)) === ".worktrees") return path.dirname(path.dirname(wt));
  }
  return null;
}
export function checkStandaloneWorktree(entry) {
  const repo = expectedRepo(entry);
  if (!repo || !path.isAbsolute(entry?.worktree ?? "")) return;
  const worktree = path.resolve(entry.worktree);
  if (!present(worktree)) return;
  if (!isRepoWorktree(repo, worktree)) refuse(`${worktree} exists but is not a worktree of ${repo}`);
  const fallback = path.join(worktree, ".orchestrator");
  if (present(fallback) && !fs.lstatSync(fallback).isDirectory()) refuse(`${fallback} is not a directory`);
}

// ---- moves -----------------------------------------------------------------------------------------------
// Files and folders KEY-…: every attempt token (a word a<number>) equals N, or there is none and the report
// inside names this issue and attempt. Anything else stays and is named.
const present = file => { try { fs.lstatSync(file); return true; } catch { return false; } };
const fileDigest = file => {
  const stat = fs.lstatSync(file);
  return stat.isFile() ? crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null;
};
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
      // A file, a folder or a link moves as itself; a file's digest guards the replay.
      if (belongs(from, name, issue, attempt)) moves.push({ from, to: path.join(archive, place, name), digest: fileDigest(from) });
      else left.push(path.join(place, name));
    }
  }
  return { moves, left };
}
// A move never removes what sits at its source path after the move started: across volumes the source is first
// renamed to a staging name of this attempt on its own volume, copied from there, and only the staging copy is removed.
// Replay after a crash: a target in place means the move is done (a leftover staging copy is removed); anything found
// again at the source path is newer work, stays and is named. Returns whether the source path is now free.
const staging = (from, attempt) => path.join(path.dirname(from), `.${path.basename(from)}.retired-a${attempt}`);
function moveOne({ from, to, digest }, attempt) {
  const staged = staging(from, attempt);
  if (!present(to)) {
    if (!present(staged)) {
      if (!present(from)) throw new NotComplete(`planned file vanished: ${from}`);
      if (digest && fileDigest(from) !== digest) throw new NotComplete(`planned file changed since the plan: ${from}`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      try { fs.renameSync(from, to); syncDir(path.dirname(to)); return true; }
      catch (error) { if (error.code !== "EXDEV") throw error; }
      fs.renameSync(from, staged);
    }
    // Another volume (the worktree's mailbox): copy beside the target, then rename into place.
    fs.mkdirSync(path.dirname(to), { recursive: true });
    const temp = `${to}.${process.pid}.tmp`;
    fs.rmSync(temp, { recursive: true, force: true });
    fs.cpSync(staged, temp, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    fs.renameSync(temp, to);
    syncDir(path.dirname(to));
  }
  fs.rmSync(staged, { recursive: true, force: true });
  return !present(from);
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
// The lock files have the shape of withLock's, plus retire: true, published complete in one step (a hard link of a
// written file), so a killed retire run never leaves a lock it cannot recognise. Only locks of a dead retire run are
// reclaimed (with a reclaim marker left by a dead reclaimer); any other holder refuses.
function reclaimRetireLock(file) {
  const marker = `${file}.reclaim`;
  if (present(marker)) {
    let owner = null; try { owner = readJson(marker); } catch {}
    // A reclaimer writes its marker within milliseconds: an unreadable one that old was left by a killed reclaimer.
    const abandoned = owner ? Number.isSafeInteger(owner.pid) && !sameStart(processStart(owner.pid), owner.procStart)
      : Date.now() - fs.lstatSync(marker).mtimeMs > 10_000;
    if (abandoned) fs.rmSync(marker, { force: true });
  }
  if (!fs.existsSync(file)) return;
  let holder = null; try { holder = readJson(file); } catch {}
  if (holder?.retire === true && lockTreeDead(holder)) reclaimLock(file);
}
async function holdLock(file, action) {
  reclaimRetireLock(file);
  if (fs.existsSync(`${file}.reclaim`)) throw new Error(`operation locked: ${file}.reclaim`);
  const processGroup = processGroupOf(process.pid);
  const holder = { pid: process.pid, procStart: processStart(process.pid), procStartEpoch: processStartEpoch(process.pid), processGroup,
    lockId: crypto.randomUUID(), createdAt: new Date().toISOString(), retire: true };
  // Only a lock a later run can prove dead is published: a start identity and a process group of its own.
  if (!holder.procStart || processGroup !== process.pid) throw new Error("retire process identity or own process group unavailable");
  const temp = `${file}.${holder.lockId}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(holder), { mode: 0o600 });
  try { fs.linkSync(temp, file); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`operation locked: ${file}; retry after the holder completes`);
  } finally { fs.rmSync(temp, { force: true }); }
  syncDir(path.dirname(file));
  try { return await action(); }
  finally { try { if (readJson(file).lockId === holder.lockId) { fs.unlinkSync(file); syncDir(path.dirname(file)); } } catch {} }
}
async function underLocks(root, action, index = 0) {
  const names = ["deploy.lock", "dispatch.lock", "launch.lock"];
  if (index === names.length) return action();
  return holdLock(path.join(root, names[index]), () => underLocks(root, action, index + 1));
}
async function finish(options, plan, runtimeOptions = {}) {
  const { root, issue, attempt } = options, files = retireFiles(root, issue, attempt);
  if (!fs.existsSync(path.join(files.archive, "entry.json"))) atomicJson(path.join(files.archive, "entry.json"), plan.entry);
  const kept = [];
  plan.moves.forEach((move, index) => {
    if (!moveOne(move, attempt)) kept.push(path.relative(path.dirname(path.dirname(move.from)), move.from));
    if (index === 0) crashPoint("after-first-move");
  });
  const receipt = {
    issue, attempt, mode: plan.mode, retiredAt: new Date().toISOString(), stopped: plan.stopped,
    moved: plan.moves.map(move => path.relative(files.archive, move.to)), left: [...plan.left, ...kept.map(name => `${name} (newer than the move)`)],
    deployHead: plan.verdict.head, deployRun: plan.verdict.run, rolledBack: plan.verdict.rolledBack, repair: plan.repair,
    ...(plan.reason ? { reason: plan.reason } : {}),
    links: { ...(plan.closeout ? { closeout: plan.closeout } : {}) }
  };
  atomicJson(files.receipt, receipt);
  crashPoint("after-receipt");
  return finalize(options, receipt, runtimeOptions);
}
// After the receipt: the ledger line, the plan completed, then the registry entry of this attempt removed last.
// Resume and deploy refuse a retired attempt, so the entry left by a crash here is never used again.
export function finalize(options, receipt, runtimeOptions = {}) {
  const { root, issue, attempt } = options, files = retireFiles(root, issue, attempt);
  journal(root, { issue, attempt, mode: receipt.mode, deployHead: receipt.deployHead, repair: receipt.repair });
  const plan = fs.existsSync(files.plan) ? readJson(files.plan) : null;
  if (plan && !plan.completedAt) atomicJson(files.plan, { ...plan, completedAt: new Date().toISOString() });
  updateRegistryFiles(root, () => {
    const registryFile = path.join(root, "workers.json"), registry = readRegistrySafe(root);
    if (registry[issue]?.attempt === attempt) { delete registry[issue]; atomicJson(registryFile, registry); }
  }, runtimeOptions.registryLockOptions);
  return summary(receipt);
}
// Resolves the deepest existing prefix of an absolute path via realpathSync; returns null on invalid paths, `..`, or broken links.
function realPath(target) {
  if (typeof target !== "string" || !path.isAbsolute(target) || target.includes("\0") || target.split(path.sep).includes("..")) return null;
  const resolved = path.resolve(target);
  for (let p = resolved; ; p = path.dirname(p)) {
    if (present(p)) {
      let real; try { real = fs.realpathSync(p); } catch { return null; }
      const tail = path.relative(p, resolved);
      return tail ? path.join(real, tail) : real;
    }
    if (p === path.dirname(p)) return resolved;
  }
}
// Check both the live entry and the crash-recovery plan under the same
// locks, before signalling a process, moving reports or dropping an entry.
// 0.73.0 pins already had the product, root and repository.
function checkRetirement(owner, options, files, entry, plan) {
  const { root, issue, attempt } = options;
  const worktree = path.join(owner.productRoot, ".worktrees", issue);
  const dir = path.join(root, "dispatch", issue + "-a" + attempt);
  const file = path.join(dir, "pins.json");
  const allowed = ok => {
    if (!ok) refuse('Workbench, ' + owner.product + ' / retire: другая попытка. Сверьте продукт, рабочую копию и сохранённый план');
  };
  const realRoot = realPath(root);
  const realProductRoot = realPath(owner.productRoot);
  const realWorktree = realPath(worktree);
  const realConfig = realPath(settingsFile(owner.config));
  allowed(Boolean(realRoot && realProductRoot && realWorktree && realConfig));
  const expectedUnder = (base, realBase, target) => {
    const rel = path.relative(base, target);
    if (!rel) return realBase;
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return path.join(realBase, rel);
  };
  const physical = (folder, base = root, realBase = realRoot) => {
    const expected = expectedUnder(base, realBase, folder);
    allowed(Boolean(expected && realPath(folder) === expected));
  };
  function check(row) {
    allowed(row?.stage === "mono-deliver" && row.issue === issue && row.attempt === attempt &&
      sameProduct(row.product_name, owner.product) &&
      realPath(settingsFile(row.config)) === realConfig &&
      realPath(row.worktree) === realWorktree &&
      realPath(currentName(row.dispatchFile)) === expectedUnder(root, realRoot, path.join(dir, "dispatch.md")) &&
      realPath(currentName(row.pins?.file)) === expectedUnder(root, realRoot, file));
    physical(file);
    const data = fs.readFileSync(file);
    allowed(crypto.createHash("sha256").update(data).digest("hex") === row.pins.digest);
    const pins = JSON.parse(data);
    allowed(sameProduct(pins.product, owner.product) &&
      realPath(currentName(pins.root)) === realRoot &&
      realPath(pins.worktree) === realWorktree &&
      pins.shipRepo?.toLowerCase() === owner.workbench.repository &&
      (!pins.workbench || sameBinding(pins.workbench.binding, owner.workbench)));
  }
  const sources = { reports: path.join(root, "reports"), fallback: path.join(worktree, ".orchestrator") };
  const realSources = {
    reports: expectedUnder(root, realRoot, sources.reports),
    fallback: expectedUnder(worktree, realWorktree, sources.fallback),
  };
  physical(sources.reports);
  physical(sources.fallback, worktree, realWorktree);
  physical(files.archive);
  if (present(worktree)) {
    allowed(isRepoWorktree(realProductRoot, worktree));
    if (present(sources.fallback)) allowed(fs.lstatSync(sources.fallback).isDirectory());
  }
  if (entry?.attempt === attempt) check(entry);
  if (!plan) return;
  allowed(plan.issue === issue && plan.attempt === attempt);
  check(plan.entry);
  if (entry?.attempt === attempt) allowed(canonical(entry) === canonical(plan.entry));
  for (const move of plan.moves) {
    const name = typeof move?.from === "string" ? path.basename(move.from) : "";
    allowed(name.startsWith(issue + "-") && typeof move.to === "string" &&
      path.join(path.dirname(move.from), name) === move.from && path.join(path.dirname(move.to), name) === move.to &&
      Object.entries(realSources).some(([place, realSource]) =>
        realPath(path.dirname(move.from)) === realSource &&
        realPath(path.dirname(move.to)) === expectedUnder(root, realRoot, path.join(files.archive, place))));
  }
}

const readJsonIfExists = file => {
  try { return fs.existsSync(file) ? readJson(file) : null; }
  catch { return null; }
};
const absPath = value => (typeof value === "string" && path.isAbsolute(value) ? value : null);
function reviewSessionTarget(root, issue, attempt, files, entry, planEntry) {
  const archivedEntry = readJsonIfExists(path.join(files.archive, "entry.json"));
  const defaultPins = path.join(root, "dispatch", `${issue}-a${attempt}`, "pins.json");
  const pinsFile = absPath(entry?.pins?.file) ?? absPath(planEntry?.pins?.file) ?? absPath(archivedEntry?.pins?.file) ?? defaultPins;
  const evidenceRoot = absPath(entry?.evidenceRoot) ?? absPath(planEntry?.evidenceRoot) ?? absPath(archivedEntry?.evidenceRoot) ??
    absPath(readJsonIfExists(pinsFile)?.evidenceRoot);
  return { evidenceRoot, pinsFile };
}

export async function retire(options, runtimeOptions = {}) {
  const { hostKind, processBudget } = await import('../workbench-host.mjs');
  let owner;
  const budget = runtimeOptions.budget ?? processBudget();
  if (hostKind('retire', budget) === 'workbench') {
    const { checkWorkbenchState } = await import('../workbench.mjs');
    owner = checkWorkbenchState(options, 'retire', undefined, budget);
  }
  const { root, issue, attempt } = options, files = retireFiles(root, issue, attempt);
  let retiredConfigPath = null;
  let retiredReason = options.reason ?? null;
  let retiredEntry = null;
  let retiredPlanEntry = null;
  let didRetire = false;
  let shouldCancelLinear = false;
  const result = await underLocks(root, async () => {
    const entry = readRegistrySafe(root)[issue];
    const plan = fs.existsSync(files.plan) ? readJson(files.plan) : null;
    if (entry?.attempt === attempt) retiredEntry = entry;
    if (plan?.issue === issue && plan?.attempt === attempt) retiredPlanEntry = plan.entry ?? null;
    retiredConfigPath = entry?.config ?? plan?.entry?.config ?? null;
    if (!retiredReason && plan?.reason) retiredReason = plan.reason;
    const attemptsFile = path.join(root, "attempts.json");
    let latestRecordedAttempt = 0;
    try {
      if (fs.existsSync(attemptsFile)) {
        const val = Number(readJson(attemptsFile)?.[issue] ?? 0);
        if (Number.isFinite(val)) latestRecordedAttempt = val;
      }
    } catch {}
    const effectiveLatestAttempt = Math.max(latestRecordedAttempt, Number.isFinite(entry?.attempt) ? entry.attempt : 0);
    const hasMergedDeploy = deployRuns(root, issue).some(run => Boolean(run?.merge));
    const isCurrentUnfinishedAttempt = attempt >= effectiveLatestAttempt && !hasMergedDeploy;
    if (owner) checkRetirement(owner, options, files, entry, plan);
    // A written receipt means every move is done: only the ledger, the plan and this attempt's entry are finished.
    if (fs.existsSync(files.receipt)) {
      const receipt = readJson(files.receipt);
      if (!retiredReason && receipt?.reason) retiredReason = receipt.reason;
      const alreadyDone = entry?.attempt !== attempt && Boolean(plan?.completedAt);
      didRetire = !alreadyDone;
      // For the current attempt, re-running --mode cancel always triggers idempotent background issueCanceled,
      // even when the local plan/receipt is already completed (so a prior transient Linear failure can be retried).
      shouldCancelLinear = options.mode === "cancel" && receipt?.mode === "cancel" && isCurrentUnfinishedAttempt;
      return finalize(options, receipt, runtimeOptions);
    }
    if (plan && !plan.completedAt) {
      if (plan.issue !== issue || plan.attempt !== attempt) refuse("retire plan names another attempt");
      if (!owner) checkStandaloneWorktree(plan.entry);
      didRetire = true;
      shouldCancelLinear = options.mode === "cancel" && plan.mode === "cancel" && isCurrentUnfinishedAttempt;
      return finish(options, plan, runtimeOptions); // The mode was checked before the plan; it is not checked again.
    }
    if (entry?.attempt !== attempt) return `retire: ${issue} a${attempt} is not in the registry; nothing changed`;
    if (entry.stage !== "mono-deliver") refuse(`registry entry of ${issue} is not a delivery attempt`);
    if (!owner) checkStandaloneWorktree(entry);
    const verdict = checkMode(options, entry);
    try { assertNoLivePendingSpawn(entry); }
    catch (error) { refuse(error.message); }
    let currentEntry = entry;
    const stopped = await stopAttempt(root, issue, attempt, entry, {
      beforeSignal: () => {
        const stamped = stampStopRequested(root, issue, {
          reason: `retire:${options.mode}`,
          by: "retire",
          expectedAttempt: attempt,
          reuseExisting: true,
        });
        currentEntry = stamped.entry;
      },
    });
    // Re-check after stopping attempt processes in case the worktree changed during the stop wait.
    if (owner) checkRetirement(owner, options, files, currentEntry, plan);
    else checkStandaloneWorktree(currentEntry);
    const { moves, left } = composeMoves(root, issue, attempt, currentEntry);
    const next = { issue, attempt, mode: options.mode, verdict, closeout: options.closeout, repair: options.repair, ...(retiredReason ? { reason: retiredReason } : {}), entry: currentEntry, stopped, moves, left, createdAt: new Date().toISOString() };
    atomicJson(files.plan, next);
    didRetire = true;
    shouldCancelLinear = options.mode === "cancel" && isCurrentUnfinishedAttempt;
    return finish(options, next, runtimeOptions);
  });
  let summaryText = result;
  if (didRetire) {
    try {
      const cleanup = removeReviewSessions(reviewSessionTarget(root, issue, attempt, files, retiredEntry, retiredPlanEntry));
      if (cleanup.removed > 0) summaryText += `; review folders removed: ${cleanup.removed}`;
      if (cleanup.failed.length > 0) summaryText += `; review folder cleanup failed: ${cleanup.failed.join(", ")}`;
    } catch (error) {
      summaryText += `; review folder cleanup failed: ${String(error?.message ?? error).replace(/\s+/g, " ").trim()}`;
    }
  }
  if (didRetire && runtimeOptions.cleanupWorktree !== false) {
    try { spawnWorktreeCleanup({ root, issue, attempt, ...(runtimeOptions.cleanupOptions ?? {}) }); } catch {}
  }
  if (shouldCancelLinear) {
    try {
      if (runtimeOptions.issueCanceled) {
        await runtimeOptions.issueCanceled({
          issueKey: issue,
          reason: retiredReason || "Попытка снята, задача отменена",
          root,
          configPath: retiredConfigPath,
        });
      } else {
        enqueueIssueCanceled({
          issueKey: issue,
          attempt,
          reason: retiredReason || "Попытка снята, задача отменена",
          root,
        });
      }
    } catch (error) {
      console.error(`linear-sync: warning: issueCanceled(${issue}) failed: ${error?.message ?? error}`);
    }
  }
  return summaryText;
}

const self = fileURLToPath(import.meta.url);
const USAGE = "Usage: retire.mjs --root DIR --issue KEY --attempt N --mode retry|closeout|cancel [--closeout <Linear link>] [--repair KEY] [--reason TEXT]\n" +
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

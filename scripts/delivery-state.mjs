#!/usr/bin/env node
import fs from "node:fs";
import { normalizeShipBinding, shipBinding } from "./ship-certificate.mjs";
import { requireObservedGreenShip, resolveObservedGreenShipRoot } from "./late-pr-remarks.mjs";
import { qaDeliveryState } from './qa-gate.mjs';
import { readGateConfig } from './settings.mjs';
export { qaDeliveryState } from './qa-gate.mjs';
import path from "node:path";
import { atomicJson, canonical, digest, readJson, identity, IDENTITY_FIELDS, isMain, flags, deliveryConfig } from "./runtime.mjs";
import { waitForRound } from "./review-rounds.mjs";
import { awakeWindow, createAwakeDeadlineChecker, powerEvents } from "./qa-sleep.mjs";
import { elapsed } from "./timing.mjs";

import { workerTransport } from "./worker-transport.mjs";

import { captureCriteria, requireApprovedCriteria, preCaptureStop } from "./delivery-criteria.mjs";
import { environmentProblemLines, implementationComment, implementationExit } from './implementation-comment.mjs';
export { captureCriteria } from "./delivery-criteria.mjs";

export const PHASES = ["code", "preflight", "ship"];
const CARRY_FIELDS = ["issue", "stage", "attempt", "packVersion", "sourceCommit", "surfaceRevision", "kind",
  "branch", "summary", "criteria", "not_built", "not_verified", "changed_files", "tests", "verification_items",
  "environment_problems", "notes"];
export function attemptReportFiles(dirs, issue, phase = null, attempt = null) {
  const list = [...new Set(dirs.filter(Boolean))];
  const unified = list.map(dir => path.join(dir, `${issue}-mono-deliver.json`)).filter(fs.existsSync);
  const legacy = phase ? list.map(dir => path.join(dir, `${issue}-phase-${phase}.json`)).filter(fs.existsSync) : [];
  const own = file => { try { const r = readJson(file); return r.kind === "phase" && (attempt === null || r.attempt === attempt); } catch { return false; } };
  return (unified.length && (!legacy.length || (attempt !== null && unified.some(own) && !legacy.some(own)))) ? unified : (legacy.length ? legacy : unified);
}
export function findShipReportFile(root, entry) {
  return attemptReportFiles([path.join(root, "reports"), entry?.worktree && path.join(entry.worktree, ".orchestrator")], entry.issue, "ship", entry.attempt)
    .find(file => file.endsWith("-phase-ship.json") || (() => { try { return readJson(file).phase === "ship"; } catch { return false; } })()) ?? null;
}
function mergeAttemptReport(previous, report) {
  if (!previous || (report.issue && report.issue !== previous.issue) || (report.attempt && report.attempt !== previous.attempt)) return report;
  const merged = Object.fromEntries(CARRY_FIELDS.filter(key => previous[key] !== undefined).map(key => [key, previous[key]]));
  Object.assign(merged, report);
  if (!merged.head) merged.head = merged.phase === "ship" ? report.prReport?.head : previous.head;
  merged.capsule = { ...previous.capsule, phase: merged.phase, head: merged.head, ...report.capsule };
  return merged;
}
export const PARKED_REASONS = ["blocked", "needs-decision", "needs-human", "drift-candidate", "timed-out", "scope-drift-needs-handoff", "write-unconfirmed", "evidence-limit"];
export function correlatedDeliveryReport(report, stat, entry, logStat, stallSec = deliveryConfig({}).stallSec) {
  const terminal = (report.status === "green" && (report.kind !== "phase" || report.phase === "ship")) ||
    (report.status === "parked" && PARKED_REASONS.includes(report.reason) && typeof report.text === "string" && report.text.trim().length > 0);
  return workerTransport(entry?.transport)?.correlatesReports === true && entry.stage === "mono-deliver" && identity(entry) && identity(report) &&
    report.issue === entry.issue && report.stage === entry.stage && report.attempt === entry.attempt &&
    IDENTITY_FIELDS.every(field => report[field] === entry[field]) && terminal &&
    stat.isFile() && logStat.isFile() && stat.mtimeMs >= logStat.birthtimeMs &&
    stat.mtimeMs >= logStat.mtimeMs - stallSec * 1000 && stat.mtimeMs <= Date.now() + 5000;
}
export function validatePhase(report) {
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(report?.issue) || report.stage !== "mono-deliver" || !identity(report) ||
      !Number.isInteger(report.attempt) || report.attempt < 1 || !Number.isInteger(report.sequence) || report.sequence < 1 ||
      !PHASES.includes(report.phase) || report.kind !== "phase" || !/^[a-f0-9]{40}$/.test(report.head)) throw new Error("invalid phase identity");
  const capsule = report.capsule;
  if (capsule?.phase !== report.phase || capsule.head !== report.head || !Array.isArray(capsule.decisions) ||
      !Array.isArray(capsule.writable_roots) || !capsule.writable_roots.length || capsule.writable_roots.some(root => !path.isAbsolute(root))) throw new Error("invalid state capsule");
  // No write queue: the worker writes Linear itself and requests a review round with a round file.
  for (const queued of [report.linear_mutations_pending, capsule.open_queue])
    if (queued !== undefined && !(Array.isArray(queued) && !queued.length))
      throw new Error("queued writes no longer exist: write Linear through Linear MCP and request a review round with KEY-round-aN.json");
  refuseDecisionEntries(report);
  if (report.phase === "code" && report.phase_result !== undefined && report.phase_result !== "in-progress")
    validateImplementationReport(report);
  return report;
}
function validateImplementationReport(report) {
  const text = value => typeof value === "string" && value.trim().length > 0;
  const error = detail => { throw new Error(`invalid implementation report: ${detail}`); };
  if (!["implemented-needs-preflight", "blocked", "scope-drift-needs-handoff", "needs-human"].includes(report.phase_result))
    error("unknown phase_result");
  if (!text(report.summary) || !Array.isArray(report.not_built) || !Array.isArray(report.not_verified) ||
      !Array.isArray(report.criteria) || (!report.criteria.length && !preCaptureStop(report))) error("summary, criteria, not_built and not_verified required");
  if (report.pre_capture_stop && !preCaptureStop(report)) error("invalid pre-capture refusal");
  if (report.not_built.some(entry => !text(entry?.what) || !text(entry?.reason)) ||
      report.not_verified.some(entry => !text(entry?.what) || !text(entry?.why) || !text(entry?.risk)))
    error("incomplete exclusions or verification gaps");
  const criteria = new Set();
  for (const item of report.criteria) {
    if (!text(item?.criterion) || criteria.has(item.criterion) || typeof item.done !== "boolean" ||
        !["confirmed", "unverified", "broken"].includes(item.outcome) || !text(item.proof) || !text(item.result) ||
        !/^[a-f0-9]{40}$/.test(item.head ?? "") || !/^[a-f0-9]{64}$/.test(item.worktree_fingerprint ?? ""))
      error("invalid or duplicate criterion/evidence");
    criteria.add(item.criterion);
    if (item.outcome === "confirmed" && (!item.done || item.head !== report.head)) error("unfinished or stale confirmed criterion");
    if (item.outcome === "unverified" && !report.not_verified.some(entry => entry.what === item.criterion))
      error("unverified criterion needs what/why/risk");
    if (report.phase_result === "implemented-needs-preflight" && (!item.done || item.outcome === "broken"))
      error("broken or unfinished work must be blocked");
  }
  environmentProblemLines(report.environment_problems, console.warn);
}
// The review decision journal and its pilot are gone; nothing reads these fields.
function refuseDecisionEntries(report) {
  for (const field of ["review_dispositions", "behaviour_matrices", "checkpoint", "progress_claim"])
    if (report[field] !== undefined && !(Array.isArray(report[field]) && !report[field].length))
      throw new Error(`${field}: decision entries no longer exist; remove the field from the report`);
}
// Earlier phases must exist for this attempt; preflight is optional (code -> ship directly is allowed).
export function requirePredecessors(report, root, reportsDir, action) {
  const sameAttempt = candidate => candidate.issue === report.issue && candidate.attempt === report.attempt &&
    IDENTITY_FIELDS.every(field => candidate[field] === report[field]);
  const dirs = [...new Set([path.join(root, "reports"), reportsDir,
    ...report.capsule.writable_roots.map(grant => path.join(grant, ".orchestrator"))])];
  for (const phase of PHASES.slice(0, PHASES.indexOf(report.phase))) {
    const files = (phase === "code" ? attemptReportFiles(dirs, report.issue, phase, report.attempt)
      : dirs.map(dir => path.join(dir, `${report.issue}-phase-${phase}.json`)).filter(fs.existsSync))
      .filter(file => { try { return readJson(file).attempt === report.attempt; } catch { return true; } });
    const candidates = files.map(file => validatePhase(readJson(file)));
    if (!candidates.length) {
      if (phase === "preflight") continue;
      throw new Error(`phase ${phase} report is missing; publish it before ${action} ${report.phase}`);
    }
    const latest = candidates[0];
    const unified = !files[0].endsWith(`-phase-${phase}.json`);
    const phaseOk = unified
      ? (latest.phase === "code" || latest.phase === "preflight" || (latest.phase === "ship" && latest.sequence >= 2))
      : latest.phase === phase;
    if (!sameAttempt(latest) || !phaseOk || candidates.some(other => canonical(other) !== canonical(latest)))
      throw new Error(`phase ${phase} report is foreign or conflicts between mailboxes; reconcile before ${action} ${report.phase}`);
  }
}
function phaseHistory(report, directory) {
  return path.join(directory, `${report.issue}-phase-${report.phase}-a${report.attempt}-s${report.sequence}.json`);
}
export function publishPhase(report, output, root) {
  const unified = output.endsWith("-mono-deliver.json");
  let previous = unified && fs.existsSync(output) ? validatePhase(readJson(output)) : null;
  if (previous) report = mergeAttemptReport(previous, report);
  validatePhase(report);
  if (report.phase === 'code' && report.pre_capture_stop?.kind === 'capture-refused') {
    const history = phaseHistory(report, path.dirname(output));
    const saved = fs.existsSync(history) ? readJson(history) : null;
    // Only exact replay may reuse source evidence; a new publication observes the actual source.
    if (!saved || canonical(saved) !== canonical(report)) {
      report = structuredClone(report);
      delete report.pre_capture_stop.source_text;
      const refusal = preCaptureStop(report);
      if (refusal) report.pre_capture_stop.source_text = refusal.source_text;
      validatePhase(report);
    }
  }
  const explicitRoot = root !== undefined;
  const defaultRoot = path.dirname(path.dirname(output));
  const criteriaRoot = explicitRoot ? root : defaultRoot;
  if (implementationExit(report)) requireApprovedCriteria(report, criteriaRoot);
  if (!unified && fs.existsSync(output)) previous = validatePhase(readJson(output));
  if (report.phase === "ship" && report.kind === "phase" && report.status === "green") shipBinding(report);
  const content = value => { const { publishedAt, ...rest } = value; return rest; };
  const identical = previous && canonical(content(previous)) === canonical(content(report));
  let published = { ...report, publishedAt: new Date().toISOString() };
  const repeatOverGreenShip = Boolean(previous && !identical && previous.phase === "ship" && previous.status === "green");
  let trusted = null, trustedError = null;
  if (!explicitRoot && (report.phase === "ship" || previous?.phase === "ship")) {
    try { trusted = resolveObservedGreenShipRoot(previous ?? report, report, output); }
    catch (error) { trustedError = error; }
  }
  // On repeat publication over a green Ship without --root, surface the trusted-root refusal
  // before requirePredecessors falls back to a worktree directory that lacks <root>/reports.
  if (repeatOverGreenShip && !explicitRoot && trustedError &&
      report.issue === previous.issue && report.attempt === previous.attempt && report.sequence > previous.sequence)
    throw trustedError;
  const predecessorRoot = explicitRoot ? root : (trusted?.root ?? defaultRoot);
  requirePredecessors(report, predecessorRoot, path.dirname(output), "publishing");
  if (fs.existsSync(output)) {
    if (identical) return previous;
    if (report.issue !== previous.issue || report.attempt !== previous.attempt || report.sequence <= previous.sequence)
      throw new Error("phase report sequence must advance in the same attempt; archive reconciled old attempts first");
    // Keep the visible publication until the host has preserved its timestamp for late remarks.
    if (previous.phase === "ship" && previous.status === "green") {
      if (explicitRoot) requireObservedGreenShip(root, previous, report.capsule.writable_roots);
      else {
        if (trustedError) throw trustedError;
        requireObservedGreenShip(trusted.root, previous, trusted.writableRoots);
      }
    }
  }
  if (implementationExit(published) || (published.phase === "ship" && published.status === "green")) {
    const history = phaseHistory(published, path.dirname(output));
    if (fs.existsSync(history)) {
      const saved = readJson(history);
      if (canonical(content(saved)) !== canonical(content(published))) throw new Error(`immutable ${published.phase} report fingerprint mismatch`);
      published = saved;
    } else atomicJson(history, published);
  }
  atomicJson(output, published);
  return published;
}
export async function waitForGateAck({ root, issue, attempt, ack, moves, config }, { now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), warn = console.error, journal = powerEvents } = {}) {
  if (!path.isAbsolute(root ?? "") || !path.isAbsolute(ack ?? "") ||
      !/^[A-Z][A-Z0-9]*-\d+$/.test(issue) || !Number.isInteger(attempt) || attempt < 1 || !Array.isArray(moves))
    throw new Error("invalid gate-ack wait request");
  let fd;
  const candidates = [ack, ack.replace(/\.json$/, ".applied.json"), ack.replace(/\.json$/, ".rejected.json")];
  for (const candidate of candidates) {
    try { fd = fs.openSync(candidate, "r"); break; }
    catch (error) { if (error.code !== "ENOENT" || candidate === candidates.at(-1)) throw error; }
  }
  let own, ackMtime;
  try { own = JSON.parse(fs.readFileSync(fd, "utf8")); ackMtime = fs.fstatSync(fd).mtimeMs; }
  finally { fs.closeSync(fd); }
  const ackDigest = digest(own);
  if (own.issue !== issue || own.phase !== "gate" || own.status !== "gates-passed") throw new Error("invalid own gate-ack");
  const { ackWaitSec, pollSec } = deliveryConfig(config);
  const interval = ackWaitSec * 1000;
  let warnedAt = ackMtime;
  const deadline = createAwakeDeadlineChecker({ limitMs: interval, power: journal });
  const file = path.join(root, "consumed", `${issue}-gate-ack-a${attempt}.json`);
  while (true) {
    if (fs.existsSync(file)) {
      const record = readJson(file);
      if (record.issue !== issue || record.attempt !== attempt || record.ackDigest !== ackDigest)
        throw new Error("gate-ack consumption identity/digest mismatch");
      if (["blocked", "rejected"].includes(record.outcome)) throw new Error(`gate-ack ${record.outcome}`);
      if (record.outcome !== "applied") throw new Error("invalid gate-ack consumption outcome");
      if (!Array.isArray(record.readback) || record.readback.length !== moves.length ||
          record.readback.some((entry, index) => entry?.moveDigest !== digest(moves[index]) || !entry.evidence))
        throw new Error("lifecycle read-back incomplete");
      return record;
    }
    const time = now();
    const checked = deadline.check(warnedAt, time);
    const remaining = checked.remainingMs;
    if (checked.reached) {
      warn(`warning: ackWaitSec (${ackWaitSec}s) exceeded; waiting for lifecycle read-back; ${awakeWindow(ackMtime, time, checked.events).text}`);
      warnedAt = time;
    }
    await sleep(Math.min(pollSec * 1000, remaining > 0 ? remaining : interval));
  }
}
if (isMain(import.meta.url)) {
  try {
    const [command, ...rest] = process.argv.slice(2); const args = flags(rest);
    if (command === "--help" || args.help) console.log("Usage: delivery-state.mjs capture-criteria --issue <KEY> --attempt <N> --issue-file <approved Issue read> --root <delivery root> | publish --report <file> --output <file> [--root <orchestrator root>] | comment --report <published code report> | qa-status --root <root> --config <file> --report <file> | wait-ack --root <root> --issue <KEY> --attempt <N> --ack <path> --moves <json-file> [--config <file>] | wait-round --request <KEY-round-aN.json>\nOne report per attempt: publish into reports/<KEY>-mono-deliver.json (phase: code -> preflight -> ship, advancing sequence); later phases inherit prior attempt fields automatically. A review round: write {issue,attempt,request:<gate publishRequest>} to reports/KEY-round-aN.json, then wait-round prints the collector's result bound to that request.");
    else if (command === 'qa-status') {
      const report = readJson(args.report);
      if (['stage', 'phase', 'attempt', 'sequence', 'capsule'].some(key => Object.hasOwn(report, key))) validatePhase(report);
      const ship = normalizeShipBinding(report, { issue: report.issue, head: report.head });
      // MONO-532: the same settings as Deploy (choices overlay).
      const qa = qaDeliveryState({ root: args.root, config: readGateConfig(args.config), issue: report.issue,
        head: report.head, ship });
      console.log(JSON.stringify(qa));
      process.exitCode = qa.state === 'waiting' ? 2 : qa.state === 'failed' ? 1 : 0;
    } else if (command === "capture-criteria") {
      const captured = captureCriteria({ root: args.root, issue: args.issue, attempt: Number(args.attempt), issueFile: args["issue-file"] });
      console.log(JSON.stringify(captured));
      console.log("delivery-state capture-criteria: pass");
    } else if (command === "wait-ack") {
      const record = await waitForGateAck({ root: args.root, issue: args.issue, attempt: Number(args.attempt),
        ack: args.ack, moves: readJson(args.moves), config: args.config });
      console.log(JSON.stringify(record));
      console.log("delivery-state wait-ack: pass");
    } else if (command === "wait-round") {
      const start = fs.statSync(args.request).mtimeMs;
      console.error(`delivery-state wait-round: waiting; ${elapsed(start, Date.now())}`);
      const result = await waitForRound(args.request);
      console.log(JSON.stringify(result));
      if (result.status !== "done") throw new Error(`review round ${result.status}: ${result.reason ?? "see the collector log"}`);
      console.log(`delivery-state wait-round: pass; ${elapsed(start, Date.now())}`);
    } else {
      const report = readJson(args.report);
      if (command === "publish") publishPhase(report, args.output, args.root);
      else if (command === "comment") {
        validatePhase(report);
        if (!implementationExit(report)) throw new Error("comment requires a code exit report");
        process.stdout.write(implementationComment(report).payload.body + "\n");
      } else throw new Error(`unknown command ${command}`);
      if (command !== "comment") console.log(`delivery-state ${command}: pass`);
    }
  } catch (error) { console.error(`delivery-state: ${error.message}`); process.exitCode = 1; }
}

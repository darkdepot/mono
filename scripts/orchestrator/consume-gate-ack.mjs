#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { flags, readJson, atomicJson, withLock, digest, syncDir, durableDirectory, isMain, processStart, deliveryConfig } from "../runtime.mjs";
import { workerTransport } from "../worker-transport.mjs";
import { correlatedDeliveryReport } from "../delivery-state.mjs";
import { attemptLockFile, readRegistrySafe, updateRegistryFiles } from "./launch.mjs";

function waitingWriter(entry, issue, attempt) {
  if (entry.handshake !== "wait" || entry.startup?.status === "refused" || !entry.thread_id || !entry.procStart || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  try { process.kill(entry.pid, 0); } catch (error) { if (error.code !== "EPERM") return false; }
  if (processStart(entry.pid) !== entry.procStart) return false;
  const transport = workerTransport(entry.transport) ?? workerTransport("codex-cli");
  return transport.waitingCommand(entry, issue, attempt);
}

export async function consumeAck({ root, issue, attempt, outcome, readback, stallSec = deliveryConfig({}).stallSec, registryLockOptions = undefined }) {
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(issue) || !Number.isInteger(attempt) || attempt < 1 || !["applied", "blocked", "rejected"].includes(outcome)) throw new Error("invalid consumption request");
  return withLock(attemptLockFile(root, issue), async () => {
    const registryFile = path.join(root, "workers.json"), registry = readJson(registryFile), entry = registry[issue];
    if (!entry || entry.stage !== "mono-deliver" || entry.attempt !== attempt || path.basename(entry.log) !== `${issue}-mono-deliver-a${attempt}.jsonl`) throw new Error("ack attempt not registry-correlated");
    const recordFile = path.join(root, "consumed", `${issue}-gate-ack-a${attempt}.json`);
    durableDirectory(path.dirname(recordFile)); syncDir(root); syncDir(path.dirname(recordFile));
    const prior = fs.existsSync(recordFile) ? readJson(recordFile) : null;
    if (prior && prior.outcome !== outcome) throw new Error("contradictory ack consumption");
    const candidates = [path.join(root, "reports", `${issue}-gate-ack-a${attempt}.json`), path.join(entry.worktree, ".orchestrator", `${issue}-gate-ack-a${attempt}.json`)];
    const present = candidates.filter(file => fs.existsSync(file));
    if (present.length > 1 || (!prior && present.length !== 1)) throw new Error("ack absent or in both locations");
    if (present.some(file => fs.statSync(file).mtimeMs > Date.now() + 5000)) throw new Error("future-dated ack");
    const ack = present.length ? readJson(present[0]) : prior.ack;
    if (prior && prior.ackDigest !== digest(ack)) throw new Error("ack changed after consumption");
    const gates = prior?.gates ?? entry.gates;
    if (outcome !== "rejected" && (!Array.isArray(gates) || !gates.length || new Set(gates).size !== gates.length || gates.some(g => typeof g !== "string" || !g.trim()))) throw new Error("invalid registry gates");
    if (ack.issue !== issue || ack.phase !== "gate") throw new Error("ack identity mismatch");
    if (outcome !== "rejected" && (!Array.isArray(ack.gates) || !ack.gates.length ||
        ack.gates.some(g => !gates.includes(g.gate) || !["pass", "blocked"].includes(g.status) || !g.evidence?.trim()) ||
        new Set(ack.gates.map(g => g.gate)).size !== ack.gates.length)) throw new Error("invalid ack gates");
    const passed = ack.status === "gates-passed" && ack.gates?.length === gates?.length && ack.gates?.every(g => g.status === "pass");
    const blocked = ack.status === "blocked" && ack.gates?.some(g => g.status === "blocked");
    if (outcome !== "rejected" && ((!passed && !blocked) || (outcome === "applied" && !passed) || (outcome === "blocked" && !blocked))) throw new Error("ack outcome mismatch");
    if (outcome === "applied" && !prior) {
      if (entry.startup?.status === "refused") throw new Error("worker startup was refused; ack cannot be applied");
      const resumed = entry.thread_id && entry.pid && entry.last_resume?.pid === entry.pid && entry.last_resume.thread_id === entry.thread_id &&
        entry.last_resume.gateAckDigest === digest(ack) && Number.isFinite(Date.parse(entry.last_resume.registeredAt));
      if (entry.handshake === "wait" && !resumed) {
        if (!waitingWriter(entry, issue, attempt)) throw new Error("waiting writer not verified");
      } else {
      if (!entry.thread_id || !entry.pid || entry.last_resume?.pid !== entry.pid || entry.last_resume.thread_id !== entry.thread_id ||
          entry.last_resume.gateAckDigest !== digest(ack) || !Number.isFinite(Date.parse(entry.last_resume.registeredAt)))
        throw new Error("resumed writer registration for this ack required before consumption");
      }
      if (!Array.isArray(entry.lifecycle_moves) || !Array.isArray(readback) || readback.length !== entry.lifecycle_moves.length ||
          readback.some((r, i) => r.moveDigest !== digest(entry.lifecycle_moves[i]) || !r.evidence)) throw new Error("lifecycle read-back incomplete");
      if (entry.handshake === "wait" && !resumed) {
        if (entry.last_wait && (entry.last_wait.pid !== entry.pid || entry.last_wait.procStart !== entry.procStart ||
            entry.last_wait.thread_id !== entry.thread_id || entry.last_wait.gateAckDigest !== digest(ack) ||
            !Number.isFinite(Date.parse(entry.last_wait.consumedAt)) || Date.parse(entry.last_wait.consumedAt) > Date.now()))
          throw new Error("waiting writer not verified");
        const lastWait = entry.last_wait ?? { pid: entry.pid, procStart: entry.procStart, thread_id: entry.thread_id,
          gateAckDigest: digest(ack), consumedAt: new Date().toISOString() };
        updateRegistryFiles(root, () => {
          const latest = readRegistrySafe(root);
          if (latest[issue]?.attempt !== attempt) throw new Error("ack attempt not registry-correlated");
          latest[issue].last_wait = lastWait;
          atomicJson(registryFile, latest);
        }, registryLockOptions);
      }
    }
    if (outcome === "blocked" && !prior) {
      const reports = [path.join(root, "reports", `${issue}-mono-deliver.json`), path.join(entry.worktree, ".orchestrator", `${issue}-mono-deliver.json`)].filter(file => fs.existsSync(file));
      if (reports.length !== 1) throw new Error("blocked report absent or in both locations");
      const report = readJson(reports[0]);
      if (!Number.isFinite(stallSec) || stallSec < 90 || report.status !== "parked" || entry.issue !== issue ||
          !correlatedDeliveryReport(report, fs.statSync(reports[0]), entry, fs.statSync(entry.log), stallSec))
        throw new Error("correlated blocked report required before consumption");
    }
    const record = prior ?? { issue, attempt, outcome, gates, ack, ackDigest: digest(ack), readback };
    atomicJson(recordFile, record);
    for (const file of present) { fs.renameSync(file, file.replace(/\.json$/, `.${outcome}.json`)); syncDir(path.dirname(file)); }
    updateRegistryFiles(root, () => {
      const latest = readRegistrySafe(root);
      if (latest[issue]?.attempt === attempt) {
        delete latest[issue].gates;
        atomicJson(registryFile, latest);
      }
    }, registryLockOptions);
    return { issue, attempt, outcome };
  });
}
if (isMain(import.meta.url)) {
  try {
    const args = flags(process.argv.slice(2));
    if (args.help) console.log("Usage: consume-gate-ack.mjs --request <json>\nRequest: {root,issue,attempt,outcome,readback:[{moveDigest,evidence}]}\nOutcome applied|blocked|rejected. Optional stallSec matches watcher freshness (default 120, minimum 90). Applied requires one read-back per lifecycle_moves entry (SHA-256 canonical sorted-key JSON digest), after resumed writer registration or verification of a live wait-mode incarnation with an outstanding delivery-state.mjs wait-ack command. Wait persists last_wait once before the private record/tombstone. Blocked requires correlated parked report; rejected never authorizes lifecycle application. Private record is durable before ack rename and registry cleanup.");
    else console.log(JSON.stringify(await consumeAck(readJson(args.request))));
  } catch (error) { console.error(`consume-gate-ack: ${error.message}`); process.exitCode = 1; }
}

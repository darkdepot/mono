// MONO-521 (U6 b): a QA pass interrupted by a transient failure (request limit, stand crash, a refusal although the
// recipe has a way, the host's sleep) or paused at the 60/120 minute limit continues from the first item without a
// result instead of starting over. The host keeps qa/<KEY>/<head>/<scope>-progress.json: the pass key, the pass number
// given at its start, each item's result, steps, pauses and resumes. While the file is open the gate waits, even when
// an older report lies on this build. The host publishes the certificate with the pass number, moves its visual
// remarks into qa/<KEY>/remarks.json, then closes the file with closedAt and the certificate digest; a crash in between
// is settled by the next host step. A closed file stays as the record of pauses, repeats and artboards checked.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicJson, digest } from "./runtime.mjs";
import { qaRecipeDigest, qaRecipeSource } from "./qa-gate.mjs";
import { reportCertificate, validateQaCertificate } from "./qa-certificate.mjs";
import { transferCertificateRemarks } from "./qa-remarks.mjs";
import { detectSleep, readPmsetLog } from "./qa-sleep.mjs";

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const SHA = /^[a-f0-9]{40}$/;
const SCOPES = ["task", "project"];
const RESULTS = ["passed", "failed", "unverified", "excluded"];
const OUTCOMES = RESULTS;
// Transient failures and the pass limit: none of them is a verdict, none yields a certificate.
export const PAUSE_REASONS = ["limit", "stand", "refused", "sleep", "time-limit"];
const need = (ok, message) => { if (!ok) throw new Error(`QA progress: ${message}`); };

// qa/<KEY>/<head>/ under the real root; a symlink anywhere in the chain is refused (missing parts are fine).
function folder(root, issue, head) {
  need(KEY.test(issue ?? "") && SHA.test(head ?? ""), "issue key and full head SHA required");
  let dir = fs.realpathSync(root);
  for (const part of ["qa", issue, head]) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    need(!stat || (stat.isDirectory() && !stat.isSymbolicLink()), `symlink or non-directory in ${dir}`);
  }
  return dir;
}
export const progressFile = (root, issue, head, scope) => {
  need(SCOPES.includes(scope), "scope must be task or project");
  return path.join(folder(root, issue, head), `${scope}-progress.json`);
};
const readFile = file => {
  let stat; try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  need(stat.isFile() && !stat.isSymbolicLink(), `progress file must be a regular file: ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const expectedOf = (root, issue, head, scope) => {
  const expected = JSON.parse(fs.readFileSync(path.join(folder(root, issue, head), `${scope}-expected.json`), "utf8"));
  need(Array.isArray(expected?.expectedItems) && expected.expectedItems.length > 0, `${scope}-expected.json has no items`);
  return expected;
};

// The key a continuation must match: kind of pass, build, project composition, recipe and expectations fingerprints.
export function progressKey({ config, issue, head, scope, expected }) {
  const build = scope === "project" ? [...(expected.build ?? [])].map(({ issue, head }) => ({ issue, head })).sort((a, b) => a.issue.localeCompare(b.issue))
    : [{ issue, head }];
  return { pass: `${scope}:${expected.mode ?? "ship"}`, head, project: expected.project ?? null, build, recipe: qaRecipeDigest(config),
    expectations: digest({ expectedItems: expected.expectedItems, taskCriteria: expected.taskCriteria ?? [], remarks: expected.remarks ?? [],
      base: expected.base ?? null, kind: expected.kind ?? null, purpose: expected.purpose ?? null, recheck: expected.recheck ?? null,
      fullPass: expected.fullPass ?? null }) };
}
const sameKey = (a, b) => digest(a) === digest(b);
const buildOf = build => JSON.stringify([...(build ?? [])].map(({ issue, head }) => ({ issue, head })).sort((a, b) => a.issue.localeCompare(b.issue)));

// One host step at a time per pass file: start, step, pause and settle run under a lock next to it. The lock is
// published whole (a temporary file linked into place), so it is never seen empty; an unreadable lock counts as held
// for a short grace. A dead holder's lock (the host crashed) is moved aside by one rename: only one command gets it,
// and one that got a lock which changed meanwhile puts it back. A lock is removed only by its owner's token.
export const LOCK_GRACE_MS = 5000;
export function readLock(lock) {
  let raw;
  try { raw = fs.readFileSync(lock, "utf8"); } catch (error) { return error.code === "ENOENT" ? null : { held: true }; }
  try { const owner = JSON.parse(raw); return owner && typeof owner === "object" ? owner : { garbage: true }; } catch { return { garbage: true }; }
}
function lockDead(lock, owner) {
  if (owner.held) return false;
  if (owner.garbage || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    const stat = fs.statSync(lock, { throwIfNoEntry: false });
    return !!stat && Date.now() - stat.mtimeMs > LOCK_GRACE_MS;
  }
  try { process.kill(owner.pid, 0); return false; } catch (error) { return error.code === "ESRCH"; }
}
function claimLock(lock) {
  const token = crypto.randomUUID(), temp = `${lock}.${token}.new`;
  fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }), { mode: 0o600 });
  try { fs.linkSync(temp, lock); return token; }
  catch (error) { if (error.code === "EEXIST") return null; throw error; }
  finally { fs.rmSync(temp, { force: true }); }
}
function reclaimLock(lock, seen) {
  const tomb = `${lock}.dead-${crypto.randomUUID()}`;
  try { fs.renameSync(lock, tomb); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  // The renamer got exactly the lock it judged dead only when the content is the same; otherwise a live lock was
  // claimed meanwhile and goes back with an exclusive link.
  if (JSON.stringify(readLock(tomb)) !== JSON.stringify(seen)) { try { fs.linkSync(tomb, lock); } catch {} }
  fs.rmSync(tomb, { force: true });
}
export function locked(file, action, { tries = 100, waitMs = 100 } = {}) {
  const lock = `${file}.lock`;
  for (let attempt = 0; ; attempt++) {
    const token = claimLock(lock);
    if (token) {
      try { return action(); }
      finally { if (readLock(lock)?.token === token) fs.rmSync(lock, { force: true }); }
    }
    const owner = readLock(lock);
    need(attempt < tries, `pass file locked${owner?.pid ? ` by process ${owner.pid}` : ""}: ${file}`);
    if (owner && lockDead(lock, owner)) { reclaimLock(lock, owner); continue; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
  }
}
const nextItems = (progress, expected) => expected.expectedItems.map(item => item.id).filter(id => !progress.results?.[id]);

function passNumbers(dir, scope) {
  if (!fs.existsSync(dir)) return [];
  const pattern = new RegExp(`^${scope}-progress(?:-(\\d+))?\\.json$`);
  return fs.readdirSync(dir).filter(name => pattern.test(name)).map(name => {
    try { return Number(readFile(path.join(dir, name))?.pass) || 0; } catch { return 0; }
  });
}

// Starts a pass or continues the open one. Same key: resume from the first item without a result. Another key
// (build, recipe, expectations): the open file is closed as superseded and a full pass starts with a new number.
export function startPass({ root, config, issue, head, scope, now = new Date().toISOString() }) {
  const file = progressFile(root, issue, head, scope), expected = expectedOf(root, issue, head, scope);
  // A pass without behavior has no items to continue; its short certificate never needs a progress file.
  need(expected.kind !== "no-behavior", "a no-behavior pass has no items to continue; run it without a progress file");
  const key = progressKey({ config, issue, head, scope, expected });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return locked(file, () => startLocked({ file, expected, key, issue, head, scope, now }));
}
function startLocked({ file, expected, key, issue, head, scope, now }) {
  const current = readFile(file);
  if (current && !current.closedAt && sameKey(current.key, key)) {
    current.resumes = [...(current.resumes ?? []), { at: now }];
    atomicJson(file, current);
    const pending = nextItems(current, expected);
    return { action: "resume", pass: current.pass, next: pending[0] ?? null, pending, file };
  }
  if (current) {
    if (!current.closedAt) Object.assign(current, { closedAt: now, closedBy: "key-changed" });
    atomicJson(path.join(path.dirname(file), `${scope}-progress-${current.pass}.json`), current);
  }
  const pass = Math.max(0, ...passNumbers(path.dirname(file), scope)) + 1;
  const progress = { issue, head, scope, key, pass, startedAt: now, results: {}, steps: [], pauses: [], resumes: [], closedAt: null };
  atomicJson(file, progress);
  return { action: "start", pass, next: expected.expectedItems[0].id, pending: nextItems(progress, expected), file };
}

const openProgress = (root, issue, head, scope) => {
  const file = progressFile(root, issue, head, scope), progress = readFile(file);
  need(progress && !progress.closedAt, `no open pass for ${scope} of ${issue} on ${head}`);
  return { file, progress };
};

// One step of the pass: an item's result and whether the stand answered. A step that found the stand not answering
// records no result for its item.
export function recordStep({ root, issue, head, scope, item, result, stand = "ok", now = new Date().toISOString() }) {
  return locked(progressFile(root, issue, head, scope), () => stepLocked({ root, issue, head, scope, item, result, stand, now }));
}
function stepLocked({ root, issue, head, scope, item, result, stand, now }) {
  const { file, progress } = openProgress(root, issue, head, scope);
  need(["ok", "failed"].includes(stand), "stand must be ok or failed");
  need(stand === "failed" ? result === undefined : (item === undefined) === (result === undefined), "a step with a result names its item");
  if (result !== undefined) {
    need(RESULTS.includes(result), `result must be ${RESULTS.join(", ")}`);
    need(expectedOf(root, issue, head, scope).expectedItems.some(entry => entry.id === item), `unknown item ${item}`);
    progress.results[item] = { result, at: now };
  }
  progress.steps.push({ at: now, ...(item !== undefined ? { item } : {}), ...(result !== undefined ? { result } : {}), stand });
  atomicJson(file, progress);
  return progress;
}

// A transient failure or the pass limit: a pause, no certificate. A stand failure is told apart from sleep by the
// power journal of the pass window; without a journal by the 10-minute gap rule (qa-sleep.mjs).
export function pausePass({ root, issue, head, scope, reason, now = new Date().toISOString(), journal = readPmsetLog() }) {
  return locked(progressFile(root, issue, head, scope), () => pauseLocked({ root, issue, head, scope, reason, now, journal }));
}
function pauseLocked({ root, issue, head, scope, reason, now, journal }) {
  const { file, progress } = openProgress(root, issue, head, scope);
  need(PAUSE_REASONS.includes(reason), `pause reason must be ${PAUSE_REASONS.join(", ")}`);
  const from = progress.resumes?.at(-1)?.at ?? progress.startedAt;
  const sleep = detectSleep({ journal, steps: progress.steps.filter(step => Date.parse(step.at) >= Date.parse(from)), from, to: now });
  const pause = { at: now, reason: reason === "stand" && sleep.sleep ? "sleep" : reason, sleep };
  progress.pauses.push(pause);
  atomicJson(file, progress);
  return pause;
}

// The next host step after the certificate is published (and recovery after a crash in between): a report with
// the same pass number and a result for every item first moves its visual remarks (by id, no duplicates), then closes
// the file. A report of another pass, a missing item or a changed key keeps the file open and the gate waiting.
export function settlePass({ root, config, issue, head, scope, shipCertificate, now = new Date().toISOString() }) {
  return locked(progressFile(root, issue, head, scope), () => settleLocked({ root, config, issue, head, scope, shipCertificate, now }));
}
function settleLocked({ root, config, issue, head, scope, shipCertificate, now }) {
  const { file, progress } = openProgress(root, issue, head, scope);
  const expected = expectedOf(root, issue, head, scope);
  if (!sameKey(progress.key, progressKey({ config, issue, head, scope, expected })))
    return { action: "waiting", reason: "the pass key changed since the pass started; start a full pass" };
  const reportFile = path.join(path.dirname(file), `${scope}-report.json`);
  let report, cert;
  try { report = fs.readFileSync(reportFile); cert = reportCertificate(JSON.parse(report)); }
  catch { return { action: "waiting", reason: `no readable ${scope}-report.json of pass ${progress.pass}` }; }
  if (cert?.pass !== progress.pass) return { action: "waiting", reason: `${scope}-report.json is not of pass ${progress.pass}` };
  // The certificate answers the saved pass inputs; the gate checks it in full, these writes need at least that much.
  if (cert.scope !== scope || cert.head !== head || cert.base !== expected.base || (scope === "task" ? cert.issue !== issue
    : cert.project !== expected.project || buildOf(cert.build) !== buildOf(expected.build)))
    return { action: "waiting", reason: `${scope}-report.json of pass ${progress.pass} names another scope, task, base or build` };
  const items = new Map((Array.isArray(cert.items) ? cert.items : []).filter(item => OUTCOMES.includes(item?.outcome)).map(item => [item.id, item]));
  const missing = expected.expectedItems.filter(item => !items.has(item.id)).map(item => item.id);
  if (missing.length) return { action: "waiting", reason: `report of pass ${progress.pass} has no result for ${missing.join(", ")}` };
  // The certificate passes the validator the gate uses, on the gate's inputs, before anything is written: an invalid
  // report is never bound to the closed pass and its remark outcomes never reach remarks.json.
  try {
    validateQaCertificate(JSON.parse(report), { ...expected, issue, head, scope, mode: expected.mode ?? "ship", recipeSource: qaRecipeSource(config),
      ...(shipCertificate ? { shipCertificate } : {}) }, { taskDir: path.join(root, "qa", issue) });
  } catch (error) { return { action: "waiting", reason: `report of pass ${progress.pass} is not a valid certificate: ${error.message}` }; }
  // Every result the pass recorded is the one its certificate states.
  const differs = Object.entries(progress.results ?? {}).filter(([id, entry]) => items.get(id)?.outcome !== entry.result).map(([id]) => id);
  if (differs.length) return { action: "waiting", reason: `report of pass ${progress.pass} states other results than the pass recorded for ${differs.join(", ")}` };
  transferCertificateRemarks(root, issue, cert, expected);
  const marks = new Map(expected.expectedItems.map(item => [item.id, item]));
  const artboards = [...new Set((cert.items ?? []).filter(item => item.carriedFrom === undefined)
    .map(item => marks.get(item.id)?.artboard).filter(Boolean))].sort();
  Object.assign(progress, { closedAt: now, closedBy: "certificate", certificate: crypto.createHash("sha256").update(report).digest("hex"), artboards });
  atomicJson(file, progress);
  return { action: "closed", pass: progress.pass, artboards };
}

// For the gate: an open progress file holds it. A closed one holds only a report that is not the certificate it was
// closed with (an older report put back over it); the gate passes the very bytes it validates. Unreadable counts as
// open. No progress file at all (every pass before this task, a tree the host never started one in) changes nothing.
export function openPassReason(root, issue, head, scope, report) {
  if (!fs.existsSync(path.join(root, "qa", issue ?? "", head ?? "", `${scope}-progress.json`))
    && !fs.lstatSync(path.join(root, "qa", issue ?? "", head ?? "", `${scope}-progress.json`), { throwIfNoEntry: false })) return null;
  let progress;
  try { progress = readFile(progressFile(root, issue, head, scope)); }
  catch (error) { return `${scope} pass progress on ${head} is unreadable (${error.message.replace(/^QA progress: /, "")})`; }
  if (!progress) return null;
  if (typeof progress.closedAt === "string" && progress.closedAt) {
    if (progress.closedBy !== "certificate" || report === undefined) return null;
    return report && crypto.createHash("sha256").update(report).digest("hex") === progress.certificate ? null
      : `${scope}-report.json on ${head} is not the certificate pass ${progress.pass} was closed with`;
  }
  const last = progress.pauses?.at(-1);
  return `${scope} pass ${progress.pass ?? "?"} on ${head} is not finished${last ? ` (paused: ${last.reason})` : ""}; ` +
    "continue it from the first item without a result, or settle it after the certificate is published";
}

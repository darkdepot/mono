// MONO-521 (U6 b): a QA pass interrupted by a transient failure (request limit, stand crash, a refusal although the
// recipe has a way, the host's sleep) continues from the first item without a
// result instead of starting over. The host keeps qa/<KEY>/<head>/<scope>-progress.json: the pass key, the pass number
// given at its start, each item's result, steps, pauses and resumes. While the file is open the gate waits, even when
// an older report lies on this build. The host saves the report with the pass number, moves its visual
// remarks into qa/<KEY>/remarks.json, then closes the file with closedAt and the report digest; a crash in between
// is settled by the next host step. A closed file stays as the record of pauses, repeats and artboards checked.
// MONO-1135: every behavior pass keeps this file, whatever its items carry. An item's result is saved with its evidence
// at once; a new launch on the same key continues an unfinished pass by its own records. A closed pass is never continued
// and a new build starts from an empty result list.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicJson, canonical, digest, syncDir } from "./runtime.mjs";
import { qaRecipeDigest, qaRecipeSource } from "./qa-gate.mjs";
import { qaCaptureBindingsFile, reportCertificate, reportWithQaCaptures, validateQaCertificate } from "./qa-certificate.mjs";
import { hasShipEvidence, normalizeShipBinding } from "./ship-certificate.mjs";
import { acceptedScreenPassRemarks, screenPassIssues, screenPassRoundStatus, transferCertificateRemarks } from "./qa-remarks.mjs";
import { buildScreenCaptureDigest } from "./qa-screen.mjs";
import { detectSleep, readPmsetLog } from "./qa-sleep.mjs";
import { withTaskMutex, withTaskMutexes } from "./qa-mutex.mjs";
import { checkReportForLaunch, formatQaPublication, isQaPublicationConfirmed, publicationDigest, qaPassFolder, readQaLaunch, recordQaLaunch } from "./qa-publication.mjs";
import { qaEarlyStart, readQaRecipeFile } from "./qa-recipe.mjs";

const SCOPES = ["task", "project"];
const RESULTS = ["passed", "failed", "unverified", "excluded"];
const OUTCOMES = RESULTS;
// Transient failures: none of them is a verdict, none yields a certificate. `invalid` drops the results of a pass that
// broke its rules: it closes the pass for good and the next one starts clean.
export const PAUSE_REASONS = ["limit", "stand", "refused", "sleep", "time-limit", "invalid"];
const need = (ok, message) => { if (!ok) throw new Error(`QA progress: ${message}`); };

export const progressFile = (root, issue, head, scope) => {
  need(SCOPES.includes(scope), "scope must be task or project");
  return path.join(qaPassFolder(root, issue, head), `${scope}-progress.json`);
};
const readFile = file => {
  let stat; try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  need(stat.isFile() && !stat.isSymbolicLink(), `progress file must be a regular file: ${file}`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
};
const expectedOf = (root, issue, head, scope) => {
  const expected = readFile(path.join(qaPassFolder(root, issue, head), `${scope}-expected.json`));
  need(Array.isArray(expected?.expectedItems) && (expected.kind === "no-behavior" || expected.expectedItems.length > 0),
    `${scope}-expected.json has no items`);
  return expected;
};

// MONO-529: a build is on the new rules when its expectations carry `kind`; a project pass also when the task
// expectations of its build do. Without kind there is no progress file and the gate never reads one (0.58 rules).
const kinded = items => Array.isArray(items) && items.some(item => item?.kind !== undefined);
// Returns undefined when a project pass cannot tell (task expectations of its build missing, unreadable or without items): the gate
// then still honours a progress file there, and no pass starts.
export function newRulesBuild(dir, scope, expected) {
  if (expected?.screenDesigns !== undefined || expected?.screenNoiseOnly === true || kinded(expected?.expectedItems)) return true;
  if (scope !== "project") return false;
  let items; try { items = JSON.parse(fs.readFileSync(path.join(dir, "task-expected.json"), "utf8"))?.expectedItems; } catch { return undefined; }
  return Array.isArray(items) && items.length ? kinded(items) : undefined;
}

const compareCanonical = (a, b) => {
  const ca = canonical(a), cb = canonical(b);
  return ca < cb ? -1 : ca > cb ? 1 : 0;
};
const sortUnordered = items => Array.isArray(items) ? [...items].sort(compareCanonical) : items;
const sortEntriesWithList = (items, listKey) => Array.isArray(items)
  ? sortUnordered(items.map(entry => Array.isArray(entry?.[listKey])
    ? { ...entry, [listKey]: sortUnordered(entry[listKey]) } : entry))
  : items;

export function normalizeExpected(expected) {
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) return expected;
  return {
    ...expected,
    ...(expected.build !== undefined ? { build: sortUnordered(expected.build) } : {}),
    ...(expected.expectedItems !== undefined ? { expectedItems: sortUnordered(expected.expectedItems) } : {}),
    ...(expected.taskCriteria !== undefined ? { taskCriteria: sortUnordered(expected.taskCriteria) } : {}),
    ...(expected.remarks !== undefined ? { remarks: sortEntriesWithList(expected.remarks, "evidence") } : {}),
    ...(expected.screenDesigns !== undefined ? { screenDesigns: sortEntriesWithList(expected.screenDesigns, "files") } : {}),
    ...(expected.screenAccepted !== undefined ? { screenAccepted: sortUnordered(expected.screenAccepted) } : {}),
  };
}
export const expectedFingerprint = expected => digest(normalizeExpected(expected));
export const sameExpectedDigest = (expected, expectedDigest) =>
  expectedFingerprint(expected) === expectedDigest || digest(expected) === expectedDigest;

function expectationsDigest(expected, { sorted = true } = {}) {
  const source = sorted ? normalizeExpected(expected) : expected;
  return digest({
    expectedItems: source.expectedItems,
    taskCriteria: source.taskCriteria ?? [],
    remarks: source.remarks ?? [],
    base: source.base ?? null, kind: source.kind ?? null, purpose: source.purpose ?? null,
    ...(source.screenNoiseOnly === true ? { screenNoiseOnly: true } : {}),
    ...(source.screenDesigns !== undefined ? {
      screenDesigns: source.screenDesigns,
      screenAccepted: source.screenAccepted ?? [],
    } : {}),
  });
}

function expectedShipPr(expected, issue, head) {
  if (!hasShipEvidence(expected)) return null;
  try { return normalizeShipBinding(expected, { issue, head }).pr; } catch { return null; }
}

function progressKeyPair({ config, issue, head, scope, expected }) {
  const build = scope === "project" ? [...(expected.build ?? [])].map(({ issue, head }) => ({ issue, head })).sort((a, b) => a.issue.localeCompare(b.issue))
    : [{ issue, head }];
  const recipe = expected.recipeSource === "file"
    ? publicationDigest(readQaRecipeFile(expected.recipeFile)) : qaRecipeDigest(config);
  const pr = expectedShipPr(expected, issue, head);
  const common = { pass: `${scope}:${expected.mode ?? "ship"}`, head, project: expected.project ?? null, build, recipe };
  return {
    key: { ...common, pr, expectations: expectationsDigest(expected, { sorted: true }) },
    legacyKey: { ...common, expectations: expectationsDigest(expected, { sorted: false }) },
  };
}

// The key a continuation must match: kind of pass, build, project composition, recipe and expectations fingerprints.
export function progressKey(input) {
  return progressKeyPair(input).key;
}
const sameKey = (a, b) => digest(a) === digest(b);
const matchesKey = (saved, key, legacyKey) => {
  const { pr, ...sortedBeforePr } = key;
  return sameKey(saved, key)
    || sameKey(saved, legacyKey)
    || (Boolean(saved) && typeof saved === "object" && !Object.hasOwn(saved, "pr") && sameKey(saved, sortedBeforePr));
};
const buildOf = build => JSON.stringify([...(build ?? [])].map(({ issue, head }) => ({ issue, head })).sort((a, b) => a.issue.localeCompare(b.issue)));

// One host step at a time per task (MONO-529): start, step, pause and settle of every pass of qa/<KEY>/ and the remark
// ledger beside them run under the task mutex (qa-mutex.mjs, SQLite BEGIN IMMEDIATE), released by the system when a
// host dies; there is no lock file to take over.
const locked = (root, issue, action) => withTaskMutex(root, issue, action);
const nextItems = (progress, expected) => expected.expectedItems.map(item => item.id).filter(id => !progress.results?.[id]);

function passNumbers(dir, scope) {
  if (!fs.existsSync(dir)) return [];
  const pattern = new RegExp(`^${scope}-progress(?:-(\\d+))?\\.json$`);
  return fs.readdirSync(dir).filter(name => pattern.test(name)).map(name => {
    try { return Number(readFile(path.join(dir, name))?.pass) || 0; } catch { return 0; }
  });
}

// MONO-529 (review 3): the host publishes <scope>-expected.json and <scope>-report.json of a build only through this,
// under the task mutex of the build's task, with and without kind: Deploy holds the mutexes of every task its gate reads
// from its last QA check through `gh pr merge`, so no report or expectation is replaced in between.
const PARTS = ["expected", "report"];
export function publishPassFile({ root, issue, head, scope, part, value, bytes, resumeLaunch, checkExpected, replace = false }) {
  need(SCOPES.includes(scope) && PARTS.includes(part), "scope task|project and part expected|report required");
  if (bytes !== undefined) value = JSON.parse(bytes);
  need(value !== null && typeof value === "object" && !Array.isArray(value), `${part} must be a JSON object`);
  need(part !== "report" || typeof value.certificate === "string", "a report carries its certificate string");
  if (part === "report" && bytes !== undefined)
    need(!bytes.includes(13) && !value.certificate.includes("\r") && Buffer.from(bytes.toString("utf8")).equals(bytes),
      "report and certificate must be UTF-8 with LF line endings");
  const screenLocks = part === "expected" && value.screenDesigns !== undefined
    ? screenPassIssues(issue, scope, value.build, value.screenDesigns) : [issue];
  return withTaskMutexes(root, screenLocks, () => {
    if (part === "expected" && checkExpected) value = checkExpected(value);
    const dir = qaPassFolder(root, issue, head);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${scope}-${part}.json`);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    need(!stat || (stat.isFile() && !stat.isSymbolicLink()), `${file} must be a regular file`);
    if (part === "expected" && value.screenDesigns !== undefined) {
      value = { ...value, screenAccepted: acceptedScreenPassRemarks(root, issue, scope, value.build, value.screenDesigns) };
    }
    if (part === "expected" && !replace) {
      const nextBytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
      if (!(stat && fs.readFileSync(file).equals(nextBytes))) {
        const existing = unpublishedPassedClosedPass({ root, issue, head, scope });
        if (existing) throw existing;
      }
    }
    if (part === "report") {
      if (resumeLaunch) need(value.launchId === resumeLaunch, 'Workbench: отчёт другого запуска QA');
      checkReportForLaunch({ root, issue, head, scope, report: value });
      const progress = readFile(progressFile(root, issue, head, scope));
      if (typeof progress?.closedAt === "string" && progress.closedAt && progress.closedBy === "certificate") {
        let sameLaunch;
        if (progress.launchId !== undefined) sameLaunch = value.launchId === progress.launchId;
        else {
          let prior = null;
          try { prior = readFile(file); } catch {}
          sameLaunch = prior !== null ? prior.launchId === value.launchId : value.launchId === undefined;
        }
        if (sameLaunch) {
          const incomingBytes = bytes !== undefined ? bytes : Buffer.from(JSON.stringify(value, null, 2) + "\n");
          need(publicationDigest(incomingBytes) === progress.certificate,
            "проход закрыт, его отчёт уже не меняется, публикуйте сохранённый");
        }
      }
      const cert = reportCertificate(value);
      if (Array.isArray(cert?.screenComparison)) {
        const prior = readFile(file);
        const previousDigests = prior?.certificate === value.certificate ? reportWithQaCaptures(prior, file).screenCaptureDigests : undefined;
        atomicJson(qaCaptureBindingsFile(file), { certificate: publicationDigest(value.certificate),
          digests: previousDigests ?? cert.screenComparison.map(input => buildScreenCaptureDigest(input, dir)) });
      }
      if (bytes !== undefined) {
        const temp = `${file}.${crypto.randomUUID()}.tmp`;
        try {
          const fd = fs.openSync(temp, "wx", 0o600);
          try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
          fs.renameSync(temp, file);
          syncDir(dir);
        } finally { fs.rmSync(temp, { force: true }); }
        return { file };
      }
    }
    atomicJson(file, value);
    return { file };
  });
}

const QA_CLI = fileURLToPath(new URL("./orchestrator/qa.mjs", import.meta.url));
const shellArg = value => /[^\w./:@%+=,-]/u.test(value) ? `'${value.replaceAll("'", "'\\''")}'` : value;

function unpublishedPassedClosedPass({ root, issue, head, scope }) {
  try {
    const dir = qaPassFolder(root, issue, head);
    const launch = readFile(path.join(dir, `${scope}-launch.json`));
    if (typeof launch?.id !== "string" || !launch.id) return null;
    const reportPath = path.join(dir, `${scope}-report.json`);
    if (!fs.lstatSync(reportPath, { throwIfNoEntry: false })?.isFile()) return null;
    const bytes = fs.readFileSync(reportPath), report = JSON.parse(bytes);
    formatQaPublication({ root, issue, head, scope, launchId: launch.id });
    if (reportCertificate(report)?.verdict !== "passed") return null;
    if (isQaPublicationConfirmed({ root, issue, head, scope, report, bytes })) return null;
    const cmd = `node ${shellArg(QA_CLI)} publication-body --root ${shellArg(root)} --issue ${issue} --head ${head} --scope ${scope} --launch-id ${launch.id}`;
    return Object.assign(new Error(
      `QA: на ${head} уже есть готовая проверка (${scope}, запуск ${launch.id}), публикация ещё не подтверждена. Чтобы опубликовать прежнюю:\n` +
      `${cmd}\n` +
      `Повторите исходную команду с --replace, чтобы начать новую проверку (это нужно и если изменились задача, рецепт или прежняя проверка уже не засчитывается).`
    ), { code: "QA_PASS_EXISTS", launchId: launch.id });
  } catch {
    return null;
  }
}

// New runs take a fresh id even on the same head. progress start remains the continuation command.
export function openQaPass(input) {
  const { root, config, issue, head, scope, now = new Date().toISOString() } = input;
  const file = progressFile(root, issue, head, scope);
  const screenLocks = input.expectedInput?.screenDesigns !== undefined
    ? screenPassIssues(issue, scope, input.expectedInput.build, input.expectedInput.screenDesigns) : [issue];
  return withTaskMutexes(root, screenLocks, () => {
    if (!input.replace) {
      const existing = unpublishedPassedClosedPass({ root, issue, head, scope });
      if (existing) throw existing;
    }
    if (input.expectedInput !== undefined) publishPassFile({ root, issue, head, scope, part: "expected", value: input.expectedInput, replace: Boolean(input.replace) });
    const expected = expectedOf(root, issue, head, scope);
    input.checkExpected?.(expected);
    const resumable = expected.kind !== "no-behavior";
    const keys = resumable ? progressKeyPair({ config, issue, head, scope, expected }) : null;
    const mainVideo = input.recordingExtension === undefined ? input.mainVideo
      : path.join(path.dirname(file), `${scope}-${crypto.randomUUID()}.${input.recordingExtension}`);
    const opened = recordQaLaunch({ ...input, mainVideo, kind: expected.kind ?? 'behavior',
      ...(expected.mode !== undefined ? { mode: expected.mode } : {}) });
    const progress = resumable ? startLocked({ file, expected, key: keys.key, legacyKey: keys.legacyKey, issue, head, scope, now, fresh: true, launchId: opened.launch.id,
      itemsFile: input.family === 'gpt' && path.join(path.dirname(file), `gpt-${opened.launch.id}`, 'items.jsonl') }) : null;
    if (!resumable && archiveProgress(file, scope, now)) {
      fs.unlinkSync(file);
      syncDir(path.dirname(file));
    }
    return { ...opened, progress };
  });
}

// Starts a pass or continues the open one. Same key: resume from the first item without a result. Another key
// (build, recipe, expectations): the open file is closed as superseded and the current list starts from nothing under a new number.
export function startPass({ root, config, issue, head, scope, resumeLaunch, now = new Date().toISOString() }) {
  const file = progressFile(root, issue, head, scope);
  // MONO-529 (review 3): the expectations are read under the task mutex, so a start delayed past a newer publish and
  // start never supersedes that pass with the older expectations.
  return locked(root, issue, () => {
    const expected = expectedOf(root, issue, head, scope);
    // A pass without behavior has no items to continue; its short certificate never needs a progress file.
    need(expected.kind !== "no-behavior", "a no-behavior pass has no items to continue; run it without a progress file");
    const { key, legacyKey } = progressKeyPair({ config, issue, head, scope, expected });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (resumeLaunch) {
      const open = readFile(file);
      checkProgressLaunch(root, issue, head, scope, open, resumeLaunch);
      need(!open.closedAt && matchesKey(open.key, key, legacyKey), 'Workbench: начните новый проход через open или launch-claude');
    }
    return startLocked({ file, expected, key, legacyKey, issue, head, scope, now });
  });
}
function startLocked({ file, expected, key, legacyKey, issue, head, scope, now, fresh = false, launchId, itemsFile }) {
  const current = readFile(file);
  const unfinished = current && !current.closedAt && matchesKey(current.key, key, legacyKey);
  // Only an unfinished pass on this very key is continued. After a closed one, or on a new build, every item on the current list is checked.
  const results = unfinished ? keptResults(current) : {};
  if (!fresh && unfinished) {
    current.key = key;
    current.results = results;
    current.resumes = [...(current.resumes ?? []), { at: now }];
    atomicJson(file, current);
    const pending = nextItems(current, expected);
    return { action: "resume", pass: current.pass, next: pending[0] ?? null, pending, file };
  }
  if (current) archiveProgress(file, scope, now, current);
  const pass = Math.max(0, ...passNumbers(path.dirname(file), scope)) + 1;
  const progress = { issue, head, scope, key, pass, ...(launchId && { launchId }), ...(itemsFile && { itemsFile, items: expected.expectedItems.map(item => item.id) }), startedAt: now, results, steps: [], pauses: [], resumes: [], closedAt: null };
  atomicJson(file, progress);
  const pending = nextItems(progress, expected), proved = Object.keys(results);
  return { action: "start", pass, next: pending[0] ?? null, pending, file, ...(proved.length ? { proved } : {}) };
}
// The one rule of a continuation: `passed` with every evidence file in place stays, anything else is checked again.
// `inherited` marks what stayed: the certificate may lower it.
const evidenceInPlace = evidence => Array.isArray(evidence) && evidence.length > 0
  && evidence.every(name => typeof name === "string" && path.isAbsolute(name) && fs.statSync(name, { throwIfNoEntry: false })?.size > 0);
const keptResults = progress => Object.fromEntries(Object.entries(savedResults(progress))
  .filter(([, entry]) => entry.result === "passed" && evidenceInPlace(entry.evidence))
  .map(([id, entry]) => [id, { ...entry, inherited: true }]));

// The results of a pass: recorded by the host, then the lines a GPT tester wrote as it decided each item. The host that
// ran that tester may be dead, so whoever continues the pass reads them. The last line of an item stands; `passed`
// without its evidence is not a result.
function savedResults(progress) {
  const results = { ...progress.results };
  let lines = [];
  try { lines = fs.readFileSync(progress.itemsFile, "utf8").split("\n"); } catch { /* no such tester */ }
  for (const line of lines) {
    try {
      const { id, outcome, evidence, reason } = JSON.parse(line);
      if (progress.items.includes(id) && (outcome !== "passed" || evidenceInPlace(evidence)))
        results[id] = { result: outcome, at: progress.startedAt, evidence, ...(reason ? { reason } : {}) };
    } catch { /* not a finished line */ }
  }
  return results;
}

function archiveProgress(file, scope, now, current = readFile(file)) {
  if (!current) return false;
  if (!current.closedAt) Object.assign(current, { closedAt: now, closedBy: "key-changed" });
  atomicJson(path.join(path.dirname(file), `${scope}-progress-${current.pass}.json`), current);
  return true;
}

// MONO-529 (review 3): a step or pause names the pass that issued it (the number `progress start` gave); a late step of
// a pass superseded since never lands in the next one.
// Settle passes `any`: it binds the pass by the certificate's own pass number.
function checkProgressLaunch(root, issue, head, scope, progress, resumeLaunch) {
  if (!resumeLaunch) return;
  // A crash after recordQaLaunch can leave a pass for the previous launch
  // at this exact key. Compare both files while holding the task mutex.
  readQaLaunch({ root, issue, head, scope, launchId: resumeLaunch });
  need(progress?.launchId === resumeLaunch, 'Workbench: проход принадлежит другому запуску. Начните новый проход через open или launch-claude');
}

const openProgress = (root, issue, head, scope, pass, resumeLaunch) => {
  need(pass === "any" || (Number.isSafeInteger(pass) && pass > 0), "the step names its pass (--pass <n> from progress start)");
  const file = progressFile(root, issue, head, scope), progress = readFile(file);
  checkProgressLaunch(root, issue, head, scope, progress, resumeLaunch);
  need(progress && !progress.closedAt, `no open pass for ${scope} of ${issue} on ${head}`);
  need(pass === "any" || progress.pass === pass, `pass ${pass} is not the open pass ${progress.pass} of ${scope} on ${head}; its step is refused`);
  return { file, progress };
};

// One step of the pass: an item's result and whether the stand answered. A step that found the stand not answering
// records no result for its item.
export function recordStep({ root, issue, head, scope, pass, resumeLaunch, item, result, evidence, reason, stand = "ok", now = new Date().toISOString() }) {
  progressFile(root, issue, head, scope);
  return locked(root, issue, () => stepLocked({ root, issue, head, scope, pass, resumeLaunch, item, result, evidence, reason, stand, now }));
}
function stepLocked({ root, issue, head, scope, pass, resumeLaunch, item, result, evidence, reason, stand, now }) {
  const { file, progress } = openProgress(root, issue, head, scope, pass, resumeLaunch);
  need(["ok", "failed"].includes(stand), "stand must be ok or failed");
  need(stand === "failed" ? result === undefined : (item === undefined) === (result === undefined), "a step with a result names its item");
  if (result !== undefined) {
    need(RESULTS.includes(result), `result must be ${RESULTS.join(", ")}`);
    const { expectedItems, evidenceRoot } = expectedOf(root, issue, head, scope);
    need(expectedItems.some(entry => entry.id === item), `unknown item ${item}`);
    const files = (evidence ?? []).map(name => path.resolve(name));
    for (const name of files) need(fs.statSync(name, { throwIfNoEntry: false })?.size > 0, `evidence is missing or empty: ${name}`);
    // The certificate's own rule (evidenceFile), told at the step instead of at the end of the pass.
    if (evidenceRoot && fs.existsSync(evidenceRoot)) for (const name of files)
      need(fs.realpathSync(name).startsWith(fs.realpathSync(evidenceRoot) + path.sep),
        `evidence is outside the pass folder: ${name}; save it in ${evidenceRoot} and repeat the step`);
    need(result !== "passed" || files.length, "passed needs its evidence (--evidence <file,file>)");
    progress.results[item] = { result, at: now, ...(files.length ? { evidence: files } : {}), ...(reason ? { reason } : {}) };
  }
  progress.steps.push({ at: now, ...(item !== undefined ? { item } : {}), ...(result !== undefined ? { result } : {}), stand });
  atomicJson(file, progress);
  return progress;
}

// A transient failure or the pass limit: a pause, no certificate. A stand failure is told apart from sleep by the
// power journal of the pass window; without a journal by the 10-minute gap rule (qa-sleep.mjs).
export function pausePass({ root, issue, head, scope, pass, resumeLaunch, reason, now = new Date().toISOString(), journal = readPmsetLog() }) {
  progressFile(root, issue, head, scope);
  return locked(root, issue, () => pauseLocked({ root, issue, head, scope, pass, resumeLaunch, reason, now, journal }));
}
function pauseLocked({ root, issue, head, scope, pass, resumeLaunch, reason, now, journal }) {
  const { file, progress } = openProgress(root, issue, head, scope, pass, resumeLaunch);
  need(PAUSE_REASONS.includes(reason), `pause reason must be ${PAUSE_REASONS.join(", ")}`);
  const from = progress.resumes?.at(-1)?.at ?? progress.startedAt;
  const sleep = detectSleep({ journal, steps: progress.steps.filter(step => Date.parse(step.at) >= Date.parse(from)), from, to: now });
  const pause = { at: now, reason: reason === "stand" && sleep.sleep ? "sleep" : reason, sleep };
  progress.pauses.push(pause);
  if (reason === "invalid") Object.assign(progress, { closedAt: now, closedBy: "invalid" });
  atomicJson(file, progress);
  return pause;
}

// The next host step after the certificate is published (and recovery after a crash in between): a report with
// the same pass number and a result for every item first moves its visual remarks (by id, no duplicates), then closes
// the file. A report of another pass, a missing item or a changed key keeps the file open and the gate waiting.
export function settlePass({ root, config, issue, head, scope, ship, shipCertificate, reportBytes, launchId, resumeLaunch, expectedDigest, now = new Date().toISOString() }) {
  const file = progressFile(root, issue, head, scope);
  const saved = readFile(path.join(path.dirname(file), `${scope}-expected.json`));
  const screenLocks = saved?.screenDesigns !== undefined ? screenPassIssues(issue, scope, saved.build, saved.screenDesigns) : [issue];
  return withTaskMutexes(root, screenLocks, () => settleLocked({ root, config, issue, head, scope, ship, shipCertificate, reportBytes, launchId, resumeLaunch, expectedDigest, now, screenLocks }));
}
function settleLocked({ root, config, issue, head, scope, ship, shipCertificate, reportBytes, launchId, resumeLaunch, expectedDigest, now, screenLocks }) {
  const { file, progress } = openProgress(root, issue, head, scope, "any", resumeLaunch);
  const expected = expectedOf(root, issue, head, scope);
  if (expectedDigest !== undefined && !sameExpectedDigest(expected, expectedDigest))
    return { action: "waiting", reason: "the host expectations changed during the pass" };
  if (expected.screenDesigns !== undefined && screenPassIssues(issue, scope, expected.build, expected.screenDesigns).some(key => !screenLocks.includes(key)))
    return { action: "waiting", reason: "screen sources changed while settling; retry with the current build" };
  const { key, legacyKey } = progressKeyPair({ config, issue, head, scope, expected });
  if (!matchesKey(progress.key, key, legacyKey))
    return { action: "waiting", reason: "the pass key changed since the pass started; start a new pass on its current list" };
  const reportFile = path.join(path.dirname(file), `${scope}-report.json`);
  let report, cert;
  try { report = reportBytes ?? fs.readFileSync(reportFile); cert = reportCertificate(JSON.parse(report)); }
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
  let validated, accepted, closedPr = expectedShipPr(expected, issue, head);
  try {
    const value = JSON.parse(report);
    if (resumeLaunch) need(value.launchId === resumeLaunch, 'Workbench: отчёт другого запуска QA');
    if (reportBytes !== undefined) {
      need(value.launchId === launchId, "the report does not name this launch");
      checkReportForLaunch({ root, issue, head, scope, report: value });
    }
    if (expected.screenDesigns !== undefined)
      accepted = acceptedScreenPassRemarks(root, issue, scope, expected.build, expected.screenDesigns);
    const recipeSource = expected.recipeSource === "file" ? "file" : qaRecipeSource(config);
    const callerShip = ship !== undefined ? ship : shipCertificate !== undefined ? { issue, head, certificate: shipCertificate } : null;
    const hasShip = hasShipEvidence(callerShip);
    const savedShip = hasShipEvidence(expected);
    if (hasShip) closedPr = normalizeShipBinding(callerShip, { issue, head }).pr;
    validated = validateQaCertificate(reportBytes === undefined ? reportWithQaCaptures(value, reportFile) : value, { ...expected, issue, head, scope, mode: expected.mode ?? "ship", recipeSource }, {
      taskDir: path.join(root, "qa", issue),
      acceptedScreenRemarks: accepted,
      ship: callerShip,
      requireShip: hasShip || !savedShip,
      earlyShip: !hasShip && !savedShip && qaEarlyStart(config),
    });
  } catch (error) { return { action: "waiting", reason: `report of pass ${progress.pass} is not a valid certificate: ${error.message}` }; }
  // Every result the pass recorded is the one its certificate states.
  const own = savedResults(progress);
  const differs = Object.entries(progress.results ?? {}).filter(([id, entry]) => {
    const { outcome } = items.get(id) ?? {};
    return entry.inherited ? !["failed", "unverified"].includes(outcome) && outcome !== own[id].result : outcome !== entry.result;
  }).map(([id]) => id);
  if (differs.length) return { action: "waiting", reason: `report of pass ${progress.pass} states other results than the pass recorded for ${differs.join(", ")}` };
  if (reportBytes !== undefined) publishPassFile({ root, issue, head, scope, part: "report", bytes: reportBytes });
  const screenDecisions = validated.screens ? screenPassRoundStatus(root, head, validated.screens, {
    record: true, accepted: scope === "task" ? accepted : undefined,
  }) : null;
  if (newRulesBuild(path.dirname(file), scope, expected) === true)
    transferCertificateRemarks(root, issue, cert, expected);
  const marks = new Map(expected.expectedItems.map(item => [item.id, item]));
  const artboards = [...new Set((cert.items ?? [])
    .map(item => marks.get(item.id)?.artboard).filter(Boolean))].sort();
  Object.assign(progress, {
    closedAt: now,
    closedBy: "certificate",
    ...(closedPr != null ? { closedPr } : {}),
    certificate: crypto.createHash("sha256").update(report).digest("hex"),
    artboards,
  });
  atomicJson(file, progress);
  return { action: "closed", pass: progress.pass, artboards, ...(screenDecisions ? { screenDecisions } : {}) };
}

export function passClosedAtInstall(root, issue, head, scope, report, cert) {
  const progress = readFile(progressFile(root, issue, head, scope));
  return !progress || (typeof progress.closedAt === "string" && Boolean(progress.closedAt)
    && progress.closedBy === "certificate" && progress.pass === cert.pass && progress.certificate === publicationDigest(report));
}

// For the gate: an open progress file holds it. A closed one holds only a report that is not the certificate it was
// closed with (an older report put back over it); the gate passes the very bytes it validates. Unreadable counts as
// open. No progress file at all (every pass before this task, a tree the host never started one in) changes nothing.
export function openPassReason(root, issue, head, scope, report, { ship, expected } = {}) {
  if (!fs.existsSync(path.join(root, "qa", issue ?? "", head ?? "", `${scope}-progress.json`))
    && !fs.lstatSync(path.join(root, "qa", issue ?? "", head ?? "", `${scope}-progress.json`), { throwIfNoEntry: false })) return null;
  let progress;
  try { progress = readFile(progressFile(root, issue, head, scope)); }
  catch (error) { return `${scope} pass progress on ${head} is unreadable (${error.message.replace(/^QA progress: /, "")})`; }
  if (!progress) return null;
  if (typeof progress.closedAt === "string" && progress.closedAt) {
    if (progress.closedBy === "invalid") return `${scope} pass ${progress.pass} on ${head} was declared invalid; start a new pass`;
    if (progress.closedBy !== "certificate") return null;
    const closedPr = progress.closedPr ?? progress.key?.pr ?? null;
    if (closedPr != null) {
      const incomingPr = ship && hasShipEvidence(ship) ? (() => { try { return normalizeShipBinding(ship, { issue, head }).pr; } catch { return null; } })() : null;
      if (incomingPr != null && incomingPr !== closedPr) {
        return `PR number mismatch: ${scope} pass ${progress.pass} on ${head} was closed for PR #${closedPr}, not PR #${incomingPr}; run a new QA pass for PR #${incomingPr}`;
      }
      const savedPr = expected ? expectedShipPr(expected, issue, head) : null;
      if (savedPr != null && savedPr !== closedPr) {
        return `PR number mismatch: ${scope} pass ${progress.pass} on ${head} was closed for PR #${closedPr}, not PR #${savedPr}; run a new QA pass for PR #${savedPr}`;
      }
    }
    if (report === undefined) return null;
    return report && crypto.createHash("sha256").update(report).digest("hex") === progress.certificate ? null
      : `${scope}-report.json on ${head} is not the certificate pass ${progress.pass} was closed with`;
  }
  const last = progress.pauses?.at(-1);
  return `${scope} pass ${progress.pass ?? "?"} on ${head} is not finished${last ? ` (paused: ${last.reason})` : ""}; ` +
    "continue it from the first item without a result, or settle it with its saved report";
}

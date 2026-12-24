#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hasShipEvidence, verifyQaShipBinding } from './ship-certificate.mjs';
import { readQaRecipeFile } from './qa-recipe.mjs';
import { buildScreenCaptureDigest, compareScreens, readScreenDesign, SCREEN_NOISE, screenFindingKey, screenRemarkIssues, selectedScreenFiles } from './qa-screen.mjs';
import { digest as contentDigest } from './runtime.mjs';

const SOURCES = ['task', 'requirement', 'acceptance', 'design', 'heuristic', 'scenario'];
// MONO-520 (U1): a mockup item names its artboard, mode and kind. Only the expectations carry them;
// an item without `kind` keeps the rules it had before.
const KINDS = ['look', 'action', 'value', 'state'];
const MARKS = ['kind', 'artboard', 'mode', 'image', 'designIssue'];
// MONO-529: the marks bind only an item with `kind` on either side; kind-less items compare as in 0.58.
const sameMarks = (a, b) => (a?.kind === undefined && b?.kind === undefined) || MARKS.every(key => (a?.[key] ?? null) === (b?.[key] ?? null));
const REMARK_OUTCOMES = ['repeated', 'closed', 'not-rechecked'];
export const QA_MARKER = 'mono-qa certificate';
// The certificate a task report carries after its marker line.
export const reportCertificate = report => JSON.parse(report.certificate.slice(QA_MARKER.length).trim());
export const qaCaptureBindingsFile = reportFile => reportFile.replace(/-report\.json$/, '-screen-captures.json');

// Capture pins are host-written sidecar data. Version 6 reports carried their pins inline.
export function reportWithQaCaptures(report, reportFile) {
  const file = qaCaptureBindingsFile(reportFile);
  if (file === reportFile || typeof report.certificate !== 'string') return report;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile()) throw new Error(`qa certificate: capture pins must be a regular file: ${file}`);
    const pins = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pins.certificate === crypto.createHash('sha256').update(report.certificate).digest('hex'))
      return { ...report, screenCaptureDigests: pins.digests };
  }
  return report.launchId === undefined ? report : { ...report, screenCaptureDigests: undefined };
}
const text = value => typeof value === 'string' && value.trim().length > 0;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const need = (ok, message) => { if (!ok) throw new Error(`qa certificate: ${message}`); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function buildIdentity(build) {
  need(Array.isArray(build) && build.length > 0, 'project build must be nonempty');
  const issues = new Set();
  for (const entry of build) {
    need(object(entry) && text(entry.issue) && sha(entry.head), 'build requires issue and head');
    need(!issues.has(entry.issue), 'duplicate build issue');
    issues.add(entry.issue);
  }
  return JSON.stringify(build.map(({ issue, head }) => ({ issue, head })).sort((a, b) => a.issue.localeCompare(b.issue)));
}

function evidenceFile(file, root, label = 'evidenceRoot') {
  need(text(file) && path.isAbsolute(file), 'evidence path must be absolute');
  const actual = fs.realpathSync(file), parent = fs.realpathSync(root);
  need(actual.startsWith(parent + path.sep), `evidence escapes ${label}`);
  const stat = fs.statSync(actual);
  need(stat.isFile() && stat.size > 0 && (stat.mode & 0o444) !== 0, 'evidence must be a readable nonempty file');
  const fd = fs.openSync(actual, 'r');
  try { need(fs.readSync(fd, Buffer.alloc(1), 0, 1, 0) === 1, 'evidence cannot be opened'); }
  finally { fs.closeSync(fd); }
}

// A missing prior file is a broken carry-over, never «still waiting» (ENOENT means waiting at the gate).
function carryStep(message, fn) {
  try { return fn(); }
  catch (error) { throw new Error(`qa certificate: ${message}: ${error.message.replace(/^qa certificate: /, '')}`); }
}
const real = file => fs.realpathSync(file);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function headFolder(taskDir, head, message) {
  const folder = carryStep(message, () => real(path.join(taskDir, head)));
  need(folder === path.join(real(taskDir), head), `head folder ${head} must be a real folder inside qa/<KEY>/`);
  return folder;
}

// MONO-1135: a release check of a later build repeats only what failed or was touched, like a task's second pass.
const RECHECK_ONLY = 'recheck only for a task ship pass with purpose change or a given-version pass with purpose release';
const recheckAllowed = ({ scope, kind, recipeSource, mode, purpose }) => scope === 'task' && kind === 'behavior' && recipeSource !== 'file'
  && (mode === 'ship' && purpose === 'change' || mode === 'given-version' && purpose === 'release');

// MONO-484: the host writes `purpose` and the `recheck` block before the pass. Items marked
// `carriedFrom` keep the result and evidence of the head where they were last observed live.
function priorPass(cert, expected, ctx) {
  const block = expected.recheck;
  need(object(block) && sha(block.previousHead) && block.previousHead !== expected.head && Array.isArray(block.live)
    && (text(block.previousReport) && text(block.previousExpected) || text(block.previousProgress)),
  'recheck requires previousHead, live and either previousReport with previousExpected or previousProgress');
  need(!ctx.seen.has(block.previousHead), 'recheck chain repeats a head');
  const interrupted = block.previousReport === undefined;
  const prevDir = path.dirname(path.resolve(interrupted ? block.previousProgress : block.previousReport));
  need((interrupted ? path.basename(block.previousProgress) === 'task-progress.json'
    : path.basename(block.previousReport) === 'task-report.json' && path.basename(block.previousExpected) === 'task-expected.json'
      && path.dirname(path.resolve(block.previousExpected)) === prevDir) && path.basename(prevDir) === block.previousHead
    && path.basename(path.dirname(prevDir)) === expected.issue && path.basename(path.dirname(path.dirname(prevDir))) === 'qa',
  'previous report must be qa/<KEY>/<previousHead>/task-report.json of this task');
  const taskDir = path.dirname(prevDir);
  // Head folders are bound by real path: a symlinked head folder cannot point elsewhere.
  need(carryStep('previous QA folder missing', () => real(prevDir)) === path.join(real(taskDir), block.previousHead),
    'previous head folder must be a real folder inside qa/<KEY>/');
  if (ctx.taskDir) need(carryStep('previous QA folder missing', () => real(taskDir)) === carryStep('task QA folder missing', () => real(ctx.taskDir)),
    'previous report is outside qa/<KEY>/ of this task');
  const prev = interrupted ? interruptedPass(block, expected) : finishedPass(block, expected, ctx, taskDir);
  const live = new Set();
  // MONO-503: from the second pass a recheck names a short smoke set run live with the touched items.
  if (ctx.top) {
    need(Array.isArray(block.smoke) && block.smoke.length > 0 && block.smoke.every(id => expected.expectedItems.some(item => item.id === id)), 'recheck requires a nonempty smoke list of expected ids');
    for (const id of block.smoke) live.add(id);
  }
  for (const entry of block.live) {
    need(object(entry) && text(entry.id) && text(entry.reason) && expected.expectedItems.some(item => item.id === entry.id), 'recheck live entries need an expected id and reason');
    live.add(entry.id);
  }
  for (const item of prev.items) if (['failed', 'unverified'].includes(item.outcome)
    || provedByInvalid(path.join(taskDir, item.carriedFrom ?? block.previousHead), item)) live.add(item.id);
  for (const item of expected.expectedItems) {
    const old = prev.expectations.get(item.id);
    if (!old || old.source !== item.source || old.expectation !== item.expectation || !sameMarks(old, item)) live.add(item.id);
  }
  return { taskDir, live, items: new Map(prev.items.map(item => [item.id, item])), expectations: prev.expectations, previousHead: block.previousHead,
    successors: prev.successors };
}

function finishedPass(block, expected, ctx, taskDir) {
  const prevReport = carryStep('previous QA report missing', () => reportWithQaCaptures(
    JSON.parse(fs.readFileSync(block.previousReport, 'utf8')), block.previousReport));
  const prevExpected = carryStep('previous QA expectations missing', () => JSON.parse(fs.readFileSync(block.previousExpected, 'utf8')));
  need(object(prevExpected), 'previous expectations must be an object');
  // The prior pass keeps its own saved bindings; they must be this task, its head, ship and the same recipe.
  need(prevExpected.scope === 'task' && prevExpected.issue === expected.issue && prevExpected.head === block.previousHead
    && prevExpected.mode === expected.mode && prevExpected.recipeSource === expected.recipeSource && prevExpected.recipeSource !== 'file',
  `previous expectations must be a ${expected.mode} pass of this task and head with the same recipe source`);
  need(digest(expected.recipeDigest) && prevExpected.recipeDigest === expected.recipeDigest, 'recipe changed since the previous pass');
  // The prior pass is checked by the same rules, without a ship certificate for its head.
  // MONO-522: the earlier pass of the polish task is read by the same polish rules as this one.
  const prevCert = carryStep('previous QA report invalid', () => validate(prevReport, { ...prevExpected, ...(expected.polish === true ? { polish: true } : {}) },
    { skipShip: true, taskDir, seen: new Set([...ctx.seen, expected.head]) }));
  need(prevCert.kind === 'behavior', 'previous report has no item results');
  return { items: prevCert.items, successors: prevCert.successors,
    expectations: new Map(prevExpected.expectedItems.map(item => [item.id, item])) };
}

// MONO-1135: a pass interrupted before its report. Each item the host recorded with its evidence carries by the same
// rules as an item of a finished report; the rest of the list is checked live.
function interruptedPass(block, expected) {
  const progress = carryStep('previous QA progress missing', () => JSON.parse(fs.readFileSync(block.previousProgress, 'utf8')));
  need(progress?.issue === expected.issue && progress.head === block.previousHead && progress.scope === 'task'
    && progress.key?.pass === `task:${expected.mode}`, `previous progress must be a ${expected.mode} pass of this task and head`);
  need(progress.closedBy !== 'certificate', 'the previous pass is finished: carry from its report');
  need(progress.closedBy !== 'invalid', 'the previous pass was declared invalid');
  need(digest(expected.recipeDigest) && progress.key.recipe === expected.recipeDigest, 'recipe changed since the previous pass');
  const results = savedResults(progress);
  const items = Object.values(results).filter(entry => object(entry.item) && entry.result === 'passed' && entry.evidence?.length)
    .map(({ item, evidence, carriedFrom }) => ({ id: item.id, source: item.source, expectation: item.expectation, outcome: 'passed', evidence,
      ...(carriedFrom ? { carriedFrom } : {}) }));
  return { items, successors: [], expectations: new Map(items.map(({ id }) => [id, results[id].item])) };
}

// The results of a pass: recorded by the host, then the lines a GPT tester wrote as it decided each item. The host that
// ran that tester may be dead, so whoever continues the pass reads them. The last whole line of an item stands: a result
// without its evidence replaces an earlier one and is never carried.
export function savedResults(progress) {
  const results = { ...progress.results };
  let lines = [];
  try { lines = fs.readFileSync(progress.itemsFile, 'utf8').split('\n'); } catch { /* no such tester */ }
  for (const line of lines) {
    try {
      const { id, outcome, evidence, reason } = JSON.parse(line), item = progress.items.find(entry => entry.id === id);
      const proved = Array.isArray(evidence) && evidence.length > 0
        && evidence.every(name => typeof name === 'string' && path.isAbsolute(name) && fs.statSync(name, { throwIfNoEntry: false })?.size > 0);
      if (item) results[id] = { result: outcome, at: progress.startedAt, item, ...(proved ? { evidence } : {}), ...(reason ? { reason } : {}) };
    } catch { /* not a finished line */ }
  }
  return results;
}

// Evidence of a pass the host declared invalid proves nothing on any later build, however many builds carried it since:
// it is looked up in the folder of the head where the item was observed. A valid pass there that states the same clears it.
function provedByInvalid(dir, item) {
  let names = [], cert = null;
  try { names = fs.readdirSync(dir).filter(name => /^task-progress(-\d+)?\.json$/.test(name)); } catch { return false; }
  try { cert = reportCertificate(JSON.parse(fs.readFileSync(path.join(dir, 'task-report.json'), 'utf8'))); } catch { /* no report */ }
  const same = entry => entry && JSON.stringify(entry.evidence) === JSON.stringify(item.evidence);
  const passes = names.map(name => { try { return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return null; } })
    .filter(pass => pass && (same(savedResults(pass)[item.id]) || pass.pass === cert?.pass && same(cert.items?.find(entry => entry.id === item.id))));
  return passes.some(pass => pass.closedBy === 'invalid') && !passes.some(pass => pass.closedBy !== 'invalid');
}

// What a pass with a recheck block takes over at its start, by the rules its certificate is checked with.
export function carriedItems(expected, taskDir) {
  need(recheckAllowed(expected), RECHECK_ONLY);
  const prior = priorPass(null, expected, { taskDir, seen: new Set(), top: true });
  return [...prior.items.values()].filter(item => item.outcome === 'passed' && !prior.live.has(item.id)
    && expected.expectedItems.some(entry => entry.id === item.id))
    .map(({ id, evidence, carriedFrom = prior.previousHead }) => ({ id, evidence, carriedFrom }));
}

function carriedItem(item, prior, bound) {
  need(sha(item.carriedFrom), 'carriedFrom must be a head');
  need(!prior.live.has(item.id), `item ${item.id} must be checked live`);
  const old = prior.items.get(item.id);
  need(old && old.source === item.source && old.expectation === item.expectation
    && sameMarks(prior.expectations.get(item.id), bound), `carried item ${item.id} differs from the previous report`);
  need(old.outcome === item.outcome && (old.outcome === 'passed' || (old.outcome === 'excluded'
    && old.successor === item.successor && old.reason === item.reason)), `carried item ${item.id} was not green on the previous head`);
  need(item.carriedFrom === (old.carriedFrom ?? prior.previousHead), `carried item ${item.id} must name the head where it was observed`);
  need(JSON.stringify(item.evidence) === JSON.stringify(old.evidence) && item.evidence.length > 0, `carried item ${item.id} must keep its evidence`);
  const origin = headFolder(prior.taskDir, item.carriedFrom, `carried evidence of ${item.id} missing`);
  for (const file of item.evidence) carryStep(`carried evidence of ${item.id} missing`, () => evidenceFile(file, origin, 'the observed head folder'));
}

// Expected identity comes from the caller, never from the certificate being checked.
// `taskDir` is the host's qa/<KEY>/ folder; the gate passes it, the CLI derives it from the recheck block.
export function validateQaCertificate(report, expected, { taskDir, acceptedScreenRemarks, earlyShip = false, ship, requireShip = false } = {}) {
  return validate(report, expected, { skipShip: earlyShip, ship, requireShip, taskDir, acceptedScreenRemarks, seen: new Set(), top: true });
}

// Legacy gates also obtained Ship separately from the QA expectations. The
// install snapshot checks the QA pair. Admission still checks Ship on every use.
export function validateQaCertificateAtInstall(report, expected, taskDir) {
  return validate(report, expected, { skipShip: !hasShipEvidence(expected), taskDir, seen: new Set(), top: true });
}

// MONO-503: a bug is blocking (breaks an acceptance item, regresses a passing item, data, security,
// crash) or successor (filed as a new issue after merge, never holds it).
const BLOCKING = ['acceptance', 'regression', 'data', 'security', 'crash'];
const PROTECTED = ['task', 'requirement', 'acceptance', 'scenario'];
function triage(cert, expected, prior, before, screens) {
  const bugs = cert.bugs ?? [];
  need(Array.isArray(bugs), 'bugs must be an array');
  const items = new Map(cert.items.map(item => [item.id, item])), ids = new Set();
  const kinds = new Map(expected.expectedItems.map(item => [item.id, item.kind]));
  // Unmarked items keep any successor why, visual included, as in old certificates.
  const kinded = expected.expectedItems.some(item => item.kind !== undefined);
  // MONO-522 (U8): the final pass of the polish task holds on look like any task criterion.
  const polish = expected.polish === true;
  for (const bug of bugs) {
    need(object(bug) && text(bug.id) && !ids.has(bug.id) && text(bug.summary), 'bug requires a unique id and summary');
    ids.add(bug.id);
    need(['blocking', 'successor'].includes(bug.class), `bug ${bug.id} requires class blocking or successor`);
    need(bug.item === undefined || items.has(bug.item), `bug ${bug.id} names an unknown item`);
    need(bug.class === 'blocking' || !BLOCKING.includes(bug.why), `bug ${bug.id} with why ${bug.why} is a blocking bug, not a successor`);
    // MONO-520 (U3): a look item fails as a successor remark with why visual, never as acceptance or regression.
    const look = bug.item !== undefined && kinds.get(bug.item) === 'look';
    if (screens) need(bug.why !== 'visual', 'put look findings in the screen comparison with visible or a named noise kind');
    // MONO-529 (review 3): a pass with the polish duty defers nothing as visual, an item-less successor included.
    need(bug.why !== 'visual' || (bug.class === 'successor' && !polish && (look || kinds.get(bug.item) === undefined)),
      `bug ${bug.id} with why visual must be a successor on a look item${polish ? ' outside the polish task' : ''}`);
    need(!look || polish || bug.class === 'blocking' || bug.why === 'visual', `successor ${bug.id} on look item ${bug.item} requires why visual`);
    need(!look || polish || screens || !['acceptance', 'regression'].includes(bug.why), `look item ${bug.item} cannot hold as ${bug.why}; it is a visual remark`);
    if (bug.class === 'blocking') {
      need(BLOCKING.includes(bug.why), `blocking bug ${bug.id} requires why: ${BLOCKING.join(', ')}`);
      need(!['acceptance', 'regression'].includes(bug.why) || items.get(bug.item)?.outcome === 'failed',
        `blocking bug ${bug.id} must name the failed item it breaks`);
    }
  }
  const successorFor = id => bugs.some(bug => bug.class === 'successor' && bug.item === id);
  for (const item of cert.items) {
    // A failed look is always a visual remark, whatever its source; it is never in taskCriteria.
    if (item.outcome === 'failed' && kinds.get(item.id) === 'look' && !polish && !screens) { need(successorFor(item.id), `failed look item ${item.id} requires a visual remark`); continue; }
    need(!screens || item.outcome !== 'failed' || kinds.get(item.id) !== 'look' || !successorFor(item.id),
      `failed look item ${item.id} holds with the screen comparison`);
    if (item.outcome !== 'failed' || !successorFor(item.id)) continue;
    need(!PROTECTED.includes(item.source) && !expected.taskCriteria.includes(item.id), `failed acceptance item ${item.id} is a blocking bug`);
    // A baseline counts only for the same expectation: changed text under the same id is a new item.
    const same = old => old?.outcome === 'passed' && old.source === item.source && old.expectation === item.expectation;
    need(!(same(prior?.items.get(item.id)) || before.passed.some(old => old.id === item.id && same(old))),
      `item ${item.id} passed on the previous head: regression is a blocking bug`);
  }
  // In the polish pass a repeated remark is a defect still there: it holds like a failed look.
  const repeated = polish && expected.screenNoiseOnly !== true && (cert.remarks ?? []).some(entry => entry?.outcome === 'repeated');
  const holding = screens?.holding.length > 0 || repeated || bugs.some(bug => bug.class === 'blocking')
    || cert.items.some(item => (item.outcome === 'unverified' && item.standGap !== true) || (item.outcome === 'failed' && !successorFor(item.id)));
  if (screens?.holding.length) need(cert.verdict === 'failed', 'visible screen differences hold the QA verdict');
  if (cert.verdict === 'passed') need(!holding, `green verdict has a blocking bug, a failed or an unverified item${repeated ? ' or a repeated remark of the polish pass' : ''}`);
  else need(holding || !bugs.length, 'successor bugs alone cannot hold the verdict');
  // With kind, remarks and stand gaps alone never hold: such a pass is green.
  if ((kinded || screens) && cert.verdict !== 'passed') need(holding, `verdict ${cert.verdict} needs a holding item, bug or unverified result`);
  // Successors found on earlier heads stay listed in every second pass until the current pass sees their item
  // pass live or lists them in `resolved` ({head, id}).
  const resolved = cert.resolved ?? [];
  need(Array.isArray(resolved) && resolved.every(entry => object(entry) && sha(entry.head) && text(entry.id)), 'resolved entries need head and id');
  const marks = new Map(expected.expectedItems.map(item => [item.id, item]));
  // MONO-529 (finding 5): a successor keeps the pass number of the certificate that found it (bug ids repeat across
  // passes), so a remark of another pass never matches it when it is carried to a later head.
  const passOf = Number.isInteger(cert.pass) ? { pass: cert.pass } : {};
  const own = bugs.filter(bug => bug.class === 'successor').map(bug => ({ ...bug, head: cert.head, ...passOf, ...foundOn(items.get(bug.item), marks.get(bug.item)) }));
  const key = bug => JSON.stringify([bug.item ?? null, bug.summary]);
  const seen = new Set(own.map(key));
  const earlier = [...(prior?.successors ?? []), ...before.successors].filter(bug => !seen.has(key(bug)) && seen.add(key(bug))
    && !resolved.some(entry => entry.head === bug.head && entry.id === bug.id)
    && !(bug.item && items.get(bug.item)?.outcome === 'passed' && items.get(bug.item).carriedFrom === undefined));
  return [...earlier, ...own];
}

const HEAD = /^[a-f0-9]{40}$/;
function derivedTaskDir(expected) {
  const root = text(expected.evidenceRoot) ? path.resolve(expected.evidenceRoot) : '';
  return root && path.basename(root) === expected.head && path.basename(path.dirname(root)) === expected.issue
    && path.basename(path.dirname(path.dirname(root))) === 'qa' ? path.dirname(root) : null;
}

function screenEvidenceFolder(expected, taskDir) {
  const dir = taskDir ?? derivedTaskDir(expected);
  return dir ? headFolder(dir, expected.head, 'current head folder missing') : expected.evidenceRoot;
}
// MONO-503: from the second pass on a task the recheck block is mandatory; a full pass needs a recorded
// reason, and the full list at the final gate (`fullPass.final`) runs once per task. Returns the ids that passed
// on another head of this task, so a full second pass cannot call a regression a successor either.
function secondPass(expected, ctx, prior, enforce) {
  const passed = [], successors = [], found = { passed, successors };
  const taskDir = ctx.taskDir ?? prior?.taskDir ?? derivedTaskDir(expected);
  const full = expected.fullPass;
  need(full === undefined || (object(full) && text(full.reason) && [undefined, true].includes(full.final)), 'fullPass requires a reason');
  if (!taskDir || !fs.existsSync(taskDir)) return found;
  const others = fs.readdirSync(taskDir).filter(name => HEAD.test(name) && name !== expected.head
    && fs.existsSync(path.join(taskDir, name, 'task-report.json')));
  for (const name of others) {
    // Host-written reports of this task; an unreadable one is checked where it is carried, not here.
    try {
      const old = reportCertificate(JSON.parse(fs.readFileSync(path.join(taskDir, name, 'task-report.json'), 'utf8')));
      // Marks are optional (MONO-529): a missing or malformed expectations file never drops this report's history.
      let saved = []; try { const items = JSON.parse(fs.readFileSync(path.join(taskDir, name, 'task-expected.json'), 'utf8')).expectedItems; if (Array.isArray(items)) saved = items; } catch { /* marks unknown */ }
      const oldItems = new Map((old.items ?? []).map(item => [item?.id, item])), oldMarks = new Map(saved.map(item => [item?.id, item]));
      for (const item of old.items ?? []) if (item?.outcome === 'passed') passed.push(item);
      for (const bug of old.bugs ?? []) if (bug?.class === 'successor')
        successors.push({ ...bug, head: name, ...(Number.isInteger(old.pass) && old.pass > 0 ? { pass: old.pass } : {}),
          ...(bug.found ? {} : foundOn(oldItems.get(bug.item), oldMarks.get(bug.item))) });
    } catch { /* not a behavior report */ }
  }
  if (!others.length || !enforce) return found;
  need(expected.recheck !== undefined || full, 'second pass on this task requires a recheck block or fullPass.reason');
  if (full?.final) for (const name of others) {
    let saved; try { saved = JSON.parse(fs.readFileSync(path.join(taskDir, name, 'task-expected.json'), 'utf8')); } catch { continue; }
    need(saved?.fullPass?.final !== true, `final full pass already ran on head ${name}`);
  }
  return found;
}

function certificateScreens(cert, expected, ctx) {
  const inputs = expected.screenDesigns;
  if (inputs === undefined) {
    need(cert.screenComparison === undefined, 'screen comparison needs independently saved screenDesigns');
    return undefined;
  }
  need(Array.isArray(inputs) && inputs.length > 0 && Array.isArray(cert.screenComparison)
    && cert.screenComparison.length === inputs.length, 'each approved design needs a fresh screen comparison');
  const accepted = expected.screenAccepted ?? [];
  need(Array.isArray(accepted) && accepted.every(row => row?.status === 'принято'), 'invalid accepted screen remarks');
  if (ctx.acceptedScreenRemarks) {
    const key = row => JSON.stringify([row.issue ?? null, screenFindingKey(row)]);
    const saved = new Set(ctx.acceptedScreenRemarks.map(key));
    need(accepted.every(row => saved.has(key(row))), 'accepted screen remark is missing from the ledger');
  }
  const folder = ctx.screenFolder ?? screenEvidenceFolder(expected, ctx.taskDir);
  need(text(folder), 'screen comparison needs an evidence folder');
  need(Array.isArray(ctx.screenCaptureDigests) && ctx.screenCaptureDigests.length === inputs.length
    && cert.screenComparison.every((input, index) => ctx.screenCaptureDigests[index] === buildScreenCaptureDigest(input, folder)),
  'current screen evidence differs from the published QA captures');
  const sourceIssues = new Set(cert.scope === 'task' ? [expected.issue] : expected.build.map(row => row.issue));
  const observations = [...cert.screenComparison];
  const seenVersions = new Set();
  const results = { screens: [], holding: [], noise: [], accepted: [], notes: [] };
  const gaps = new Set(cert.items.filter(row => row.standGap === true && row.carriedFrom === undefined).map(row => row.id));
  const standGaps = expected.expectedItems.filter(row => gaps.has(row.id));
  for (const entry of inputs) {
    const design = readScreenDesign(entry?.manifest);
    const version = JSON.stringify([design.issue, design.images]);
    need(sourceIssues.has(design.issue) && entry.images === design.images && !seenVersions.has(version), 'approved screen design version/issue mismatch');
    seenVersions.add(version);
    const candidates = observations.filter(input => input?.images === design.images && (input.issue === undefined || input.issue === design.issue));
    need(candidates.length === 1, 'screen comparison must identify its approved version and source issue');
    observations.splice(observations.indexOf(candidates[0]), 1);
    const remarkIssues = screenRemarkIssues(design).filter(key => cert.scope === 'task' || sourceIssues.has(key));
    const relevant = accepted.filter(row => remarkIssues.includes(row.issue ?? expected.issue));
    const files = selectedScreenFiles(design, entry.files, { explicit: cert.scope === 'task' });
    const matchingGaps = cert.scope === 'project' ? standGaps.filter(row => row.designIssue === design.issue) : standGaps;
    const result = compareScreens(design, candidates[0], { head: cert.head, accepted: relevant, files, standGaps: matchingGaps, evidenceRoot: folder });
    for (const key of Object.keys(results)) results[key].push(...result[key]);
  }
  return results;
}

function validate(report, expected, ctx) {
  need(object(expected), 'expected identity required');
  const raw = report?.certificate;
  need(typeof raw === 'string' && raw.startsWith(QA_MARKER + '\n'), 'one marker required');
  const cert = reportCertificate(report);
  need(object(cert), 'JSON object required');
  delete cert.screens;
  delete cert.screenNoiseOnly;
  need(['task', 'project'].includes(cert.scope) && cert.scope === expected.scope, 'scope mismatch');
  const target = cert.scope === 'task' ? 'issue' : 'project';
  need(text(cert[target]) && text(expected[target]) && cert[target] === expected[target], `${target} mismatch`);
  need(sha(cert.head) && sha(cert.base) && cert.head === expected.head && cert.base === expected.base, 'head/base mismatch');
  need(['passed', 'failed', 'unverified'].includes(cert.verdict), 'verdict required');
  // MONO-521 (U6): the pass number the host gave at the start of the pass; it closes that pass's progress file.
  // MONO-529 (review 3): kind-less expectations read a certificate as 0.58 did, where `pass` and `standGap` were free
  // extension fields: a pass that is not a positive integer is read as absent, `standGap: false` as no stand gap.
  const legacy = !(Array.isArray(expected.expectedItems) && expected.expectedItems.some(item => item?.kind !== undefined));
  if (legacy && cert.pass !== undefined && !(Number.isInteger(cert.pass) && cert.pass > 0)) delete cert.pass;
  // `standGap` is a 0.59 mark of items with kind: a kind-less report keeps 0.58 verdicts, whatever the field says.
  if (legacy && Array.isArray(cert.items)) for (const item of cert.items) if (object(item)) delete item.standGap;
  // MONO-529 (review 4): `remarks` was a free field in 0.58 too: a kind-less pass handed no remark ignores any value of it.
  if (legacy && !(Array.isArray(expected.remarks) && expected.remarks.length) && cert.remarks !== undefined) delete cert.remarks;
  need(cert.pass === undefined || (Number.isInteger(cert.pass) && cert.pass > 0), 'pass must be a positive integer');
  // MONO-522 (U8): main-final checks the current main SHA without a ship certificate or PR; only the polish closure.
  need(['ship', 'given-version', 'main-final'].includes(cert.mode), 'mode required');
  need(['config', 'registry', 'file'].includes(cert.recipeSource), 'recipeSource required');
  need(cert.mode === expected.mode && cert.recipeSource === expected.recipeSource, 'mode/recipe source mismatch');
  if (cert.recipeSource === 'file') readQaRecipeFile(expected.recipeFile);
  need(expected.polish === undefined || typeof expected.polish === 'boolean', 'polish must be a boolean');
  need(expected.screenNoiseOnly === undefined || expected.screenNoiseOnly === true && expected.polish === true,
    'screenNoiseOnly requires the polish duty');
  const gateEligible = cert.recipeSource !== 'file' && (cert.mode === 'ship' || (cert.mode === 'main-final' && expected.polish === true));
  need(typeof cert.gateEligible === 'boolean' && cert.gateEligible === gateEligible, 'gateEligible mismatch');
  if (cert.mode === 'ship' && !ctx.skipShip) {
    verifyQaShipBinding(expected, ctx.ship, { issue: expected.issue, head: expected.head }, { requireIncoming: ctx.requireShip });
  }
  if (cert.scope === 'project') need(buildIdentity(cert.build) === buildIdentity(expected.build), 'project build changed');
  need(['behavior', 'no-behavior'].includes(cert.kind) && cert.kind === expected.kind, 'kind mismatch');
  need(expected.purpose === undefined || ['change', 'release', 'acceptance'].includes(expected.purpose), 'purpose must be change, release or acceptance');
  if (expected.recheck !== undefined) need(recheckAllowed(expected), RECHECK_ONLY);
  need(!(expected.fullPass && expected.recheck), 'recheck and fullPass exclude each other');
  need(Array.isArray(expected.expectedItems) && expected.expectedItems.every(item => object(item) && text(item.id)
    && text(item.expectation) && SOURCES.includes(item.source))
    && new Set(expected.expectedItems.map(item => item.id)).size === expected.expectedItems.length, 'unique expectation list required');
  for (const item of expected.expectedItems) if (item.kind !== undefined)
    need(KINDS.includes(item.kind) && text(item.artboard) && text(item.mode), `item ${item.id} requires kind look, action, value or state with artboard and mode`);
  const remarks = expected.remarks ?? [];
  need(Array.isArray(remarks) && remarks.every(remark => object(remark) && text(remark.id))
    && new Set(remarks.map(remark => remark.id)).size === remarks.length, 'remarks need unique ids');
  if (expected.screenNoiseOnly) need(cert.kind === 'behavior' && remarks.every(row => SCREEN_NOISE.includes(row.kind)),
    'screenNoiseOnly expects only reported screen noise');
  const expectations = new Map(expected.expectedItems.map(item => [item.id, item]));
  need(!(cert.kind === 'no-behavior' && expected.expectedItems.some(item => item.source === 'scenario')), 'scenario cannot use no-behavior');
  // MONO-522 (U8): the polish pass checks every artboard; it is never short and always has look items.
  const legacyPolish = expected.polish === true && expected.screenNoiseOnly !== true;
  if (legacyPolish && cert.scope === 'task') need(cert.kind === 'behavior' && expected.expectedItems.some(item => item.kind === 'look'),
    'the polish pass needs a behavior pass with look items of every artboard');
  if (cert.kind === 'no-behavior') {
    need(cert.scope === 'task' && text(cert.reason), 'no-behavior requires task and reason');
    need(cert.items === undefined && cert.bugs === undefined, 'no-behavior cannot replace item results');
    need(!remarks.length && expected.expectedItems.every(item => item.kind === undefined), 'open remarks and mockup items need a behavior pass');
    need(expected.screenDesigns === undefined && cert.screenComparison === undefined, 'screen comparison needs a behavior pass');
    return { ...cert, gateEligible, successors: [], openRemarks: [] };
  }
  need(Array.isArray(cert.items) && cert.items.length > 0, 'items must be nonempty');
  need(text(expected.evidenceRoot), 'evidenceRoot required');
  need(expected.expectedItems.length > 0, 'unique expectation list required');
  need(Array.isArray(expected.taskCriteria) && expected.taskCriteria.every(id => expectations.has(id)), 'taskCriteria must be bound to expectations');
  // MONO-520 (U1): action, value and state hold as task criteria; look never does, except in the final pass of the
  // polish task (MONO-522, U8), where every mockup item, look included, is a task criterion.
  for (const item of expected.expectedItems) if (item.kind !== undefined)
    need(expected.taskCriteria.includes(item.id) === (item.kind !== 'look' || legacyPolish),
      `${item.kind} item ${item.id} ${item.kind === 'look' && !legacyPolish ? 'cannot be' : 'must be'} in taskCriteria`);
  const prior = expected.recheck === undefined ? null : priorPass(cert, expected, ctx);
  if (expected.fullPass !== undefined) need(cert.scope === 'task' && cert.kind === 'behavior', 'fullPass only for a task pass');
  const ids = new Set();
  for (const item of cert.items) {
    need(object(item) && text(item.id) && !ids.has(item.id) && text(item.expectation), 'unique item id and expectation required');
    ids.add(item.id);
    need(SOURCES.includes(item.source), 'item source required');
    const bound = expectations.get(item.id);
    need(bound && bound.source === item.source && bound.expectation === item.expectation
      && (bound.kind === undefined || MARKS.every(key => item[key] === undefined || item[key] === bound[key])), 'expectation text or source changed/mismatch');
    need(item.source !== 'scenario' || item.outcome !== 'excluded', 'scenario cannot be excluded');
    need(['passed', 'failed', 'unverified', 'excluded'].includes(item.outcome), 'item outcome required');
    need(Array.isArray(item.evidence), 'item evidence required');
    // MONO-520 (U6a): the stand cannot reach a look or state the recipe has no way to; it never holds.
    if (item.standGap !== undefined) need(item.standGap === true && item.outcome === 'unverified' && ['look', 'state'].includes(bound.kind)
      && item.evidence.length > 0, `standGap only on an unverified look or state item with the recipe and reseed log as evidence (${item.id})`);
    if (item.carriedFrom !== undefined) {
      need(prior, 'carried items require a recheck block with purpose change');
      carriedItem(item, prior, bound);
    } else {
      for (const file of item.evidence) evidenceFile(file, expected.evidenceRoot);
      if (prior) {
        const current = headFolder(prior.taskDir, expected.head, 'current head folder missing');
        for (const file of item.evidence) evidenceFile(file, current, 'the current head folder');
      }
    }
    if (item.outcome === 'excluded') {
      need(item.evidence.length > 0, 'excluded requires evidence of instability on main');
      need(item.source !== 'task' && !expected.taskCriteria.includes(item.id), 'task acceptance cannot be excluded');
      need(text(item.reason) && typeof item.successor === 'string' && /^https:\/\/linear\.app\/[^\s]+\/issue\/[^\s]+$/.test(item.successor), 'excluded requires reason and successor issue link');
    } else if (item.outcome === 'passed') need(item.evidence.length > 0, 'passed item without evidence must be failed');
    else need(text(item.reason), 'failed/unverified requires reason');
  }
  need(Array.isArray(expected.expectedItems) && expected.expectedItems.length > 0
    && expected.expectedItems.length === ids.size && expected.expectedItems.every(item => ids.has(item.id)), 'expectation list missing or incomplete');
  remarkOutcomes(cert, remarks, expected.evidenceRoot, expected.polish === true);
  const passedBefore = ctx.top && cert.scope === 'task' && cert.mode === 'ship' && cert.recipeSource !== 'file'
    ? secondPass(expected, ctx, prior, !['release', 'acceptance'].includes(expected.purpose)) : { passed: [], successors: [] };
  const screens = certificateScreens(cert, expected, { ...ctx, screenCaptureDigests: report.screenCaptureDigests });
  const successors = triage(cert, expected, prior, passedBefore, screens);
  const marked = cert.items.map(item => ({ ...item, ...marksOf(expectations.get(item.id)) }));
  return { ...cert, items: marked, gateEligible, successors, openRemarks: remarks,
    ...(screens ? { screens } : {}), ...(expected.polish === true ? { polish: true } : {}),
    ...(expected.screenNoiseOnly ? { screenNoiseOnly: true } : {}) };
}
const marksOf = item => Object.fromEntries(MARKS.filter(key => item?.[key] !== undefined).map(key => [key, item[key]]));
// MONO-520 (U7): what a successor's item looked like on the build where it was found, kept with the successor.
const foundOn = (item, marked = item) => ({ found: { ...marksOf(marked), expected: item?.expectation ?? null,
  actual: item?.reason ?? null, evidence: Array.isArray(item?.evidence) ? item.evidence : [] } });

// MONO-520 (U4): every open remark handed to the pass gets an outcome; none is dropped silently.
function remarkOutcomes(cert, remarks, evidenceRoot, polish = false) {
  const outcomes = cert.remarks ?? [];
  need(Array.isArray(outcomes) && outcomes.every(entry => object(entry) && text(entry.id) && REMARK_OUTCOMES.includes(entry.outcome))
    && new Set(outcomes.map(entry => entry.id)).size === outcomes.length, `remark outcomes need a unique id and ${REMARK_OUTCOMES.join(', ')}`);
  for (const remark of remarks) need(outcomes.some(entry => entry.id === remark.id), `open remark ${remark.id} has no outcome`);
  for (const entry of outcomes) {
    need(remarks.some(remark => remark.id === entry.id), `remark ${entry.id} was not handed to this pass`);
    need(entry.evidence === undefined || Array.isArray(entry.evidence), `remark ${entry.id} evidence must be a list`);
    need(entry.outcome !== 'closed' || entry.evidence?.length > 0, `closed remark ${entry.id} requires evidence`);
    // MONO-522 (U13): the polish pass checks every artboard, so each remark is repeated or closed; only a remark the
    // stand could not reach (standGap) may stay not rechecked again, with its reason, and stays in the report.
    if (polish && entry.outcome === 'not-rechecked') need(remarks.find(remark => remark.id === entry.id)?.standGap === true && text(entry.reason),
      `the polish pass must repeat or close remark ${entry.id}; not-rechecked only for a stand gap with its reason`);
    for (const file of entry.evidence ?? []) evidenceFile(file, evidenceRoot);
  }
}

// MONO-529 (finding 5): the finding a remark was recorded from: its `bug`, `scope` and `pass`, or, for a ledger entry
// written before those fields, the parts of its certificate remark id V-<head12>[-project][-p<pass>]-<bug>. A remark
// with neither (a screen check remark) is a finding of its own: null.
export function findingOf(remark) {
  if (remark?.bug !== undefined && remark.bug !== null)
    return { bug: remark.bug, scope: remark.scope ?? 'task', pass: Number.isInteger(remark.pass) ? remark.pass : null };
  const parts = typeof remark?.id === 'string' && (remark.source === undefined || remark.source === 'qa')
    ? /^V-[0-9a-f]{12}(-project)?(?:-p([1-9][0-9]*))?-(.+)$/.exec(remark.id) : null;
  return parts ? { bug: parts[3], scope: parts[1] ? 'project' : 'task', pass: parts[2] ? Number(parts[2]) : null } : null;
}

// MONO-520 (U7): the four lists of a validated certificate, for any verdict; old certificates read as they are.
// `separate` keeps the other successors and excluded items: each becomes its own task with its link.
export function qaLists(cert, remarks = cert?.openRemarks ?? [], { kinded: newRules } = {}) {
  const lists = { passed: [], holding: [], polish: [], standGap: [], separate: [] };
  if (!object(cert) || !Array.isArray(cert.items)) return lists;
  if (cert.screens) {
    const screenRow = row => ({ ...row, item: `screen:${contentDigest([row.issue, row.image, row.kind ?? null, screenFindingKey(row)])}`,
      actual: row.description, head: cert.head });
    lists.holding.push(...cert.screens.holding.map(screenRow));
    lists.screenNotes = [...cert.screens.noise, ...cert.screens.notes, ...cert.screens.accepted.map(row => ({ ...row, status: 'принято' }))].map(screenRow);
  }
  const bugs = Array.isArray(cert.bugs) ? cert.bugs : [];
  const successors = Array.isArray(cert.successors) ? cert.successors
    : bugs.filter(bug => bug.class === 'successor').map(bug => ({ ...bug, head: cert.head }));
  const items = new Map(cert.items.map(item => [item.id, item]));
  const row = (item, extra = {}) => ({ item: item.id, ...marksOf(item), expected: item.expectation, actual: item.actual ?? item.reason ?? null,
    evidence: item.evidence ?? [], head: cert.head,
    ...(item.carriedFrom ? { carriedFrom: item.carriedFrom, basis: 'не задет правкой' } : {}), ...extra });
  const covered = id => bugs.some(bug => bug.class === 'successor' && bug.item === id);
  // MONO-529: only a pass on the new rules (items with kind, or a build the gate knows is on them) sends visual
  // successors «в доводку»; without kind a visual successor stays its own task, as in 0.58.
  const kinded = newRules ?? cert.items.some(item => item?.kind !== undefined);
  for (const item of cert.items) {
    if (item.outcome === 'passed') lists.passed.push(row(item));
    else if (item.outcome === 'unverified' && item.standGap === true) lists.standGap.push(row(item));
    else if (item.outcome === 'excluded') lists.separate.push(row(item, { link: item.successor }));
    else if (!(item.outcome === 'failed' && (covered(item.id)
      || item.kind === 'look' && item.image && cert.screens?.holding.some(entry => entry.image === item.image
        && (item.designIssue === undefined || entry.issue === item.designIssue))))) {
      const bug = bugs.find(entry => entry.class === 'blocking' && entry.item === item.id);
      lists.holding.push(row(item, bug ? { bug: bug.id, why: bug.why, summary: bug.summary } : {}));
    }
  }
  for (const bug of bugs) if (bug.class === 'blocking' && !lists.holding.some(entry => entry.bug === bug.id))
    lists.holding.push({ item: bug.item ?? bug.id, bug: bug.id, why: bug.why, expected: items.get(bug.item)?.expectation ?? null,
      actual: bug.summary, evidence: items.get(bug.item)?.evidence ?? [], head: cert.head });
  for (const bug of successors) {
    // Every successor row shows the item as it was found on its own build (`found`), never the current item.
    const seen = bug.found ?? foundOn(bug.head === cert.head ? items.get(bug.item) : undefined).found;
    // This pass's own rows carry its pass number: bug ids repeat across passes of one build too.
    const own = Number.isInteger(bug.pass) ? { pass: bug.pass } : bug.head === cert.head && Number.isInteger(cert.pass) ? { pass: cert.pass } : {};
    (bug.why === 'visual' && kinded ? lists.polish : lists.separate).push({ item: bug.item ?? bug.id, ...marksOf(seen), bug: bug.id,
      expected: seen.expected ?? null, actual: seen.actual ?? bug.summary, summary: bug.summary, evidence: seen.evidence ?? [], head: bug.head, ...own });
  }
  // MONO-529 (finding 5): an outcome applies only to the row of the same finding: the remark names the bug it was
  // recorded from (`bug`, with `scope` and `pass` when known) on the build where it was found. A remark without a bug (a
  // screen check remark) is its own finding and never removes or absorbs a bug row, even on the same item and build.
  // Closed removes the row, repeated with fresh evidence moves it to this build.
  const outcomes = new Map((Array.isArray(cert.remarks) ? cert.remarks : []).map(entry => [entry.id, entry]));
  const known = value => value !== undefined && value !== null;
  for (const remark of Array.isArray(remarks) ? remarks : []) {
    const outcome = outcomes.get(remark.id), finding = findingOf(remark);
    const same = entry => Boolean(finding) && entry.bug === finding.bug && entry.head === remark.head && finding.scope === (cert.scope ?? 'task')
      && (!known(finding.pass) || !known(entry.pass) || entry.pass === finding.pass) && (!known(remark.item) || entry.item === remark.item);
    const index = lists.polish.findIndex(entry => !entry.remark && same(entry));
    if (outcome?.outcome === 'closed') { if (index >= 0) lists.polish.splice(index, 1); continue; }
    const fresh = outcome?.outcome === 'repeated' && outcome.evidence?.length > 0;
    const base = index >= 0 ? lists.polish[index] : { item: remark.item ?? remark.id, ...marksOf(remark),
      expected: remark.expected ?? null, actual: remark.actual ?? null, evidence: remark.evidence ?? [], head: remark.head ?? null };
    const entry = { ...base, remark: remark.id, outcome: outcome?.outcome ?? null,
      ...(fresh ? { evidence: outcome.evidence, head: cert.head } : {}), ...(outcome?.outcome === 'repeated' ? { seenOn: cert.head } : {}) };
    if (cert.screenNoiseOnly) { (lists.screenNotes ??= []).push({ ...entry, kind: remark.kind, screen: remark.screen, point: remark.point }); continue; }
    // MONO-522: in the polish pass a repeated remark holds, so it is listed as holding.
    if (cert.polish === true && outcome?.outcome === 'repeated') { if (index >= 0) lists.polish.splice(index, 1); lists.holding.push(entry); continue; }
    // MONO-522 (U13): a stand gap handed to the polish pass and still out of reach stays «не проверено стендом».
    if (remark.standGap === true && outcome?.outcome !== 'repeated') { lists.standGap.push({ ...entry, reason: outcome?.reason ?? null }); continue; }
    if (index >= 0) lists.polish[index] = entry; else lists.polish.push(entry);
  }
  return lists;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [reportFile, expectedFile, ...extra] = process.argv.slice(2);
    need(reportFile && expectedFile && extra.length === 0, 'usage: qa-certificate.mjs <report.json> <expected.json>');
    const draft = JSON.parse(fs.readFileSync(reportFile));
    const expected = JSON.parse(fs.readFileSync(expectedFile));
    let report = Object.hasOwn(draft, 'screenCaptureDigests') ? draft : reportWithQaCaptures(draft, reportFile);
    let screenFolder;
    if (report.screenCaptureDigests === undefined && Array.isArray(expected?.screenDesigns)
      && typeof report.certificate === 'string' && report.certificate.startsWith(QA_MARKER + '\n')) {
      const draftCert = reportCertificate(report);
      if (draftCert?.head === expected.head && sha(expected.head) && Array.isArray(draftCert.screenComparison)) {
        screenFolder = screenEvidenceFolder(expected);
        report = { ...report, screenCaptureDigests: draftCert.screenComparison.map(input => buildScreenCaptureDigest(input, screenFolder)) };
      }
    }
    const cert = validate(report, expected, { screenFolder, seen: new Set(), top: true });
    console.log(JSON.stringify({ valid: true, verdict: cert.verdict, gateEligible: cert.gateEligible }));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

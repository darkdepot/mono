import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computedGateEligible, validateQaCertificate, qaLists, reportCertificate, reportWithQaCaptures } from './qa-certificate.mjs';
import { qaRecipeSource, qaBeforeMerge, QA_REGISTRY as registry } from './qa-recipe.mjs';
import { normalizeExpected, openPassReason, newRulesBuild } from './qa-progress.mjs';
import { atomicJson, canonical } from './runtime.mjs';
import { withStateMutex, withTaskMutex, withTaskMutexes } from './qa-mutex.mjs';
import { acceptedScreenPassRemarks, polishRemarks, screenPassRoundStatus } from './qa-remarks.mjs';
import { screenHoldingDetails } from './qa-screen.mjs';
import { qaPassFolder, requireQaPublication } from './qa-publication.mjs';

const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const need = (ok, message) => { if (!ok) throw new Error(`QA: ${message}`); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const kinded = items => Array.isArray(items) && items.some(item => item?.kind !== undefined);

export { qaRecipeSource };
const POLISH_LABEL = 'Доводка';

export const TESTER_LINES = {
  'on-request': 'тестировщик по запросу',
  setup: 'тестировщик ещё не настроен',
  ask: 'тестировщик не включён, нужен ответ владельца',
  off: 'владелец отключил тестировщика',
  release: 'тестировщик проверит выпуск целиком',
  'no-risk': 'риск задачи не записан, тестировщик проверит её в выпуске',
};
export const RISK_LEVELS = ['tiny', 'standard', 'deep', 'risky'];
const ORDINARY_RISKS = ['tiny', 'standard', 'deep'];

export function parseRisk(value, label = 'risk') {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && RISK_LEVELS.includes(value)) return value;
  throw new Error(`QA: invalid ${label}: ${value} (expected ${RISK_LEVELS.join(', ')})`);
}
export function stricterRisk(...values) {
  let best = -1;
  for (const value of values) {
    const idx = RISK_LEVELS.indexOf(value);
    if (idx > best) best = idx;
  }
  return best >= 0 ? RISK_LEVELS[best] : null;
}

export function issueRiskFile(root, issue) {
  return path.join(root, 'qa', issue, 'risk.json');
}

export function recordIssueRisk({ root, issue, risk, pr = null, release = false }) {
  const resolvedRoot = typeof root === 'string' && root.trim() ? path.resolve(root) : null;
  const parsedRisk = parseRisk(risk);
  if (!resolvedRoot || !issue || !parsedRisk) return null;
  const file = issueRiskFile(resolvedRoot, issue);
  return withTaskMutex(resolvedRoot, issue, () => {
    let prior = null;
    try { prior = read(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`QA: risk.json unreadable for ${issue} (${file}): ${error.message}`);
    }
    if (prior !== null && (typeof prior !== 'object' || Array.isArray(prior))) {
      throw new Error(`QA: risk.json invalid for ${issue} (${file})`);
    }
    const priorRisk = parseRisk(prior?.risk, `saved risk in ${file}`);
    const nextRisk = stricterRisk(priorRisk, parsedRisk);
    const nonReleaseRisky = Boolean(
      prior?.nonReleaseRisky === true ||
      (priorRisk === 'risky' && prior?.release !== true) ||
      (parsedRisk === 'risky' && release !== true),
    );
    const next = {
      issue,
      risk: nextRisk,
      ...(Number.isInteger(pr) && pr > 0 ? { pr } : Number.isInteger(prior?.pr) ? { pr: prior.pr } : {}),
      ...(release === true || prior?.release === true ? { release: true } : {}),
      ...(nonReleaseRisky ? { nonReleaseRisky: true } : {}),
      at: Date.now(),
    };
    atomicJson(file, next);
    return next;
  });
}

// MONO-1135, MONO-1480, MONO-1485: the risk the host recorded at launch, on the issue (survives head changes),
// or in gate.json. Stored risk values are validated strictly; when sources disagree, the strictest wins.
export function recordedRisk(root, issue, head = null) {
  const resolvedRoot = typeof root === 'string' && root.trim() ? path.resolve(root) : root;
  let entry = null, pins = null, issueRisk = null, gate = null;
  try { entry = read(path.join(resolvedRoot, 'workers.json'))?.[issue] ?? null; } catch { /* corrupt/missing workers.json falls back to dispatch pins */ }
  const explicitPins = typeof entry?.pins?.file === 'string' && entry.pins.file.trim() ? entry.pins.file.trim() : null;
  const expectedDigest = typeof entry?.pins?.digest === 'string' && /^[a-f0-9]{64}$/i.test(entry.pins.digest) ? entry.pins.digest.toLowerCase() : null;
  if (explicitPins && expectedDigest) {
    let bytes;
    try { bytes = fs.readFileSync(explicitPins); }
    catch (error) { throw new Error(`QA: pinned launch settings unreadable for ${issue} (${explicitPins}): ${error.code ?? error.message}`); }
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedDigest) throw new Error(`QA: pinned launch settings digest mismatch for ${issue} (${explicitPins})`);
    try { pins = JSON.parse(bytes.toString('utf8')); }
    catch (error) { throw new Error(`QA: pinned launch settings invalid JSON for ${issue} (${explicitPins}): ${error.message}`); }
  } else {
    try { pins = read(recordedPinsFile(resolvedRoot, issue, entry)); } catch { /* an entry marked risky still waits */ }
  }
  if (resolvedRoot && issue) {
    const rf = issueRiskFile(resolvedRoot, issue);
    try { issueRisk = read(rf); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`QA: risk.json unreadable for ${issue} (${rf}): ${error.message}`);
    }
    if (issueRisk !== null && (typeof issueRisk !== 'object' || Array.isArray(issueRisk))) {
      throw new Error(`QA: risk.json invalid for ${issue} (${rf})`);
    }
  }
  if (resolvedRoot && issue && sha(head)) {
    const gf = gateFile(resolvedRoot, issue, head);
    try { gate = read(gf); }
    catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`QA: gate.json unreadable for ${issue} (${gf}): ${error.message}`);
    }
    if (gate !== null && (typeof gate !== 'object' || Array.isArray(gate))) {
      throw new Error(`QA: gate.json invalid for ${issue} (${gf})`);
    }
  }
  const entryRisk = parseRisk(entry?.risk, `saved workers.json risk for ${issue}`);
  const pinsRisk = parseRisk(pins?.risk, `saved pins.json risk for ${issue}`);
  const issueRiskVal = parseRisk(issueRisk?.risk, `saved risk.json risk for ${issue}`);
  const gateRiskVal = parseRisk(gate?.risk, `saved gate.json risk for ${issue}`);
  const nonReleaseRisky = Boolean(
    (entryRisk === 'risky' && pins?.release !== true) ||
    (pinsRisk === 'risky' && pins?.release !== true) ||
    issueRisk?.nonReleaseRisky === true ||
    (issueRiskVal === 'risky' && issueRisk?.release !== true) ||
    (gateRiskVal === 'risky' && gate?.release !== true),
  );
  return {
    risk: stricterRisk(entryRisk, pinsRisk, issueRiskVal, gateRiskVal),
    release: pins?.release === true || issueRisk?.release === true || gate?.release === true,
    nonReleaseRisky,
    modelRoutes: entry?.modelRoutes ?? pins?.modelRoutes ?? null,
  };
}
function recordedPinsFile(root, issue, entry) {
  if (typeof entry?.pins?.file === 'string' && entry.pins.file.trim()) return entry.pins.file;
  if (Number.isSafeInteger(entry?.attempt) && entry.attempt > 0) {
    const attemptPins = path.join(root, 'dispatch', `${issue}-a${entry.attempt}`, 'pins.json');
    if (fs.existsSync(attemptPins)) return attemptPins;
  }
  return lastPinsFile(root, issue);
}
function taskTesterMode(root, issue, { head, risk, release } = {}) {
  const requested = parseRisk(risk);
  const recorded = recordedRisk(root, issue, head);
  if (recorded.nonReleaseRisky) return 'gate';
  if (release === true) return 'release';
  if (recorded.risk === 'risky') return 'gate';
  if (recorded.release && requested !== 'risky') return 'release';
  const effective = stricterRisk(requested, recorded.risk);
  return effective === 'risky' ? 'gate' : ORDINARY_RISKS.includes(effective) ? 'release' : 'no-risk';
}
function lastPinsFile(root, issue) {
  const attempts = fs.readdirSync(path.join(root, 'dispatch')).filter(name => name.startsWith(`${issue}-a`))
    .map(name => Number(name.slice(issue.length + 2)))
    // A dispatch that failed while being prepared leaves a folder without pins.
    .filter(attempt => Number.isSafeInteger(attempt) && attempt > 0 && fs.existsSync(path.join(root, 'dispatch', `${issue}-a${attempt}`, 'pins.json')));
  return path.join(root, 'dispatch', `${issue}-a${Math.max(...attempts)}`, 'pins.json');
}
// How the tester stands before merge for this product and attempt: `gate` (recipe, switch on, risky and not a release),
// `release` (ordinary risk or pack release: checked at release), `no-risk` (no host-recorded risk: checked at release),
// `on-request` (switched off before merge), `off` (the owner declined QA), `ask` (no recipe and no answer yet) or
// `setup` (the owner agreed, the agent composes the recipe). A product with a recipe already has the owner's consent.
export function testerMode(config, { root, issue, head, risk, release } = {}) {
  const parsedRisk = parseRisk(risk);
  const recipe = qaRecipeSource(config);
  if (config.qa?.enabled === false) return 'off';
  if (!qaBeforeMerge(config)) return 'on-request';
  if (!recipe) return config.qa?.enabled === true ? 'setup' : 'ask';
  return taskTesterMode(root, issue, { head, risk: parsedRisk, release });
}

// MONO-484: a pass is bound to the effective recipe, not only to its source category.
// Gate switches (enabled, beforeMerge, earlyStart, screenCheck) are not part of the recipe.
export function qaRecipeDigest(config) {
  const source = qaRecipeSource(config);
  if (!source) throw new Error('QA: no recipe to fingerprint');
  let recipe;
  if (source === 'config') {
    // MONO-528 (U1): declared simulator seats are not the recipe either; forbiddenActions and the rest are.
    const { enabled, beforeMerge, earlyStart, screenCheck, seats, ...rest } = config.qa;
    recipe = canonical(rest);
  } else {
    const lines = fs.readFileSync(registry, 'utf8').split('\n');
    const start = lines.indexOf(`<!-- mono-qa product: ${config.projectName} -->`);
    let end = lines.findIndex((line, index) => index > start && /^## /.test(line));
    recipe = lines.slice(start, end === -1 ? undefined : end).join('\n');
  }
  return crypto.createHash('sha256').update(`${source}\n${recipe}`).digest('hex');
}

// This host-owned state is refreshed from Linear/GitHub before merge and install.
// Expectations are saved before QA; certificates cannot choose their own inputs.
// MONO-522 (U8): `mode: 'main-final'` checks the polish task on the current main SHA without a ship certificate or PR.
export const MOBILE_RELEASE_LINE = 'мобильный выпуск решает владелец';
export const QA_PUBLICATION_PENDING_LINE = 'отчёт тестировщика или видео ещё не опубликованы в Linear, опубликуйте';
export const qaPublicationFields = pending => Array.isArray(pending) && pending.length
  ? { publicationPending: pending, qaPublicationPending: QA_PUBLICATION_PENDING_LINE } : {};
const gateFile = (root, issue, head) => path.join(root, 'qa', issue, head, 'gate.json');

function targetPublicationDebt({ root, issue, head, scope, mode = 'ship', state }) {
  try {
    const dir = qaPassFolder(root, issue, head), reportFile = path.join(dir, `${scope}-report.json`);
    if (!fs.existsSync(path.join(dir, `${scope}-launch.json`)) || !fs.existsSync(reportFile)) return null;
    const bytes = fs.readFileSync(reportFile), report = JSON.parse(bytes), cert = reportCertificate(report);
    let expected = null;
    try { expected = read(path.join(dir, `${scope}-expected.json`)); } catch {}
    if (expected?.mode !== undefined && cert?.mode !== expected.mode) return null;
    if (expected?.recipeSource !== undefined && cert?.recipeSource !== expected.recipeSource) return null;
    const polish = expected?.polish === true || (mode === 'main-final' && (
      state?.tasks?.[issue]?.polish === true ||
      Boolean(state?.projects?.[state?.tasks?.[issue]?.project]?.issues?.find(row => row.issue === issue)?.labels?.includes(POLISH_LABEL))
    ));
    if (cert?.verdict !== 'passed' || !computedGateEligible(cert, { polish })) return null;
    const debt = requireQaPublication({ root, issue, head, scope, report, bytes });
    return debt ? { issue, head, scope, reason: debt } : null;
  } catch {
    return null;
  }
}

function projectPassTarget(state, issue, mode = 'ship') {
  const project = state?.projects?.[state?.tasks?.[issue]?.project];
  if (!Array.isArray(project?.issues)) return null;
  const eligible = project.issues.filter(row => !row?.labels?.includes('Этап') && !['canceled', 'duplicate'].includes(row?.statusType));
  const unmerged = eligible.filter(row => row.mergedAt === null), held = Array.isArray(project.heldIssues) ? project.heldIssues : [];
  let finalKey = null;
  if (mode === 'main-final' && unmerged.every(row => row.issue === issue)) finalKey = issue;
  else if (unmerged.length === 1) finalKey = unmerged[0].issue;
  else if (unmerged.length > 1) finalKey = held.at(-1) ?? null;
  else if (eligible.length) {
    const latest = Math.max(...eligible.map(row => Date.parse(row.mergedAt)));
    const last = eligible.filter(row => Date.parse(row.mergedAt) === latest);
    finalKey = last.length === 1 ? last[0].issue : (held.at(-1) ?? null);
  }
  if (!finalKey || (!held.includes(issue) && finalKey !== issue)) return null;
  const target = eligible.find(row => row.issue === finalKey);
  return target && sha(target.head) ? { issue: target.issue, head: target.head, scope: 'project' } : null;
}

export function qaPublicationPending({ root, issue, head, mode = 'ship', state }) {
  const hostState = state ?? (() => { try { return read(path.join(root, 'qa/state.json')); } catch { return null; } })();
  const targets = [{ issue, head, scope: 'task' }];
  const proj = projectPassTarget(hostState, issue, mode);
  if (proj) targets.push(proj);
  return targets.map(target => targetPublicationDebt({ root, mode, state: hostState, ...target })).filter(Boolean);
}
// A polish task closed without changes stays closed by its own gate.json; nothing is validated again (rollback too).
function closedGate(root, row) {
  const gate = read(gateFile(root, row.issue, row.head));
  need(gate?.state === 'passed' && gate.mode === 'main-final' && gate.closedWithoutChanges === true
    && gate.issue === row.issue && gate.head === row.head, `${row.issue} closed without changes needs its passed main-final gate.json`);
  return gate;
}
// MONO-529 (review 3): tasks of the project merged after its polish task whose merged gate.json still lists a visual
// finding (its open remarks or the polish rows of its gate.json), or has no finished gate.json of that build: the
// project stays open until a later pass closes each one. The findings and their ids are exactly the `polish-remarks`
// input of that source (a settled certificate's row is its ledger remark `<KEY>:V-…`, others `<KEY>:<scope>:<head>:<bug>`);
// one is closed by a remark outcome `closed` under that id in a pass of the current check (`closedNow`) or in the
// gate.json of a task merged after it. Stand gaps keep their outcome. `issue` (the task being decided) is read from its
// own reports.
export function visualAfterPolish(root, rows, issue, closedNow = []) {
  const live = rows.filter(row => !row.labels?.includes('Этап') && !['canceled', 'duplicate'].includes(row.statusType));
  const polishAt = Math.max(...live.filter(row => row.labels.includes(POLISH_LABEL) && row.mergedAt).map(row => Date.parse(row.mergedAt)));
  if (!Number.isFinite(polishAt)) return [];
  const gateOf = row => { try { const gate = read(gateFile(root, row.issue, row.head)); return gate?.issue === row.issue && gate.head === row.head ? gate : null; } catch { return null; } };
  const open = [];
  for (const row of live.filter(entry => entry.issue !== issue && !entry.labels.includes(POLISH_LABEL) && entry.mergedAt && Date.parse(entry.mergedAt) > polishAt)) {
    // polish-remarks refuses a source without a finished gate.json (passed, or ungated with a finished tester).
    let findings; try { findings = polishRemarks(root, [{ issue: row.issue, head: row.head }]).filter(entry => entry.standGap !== true); }
    catch { open.push(row.issue); continue; }
    const resolved = new Set([...closedNow, ...live.filter(other => other.mergedAt && Date.parse(other.mergedAt) > Date.parse(row.mergedAt))
      .flatMap(other => gateOf(other)?.closedRemarks ?? [])]);
    if (findings.some(entry => !resolved.has(entry.id))) open.push(row.issue);
  }
  return open;
}
// `state` is a snapshot of qa/state.json the caller read under the state mutex (Deploy); without it the file is read.
// MONO-529 (review 3, P1 7): `scopes: true` (Deploy's read of an ungated merge) reads the task and project passes each on
// its own and returns `scopes` ({ task, project }: state passed, failed, waiting or none, and finished): a scope with no
// expectations saved or still waiting never hides the finished rows of the other. The aggregate answer stays as without it.
export function qaDeliveryState({ root, config, issue, head, ship, shipCertificate, risk, release, mode = 'ship', state: snapshot, scopes: each = false, forceGate = false, legacyPublications }) {
  let connected = false, polish, taskPolish = false, closesProject = false, last = false;
  // MONO-520 (U7): the four lists are read before the verdict and returned in every connected state.
  const lists = { passed: [], holding: [], polish: [], standGap: [], separate: [] };
  const scopes = {}, scopeErrors = [];
  try {
    const recipeSource = qaRecipeSource(config);
    // MONO-532 (R9), MONO-1135, MONO-1480: the merge goes on without the tester, with its line: switched off (on request
    // and before a release), ordinary/release or unrecorded risk (checked at release), declined, not agreed or no recipe yet.
    // The polish closure on main (`main-final`) and `ungatedTester` (`forceGate`) read passes for any risk.
    const tester = forceGate ? 'gate' : testerMode(config, { root, issue, head, risk, release });
    if (!recipeSource || (tester !== 'gate' && mode === 'ship'))
      return { state: 'not-connected', reason: TESTER_LINES[tester === 'gate' ? 'setup' : tester], ...(tester === 'setup' ? { setup: 'recipe' } : {}) };
    connected = true;
    const stateFile = path.join(root, 'qa/state.json');
    // No host state yet: if a pass already exists on disk, name the missing state-write command explicitly.
    if (!snapshot && !fs.existsSync(stateFile)) {
      const passDir = issue && sha(head) ? path.join(root, 'qa', issue, head) : null;
      const hasPass = Boolean(passDir && (fs.existsSync(path.join(passDir, 'task-report.json')) || fs.existsSync(path.join(passDir, 'task-progress.json'))));
      const message = hasPass
        ? 'QA: ждёт состояния хоста (qa/state.json отсутствует; запишите его командой qa.mjs state-write)'
        : 'QA: ждёт проверки тестировщиком';
      throw Object.assign(new Error(message), { code: 'ENOENT' });
    }
    const state = snapshot ?? read(stateFile), task = state.tasks?.[issue];
    need(task && task.head === head && sha(head), 'current task/head missing from host state');
    need(task.project === null || (typeof task.project === 'string' && task.project.trim()), 'task project must be explicit');
    need(['ship', 'main-final'].includes(mode), 'mode must be ship or main-final');
    need(task.polish === undefined || typeof task.polish === 'boolean', 'task polish must be a boolean');
    let project, build, final;
    // The polish task: label Доводка in the project rows, or the host's flag on a task without a project.
    polish = task.project === null ? task.polish === true : undefined;
    if (task.project !== null) {
      project = state.projects?.[task.project];
      need(Array.isArray(project?.issues) && project.issues.length > 0, 'current project issues required');
      need(project.issues.every(row => typeof row.issue === 'string' && row.issue.trim()
        && typeof row.statusType === 'string' && Array.isArray(row.labels)
        && row.labels.every(label => typeof label === 'string')), 'project issue status/labels required');
      need(new Set(project.issues.map(row => row.issue)).size === project.issues.length, 'duplicate project issue');
      const implementation = project.issues.filter(row => !row.labels.includes('Этап'));
      const current = implementation.find(row => row.issue === issue);
      need(current?.head === head, 'current project task/head mismatch');
      polish = current.labels.includes(POLISH_LABEL);
      // A row closed without changes counts as merged at its SHA only with its own passed main-final gate.json.
      for (const row of implementation) if (row.closedWithoutChanges !== undefined) {
        need(row.closedWithoutChanges === true && sha(row.head) && typeof row.mergedAt === 'string' && row.labels.includes(POLISH_LABEL),
          `${row.issue}: only a polish task with head and mergedAt is closed without changes`);
        closedGate(root, row);
      }
      const eligible = implementation.filter(row => !['canceled', 'duplicate'].includes(row.statusType));
      need(eligible.some(row => row.issue === issue), 'current implementation is canceled or duplicate');
      need(eligible.every(row => row.mergedAt === null || (typeof row.mergedAt === 'string'
        && Number.isFinite(Date.parse(row.mergedAt)))), 'current project merge progress required');
      for (const row of eligible) {
        const member = state.tasks?.[row.issue];
        const sameHead = member && (sha(row.head) ? member.head === row.head
          : row.mergedAt === null && row.head == null && member.head == null);
        need(!member || (member.project === task.project && sameHead),
          `project member ${row.issue} state mismatch`);
      }
      build = eligible.map(({ issue, head }) => ({ issue, head }));
      const unmerged = eligible.filter(row => row.mergedAt === null);
      const held = project.heldIssues ?? [];
      need(Array.isArray(held) && new Set(held).size === held.length && held.every(key => eligible.some(row => row.issue === key)), 'invalid held issues');
      // MONO-529 (finding 7): on main the polish task is the final build once every other task merged, whatever merged
      // last (its own ungated PR, then a fix of the project pass).
      if (mode === 'main-final' && unmerged.every(row => row.issue === issue)) final = issue;
      else if (unmerged.length === 1) final = unmerged[0].issue;
      else if (unmerged.length > 1) {
        need(!held.length || unmerged.every(row => held.includes(row.issue)), 'held chain conflicts with unmerged work');
        final = held.at(-1) ?? null;
      } else {
        const latest = Math.max(...eligible.map(row => Date.parse(row.mergedAt)));
        const last = eligible.filter(row => Date.parse(row.mergedAt) === latest);
        need(last.length === 1 || (!held.includes(issue) && !last.some(row => row.issue === issue)), 'latest project landing is ambiguous');
        final = last.length === 1 ? last[0].issue : null;
      }
      if (held.includes(issue) || final === issue) {
        need(typeof final === 'string', 'final issue required');
        need(eligible.every(row => sha(row.head) || (row.mergedAt === null && row.head == null)), 'project build head missing');
        const missingPr = eligible.find(row => row.head == null);
        if (missingPr && !each) return { state: 'waiting', reason: `QA: waiting for PR of ${missingPr.issue}`, connected, lists };
        // Per scope the project waits for that PR while the task pass is still read.
        if (missingPr) {
          scopeErrors.push(Object.assign(new Error(`QA: waiting for PR of ${missingPr.issue}`), { code: 'ENOENT' }));
          scopes.project = { state: 'waiting', finished: false }; final = null;
        } else {
          const target = implementation.find(row => row.issue === final);
          need(target && sha(target.head), 'final issue/head missing');
          need(state.tasks?.[final]?.head === target.head && state.tasks[final].project === task.project, 'final task state mismatch');
          final = target;
        }
      } else final = null;
    }
    need(mode === 'ship' || polish, 'main-final checks only the polish task');
    // The last unmerged task of a project closes it (a held fix included) when the project's polish task already
    // passed on the new rules: its merged build's gate.json names it. This task's own polish pass is added below.
    const mergedPolish = row => { try { return read(gateFile(root, row.issue, row.head)).polish === 'project'; } catch { return false; } };
    // MONO-529: the last task is the only unmerged one, or, all merged, the latest landing itself (a backfilled gate.json
    // of the final PR); a merged earlier task read again never closes the project.
    const openRows = project ? project.issues.filter(row => !row.labels.includes('Этап')
      && !['canceled', 'duplicate'].includes(row.statusType) && row.mergedAt === null) : [];
    last = Boolean(project) && ((openRows.some(row => row.issue === issue) && openRows.every(row => row.issue === issue))
      || (!openRows.length && final?.issue === issue));
    closesProject = last && project.issues.some(row => row.issue !== issue && row.labels.includes(POLISH_LABEL) && row.mergedAt !== null && mergedPolish(row));
    // MONO-529 (finding 4): once the polish task is on the new rules, the project pass of every later build carries its
    // duty (look holds): a polish task held in the chain before the final build (its task expectations carry kind), or
    // one that merged after a polish pass. The final build's own task may well have no mockup items at all.
    // MONO-529 (review 4): only a positive mark carries the duty (kind in its expectations, its merged gate.json, a saved
    // project duty); a missing or unreadable file of a legacy project, or the label alone, keeps the 0.58 rules.
    const kindedAt = row => { try { return kinded(read(path.join(root, 'qa', row.issue, row.head, 'task-expected.json')).expectedItems); } catch { return false; } };
    const carriedPolish = target => Boolean(project) && project.issues.some(row => row.issue !== target.issue && row.labels.includes(POLISH_LABEL)
      && !row.labels.includes('Этап') && !['canceled', 'duplicate'].includes(row.statusType) && sha(row.head)
      && (row.mergedAt === null ? (project.heldIssues ?? []).includes(row.issue) && kindedAt(row) : mergedPolish(row) || kindedAt(row)));
    // A project polish closes on main only after every other task merged (a fix of the project pass included), so the
    // project pass on that SHA is always required.
    if (mode === 'main-final' && project) {
      const open = project.issues.filter(row => !row.labels.includes('Этап') && !['canceled', 'duplicate'].includes(row.statusType)
        && row.issue !== issue && row.mergedAt === null);
      if (open.length) throw Object.assign(new Error(`QA: main-final waits for ${open.map(row => row.issue).join(', ')} to merge`), { code: 'ENOENT' });
      need(final?.issue === issue, 'main-final needs the project pass of the polish task');
    }
    const check = (scope, target, { ship: incomingShip, requireShip = false, ...overrides } = {}) => {
      const row = project?.issues.find(entry => entry.issue === target.issue);
      // Each report is checked by the label of its own build's task: a held fix after a polish PR is not a polish pass.
      // Only expectations the host saved with `kind` (new rules) are polish passes; a label alone switches nothing.
      const targetPolish = (project ? Boolean(row?.labels.includes(POLISH_LABEL)) : polish === true);
      if (row?.closedWithoutChanges === true && mode === 'ship') {
        const gate = closedGate(root, row);
        for (const [name, rows] of Object.entries(gate.lists ?? {})) if (lists[name]) lists[name].push(...rows.filter(entry => entry.scope === scope));
        if (each) scopes[scope] = { state: 'passed', finished: true };
        return;
      }
      const dir = qaPassFolder(root, target.issue, target.head);
      const saved = read(path.join(dir, `${scope}-expected.json`));
      const expected = { ...saved, ...overrides,
        issue: target.issue, head: target.head, scope, mode, recipeSource };
      const sourceIssues = scope === 'project' ? expected.build.map(member => member.issue) : [target.issue];
      const boundDesigns = sourceIssues.flatMap(key => {
        const designs = state.tasks?.[key]?.screenDesigns;
        if (designs === undefined) return [];
        need(Array.isArray(designs) && designs.length > 0, `invalid approved screen designs for ${key}`);
        return designs;
      });
      if (boundDesigns.length) {
        const expectedDesigns = normalizeExpected({ screenDesigns: boundDesigns }).screenDesigns;
        const savedDesigns = Array.isArray(saved.screenDesigns) ? normalizeExpected({ screenDesigns: saved.screenDesigns }).screenDesigns : [];
        need(Array.isArray(saved.screenDesigns)
          && expectedDesigns.every(entry => savedDesigns.some(savedEntry => canonical(savedEntry) === canonical(entry)))
          && (scope === 'project' || boundDesigns.length === saved.screenDesigns.length),
        'QA expectations must include the approved screen designs in host state');
      }
      // MONO-521 (U6): an open progress file holds the gate, even over an older report on this build. MONO-529: only
      // on the new rules (expectations with kind); without kind the gate reads the report as 0.58 did.
      // A project pass whose build's task expectations cannot be read honours a progress file (fail closed).
      const newRules = newRulesBuild(dir, scope, expected);
      const reportFile = path.join(dir, `${scope}-report.json`);
      const hasLaunch = fs.existsSync(path.join(dir, `${scope}-launch.json`));
      const hasReport = fs.existsSync(reportFile);
      const honourProgress = expected.hostRunner === 'gpt' || newRules !== false || hasLaunch || !hasReport;
      const open = honourProgress && openPassReason(root, target.issue, target.head, scope);
      if (open) throw Object.assign(new Error(`QA: ${open}`), { code: 'QA_PASS_OPEN' });
      // New rules only: the task expectations of that build carry `kind` (the project pass reads its task's).
      const taskItems = scope === 'task' ? expected.expectedItems : target.issue === issue ? (taskPolish ? [{ kind: 'look' }] : [])
        : (() => { try { return read(path.join(dir, 'task-expected.json')).expectedItems; } catch { return []; } })();
      // A project pass the host saved with the polish duty keeps it (MONO-529); the field is new in 0.59.
      expected.polish = (targetPolish && (kinded(taskItems) || saved.screenNoiseOnly === true))
        || (scope === 'project' && (carriedPolish(target) || saved?.polish === true));
      if (scope === 'task' && target.issue === issue) taskPolish = expected.polish;
      // The saved fingerprint is verified against the live recipe, never replaced by it.
      if (expected.recipeDigest !== undefined)
        need(expected.recipeDigest === qaRecipeDigest(config), 'recipe changed since the expectations were saved');
      // One read of the report: the bytes a closed pass is bound to are the bytes validated.
      let reportBytes;
      try { reportBytes = fs.readFileSync(reportFile); }
      catch (error) {
        if (error.code === 'ENOENT') {
          throw Object.assign(new Error(`QA: нет сохранённого отчёта ${scope}-report.json на ${target.head}`), { code: 'ENOENT', path: reportFile });
        }
        throw error;
      }
      const report = JSON.parse(reportBytes);
      let publicationError, publicationDebt = null;
      try { publicationDebt = requireQaPublication({ root, issue: target.issue, head: target.head, scope, report, bytes: reportBytes, legacyPublications }); }
      catch (error) { publicationError = error; }
      const closed = openPassReason(root, target.issue, target.head, scope, reportBytes, { ship: incomingShip, expected: saved });
      if (closed && /was closed for PR #/u.test(closed)) {
        throw publicationError ?? Object.assign(new Error(`QA: ${closed}`), { code: 'QA_PR_MISMATCH' });
      }
      if (honourProgress && closed) throw publicationError ?? Object.assign(new Error(`QA: ${closed}`), { code: 'QA_PASS_OPEN' });
      let cert;
      try {
        cert = validateQaCertificate(reportWithQaCaptures(report, reportFile), expected, {
          taskDir: path.join(root, 'qa', target.issue),
          ...(mode === 'ship' ? { ship: incomingShip, requireShip } : {}),
          ...(expected.screenDesigns !== undefined ? { acceptedScreenRemarks: acceptedScreenPassRemarks(root, target.issue, scope, expected.build, expected.screenDesigns) } : {}),
        });
      } catch (error) { throw publicationError ?? error; }
      for (const [name, rows] of Object.entries(qaLists(cert, undefined, { kinded: newRules })))
        (lists[name] ??= []).push(...rows.map(row => ({ ...row, scope })));
      if (publicationError) throw publicationError;
      need(cert.gateEligible, `${scope} certificate cannot open gates`);
      // A settled red verdict is a finished observation of that scope (its rows are already in the lists).
      if (cert.verdict !== 'passed') {
        const decisions = cert.screens ? screenPassRoundStatus(root, target.head, cert.screens) : [];
        if (decisions.length) (lists.screenDecisions ??= []).push(...decisions.map(row => ({ ...row, scope })));
        const next = decisions.length ? '; two screen refinement rounds spent; await the orchestrator’s outcome' : '';
        const holding = screenHoldingDetails(cert.screens?.holding ?? []);
        const details = holding.length ? `; holding: ${holding.join(', ')}` : '';
        throw Object.assign(new Error(`QA: ${scope} QA ${cert.verdict}${details}${next}`), { code: 'QA_VERDICT', verdict: cert.verdict });
      }
      if (publicationDebt) publicationPending.push({ issue: target.issue, head: target.head, scope, reason: publicationDebt });
      if (each) scopes[scope] = { state: 'passed', finished: true };
      successors.push(...cert.successors.map(bug => ({ ...bug, scope })));
      closedRemarks.push(...(cert.remarks ?? []).filter(entry => entry.outcome === 'closed').map(entry => entry.id));
    };
    // MONO-503: successor bugs never hold merge; the orchestrator files each one as a new issue.
    const successors = [], closedRemarks = [], publicationPending = [];
    const observe = (scope, ...args) => {
      if (!each) return check(scope, ...args);
      try { check(scope, ...args); }
      catch (error) {
        const waiting = ['ENOENT', 'QA_PASS_OPEN', 'QA_NOT_PUBLISHED'].includes(error.code), none = waiting && /-expected\.json$/.test(error.path ?? '');
        // A settled verdict keeps its name (failed, unverified, …).
        scopes[scope] = { state: none ? 'none' : waiting ? 'waiting' : error.verdict ?? 'failed', finished: none || error.code === 'QA_VERDICT' };
        scopeErrors.push(error);
      }
    };
    const callerShip = ship !== undefined ? ship : shipCertificate !== undefined ? { issue, head, certificate: shipCertificate } : null;
    observe('task', { issue, head }, mode === 'ship' ? { ship: callerShip, requireShip: true } : {});
    // main-final is only for a task the host put on the new rules (expectations with kind).
    need(mode === 'ship' || taskPolish, 'main-final needs the polish pass with kind items');
    if (final) {
      observe('project', final, { project: task.project, build,
        ...(final.issue === issue && mode === 'ship' ? { ship: callerShip, requireShip: true } : {}) });
    }
    // The aggregate answer is the first scope that did not pass, as a read that stops there would give.
    if (scopeErrors.length) throw scopeErrors[0];
    // MONO-529 (review 3): a visual finding left in lists.polish (either scope) keeps the project open; the host sends
    // those rows to a held-chain fix like a defect of the project pass.
    // A task merged after the polish task with its own visual rows keeps it open as well.
    const closes = closesProject || (taskPolish && project && last);
    const later = closes ? visualAfterPolish(root, project.issues, issue, closedRemarks) : [];
    const open = lists.polish.length || later.length;
    return { state: 'passed', reason: final ? 'task and project QA passed' : 'task QA passed', ...(each ? { scopes } : {}),
      ...(successors.length ? { successors } : {}), lists, ...(taskPolish ? { polish: task.project === null ? 'issue' : 'project' } : {}),
      ...(closedRemarks.length ? { closedRemarks } : {}),
      ...qaPublicationFields(publicationPending),
      ...(closes && !open ? { closesProject: true } : {}),
      ...(closes && open ? { projectOpen: `visual findings remain in lists.polish${later.length ? ` (also of ${later.join(', ')})` : ''}` } : {}) };
  } catch (error) {
    const waiting = ['ENOENT', 'QA_PASS_OPEN', 'QA_NOT_PUBLISHED'].includes(error.code);
    // MONO-529 (review 3): what a wait is for: `expectations` (no pass was saved for that scope), `pass` (one is open)
    // or `other` (a report, the host state, a merge); Deploy keeps an ungated merge apart from a tester pass in flight.
    const waitingOn = error.code === 'QA_PASS_OPEN' ? 'pass' : error.code === 'QA_NOT_PUBLISHED' ? 'publication'
      : /-expected\.json$/.test(error.path ?? '') ? 'expectations' : 'other';
    return { state: waiting ? 'waiting' : 'failed',
      reason: error.message.startsWith('QA: ') ? error.message : `QA: ${error.message}`, connected, ...(connected ? { lists } : {}),
      ...(waiting ? { waitingOn } : {}), ...(polish ? { polish: true } : {}), ...(each && connected ? { scopes } : {}) };
  }
}

// MONO-522 (U8): the polish task closes without changes when every required check on one SHA of the current main
// passed: its task pass and, in a project, the project pass, both main-final. The caller supplies the freshly read main
// SHA as `head`; the host state already names it as the polish task head. gate.json of that SHA keeps the four lists;
// the project row is recorded as closed without changes there, and the gates count it merged at that SHA, with no PR.
export function closePolish(input) {
  need(/^[A-Z][A-Z0-9]*-\d+$/.test(input.issue ?? '') && sha(input.head), 'close-polish needs an issue key and a full main SHA');
  // MONO-529: the closure writes qa/state.json, so it runs under the state mutex like every other write of it.
  // The task mutex too: no pass of the polish task starts or settles while its closure reads the reports.
  return withStateMutex(input.root, () => withTaskMutex(input.root, input.issue, () => closePolishLocked(input)));
}
// MONO-529 (review 3): the project closes only when every other task of its current composition merged and no visual
// finding is left in lists.polish (a stand gap keeps its own outcome in standGap).
function projectCloses(root, state, issue, lists, closedNow = []) {
  const project = state.tasks?.[issue]?.project;
  if (typeof project !== 'string') return false;
  // A composition missing from the state proves nothing: the project stays open.
  const rows = state.projects?.[project]?.issues;
  if (!Array.isArray(rows) || !rows.some(row => row.issue === issue)) return false;
  const open = rows.filter(row => row.issue !== issue && !row.labels?.includes('Этап')
    && !['canceled', 'duplicate'].includes(row.statusType) && row.mergedAt === null);
  return !open.length && !(lists?.polish?.length) && !visualAfterPolish(root, rows, issue, closedNow).length;
}
function closePolishLocked({ root, config, issue, head, mainTip, at = new Date().toISOString() }) {
  const stateFile = path.join(root, 'qa/state.json'), before = read(stateFile);
  const file = gateFile(root, issue, head);
  // A retry after the closure answers from the closure itself and never rewrites its gate.json; whether the project
  // closes is decided again on the current composition (a repair added since keeps it open).
  if (before.tasks?.[issue]?.closedWithoutChanges === true && before.tasks[issue].head === head) {
    const gate = closedGate(root, { issue, head });
    const pending = qaPublicationPending({ root, issue, head, mode: 'main-final', state: before });
    return { state: 'closed', issue, head, at: gate.at, lists: gate.lists,
      ...qaPublicationFields(pending),
      ...(gate.polish === 'project' && projectCloses(root, before, issue, gate.lists, gate.closedRemarks ?? []) ? { closing: MOBILE_RELEASE_LINE } : {}) };
  }
  // The caller's main SHA is compared with the tip read under the lock: a main that moved meanwhile closes nothing.
  if (mainTip) {
    const tip = mainTip();
    if (tip !== head) return { state: 'waiting', reason: `QA: main is at ${tip}, not ${head}: set the polish head to the fresh main SHA, run both main-final passes there and repeat` };
  }
  const qa = qaDeliveryState({ root, config, issue, head, mode: 'main-final' });
  if (qa.state === 'not-connected') return { state: 'blocked', reason: 'QA: closing without changes needs the tester', qa: qa.state };
  // A visual finding still in lists.polish keeps the polish task (and its project) open.
  // So does one of a task merged after the polish task (the gate's projectOpen).
  const visual = qa.state === 'passed' && (qa.lists?.polish?.length > 0 || Boolean(qa.projectOpen));
  if (visual) Object.assign(qa, { state: 'failed', reason: `QA: ${qa.projectOpen ?? 'visual findings remain in lists.polish'}; a pass repeats or closes each` });
  let passed = qa.state === 'passed' && Boolean(qa.polish);
  // gate.json goes only into the real build folder of this task: qa/, qa/<KEY>/ and qa/<KEY>/<head>/ without symlinks.
  const real = file => { try { return fs.lstatSync(file).isSymbolicLink() ? null : fs.realpathSync(file); } catch { return null; } };
  const qaDir = real(path.join(root, 'qa')), taskDir = real(path.join(root, 'qa', issue)), dir = real(path.dirname(file));
  const safe = qaDir !== null && taskDir === path.join(qaDir, issue) && dir === path.join(qaDir, issue, head);
  // The state is reread before anything is published: it must still name this SHA and the same composition.
  const state = read(stateFile), task = state.tasks?.[issue];
  const sameRows = key => JSON.stringify(state.projects?.[key]?.issues ?? null) === JSON.stringify(before.projects?.[key]?.issues ?? null);
  const unchanged = task?.head === head && task.project === before.tasks?.[issue]?.project && (task.project === null || sameRows(task.project));
  if (!unchanged) passed = false;
  let previous = null; try { previous = read(file); } catch {}
  if (safe && previous?.closedWithoutChanges !== true)
    atomicJson(file, { issue, head, state: passed ? qa.state : unchanged ? qa.state : 'waiting',
      reason: unchanged ? qa.reason : 'QA: host state changed during the closure', lists: qa.lists ?? null, mode: 'main-final',
      polish: qa.polish ?? null, ...(qa.closedRemarks ? { closedRemarks: qa.closedRemarks } : {}), closedWithoutChanges: passed && safe, at });
  if (!unchanged) return { state: 'waiting', reason: 'QA: host state changed during the closure; run close-polish again', lists: qa.lists };
  if (!passed) return { state: qa.state === 'waiting' ? 'waiting' : 'blocked', reason: qa.reason, lists: qa.lists };
  need(safe, `build folder qa/${issue}/${head} must be a real folder inside qa/${issue}/`);
  state.tasks[issue] = { ...task, closedWithoutChanges: true, mergedAt: at };
  const row = qa.polish === 'project' ? state.projects[task.project].issues.find(entry => entry.issue === issue) : null;
  // A polish PR merged ungated keeps its merge time: tasks merged after it stay after it for visualAfterPolish.
  if (row) Object.assign(row, { mergedAt: row.mergedAt ?? at, closedWithoutChanges: true });
  swapState(root, state, stateRevision(state));
  return { state: 'closed', issue, head, at, lists: qa.lists,
    ...qaPublicationFields(qa.publicationPending),
    ...(qa.polish === 'project' && projectCloses(root, state, issue, qa.lists, qa.closedRemarks ?? []) ? { closing: MOBILE_RELEASE_LINE } : {}) };
}

// MONO-529: the host writes qa/state.json only through this, under the state mutex, so a refresh never lands between
// Deploy's last QA check and its merge. Every write is a compare-and-swap on the state revision (`revision`; 0 for a
// file without one): the host reads the revision before it reads Linear and GitHub and passes it as `expect`; a refresh
// assembled before another write landed is refused (QA_STATE_STALE) and the host reads, refreshes and writes again.
export const stateRevision = state => Number.isSafeInteger(state?.revision) && state.revision > 0 ? state.revision : 0;
function currentRevision(file) {
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  try { return stateRevision(JSON.parse(raw)); } catch { return 0; }
}
// Writes `next` as the following revision; the caller holds the state mutex.
function swapState(root, next, expect) {
  const file = path.join(root, 'qa/state.json'), revision = currentRevision(file);
  if (expect !== revision) throw Object.assign(new Error(`QA: host state changed since revision ${expect} (now ${revision}); read it again, refresh and repeat`),
    { code: 'QA_STATE_STALE', revision });
  atomicJson(file, { ...next, revision: revision + 1 });
  return { file, revision: revision + 1 };
}
export function writeHostState(root, value, { expect } = {}) {
  need(value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.tasks === 'object' && value.tasks !== null
    && !Array.isArray(value.tasks) && (value.projects === undefined || (typeof value.projects === 'object' && value.projects !== null && !Array.isArray(value.projects))),
  'host state needs tasks and projects objects');
  need(Number.isSafeInteger(expect) && expect >= 0, 'state-write needs the expected revision (--expect <n>, 0 for a state without one)');
  return withStateMutex(root, () => swapState(root, value, expect));
}
// A merge changes the facts every refresh is built from: Deploy advances the revision right after `gh pr merge`, under
// the state mutex, so a refresh read before the merge is refused. The merged task's rows get `mergedAt` (the next refresh
// replaces it with GitHub's time), so a refresh published just before the merge never names it unmerged. Without a
// readable state an empty one is written: a refresh read before the merge (revision 0) is refused too, and the gates
// fail closed until the next refresh.
export function advanceHostState(root, { issue, head, at = new Date().toISOString() } = {}) {
  return withStateMutex(root, () => {
    const file = path.join(root, 'qa/state.json');
    let state = null; try { state = read(file); } catch {}
    if (!state || typeof state !== 'object' || Array.isArray(state)) state = { tasks: {}, projects: {} };
    // A row still naming an earlier head of that task gets the merged one: the state never keeps it unmerged.
    for (const project of Object.values(state.projects ?? {})) for (const row of Array.isArray(project?.issues) ? project.issues : [])
      if (row?.issue === issue && row.mergedAt === null) Object.assign(row, { head, mergedAt: at });
    if (state.tasks?.[issue] && typeof state.tasks[issue] === 'object') state.tasks[issue].head = head;
    return swapState(root, state, currentRevision(file)).revision;
  });
}

// MONO-529 (review 3): the tester outcome of an ungated merge (Deploy at merge and at outcome): the lists of the pass
// that ran on the head, apart from the decision to merge without it. Finished: a passed pass, or none saved for a scope.
export function qaGateBasis(root, issue, state) {
  let basis = state; try { basis ??= read(path.join(root, 'qa/state.json')); } catch {}
  const project = basis?.tasks?.[issue]?.project, rows = typeof project === 'string' ? basis.projects?.[project] : undefined;
  const keys = [issue, ...(Array.isArray(rows?.issues) ? rows.issues.map(row => row?.issue) : [])];
  return basis && typeof basis === 'object' ? { tasks: Object.fromEntries(keys.filter(key => basis.tasks?.[key]).map(key => [key, basis.tasks[key]])),
    projects: rows ? { [project]: rows } : {} } : undefined;
}

// State first, then all task folders the selected build can read.
export function withQaGateBasis(root, issue, basis, action) {
  return withStateMutex(root, () => {
    let snapshot = basis;
    if (snapshot === undefined) try { snapshot = read(path.join(root, 'qa/state.json')); } catch {}
    const project = snapshot?.tasks?.[issue]?.project;
    const rows = project ? snapshot.projects?.[project]?.issues ?? [] : [];
    const keys = [issue, ...rows.map(row => row?.issue)].filter(key => /^[A-Z][A-Z0-9]*-\d+$/.test(key ?? ''));
    return withTaskMutexes(root, keys, () => action(snapshot, [...new Set(keys)].sort()));
  });
}

export function ungatedTester({ root, config, issue, head, ship, shipCertificate, state }) {
  // An outcome read later keeps the build of the merge after a project refresh.
  const basis = qaGateBasis(root, issue, state);
  const seen = qaDeliveryState({ root, config, issue, head,
    ...(ship !== undefined ? { ship } : {}),
    ...(shipCertificate !== undefined ? { shipCertificate } : {}),
    scopes: true, forceGate: true, ...(state ? { state } : {}) });
  const rawState = state ?? (() => { try { return read(path.join(root, 'qa/state.json')); } catch { return null; } })();
  const validTasks = Boolean(rawState && typeof rawState === 'object' && !Array.isArray(rawState)
    && rawState.tasks && typeof rawState.tasks === 'object' && !Array.isArray(rawState.tasks));
  const missingTask = seen.state === 'failed' && seen.connected && sha(head)
    && validTasks && rawState.tasks[issue]?.head !== head
    && Object.keys(seen.scopes ?? {}).length === 0;
  const tester = missingTask ? 'none'
    : seen.state === 'waiting' ? (seen.waitingOn === 'expectations' ? 'none' : 'waiting') : seen.state;
  const finished = !missingTask && (tester === 'passed' || tester === 'none');
  return { lists: seen.lists ?? null, ...(seen.projectOpen ? { projectOpen: seen.projectOpen } : {}), ...(seen.closedRemarks ? { closedRemarks: seen.closedRemarks } : {}),
    tester: { state: tester, reason: seen.reason, finished, ...(seen.scopes ? { scopes: seen.scopes } : {}),
      ...(basis ? { basis } : {}) } };
}
// The gate.json the closeout reads: passed, or ungated with a tester pass that ran to a verdict (or none saved), or a
// finished scope (MONO-529 review 3).
export function finishedGate(gate) {
  const scopes = Object.values(gate?.tester?.scopes ?? {});
  return Boolean(gate?.lists) && (gate.state === 'passed' || (gate.state === 'not-connected'
    && (['passed', 'failed', 'none'].includes(gate.tester?.state) || scopes.some(scope => scope?.finished === true && scope.state !== 'none'))));
}
// MONO-529 (review 4): a merged head's gate.json read again (a repeated merge, an outcome) never takes back what the
// earlier record already gave the closeout: its rows stay and only new ones are added, a finished scope stays finished,
// and a finished record never becomes unfinished. An unfinished earlier record is replaced as before.
const rowKey = row => JSON.stringify([row?.scope ?? null, row?.bug ?? null, row?.item ?? null, row?.head ?? null, row?.pass ?? null, row?.remark ?? null]);
export function keepConfirmedGate(prev, next) {
  if (prev?.issue !== next.issue || prev.head !== next.head) return next;
  // The host state of the merge stays the basis of every later read, finished or not (Greptile on #407).
  if (!finishedGate(prev)) return prev.tester?.basis && next.tester ? { ...next, tester: { ...next.tester, basis: prev.tester.basis } } : next;
  const lists = {};
  for (const name of new Set([...Object.keys(prev.lists), ...Object.keys(next.lists ?? {})])) {
    const rows = Array.isArray(prev.lists[name]) ? [...prev.lists[name]] : [], seen = new Set(rows.map(rowKey));
    for (const row of Array.isArray(next.lists?.[name]) ? next.lists[name] : []) if (!seen.has(rowKey(row))) { seen.add(rowKey(row)); rows.push(row); }
    lists[name] = rows;
  }
  const closedRemarks = [...new Set([...(prev.closedRemarks ?? []), ...(next.closedRemarks ?? [])])];
  // The decision of the merge stays: an ungated record stays ungated, a passed one never becomes unfinished.
  const keepPrev = (prev.state === 'passed' && next.state !== 'passed') || (prev.state === 'not-connected' && next.state !== 'not-connected')
    || !finishedGate({ ...next, lists });
  const kept = { ...(keepPrev ? prev : next), lists, at: next.at ?? prev.at, ...(closedRemarks.length ? { closedRemarks } : {}) };
  if (kept.tester && prev.tester && !keepPrev) {
    const scopes = { ...(kept.tester.scopes ?? {}) };
    for (const [name, scope] of Object.entries(prev.tester.scopes ?? {})) if (scope?.finished === true && scopes[name]?.finished !== true) scopes[name] = scope;
    kept.tester = { ...kept.tester, scopes, ...(prev.tester.basis ? { basis: prev.tester.basis } : {}),
      ...(prev.tester.finished === true && kept.tester.finished !== true ? { state: prev.tester.state, reason: prev.tester.reason, finished: true } : {}) };
  }
  // A visual finding kept from the earlier record keeps the project open.
  if (lists.polish?.length || prev.projectOpen) {
    delete kept.closesProject;
    kept.projectOpen = kept.projectOpen ?? prev.projectOpen ?? 'visual findings remain in lists.polish';
  }
  return kept;
}

export function requireQaPassed(input) {
  const qa = qaDeliveryState(input);
  if (!['passed', 'not-connected'].includes(qa.state))
    throw Object.assign(new Error(`QA: ${qa.state}: ${qa.reason.replace(/^QA: /, '')}`), { qa, lists: qa.lists });
  return qa;
}

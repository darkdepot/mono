import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { qaRecipeSource, qaBeforeMerge, QA_REGISTRY as registry } from './qa-recipe.mjs';
import { atomicJson, canonical } from './runtime.mjs';
import { withTaskMutex } from './qa-mutex.mjs';
import { applyRemarkOutcomes, validateRemarkOutcomes } from './qa-remarks.mjs';

const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const ISSUE_RE = /^[A-Z][A-Z0-9]*-\d+$/;
const COMMENT_HASH_RE = /^#comment-[A-Za-z0-9_-]+$/i;
const need = (ok, message) => { if (!ok) throw new Error(`QA: ${message}`); };
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export { qaRecipeSource };

export const MOBILE_RELEASE_LINE = 'мобильный выпуск решает владелец';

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

const gateFile = (root, issue, head) => path.join(root, 'qa', issue, head, 'gate.json');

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

function lastPinsFile(root, issue) {
  const attempts = fs.readdirSync(path.join(root, 'dispatch')).filter(name => name.startsWith(`${issue}-a`))
    .map(name => Number(name.slice(issue.length + 2)))
    .filter(attempt => Number.isSafeInteger(attempt) && attempt > 0 && fs.existsSync(path.join(root, 'dispatch', `${issue}-a${attempt}`, 'pins.json')));
  return path.join(root, 'dispatch', `${issue}-a${Math.max(...attempts)}`, 'pins.json');
}

function recordedPinsFile(root, issue, entry) {
  if (typeof entry?.pins?.file === 'string' && entry.pins.file.trim()) return entry.pins.file;
  if (Number.isSafeInteger(entry?.attempt) && entry.attempt > 0) {
    const attemptPins = path.join(root, 'dispatch', `${issue}-a${entry.attempt}`, 'pins.json');
    if (fs.existsSync(attemptPins)) return attemptPins;
  }
  return lastPinsFile(root, issue);
}

// Reads recorded risk across legacy workers.json/pins.json, issue risk.json, and gate.json; strictest wins.
export function recordedRisk(root, issue, head = null) {
  const resolvedRoot = typeof root === 'string' && root.trim() ? path.resolve(root) : root;
  let entry = null, pins = null, issueRisk = null, gate = null;
  try { entry = read(path.join(resolvedRoot, 'workers.json'))?.[issue] ?? null; } catch {}
  const explicitPins = typeof entry?.pins?.file === 'string' && entry.pins.file.trim() ? entry.pins.file.trim() : null;
  const expectedDigest = typeof entry?.pins?.digest === 'string' && /^[a-f0-9]{64}$/i.test(entry.pins.digest) ? entry.pins.digest.toLowerCase() : null;
  if (explicitPins && expectedDigest) {
    let bytes;
    try { bytes = fs.readFileSync(explicitPins); }
    catch (error) { throw new Error(`QA: закреплённые настройки запуска не читаются для ${issue} (${explicitPins}): ${error.code ?? error.message}`); }
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== expectedDigest) throw new Error(`QA: не совпал отпечаток закреплённых настроек запуска для ${issue} (${explicitPins})`);
    try { pins = JSON.parse(bytes.toString('utf8')); }
    catch (error) { throw new Error(`QA: повреждён JSON закреплённых настроек запуска для ${issue} (${explicitPins}): ${error.message}`); }
  } else {
    try { pins = read(recordedPinsFile(resolvedRoot, issue, entry)); } catch {}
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

function taskTesterMode(root, issue, { head, risk, release } = {}) {
  const requested = parseRisk(risk);
  const recorded = root && issue ? recordedRisk(root, issue, head) : { risk: null, release: false, nonReleaseRisky: false };
  if (recorded.nonReleaseRisky) return 'gate';
  if (release === true) return 'release';
  if (recorded.risk === 'risky') return 'gate';
  if (recorded.release && requested !== 'risky') return 'release';
  const effective = stricterRisk(requested, recorded.risk);
  return effective === 'risky' ? 'gate' : ORDINARY_RISKS.includes(effective) ? 'release' : 'no-risk';
}

export function testerMode(config, { root, issue, head, risk, release } = {}) {
  const parsedRisk = parseRisk(risk);
  const recipe = qaRecipeSource(config);
  if (config.qa?.enabled === false) return 'off';
  if (!qaBeforeMerge(config)) return 'on-request';
  if (!recipe) return config.qa?.enabled === true ? 'setup' : 'ask';
  return taskTesterMode(root, issue, { head, risk: parsedRisk, release });
}

export function qaRecipeDigest(config) {
  const source = qaRecipeSource(config);
  if (!source) throw new Error('QA: no recipe to fingerprint');
  let recipe;
  if (source === 'config') {
    const { enabled, beforeMerge, earlyStart, screenCheck, seats, ...rest } = config.qa;
    recipe = canonical(rest);
  } else {
    const lines = fs.readFileSync(registry, 'utf8').split('\n');
    const start = lines.indexOf(`<!-- mono-qa product: ${config.projectName} -->`);
    const end = lines.findIndex((line, index) => index > start && /^## /.test(line));
    recipe = lines.slice(start, end === -1 ? undefined : end).join('\n');
  }
  return crypto.createHash('sha256').update(`${source}\n${recipe}`).digest('hex');
}

const LINEAR_ISSUE_PATH_RE = /^\/[^/]+\/issue\/([A-Z][A-Z0-9]*-\d+)(?:\/[^/]+)?\/?$/i;

function parseLinearReportUrl(raw, issue) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.origin !== 'https://linear.app') return null;
  const match = LINEAR_ISSUE_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const key = match[1].toUpperCase();
  if (ISSUE_RE.test(issue ?? '') && key !== issue.toUpperCase()) return null;
  if (!COMMENT_HASH_RE.test(parsed.hash)) return null;
  return trimmed;
}

// Validates the merge-request `qa` field: `{ verdict: "passed", head: "<40-char SHA>", report: "<Linear comment URL>", remarks?: [...] }`.
export function validateQaClaim(qa, { issue, head }) {
  if (!qa || typeof qa !== 'object' || Array.isArray(qa)) {
    return { ok: false, reason: 'QA: поле qa должно быть объектом { verdict, head, report }' };
  }
  if (qa.verdict !== 'passed') {
    const detail = qa.verdict ? `вердикт "${qa.verdict}" (нужен "passed")` : 'вердикт не указан (нужен "passed")';
    return { ok: false, reason: `QA: проверка не пройдена — ${detail}` };
  }
  if (!sha(qa.head) || qa.head !== head) {
    return { ok: false, reason: `QA: проверка относится к другому коммиту (${qa.head ?? 'не указан'}), ожидается ${head}` };
  }
  const report = parseLinearReportUrl(qa.report, issue);
  if (!report) {
    return { ok: false, reason: `QA: нужна ссылка на комментарий отчёта QA в Linear для задачи ${issue} (https://linear.app/.../issue/${issue}#comment-...)` };
  }
  if (qa.remarks !== undefined) {
    try { parseRemarkOutcomes(qa.remarks, issue); }
    catch (error) { return { ok: false, reason: error.message.startsWith('QA: ') ? error.message : `QA: ${error.message}` }; }
  }
  return { ok: true, head: qa.head, report, ...(typeof qa.kind === 'string' ? { kind: qa.kind } : {}) };
}

// Read-only compatibility for legacy `mono-qa certificate` reports already stored on disk.
export function parseLegacyCertificate(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  if (typeof report.certificate === 'string') {
    const text = report.certificate.replace(/\r\n/g, '\n').trim();
    const prefix = 'mono-qa certificate\n';
    if (!text.startsWith(prefix)) return null;
    try {
      const parsed = JSON.parse(text.slice(prefix.length));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof report.verdict === 'string' && typeof report.head === 'string' ? report : null;
}

export function readLegacyQaReport(root, issue, head, scope = 'task') {
  if (!root || !ISSUE_RE.test(issue ?? '') || !sha(head)) return null;
  const file = path.join(path.resolve(root), 'qa', issue, head, `${scope}-report.json`);
  if (!fs.existsSync(file)) return null;
  let report;
  try { report = read(file); } catch { return null; }
  const cert = parseLegacyCertificate(report);
  if (!cert) return null;
  if (cert.head !== head) return { state: 'failed', reason: `QA: прежний ${scope}-отчёт относится к другому коммиту (${cert.head} !== ${head})`, legacy: true };
  if (scope === 'task' && cert.issue && cert.issue !== issue) {
    return { state: 'failed', reason: `QA: прежний ${scope}-отчёт относится к другой задаче (${cert.issue} !== ${issue})`, legacy: true };
  }
  if (cert.mode === 'given-version' || cert.recipeSource === 'file' || cert.gateEligible === false) {
    return { state: 'failed', reason: `QA: прежний ${scope}-сертификат не открывает слияние`, legacy: true };
  }
  if (cert.verdict === 'passed') {
    return { state: 'passed', reason: `прежняя ${scope}-проверка пройдена`, legacy: true, certificate: cert };
  }
  if (typeof cert.verdict === 'string') {
    return { state: 'failed', reason: `QA: прежняя ${scope}-проверка завершилась со статусом "${cert.verdict}"`, legacy: true, certificate: cert };
  }
  return null;
}

export function qaDeliveryState({ root, config, issue, head, risk, release, qa, mode = 'ship', forceGate = false, allowLegacy = false }) {
  let connected = false;
  try {
    const recipeSource = qaRecipeSource(config);
    const tester = forceGate ? 'gate' : testerMode(config, { root, issue, head, risk, release });
    if (!recipeSource || (tester !== 'gate' && mode === 'ship')) {
      if (qa !== undefined && qa !== null) {
        need(ISSUE_RE.test(issue ?? '') && sha(head), 'нужны ключ задачи и полный 40-символьный SHA коммита');
        const checked = validateQaClaim(qa, { issue, head });
        if (!checked.ok) return { state: 'failed', reason: checked.reason, connected: Boolean(recipeSource) };
      }
      return {
        state: 'not-connected',
        reason: TESTER_LINES[tester === 'gate' ? 'setup' : tester],
        ...(tester === 'setup' ? { setup: 'recipe' } : {}),
      };
    }
    connected = true;
    need(ISSUE_RE.test(issue ?? '') && sha(head), 'нужны ключ задачи и полный 40-символьный SHA коммита');

    if (qa !== undefined && qa !== null) {
      const checked = validateQaClaim(qa, { issue, head });
      if (!checked.ok) return { state: 'failed', reason: checked.reason, connected: true };
      return {
        state: 'passed',
        reason: 'QA passed',
        head: checked.head,
        report: checked.report,
        ...(checked.kind ? { kind: checked.kind } : {}),
      };
    }

    if (allowLegacy) {
      const legacyTask = readLegacyQaReport(root, issue, head, 'task');
      if (legacyTask) {
        if (legacyTask.state !== 'passed') return { state: 'failed', reason: legacyTask.reason, connected: true, legacy: true };
        const legacyProject = readLegacyQaReport(root, issue, head, 'project');
        if (legacyProject && legacyProject.state !== 'passed') {
          return { state: 'failed', reason: legacyProject.reason, connected: true, legacy: true };
        }
        return { state: 'passed', reason: legacyTask.reason, legacy: true };
      }
    }

    return {
      state: 'waiting',
      reason: `QA: передайте поле qa: { verdict: "passed", head: "${head}", report: "https://linear.app/.../issue/${issue}#comment-..." } в запросе слияния`,
      connected: true,
    };
  } catch (error) {
    return {
      state: 'failed',
      reason: error.message.startsWith('QA: ') ? error.message : `QA: ${error.message}`,
      connected,
    };
  }
}

export function requireQaPassed(input) {
  const qa = qaDeliveryState(input);
  if (!['passed', 'not-connected'].includes(qa.state)) {
    throw Object.assign(new Error(`QA: ${qa.state}: ${qa.reason.replace(/^QA: /, '')}`), { qa });
  }
  return qa;
}

// Parses remark outcomes shared by `close-polish --remarks` and `deploy.mjs merge` `qa.remarks`:
// [{ id: "SRC-1:SC-L1" | "SC-L1", issue?, outcome: "closed"|"open"|"not-rechecked", evidence? }].
function parseRemarkOutcomes(remarks, defaultIssue) {
  const allByIssue = new Map(), closedByIssue = new Map();
  if (remarks === undefined || remarks === null) return { allByIssue, closedByIssue };
  need(Array.isArray(remarks), 'remarks must be a JSON array');
  for (const row of remarks) {
    need(row && typeof row === 'object' && !Array.isArray(row), 'each remark outcome must be an object');
    need(typeof row.id === 'string' && row.id.trim().length > 0, 'remark outcome needs id');
    need(['closed', 'open', 'not-rechecked'].includes(row.outcome), 'remark outcome must be closed, open or not-rechecked');
    const evidence = typeof row.evidence === 'string' ? [row.evidence] : row.evidence;
    need(evidence === undefined || Array.isArray(evidence), `remark ${row.id} evidence must be a file path or array`);
    let targetIssue = row.issue ?? defaultIssue;
    let remarkId = row.id.trim();
    const prefixed = /^([A-Z][A-Z0-9]*-\d+):(.+)$/.exec(remarkId);
    if (prefixed) {
      if (row.issue !== undefined) {
        need(row.issue === prefixed[1], `remark issue ${row.issue} conflicts with id prefix ${prefixed[1]}`);
      }
      targetIssue = prefixed[1];
      remarkId = prefixed[2];
    }
    need(ISSUE_RE.test(targetIssue ?? ''), `invalid remark issue ${targetIssue}`);
    const entry = { id: remarkId, outcome: row.outcome, ...(evidence !== undefined ? { evidence } : {}) };
    const all = allByIssue.get(targetIssue) ?? [];
    all.push(entry);
    allByIssue.set(targetIssue, all);
    if (row.outcome === 'closed') {
      const closed = closedByIssue.get(targetIssue) ?? [];
      closed.push(entry);
      closedByIssue.set(targetIssue, closed);
    }
  }
  return { allByIssue, closedByIssue };
}

// Validates the entire remark outcomes list against ledgers and evidence files BEFORE any write.
export function prepareRemarkOutcomes(root, remarks, defaultIssue, head) {
  const resolvedRoot = path.resolve(root);
  const parsed = parseRemarkOutcomes(remarks, defaultIssue);
  for (const [targetIssue, entries] of parsed.allByIssue) {
    validateRemarkOutcomes(resolvedRoot, targetIssue, head, entries);
  }
  return parsed;
}

// Applies validated closed remark outcomes and returns only the remarks actually changed.
export function commitRemarkOutcomes(root, closedByIssue, head, at = new Date().toISOString(), options = {}) {
  const resolvedRoot = path.resolve(root);
  const closedRemarks = [];
  for (const [targetIssue, entries] of closedByIssue ?? []) {
    const applied = applyRemarkOutcomes(resolvedRoot, targetIssue, head, entries, at, options);
    closedRemarks.push(...applied.map(id => `${targetIssue}:${id}`));
  }
  return closedRemarks;
}

// Closes a polish task on the current `main` SHA without code changes once QA passed on that SHA.
export function closePolish({ root, config, issue, head, qa, remarks, mainTip, at = new Date().toISOString() }) {
  need(ISSUE_RE.test(issue ?? '') && sha(head), 'close-polish needs an issue key and a full main SHA');
  const resolvedRoot = path.resolve(root);
  return withTaskMutex(resolvedRoot, issue, () => {
    const file = gateFile(resolvedRoot, issue, head);
    let prior = null;
    try { prior = read(file); } catch {}
    if (prior?.closedWithoutChanges === true && prior.state === 'passed' && prior.issue === issue && prior.head === head) {
      return {
        state: 'closed', issue, head, at: prior.at ?? at,
        ...(prior.report ? { report: prior.report } : {}),
        ...(Array.isArray(prior.closedRemarks) && prior.closedRemarks.length ? { closedRemarks: prior.closedRemarks } : {}),
      };
    }
    if (mainTip) {
      const tip = mainTip();
      if (tip !== head) {
        return { state: 'waiting', reason: `QA: ветка main уже на ${tip}, а не на ${head}: прогоните QA на свежем коммите main и повторите` };
      }
    }
    if (!qaRecipeSource(config)) {
      return { state: 'blocked', reason: 'QA: закрытие без правок требует подключённого тестировщика', qa: 'not-connected' };
    }
    const check = qaDeliveryState({ root: resolvedRoot, config, issue, head, qa, mode: 'main-final', forceGate: true });
    if (check.state !== 'passed') {
      return { state: check.state === 'waiting' ? 'waiting' : 'blocked', reason: check.reason };
    }
    const { closedByIssue } = prepareRemarkOutcomes(resolvedRoot, remarks, issue, head);
    const closedRemarks = commitRemarkOutcomes(resolvedRoot, closedByIssue, head, at);
    atomicJson(file, {
      issue,
      head,
      state: 'passed',
      reason: check.reason,
      mode: 'main-final',
      closedWithoutChanges: true,
      ...(check.report ? { report: check.report } : {}),
      ...(closedRemarks.length ? { closedRemarks } : {}),
      at,
    });
    return {
      state: 'closed', issue, head, at,
      ...(check.report ? { report: check.report } : {}),
      ...(closedRemarks.length ? { closedRemarks } : {}),
    };
  });
}

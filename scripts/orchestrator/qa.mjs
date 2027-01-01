#!/usr/bin/env node
import { atomicJson, canonical, digest, readJson, isMain, withLockSync, commandFlags, allowedFlags, sha256File } from '../runtime.mjs';
import path from 'node:path';
import { parseRisk, stricterRisk, recordedRisk, qaRecipeSource, qaDeliveryState, qaRecipeDigest, requireQaPassed, closePolish, writeHostState } from '../qa-gate.mjs';
import { readGateConfig } from '../settings.mjs';
import { launchProfile } from '../model-profiles.mjs';
import { acceptScreenRemark, acceptedScreenRemarks, addRemarks, polishRemarks, readRemarks, screenRoundStatus } from '../qa-remarks.mjs';
import { normalizeShipBinding } from '../ship-certificate.mjs';
import { writeScreenCheck, writeScreenItems, writeScreenFindings, writeLiveRun } from '../review-rounds.mjs';
import { startPass, openQaPass, recordStep, pausePass, settlePass, openPassReason, newRulesBuild, progressFile, publishPassFile } from '../qa-progress.mjs';
import { activeClaudeQaPublication, beginQaPublication, confirmQaPublication, endQaPublication, formatQaPublication, qaPassFolder, qaPublicationPrompt, readQaLaunch } from '../qa-publication.mjs';
import { checkWorkbenchState } from '../workbench.mjs';
import { hostKind, wbName, processBudget } from '../workbench-host.mjs';
import { checkOwnerQaSession, prepareAgentLaunch, verifyClaudeQaLog } from '../agent-launch.mjs';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { detectSleep, readPmsetLog } from '../qa-sleep.mjs';
import { compareScreenComposition, compareScreens, readScreenDesign, screenCaptureDigest, screenRemarkIssues, selectedScreenFiles } from '../qa-screen.mjs';
import { launchGptQa, publishGptQa } from '../qa-gpt-launch.mjs';
import { extractIssueKeys } from '../speed-report.mjs';
import { RECORDINGS, convertQaVideo, recordingBeside, requireVideoTools } from '../qa-video.mjs';
import { createQaCopy, spawnQaWorkspaceCleanup } from '../qa-workspace.mjs';
import { withTaskMutex, withTaskMutexes, withStateMutex } from '../qa-mutex.mjs';
import { prepareDirectDesignSnapshot } from './design-snapshot.mjs';

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u;
const SHA40_RE = /^[a-f0-9]{40}$/u;
const LINEAR_COMMENT_RE = /^https:\/\/linear\.app\/[^/\s]+\/issue\/([^/#\s]+)(?:\/[^/#\s]+)?#comment-[\w-]+$/u;
const SCREEN_OUTCOMES = ['passed', 'mismatches'];
const SCREEN_ITEM_OUTCOMES = ['passed', 'holds', 'blocked', 'remark', 'transient', 'stand-gap'];
const SCREEN_FINAL = ['passed', 'holds', 'blocked', 'remark', 'stand-gap'];
const SCREEN_KINDS = ['look', 'action', 'value', 'state'];
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const oneLine = value => { if (!nonEmpty(value) || /[\r\n]/u.test(value)) throw new Error('screen check: report must be a single line'); };

function parseJsonObjectFlag(raw, name) {
  if (raw === undefined) return undefined;
  const parsed = typeof raw === 'string'
    ? (raw.trim().startsWith('{') ? JSON.parse(raw) : readJson(raw))
    : raw;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`QA: ${name} must be a JSON object or file`);
  }
  return parsed;
}
function ensureNoSymlinkPath(base, segments) {
  let cur = base;
  for (const segment of segments) {
    cur = path.join(cur, segment);
    const stat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`QA: symlink in path: ${cur}`);
  }
  return cur;
}
function ensureDirectDir(root, issue, folder) {
  if (!path.isAbsolute(root ?? '')) throw new Error('QA: absolute --root required');
  if (!ISSUE_KEY_RE.test(issue ?? '')) throw new Error('QA: valid --issue KEY required');
  const resolved = path.resolve(root);
  ensureNoSymlinkPath(resolved, ['qa', issue, folder]);
  const dir = path.join(resolved, 'qa', issue, folder);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function persistPreparedRisk({ root, issue, head, risk, qa, release }) {
  if (!risk || !path.isAbsolute(root ?? '') || !ISSUE_KEY_RE.test(issue ?? '') || !SHA40_RE.test(head ?? '')) return;
  const file = path.join(root, 'qa', issue, head, 'gate.json');
  withTaskMutex(root, issue, () => {
    let prior = null;
    try { prior = readJson(file); } catch (error) { if (error.code !== 'ENOENT') return; }
    const nextRisk = stricterRisk(prior?.risk, risk);
    if (prior && typeof prior === 'object' && !Array.isArray(prior)) {
      if (prior.risk === nextRisk) return;
      atomicJson(file, { ...prior, risk: nextRisk });
      return;
    }
    atomicJson(file, {
      issue,
      head,
      risk: nextRisk,
      ...(release === true ? { release: true } : {}),
      state: qa?.state ?? 'waiting',
      reason: qa?.reason ?? null,
      lists: qa?.lists ?? null,
      at: Date.now(),
    });
  });
}

// Read-only deploy preparation; the caller supplies the freshly read PR head.
// MONO-532 (R9), MONO-1480, MONO-1495: accepts --risk / --pr from the orchestrator's request without requiring workers.json,
// and records risk in gate.json so deploy.mjs merge sees the prepared risk.
export function prepareQa({ root, config, issue, head, shipReport, pr, repo, risk, release }) {
  const parsedRisk = parseRisk(risk);
  if (!qaRecipeSource(config)) {
    const qa = qaDeliveryState({ root, config, issue, head, risk: parsedRisk, release });
    persistPreparedRisk({ root, issue, head, risk: parsedRisk, qa, release });
    return qa;
  }
  let ship;
  if (shipReport) {
    const report = readJson(shipReport);
    if (report.issue !== issue || report.head !== head) throw new Error('QA: current issue/PR head differs from ship');
    ship = normalizeShipBinding(report, { issue, head });
  } else if (pr !== undefined) {
    ship = normalizeShipBinding({ issue, head, pr, ...(repo ? { repo } : {}) }, { issue, head });
  } else {
    throw new Error('QA: --ship-report or --pr required');
  }
  try {
    const qa = requireQaPassed({ root, config, issue, head, ship, risk: parsedRisk, release });
    persistPreparedRisk({ root, issue, head, risk: parsedRisk, qa, release });
    return qa;
  } catch (error) {
    persistPreparedRisk({ root, issue, head, risk: parsedRisk, qa: error?.qa, release });
    throw error;
  }
}

// MONO-1135, MONO-1480: what a release check starts from: every task and every commit without a task since the previous release.
// A task is risky when any of its attempts or the caller's risk map marks it so. Risky ones come first, then unrecorded.
export function releaseScope({ root, repo, from, to, risks }) {
  const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const sha = name => git('rev-parse', '--verify', '--end-of-options', `${name}^{commit}`);
  const base = sha(from), head = sha(to);
  try { git('merge-base', '--is-ancestor', base, head); } catch { throw new Error(`release-scope: ${from} is not an ancestor of ${to}`); }
  const changes = new Map();
  for (const line of git('log', '--reverse', '--format=%H%x09%s', `${base}..${head}`).split('\n').filter(Boolean)) {
    const commit = line.slice(0, 40), title = line.slice(41), keys = extractIssueKeys(title);
    for (const issue of keys.length ? keys : [null]) {
      const id = issue ?? commit;
      if (!changes.has(id)) changes.set(id, { issue, risk: issue && highestRisk(root, issue, risks), commits: [] });
      changes.get(id).commits.push({ commit, title });
    }
  }
  const order = change => change.risk === 'risky' ? 0 : change.risk === null ? 1 : 2;
  return { base, head, changes: [...changes.values()].sort((a, b) => order(a) - order(b)) };
}
function highestRisk(root, issue, risks) {
  const requested = parseRisk(risks?.[issue], `risks[${issue}]`);
  const { risk } = recordedRisk(root, issue), dir = path.join(root, 'dispatch');
  const attempts = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith(`${issue}-a`)) : [];
  let recorded = risk;
  for (const name of attempts) {
    try { recorded = stricterRisk(recorded, readJson(path.join(dir, name, 'pins.json')).risk); } catch {}
  }
  return stricterRisk(requested, recorded);
}

// MONO-1480: direct-session live-run recorded under qa/<KEY>/live-run/<head>.json without dispatch pins.
export function recordDirectLiveRun({ root, issue, head, outcome, report, reason, replace }) {
  if (!SHA40_RE.test(head ?? '')) throw new Error('live-run: head must be a full commit SHA');
  if (!['passed', 'failed'].includes(outcome)) throw new Error('live-run: outcome must be passed or failed');
  const dir = ensureDirectDir(root, issue, 'live-run');
  const reportIssue = LINEAR_COMMENT_RE.exec(report ?? '')?.[1];
  if (!reportIssue || reportIssue.toUpperCase() !== issue.toUpperCase())
    throw new Error('live-run: report must link to the Linear issue comment for this task');
  if ((outcome === 'failed' || replace) && !nonEmpty(reason))
    throw new Error('live-run: --reason required for failed or --replace');
  const file = path.join(dir, `${head}.json`);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`live-run: symlink in result path: ${file}`);
  return withLockSync(`${file}.lock`, () => {
    const prior = fs.existsSync(file) ? readJson(file) : null;
    if (Boolean(prior) !== Boolean(replace)) throw new Error(prior
      ? 'live-run: result already recorded; use --replace with a reason'
      : 'live-run: no result on this head to replace');
    const { history = [], ...previous } = prior ?? {};
    atomicJson(file, {
      head, issue, outcome, report, reason: reason?.trim() ?? null, recordedAt: new Date().toISOString(),
      history: prior ? [...history, previous] : [],
    });
    return file;
  });
}

function validDirectScreenItems(items) {
  if (!Array.isArray(items) || !items.length) throw new Error('screen check: the list needs items');
  const ids = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'object' || !nonEmpty(item.id) || ids.has(item.id)) throw new Error('screen check: each item needs a unique id');
    ids.add(item.id);
    if (!nonEmpty(item.artboard) || !nonEmpty(item.mode) || !nonEmpty(item.expectation)) throw new Error(`screen check: item ${item.id} needs artboard, mode and expectation`);
    if (item.source === 'design') { if (!SCREEN_KINDS.includes(item.kind)) throw new Error(`screen check: design item ${item.id} needs kind look, action, value or state`); }
    else if (item.source !== 'task' || item.kind !== undefined) throw new Error(`screen check: item ${item.id} must be a design item with kind or a task item without kind`);
  }
  return items.map(({ id, source, kind, artboard, mode, expectation, image }) => ({
    id, source, ...(kind ? { kind } : {}), artboard, mode, expectation, ...(image !== undefined ? { image } : {}),
  }));
}
const directItemIdentity = item => digest({ id: item.id, source: item.source, kind: item.kind ?? null, artboard: item.artboard, mode: item.mode, expectation: item.expectation, ...(item.image !== undefined ? { image: item.image } : {}) });
const directItemsDigest = (items, files) => digest(files === undefined ? items : { items, files });

// MONO-1480: direct-session screen-items and screen-check recorded under qa/<KEY>/screen-check/ without dispatch pins.
export function recordDirectScreenItems({ root, issue, head, items, design: designPath }) {
  if (!SHA40_RE.test(head ?? '')) throw new Error('screen check: head must be a full commit SHA');
  const dir = ensureDirectDir(root, issue, 'screen-check');
  const resolvedRoot = path.resolve(root);
  const raw = readJson(items);
  const list = validDirectScreenItems(Array.isArray(raw) ? raw : raw?.items);
  const resolvedDesign = designPath ? path.resolve(designPath) : null;
  const recheck = Array.isArray(raw?.recheck) ? raw.recheck : [];
  const ids = new Map(list.map(item => [item.id, item]));
  if (!recheck.every(id => ids.has(id))) throw new Error('screen check: recheck must name items of the list');
  const file = path.join(dir, `${head}.items.json`);
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`screen check: symlink in path: ${file}`);
  return withTaskMutex(resolvedRoot, issue, () => {
    if (fs.existsSync(path.join(dir, `${head}.json`))) throw new Error('screen check: this head already has a result; its list is fixed');
    const prior = fs.existsSync(file) ? readJson(file) : null;
    let design = null;
    let savedDesign = null;
    if (resolvedDesign) {
      design = readScreenDesign(resolvedDesign, issue);
      savedDesign = { manifest: resolvedDesign, recordId: design.recordId, images: design.images };
    } else if (prior?.design) {
      design = resolveSavedScreenDesign(prior, null, issue);
      savedDesign = prior.design;
    }
    let files = raw?.files;
    if (design) {
      files = selectedScreenFiles(design, files !== undefined ? files : prior?.files, { explicit: true });
      if (list.some(item => item.image !== undefined && !files.includes(item.image)))
        throw new Error('screen check: item image must name a selected PNG');
    } else if (files !== undefined) throw new Error('screen check: selected files need --design');
    atomicJson(file, {
      head, issue, items: list, ...(files ? { files } : {}),
      ...(savedDesign ? { design: savedDesign } : {}),
      digest: directItemsDigest(list, files),
      recheck: [...new Set(recheck)], savedAt: new Date().toISOString(),
    });
    return file;
  });
}

function resolveSavedScreenDesign(list, designPath, issue) {
  const saved = list?.design;
  const resolvedArg = designPath ? path.resolve(designPath) : null;
  if (!saved) {
    if (resolvedArg) throw new Error('screen check: screen-items was saved without --design; save screen-items with --design first');
    return null;
  }
  if (!nonEmpty(saved.manifest) || !path.isAbsolute(saved.manifest)) {
    throw new Error('screen check: saved design binding is missing a valid manifest path');
  }
  const savedManifest = path.resolve(saved.manifest);
  if (resolvedArg && resolvedArg !== savedManifest) {
    throw new Error('screen check: --design differs from the design saved with screen-items');
  }
  const design = readScreenDesign(savedManifest, issue);
  if (saved.recordId !== undefined && design.recordId !== saved.recordId
      || saved.images !== undefined && canonical(design.images) !== canonical(saved.images)) {
    throw new Error('screen check: saved design manifest changed since screen-items');
  }
  return design;
}

export function recordDirectScreenCheck({ root, issue, head, outcome, findings, report, design: designPath, replace, reason }) {
  if (!SHA40_RE.test(head ?? '')) throw new Error('screen check: head must be a full commit SHA');
  oneLine(report);
  const dir = ensureDirectDir(root, issue, 'screen-check');
  const resolvedRoot = path.resolve(root);
  const file = path.join(dir, `${head}.json`);
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`screen check: symlink in path: ${file}`);
  if (findings === undefined) {
    if (!SCREEN_OUTCOMES.includes(outcome)) throw new Error(`screen check: outcome must be ${SCREEN_OUTCOMES.join(' or ')}`);
    if (designPath) throw new Error('screen check: approved design requires --findings with a screen comparison');
    if (replace && !nonEmpty(reason)) throw new Error('screen check: --reason required for --replace');
    return withTaskMutex(resolvedRoot, issue, () => {
      if (fs.existsSync(path.join(dir, `${head}.items.json`))) throw new Error('screen check: this head has a saved list of screen items; record the check with --findings');
      const prior = fs.existsSync(file) ? readJson(file) : null;
      if (Boolean(prior) !== Boolean(replace)) throw new Error(prior
        ? 'screen check: result already recorded; use --replace with a reason'
        : 'screen check: no result on this head to replace');
      const { history = [], ...previous } = prior ?? {};
      atomicJson(file, {
        head, issue, outcome, report,
        ...(replace ? { reason: reason.trim() } : {}),
        recordedAt: new Date().toISOString(),
        ...(prior ? { history: [...history, previous] } : {}),
      });
      return file;
    });
  }
  if (replace || reason !== undefined) throw new Error('screen check: --replace and --reason apply only with --outcome');
  const itemsPath = path.join(dir, `${head}.items.json`);
  let lockIssues = [issue];
  try {
    const preList = fs.existsSync(itemsPath) ? readJson(itemsPath) : null;
    const preManifest = preList?.design?.manifest ?? (designPath ? path.resolve(designPath) : null);
    if (preManifest) {
      const preDesign = readScreenDesign(path.resolve(preManifest), issue);
      lockIssues = [...new Set([issue, ...screenRemarkIssues(preDesign)])];
    }
  } catch { /* validated inside mutex */ }
  const runWrite = heldLocks => {
    if (!fs.existsSync(itemsPath)) throw new Error('screen check: no saved list of screen items for this head; save it with screen-items, or use --outcome');
    const list = readJson(itemsPath);
    const design = resolveSavedScreenDesign(list, designPath, issue);
    if (design) {
      const needed = [...new Set([issue, ...screenRemarkIssues(design)])];
      if (needed.some(key => !heldLocks.includes(key))) return { retryLocks: needed };
    }
    const byId = new Map(list.items.map(item => [item.id, item]));
    const parsedFindings = readJson(findings);
    const entries = Array.isArray(parsedFindings) ? parsedFindings : parsedFindings?.items;
    if (!Array.isArray(entries)) throw new Error('screen check: findings need an items list');
    const seen = new Set();
    for (const entry of entries) {
      const item = byId.get(entry?.id);
      if (!item) throw new Error(`screen check: finding ${entry?.id} is not on the saved list`);
      if (seen.has(entry.id)) throw new Error(`screen check: finding ${entry.id} is given twice`);
      seen.add(entry.id);
      if (!SCREEN_ITEM_OUTCOMES.includes(entry.outcome)) throw new Error(`screen check: finding ${entry.id} needs outcome ${SCREEN_ITEM_OUTCOMES.join(', ')}`);
      if (entry.outcome === 'remark' && item.kind !== 'look') throw new Error(`screen check: ${entry.id} is not a look item; a difference there holds`);
      if (design && entry.outcome === 'remark') throw new Error('screen check: put look findings in the screen comparison with visible or a named noise kind');
      if (!design && entry.outcome === 'holds' && item.kind === 'look') throw new Error(`screen check: look item ${entry.id} never holds; it is a remark`);
      if (entry.outcome === 'stand-gap' && !['look', 'state'].includes(item.kind)) throw new Error(`screen check: stand-gap only on a look or state item (${entry.id})`);
      const evidence = entry.evidence ?? [];
      if (!Array.isArray(evidence) || !evidence.every(f => nonEmpty(f) && path.isAbsolute(f) && fs.statSync(f, { throwIfNoEntry: false })?.isFile()))
        throw new Error(`screen check: finding ${entry.id} evidence must be existing absolute files`);
      if (['passed', 'holds', 'remark', 'stand-gap'].includes(entry.outcome) && !evidence.length) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs evidence`);
      if (['holds', 'remark'].includes(entry.outcome) && !nonEmpty(entry.actual)) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs what was seen (actual)`);
      if (['blocked', 'transient', 'stand-gap'].includes(entry.outcome) && !nonEmpty(entry.reason)) throw new Error(`screen check: ${entry.outcome} ${entry.id} needs a reason`);
    }
    const now = new Date().toISOString();
    const same = fs.existsSync(file) ? readJson(file) : null;
    if (same && (!Array.isArray(same.results) || same.items !== list.digest)) throw new Error('screen check: this head already has a result of another list');
    const results = new Map((same?.results ?? []).map(row => [row.id, row]));
    for (const entry of entries) if (SCREEN_FINAL.includes(results.get(entry.id)?.outcome))
      throw new Error(`screen check: ${entry.id} already has a result on this head; a check of the same head covers only items without one`);
    const fresh = [];
    for (const entry of entries) {
      const item = byId.get(entry.id);
      const result = { id: item.id, source: item.source, ...(item.kind ? { kind: item.kind } : {}), artboard: item.artboard, mode: item.mode,
        expectation: item.expectation, identity: directItemIdentity(item), outcome: entry.outcome, ...(entry.actual ? { actual: entry.actual } : {}),
        ...(entry.reason ? { reason: entry.reason } : {}), evidence: entry.evidence ?? [], head, checkedAt: now };
      results.set(item.id, result); fresh.push(result);
    }
    const ordered = list.items.map(item => results.get(item.id)).filter(Boolean);
    if (!design && parsedFindings.comparison !== undefined) throw new Error('screen check: comparison has no approved design');
    if (same?.comparison && parsedFindings.comparison && canonical(same.comparison) !== canonical(parsedFindings.comparison))
      throw new Error('screen check: the comparison is already recorded on this head');
    const comparisonInput = same?.comparison ?? parsedFindings.comparison;
    const accepted = design && comparisonInput ? screenRemarkIssues(design).flatMap(key => acceptedScreenRemarks(resolvedRoot, key).map(row => key !== issue ? { ...row, issue: key } : row)) : [];
    let comparison;
    if (design) {
      if (comparisonInput) {
        const selected = selectedScreenFiles(design, list.files, { explicit: true });
        const gaps = new Set(ordered.filter(row => row.outcome === 'stand-gap' && nonEmpty(row.reason) && row.evidence?.length > 0).map(row => row.id));
        comparison = compareScreens(design, comparisonInput, {
          head, files: selected, standGaps: list.items.filter(row => ['look', 'state'].includes(row.kind) && gaps.has(row.id)),
          accepted, evidenceRoot: path.join(resolvedRoot, 'qa', issue, head),
        });
      } else comparison = null;
    }
    const captureDigest = comparison ? screenCaptureDigest(comparison) : null;
    if (same?.comparison && same.captureDigest !== captureDigest) throw new Error('screen check: the recorded screen evidence changed');
    const byResult = new Map(ordered.map(row => [row.id, row]));
    const unfinished = list.items.filter(item => !SCREEN_FINAL.includes(byResult.get(item.id)?.outcome)).map(item => item.id);
    const holding = list.items.filter(item => {
      const row = byResult.get(item.id);
      if (row?.outcome !== 'holds') return row?.outcome === 'blocked';
      return item.kind !== 'look' || !comparison?.accepted.some(acc =>
        (item.image ?? (list.files?.length === 1 ? list.files[0] : undefined)) === acc.image
        && acc.sources.some(src => src.description === row.actual));
    }).map(item => item.id);
    const blocked = holding.length > 0 || comparison?.holding.length > 0;
    const verdict = blocked ? 'mismatches' : unfinished.length || comparison === null ? 'continue' : 'passed';
    const missingModes = [...new Set(list.items.map(item => `${item.artboard} ${item.mode}`))]
      .filter(pair => !ordered.some(row => `${row.artboard} ${row.mode}` === pair && SCREEN_FINAL.includes(row.outcome)));
    const decisions = comparison ? screenRoundStatus(resolvedRoot, issue, head, comparison, { record: true, accepted }) : [];
    const added = addRemarks(resolvedRoot, issue, head, fresh.filter(row => row.outcome === 'remark').map(row => ({
      id: `SC-${row.id}`, source: 'screen-check', item: row.id, artboard: row.artboard, mode: row.mode, kind: row.kind,
      expected: row.expectation, actual: row.actual, evidence: row.evidence,
    })), now);
    atomicJson(file, {
      head, issue, outcome: verdict, report, items: list.digest, results: ordered, unfinished, holding, missingModes,
      ...(comparisonInput ? { comparison: comparisonInput, captureDigest } : {}),
      checks: [...(same?.checks ?? []), { recordedAt: now, report, findings: entries.length }], recordedAt: now,
    });
    return {
      file, outcome: verdict, unfinished, holding, missingModes, remarks: added,
      ...(comparison ? {
        screenComparison: comparison,
        screenDecisions: decisions,
        ...(comparison.unmatchedAccepted?.length ? { unmatchedAccepted: comparison.unmatchedAccepted } : {}),
      } : {}),
    };
  };
  let result = withTaskMutexes(resolvedRoot, lockIssues, () => runWrite(lockIssues));
  if (result?.retryLocks) {
    result = withTaskMutexes(resolvedRoot, result.retryLocks, () => runWrite(result.retryLocks));
  }
  return result;
}

function launchPins(pins) {
  const file = path.resolve(pins), launch = readJson(file);
  if (launch.screenCheck !== true) throw new Error('screen check: the attempt is not pinned with screenCheck');
  return { file, digest: sha256File(file) };
}
// MONO-481: the host records its screen check of one committed head for an attempt pinned with screenCheck.
// MONO-521: with a saved list of screen items (screen-items) the check is recorded by items with --findings.
export function recordScreenCheck({ pins, head, outcome, findings, report }) {
  const binding = launchPins(pins);
  if (findings !== undefined) return writeScreenFindings(head, readJson(findings), report, binding);
  return writeScreenCheck(head, outcome, report, binding);
}
export const recordScreenItems = ({ pins, head, items }) => {
  const list = readJson(items);
  return writeScreenItems(head, Array.isArray(list) ? list : list?.items, launchPins(pins), { recheck: list?.recheck ?? [], files: list?.files });
};

// MONO-529 (finding 12): before a rollback to 0.58, which reads no progress file, every pass that would hold the 0.59
// gate over a report on its build: an open pass, or a closed one whose report is not the certificate it closed with.
export function rollbackCheck(root) {
  const qa = path.join(root, 'qa'), held = [];
  // Unreadable folders fail the check; only a missing qa/ is empty.
  const dirs = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
    catch (error) { if (error.code === 'ENOENT' && dir === qa) return []; throw error; } };
  const present = file => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  for (const issue of dirs(qa).filter(name => /^[A-Z][A-Z0-9]*-\d+$/.test(name))) for (const head of dirs(path.join(qa, issue)).filter(name => /^[a-f0-9]{40}$/.test(name)))
    for (const scope of ['task', 'project']) {
      const dir = path.join(qa, issue, head), report = path.join(dir, `${scope}-report.json`);
      if (!present(path.join(dir, `${scope}-progress.json`)) || !present(report)) continue;
      // The gate reads a progress file only on the new rules (kind); a kind-less build reads alike in 0.58 and 0.59.
      let expected = null; try { expected = JSON.parse(fs.readFileSync(path.join(dir, `${scope}-expected.json`), 'utf8')); } catch {}
      if (expected && expected.hostRunner !== 'gpt' && newRulesBuild(dir, scope, expected) === false) continue;
      let bytes = null; try { bytes = fs.readFileSync(report); } catch {}
      const reason = bytes ? openPassReason(root, issue, head, scope, bytes) : `${scope}-report.json on ${head} is unreadable`;
      if (reason) held.push({ issue, head, scope, reason });
    }
  // MONO-529 (review 3): every open remark of the ledgers (a not-rechecked one included): 0.58 has no polish task to
  // hand them to, so the rollback files each as its own Issue first. Listed, never a hold: they stay open in the ledger.
  const remarks = [];
  for (const issue of dirs(qa).filter(name => /^[A-Z][A-Z0-9]*-\d+$/.test(name)))
    for (const remark of readRemarks(root, issue)) if (remark.outcome === 'open')
      remarks.push({ issue, id: remark.id, item: remark.item ?? null, head: remark.head ?? null, actual: remark.actual ?? null });
  // MONO-529 (review 4): the `lists.separate` rows of every merge whose closeout never ran: 0.58 closes such a run
  // without them, so the rollback hands each to the Issue writer first (a row with `link` already has its Issue).
  const separate = [], runs = path.join(root, 'landing/deploy');
  for (const name of fs.existsSync(runs) ? fs.readdirSync(runs).filter(file => file.endsWith('.json')) : []) {
    const run = readJson(path.join(runs, name));
    if (!run?.merge || run.closedAt || run.supersededBy) continue;
    // A gate.json that exists but cannot be read fails the check, like an unreadable folder.
    let gate = null; try { gate = readJson(path.join(qa, run.issue, run.head, 'gate.json')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const row of Array.isArray(gate?.lists?.separate) ? gate.lists.separate : [])
      separate.push({ ...row, issue: run.issue, deployHead: run.head });
  }
  return { held, remarks, separate };
}

// MONO-529 (finding 11): the standalone sleep diagnostic. With the power journal it reads the journal; without one it
// falls back, like `progress pause`, to the steps of the named pass inside the window. Without a journal and without a
// pass there is nothing to read: that is refused, never answered «no sleep».
export function sleepCheck({ root, issue, head, scope = 'task', from, to = new Date().toISOString(), journal = readPmsetLog() }) {
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) throw new Error('sleep-check: --from and --to must be ISO times');
  if (typeof journal === 'string') return detectSleep({ journal, from, to });
  if (!root || !issue || !head) throw new Error('sleep-check: no power journal here; name the pass with --root --issue --head [--scope] to use its steps');
  const progress = readJson(progressFile(path.resolve(root), issue, head, scope));
  const steps = (Array.isArray(progress?.steps) ? progress.steps : [])
    .filter(step => Date.parse(step.at) >= Date.parse(from) && Date.parse(step.at) <= Date.parse(to));
  // Fewer than two steps in the window have no gap to read: that is «cannot tell», never «no sleep».
  if (steps.length < 2) return { sleep: null, source: 'gap', steps: steps.length, reason: 'fewer than two steps of the pass in the window' };
  return { ...detectSleep({ journal: null, steps, from, to }), steps: steps.length };
}

// MONO-521 (U6): the pass progress file of qa/<KEY>/<head>/<scope>-progress.json, written by the host only.
function progress(action, args, resumeLaunch) {
  const scope = args.scope ?? 'task', base = { root: path.resolve(args.root), issue: args.issue, head: args.head, scope, resumeLaunch };
  if (action === 'start') return startPass({ ...base, config: readGateConfig(args.config) });
  // MONO-529 (review 3): step and pause name the pass `start` gave; a step of another pass is refused.
  const pass = /^[1-9][0-9]*$/.test(args.pass ?? '') ? Number(args.pass) : undefined;
  if (action === 'step') return recordStep({ ...base, pass, item: args.item, result: args.result, evidence: args.evidence?.split(','), reason: args.reason, stand: args.stand ?? 'ok' });
  if (action === 'pause') return pausePass({ ...base, pass, reason: args.reason });
  // settle validates the certificate like the gate: it needs the read-back ship certificate of a ship pass.
  if (action === 'settle') {
    const ship = args['ship-report'] ? normalizeShipBinding(readJson(args['ship-report']), { issue: base.issue, head: base.head }) : undefined;
    const launchFile = path.join(path.dirname(progressFile(base.root, base.issue, base.head, scope)), `${scope}-launch.json`);
    const launchId = fs.existsSync(launchFile) ? readJson(launchFile).id : undefined;
    const settled = settlePass({ ...base, config: readGateConfig(args.config), ...(ship ? { ship } : {}) });
    if (settled.action === 'closed') spawnQaWorkspaceCleanup({ ...base, launchId });
    return settled;
  }
  throw new Error('progress: action must be start, step, pause or settle');
}

// MONO-822, MONO-1480: the personal profile of one QA launch, read once. A legacy attempt answers with its own record,
// an empty one included; without a legacy attempt, explicit personalRoles from the orchestrator's request take effect,
// otherwise the live profile applies.
export function qaProfile({ root, issue, scope, personalRoles }) {
  const routes = scope === 'task' ? recordedRisk(root, issue).modelRoutes : null;
  if (routes) return { roles: routes.personalRoles ?? {} };
  if (personalRoles !== undefined) {
    if (personalRoles !== null && (typeof personalRoles !== 'object' || Array.isArray(personalRoles))) {
      throw new Error('QA: personalRoles must be an object');
    }
    return { roles: personalRoles ?? {} };
  }
  return launchProfile();
}

async function launchClaudeQa(identity, args, checkExpected, budget) {
  const name = args.name ?? 'mono:qa';
  const isWorkbench = Boolean(checkExpected) || wbName(name);
  const personalRoles = parseJsonObjectFlag(args['personal-roles'], '--personal-roles');
  const route = await prepareAgentLaunch({ role: 'qa', host: 'claude-code', delegated: true, file: args.config, profile: qaProfile({ ...identity, personalRoles }),
    expectedEngine: 'claude', issue: identity.issue, session: args.session, target: args.target, read: args.read,
    definition: args.definition, name, 'session-started': args['session-started'] }, {}, budget);
  if (route.mode !== 'claude-agent') {
    throw new Error(`qa (${route.model}): для полного имени Claude вне Workbench используйте отдельную сессию claude-cli (qa.mjs open --family claude --model ${route.model} --effort ${route.effort}) или передайте --definition`);
  }
  const { recording } = args;
  const videoOmissionReason = args['video-omission-reason'];
  if ((recording === undefined) === (videoOmissionReason === undefined) ||
      (recording !== undefined && !RECORDINGS.includes(recording))) {
    throw new Error(`qa (${route.model}): укажите --recording cast|webm|mp4 или --video-omission-reason`);
  }
  if (recording) requireVideoTools(recording);
  const open = () => openQaPass({ ...identity, checkExpected, config: readGateConfig(args.config), family: 'claude', agent: name,
    ...(isWorkbench ? { workbench: { root: identity.root, session: args.session, order: { read: args.read, target: JSON.parse(args.target) } } } : {}),
    model: route.model, effort: route.effort, ...(recording && { recordingExtension: 'mp4' }), videoOmissionReason, replace: Boolean(args.replace) });
  const opened = checkExpected && identity.scope === 'project' ? withStateMutex(identity.root, open) : open();
  return { ...opened, ...(recording && { recording: recordingBeside(opened.launch.mainVideo, recording) }),
    ...(route.agentParams && { agentParams: route.agentParams }) };
}

function claudeQaPublication(identity, { agentId, log }, { active, budget }) {
  if (!active) {
    const turn = beginQaPublication(identity, { family: 'claude', agentId, log }, budget);
    return { launchId: turn.launch.id, agentId, turn: turn.turn, token: turn.token, prompt: qaPublicationPrompt(turn) };
  }
  return withTaskMutex(identity.root, identity.issue, () => {
    const launch = readQaLaunch(identity);
    if (!launch.agent) throw new Error(`qa (${launch.model}): запись запуска не относится к помощнику Claude`);
    verifyClaudeQaLog(log, agentId, launch, Boolean(launch.workbench) || wbName(launch.agent), budget);
    const open = openPassReason(identity.root, identity.issue, identity.head, identity.scope);
    if (open) throw new Error(open);
    return activeClaudeQaPublication(identity, agentId);
  });
}

export async function runQaCli(argvInput = process.argv.slice(2)) {
  try {
    const [command, ...argv] = argvInput;
    const args = commandFlags(command === 'progress' ? argv.slice(1) : argv, ['live-run', 'screen-check', 'open', 'launch-claude', 'launch-gpt', 'publish'].includes(command) ? ['replace'] : command === 'prepare' ? ['release'] : []);
    const budget = processBudget();
    // release-scope only reads git and the host's own records.
    const workbench = command !== 'release-scope' && (wbName(args.name) || Boolean(args.session) || (args.root || args.config || args.pins) && hostKind('QA', budget) === 'workbench');
    const checkedState = workbench ? checkWorkbenchState(args, 'QA', command === 'progress' ? 'progress ' + argv[0] : command, budget) : undefined;
    const usage = 'Usage: qa.mjs prepare --config <file> [--root <root> --issue <KEY> --head <SHA> (--ship-report <file> | --pr <N> [--repo <owner/name>]) [--risk tiny|standard|deep|risky] [--release]] | digest --config <file>' +
      ' | release-scope --root <root> --repo <checkout> --from <previous release tag|SHA> --to <release SHA> [--risks <json|file>]' +
      ' | screen-check (--pins <dispatch/KEY-aN/pins.json> | --root <root> --issue <KEY> [--design <file>]) --head <SHA> (--outcome passed|mismatches [--replace --reason <text>] | --findings <file>) --report <link>' +
      ' | live-run (--pins <dispatch/KEY-aN/pins.json> | --root <root> --issue <KEY>) --head <SHA> --outcome passed|failed --report <link> [--reason <text>] [--replace]' +
      ' | screen-items (--pins <dispatch/KEY-aN/pins.json> | --root <root> --issue <KEY> [--design <file>]) --head <SHA> --items <file>' +
      ' | design-snapshot --root <root> --issue <KEY> --config <file> --issue-file <markdown> --dump <dir> (--project-id <uuid> | --polish-of <KEY>)' +
      ' | screen-compare --approved <composition.json> --build <composition.json> [--tool paper|wonder|figma|page]' +
      ' | screen-accept --root <root> --issue <KEY> --screen <name> --point <state>/<point> --description <text> --decision accept|update-design --reason <text> [--link <screen URL>]' +
      ' | progress start|step|pause|settle --root <root> --issue <KEY> --head <SHA> [--scope task|project]' +
      ' [--config <file>] [--launch-id <id> (Workbench progress)] [--ship-report <file>] [--pass <n> (step, pause)] [--item <id> --result <outcome> --evidence <file,file> --reason <text> (step)] [--stand ok|failed] [--reason limit|stand|refused|sleep|invalid (pause)]' +
      ' | sleep-check --from <ISO> [--to <ISO>] [--root <root> --issue <KEY> --head <SHA> [--scope task|project]] | rollback-check --root <root> | state-write --root <root> --file <state.json> --expect <revision>' +
      ' | publish --root <root> --issue <KEY> --head <SHA> [--scope task|project] --part expected|report --file <json> [--session <id> (Workbench)] [--launch-id <id> (Workbench report)] [--replace]' +
      ' | check-owner [--session <id> --target <json> (Workbench)] --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --config <file> --family gpt|claude|antigravity [--model <session model> --effort <session effort>]' +
      ' | open [--session <id> --target <json> (Workbench)] --root <root> --issue <KEY> --head <SHA> [--scope task|project] --config <file> --family gpt|claude|antigravity [--model <session model> --effort <session effort>] (--main-video <path> | --video-omission-reason <text>) [--replace]' +
      ' | copy --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --source <checkout> [--name <name>] [--version <SHA>]' +
      ' | launch-claude --root <root> --issue <KEY> --head <SHA> [--scope task|project] --config <file> [--name <agent>] [--definition <file> --session-started <ISO>] (--recording cast|webm|mp4 | --video-omission-reason <text>) [--replace]' +
      ' | video --from <recording.cast|webm> --to <main video.mp4>' +
      ' | launch-gpt --root <root> --issue <KEY> --head <SHA> [--scope task|project] --repo <checkout> --config <file> --expected <json> --issue-file <markdown> [--ship-report <file>] [--video-omission-reason <text>] [--replace]' +
      ' | verify-claude --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --agent-id <id> --log <jsonl>' +
      ' | publication-body --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id>' +
      ' | publish-gpt --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id>' +
      ' | publication-claude-begin --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --agent-id <id> --log <jsonl>' +
      ' | publication-claude-active --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --agent-id <id> --log <jsonl>' +
      ' | publication-claude-end --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --token <token>' +
      ' | confirm-publication --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --comment-id <id> --body-file <file> [--attachment-id <id> --downloaded-file <path>] [--ship-report <file>]' +
      ' | polish-remarks --root <root> --sources <file: [{issue, head}] merged source builds> [--noise-only true]' +
      ' | close-polish --root <root> --config <file> --issue <KEY> --head <current main SHA> --repo <owner/name>';
    if (command === 'digest') {
      allowedFlags(args, ['config']);
      if (!args.config) throw new Error(`${usage}\nmissing --config`);
      console.log(JSON.stringify({ recipeDigest: qaRecipeDigest(readGateConfig(args.config)) }));
    } else if (command === 'video') {
      allowedFlags(args, ['from', 'to']);
      if (!args.from || !args.to) throw new Error(`${usage}\nmissing --from or --to`);
      console.log(JSON.stringify({ mainVideo: convertQaVideo(args) }));
    } else if (command === 'release-scope') {
      allowedFlags(args, ['root', 'repo', 'from', 'to', 'risks']);
      for (const key of ['root', 'repo', 'from', 'to']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const risks = parseJsonObjectFlag(args.risks, '--risks');
      console.log(JSON.stringify(releaseScope({ ...args, root: path.resolve(args.root), ...(risks ? { risks } : {}) }), null, 2));
    } else if (command === 'screen-check') {
      allowedFlags(args, ['pins', 'root', 'issue', 'design', 'head', 'outcome', 'findings', 'report', 'replace', 'reason']);
      for (const key of ['head', 'report']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if ((args.outcome === undefined) === (args.findings === undefined)) throw new Error(`${usage}\nexactly one of --outcome and --findings`);
      let recorded;
      if (args.pins) {
        if (args.root || args.issue || args.design || args.replace || args.reason !== undefined) throw new Error(`${usage}\nuse either --pins or --root --issue, not both`);
        recorded = recordScreenCheck(args);
      } else {
        if (!args.root || !args.issue) throw new Error(`${usage}\nmissing --pins or --root --issue`);
        recorded = recordDirectScreenCheck(args);
      }
      if (recorded?.unmatchedAccepted?.length) {
        const list = recorded.unmatchedAccepted.map(row => `${row.screen}/${row.point}`).join(', ');
        console.error(`screen-check: принятые записи не совпали с расхождениями снимка: ${list}`);
      }
      console.log(JSON.stringify(typeof recorded === 'string' ? { file: recorded } : recorded));
    } else if (command === 'live-run') {
      allowedFlags(args, ['pins', 'root', 'issue', 'head', 'outcome', 'report', 'reason', 'replace']);
      if (args.pins) {
        if (args.root || args.issue) throw new Error(`${usage}\nuse either --pins or --root --issue, not both`);
        const file = path.resolve(args.pins), digestVal = sha256File(file);
        if (readJson(file).liveRun !== true) throw new Error('live-run: the attempt has no liveRun pin');
        console.log(JSON.stringify({ file: writeLiveRun(args, { file, digest: digestVal }) }));
      } else {
        if (!args.root || !args.issue) throw new Error(`${usage}\nmissing --pins or --root --issue`);
        console.log(JSON.stringify({ file: recordDirectLiveRun(args) }));
      }
    } else if (command === 'screen-items') {
      allowedFlags(args, ['pins', 'root', 'issue', 'design', 'head', 'items']);
      for (const key of ['head', 'items']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if (args.pins) {
        if (args.root || args.issue || args.design) throw new Error(`${usage}\nuse either --pins or --root --issue, not both`);
        console.log(JSON.stringify({ file: recordScreenItems(args) }));
      } else {
        if (!args.root || !args.issue) throw new Error(`${usage}\nmissing --pins or --root --issue`);
        console.log(JSON.stringify({ file: recordDirectScreenItems(args) }));
      }
    } else if (command === 'design-snapshot') {
      allowedFlags(args, ['root', 'issue', 'config', 'issue-file', 'dump', 'project-id', 'polish-of']);
      for (const key of ['root', 'issue', 'config', 'issue-file', 'dump']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if (!args['project-id'] && !args['polish-of']) throw new Error(`${usage}\nmissing --project-id or --polish-of`);
      console.log(JSON.stringify(prepareDirectDesignSnapshot({
        root: args.root, issue: args.issue, config: args.config, issueFile: args['issue-file'],
        dump: args.dump, projectId: args['project-id'] ?? null, polishOf: args['polish-of'],
      })));
    } else if (command === 'screen-compare') {
      allowedFlags(args, ['approved', 'build', 'tool']);
      if (!args.approved || !args.build || ![undefined, 'paper', 'wonder', 'figma', 'page'].includes(args.tool))
        throw new Error(usage);
      console.log(JSON.stringify({ differences: compareScreenComposition(readJson(args.approved), readJson(args.build), { paper: ['paper', 'page'].includes(args.tool) }) }));
    } else if (command === 'screen-accept') {
      allowedFlags(args, ['root', 'issue', 'screen', 'point', 'description', 'decision', 'reason', 'link']);
      if (!args.root || !args.issue) throw new Error(usage);
      const saved = acceptScreenRemark(path.resolve(args.root), args.issue, args);
      if (saved.warning) console.error(saved.warning);
      console.log(JSON.stringify(saved));
    } else if (command === 'progress') {
      allowedFlags(args, ['root', 'issue', 'head', 'scope', 'config', 'item', 'result', 'evidence', 'stand', 'reason', 'ship-report', 'pass', ...(checkedState ? ['launch-id'] : [])]);
      const missing = ['root', 'issue', 'head', ...(['start', 'settle'].includes(argv[0]) ? ['config'] : [])].filter(key => !args[key]);
      if (missing.length) throw new Error(`progress ${argv[0]}: missing ${missing.map(key => `--${key}`).join(', ')}` +
        (missing.includes('config') ? ' (--config <product>/.agents/mono.config.json)' : ''));
      console.log(JSON.stringify(progress(argv[0], args, checkedState)));
    } else if (['open', 'copy', 'check-owner', 'launch-claude', 'launch-gpt', 'verify-claude', 'publication-body',
      'publish-gpt', 'publication-claude-begin', 'publication-claude-active', 'publication-claude-end', 'confirm-publication'].includes(command)) {
      const flags = {
        open: ['session', 'target', 'config', 'family', 'model', 'effort', 'personal-roles', 'main-video', 'video-omission-reason', 'replace'],
        copy: ['launch-id', 'source', 'name', 'version'],
        'check-owner': ['session', 'target', 'config', 'family', 'model', 'effort', 'personal-roles', 'launch-id'],
        'launch-claude': ['session', 'target', 'read', 'config', 'definition', 'name', 'session-started', 'personal-roles', 'recording', 'video-omission-reason', 'replace'],
        'launch-gpt': ['config', 'repo', 'expected', 'issue-file', 'ship-report', 'personal-roles', 'video-omission-reason', 'replace'],
        'verify-claude': ['launch-id', 'agent-id', 'log'],
        'publication-body': ['launch-id'],
        'publish-gpt': ['launch-id'],
        'publication-claude-begin': ['launch-id', 'agent-id', 'log'],
        'publication-claude-active': ['launch-id', 'agent-id', 'log'],
        'publication-claude-end': ['launch-id', 'token'],
        'confirm-publication': ['launch-id', 'comment-id', 'body-file', 'attachment-id', 'downloaded-file', 'ship-report'],
      };
      allowedFlags(args, ['root', 'issue', 'head', 'scope', ...flags[command]]);
      for (const key of ['root', 'issue', 'head']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const identity = { root: path.resolve(args.root), issue: args.issue, head: args.head, scope: args.scope ?? 'task' };
      const publication = { ...identity, launchId: args['launch-id'] };
      if (command === 'publication-body') {
        if (!publication.launchId) throw new Error('missing --launch-id');
        process.stdout.write(formatQaPublication(publication));
      } else if (command === 'publish-gpt') {
        if (!publication.launchId) throw new Error('missing --launch-id');
        const result = await publishGptQa(publication);
        console.log(JSON.stringify(result));
        if (result.reason) process.exitCode = 1;
      } else if (['publication-claude-begin', 'publication-claude-active', 'publication-claude-end'].includes(command)) {
        for (const key of flags[command]) if (!args[key]) throw new Error(`missing --${key}`);
        try {
          const result = command === 'publication-claude-end'
            ? endQaPublication(publication, { family: 'claude', token: args.token })
            : claudeQaPublication(publication, { agentId: args['agent-id'], log: args.log },
              { active: command === 'publication-claude-active', budget });
          console.log(JSON.stringify(result));
        } catch (error) { throw new Error(`не опубликовано: ${error.message}`, { cause: error }); }
      } else if (command === 'copy') {
        for (const key of ['launch-id', 'source']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        console.log(JSON.stringify(createQaCopy({ ...identity, launchId: args['launch-id'], repo: args.source,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.version !== undefined ? { version: args.version } : {}) })));
      } else if (command === 'open' || command === 'check-owner') {
        if (!args.config) throw new Error(`${usage}\nmissing --config`);
        const launch = command === 'check-owner' ? readQaLaunch({ ...identity, launchId: args['launch-id'] }) : undefined;
        const session = { family: args.family, model: args.model, effort: args.effort };
        const personalRoles = parseJsonObjectFlag(args['personal-roles'], '--personal-roles');
        const verified = checkOwnerQaSession({ ...session, file: args.config, launch, profile: launch ? undefined : qaProfile({ ...identity, personalRoles }) });
        const config = readGateConfig(args.config);
        if (!launch && args['main-video']) requireVideoTools({ web: 'webm', mobile: 'mp4' }[config.qa?.mode] ?? 'cast');
        if (launch) checkedState?.(readJson(path.join(qaPassFolder(identity.root, identity.issue, identity.head), `${identity.scope}-expected.json`)));
        const open = () => openQaPass({ ...identity, ...session, ...verified, session: args.session, checkExpected: checkedState, config,
          mainVideo: args['main-video'], videoOmissionReason: args['video-omission-reason'], replace: Boolean(args.replace) });
        const output = launch ? { launch: { ...launch, ...verified } } : checkedState && identity.scope === 'project' ? withStateMutex(identity.root, open) : open();
        console.log(JSON.stringify(output));
      } else if (command === 'launch-claude') {
        if (!args.config) throw new Error(`${usage}\nmissing --config`);
        console.log(JSON.stringify(await launchClaudeQa(identity, args, checkedState, budget)));
      } else if (command === 'launch-gpt') {
        for (const key of ['config', 'repo', 'expected', 'issue-file']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        // A pass that fails after opening has replaced the previous launch all the same.
        let cleanup = true;
        const personalRoles = parseJsonObjectFlag(args['personal-roles'], '--personal-roles');
        try { console.log(JSON.stringify(await launchGptQa(identity, { ...args, profile: qaProfile({ ...identity, personalRoles }) }, budget))); }
        catch (error) { if (error.code === 'QA_PASS_EXISTS' || error.cause?.code === 'QA_PASS_EXISTS') cleanup = false; throw error; }
        finally { if (cleanup) spawnQaWorkspaceCleanup(identity); }
      } else if (command === 'verify-claude') {
        const launch = readQaLaunch({ ...identity, launchId: args['launch-id'] });
        if (!launch.agent) throw new Error(`qa (${launch.model}): запись запуска не относится к помощнику Claude`);
        console.log(JSON.stringify({ launchId: launch.id, ...verifyClaudeQaLog(args.log, args['agent-id'], launch, false, budget) }));
      } else {
        console.log(JSON.stringify(confirmQaPublication({ ...identity, launchId: args['launch-id'], commentId: args['comment-id'],
          bodyFile: args['body-file'], attachmentId: args['attachment-id'], downloadedFile: args['downloaded-file'], shipReport: args['ship-report'] }, budget)));
        spawnQaWorkspaceCleanup(publication);
      }
      if (['open', 'launch-claude'].includes(command)) spawnQaWorkspaceCleanup(identity);
    } else if (command === 'publish') {
      // MONO-529 (review 3): expectations and reports of a build, published under the task mutex.
      allowedFlags(args, ['root', 'issue', 'head', 'scope', 'part', 'file', ...(args.part === 'expected' ? ['replace'] : []), ...(checkedState ? ['session', 'launch-id'] : [])]);
      for (const key of ['root', 'issue', 'head', 'part', 'file']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const publish = () => publishPassFile({ root: path.resolve(args.root), issue: args.issue, head: args.head, scope: args.scope ?? 'task',
        part: args.part, replace: Boolean(args.replace), ...(checkedState && args.part === 'expected' ? { value: checkedState(), checkExpected: checkedState }
          : { bytes: fs.readFileSync(args.file), resumeLaunch: checkedState }) });
      console.log(JSON.stringify(checkedState && args.part === 'expected' && args.scope === 'project'
        ? withStateMutex(args.root, publish) : publish()));
    } else if (command === 'polish-remarks') {
      // MONO-522 (U13): open remarks and gate rows of the source tasks, the `remarks` input of the polish pass.
      allowedFlags(args, ['root', 'sources', 'noise-only']);
      for (const key of ['root', 'sources']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if (![undefined, 'true'].includes(args['noise-only'])) throw new Error(usage);
      console.log(JSON.stringify({ remarks: polishRemarks(path.resolve(args.root), readJson(args.sources), { noiseOnly: args['noise-only'] === 'true' }) }));
    } else if (command === 'close-polish') {
      // MONO-522 (U8): closes the polish task without changes on one main SHA; exit 1 when it stays open.
      // MONO-529 (review 3): the tip of main is read again under the locks (`gh api`), so a main that moved after the
      // host's read closes nothing.
      allowedFlags(args, ['root', 'config', 'issue', 'head', 'repo']);
      for (const key of ['root', 'config', 'issue', 'head', 'repo']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const mainTip = () => JSON.parse(execFileSync('gh', ['api', `repos/${args.repo}/commits/main`], { encoding: 'utf8', timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'] })).sha;
      const closed = closePolish({ root: path.resolve(args.root), config: readGateConfig(args.config), issue: args.issue, head: args.head, mainTip });
      console.log(JSON.stringify(closed));
      if (closed.state !== 'closed') process.exitCode = closed.state === 'waiting' ? 2 : 1;
    } else if (command === 'state-write') {
      // MONO-529: the host's refresh of qa/state.json, written under the state mutex.
      // MONO-529 (review 3): a compare-and-swap on the state revision; a stale refresh exits 2 with the current one.
      allowedFlags(args, ['root', 'file', 'expect']);
      for (const key of ['root', 'file', 'expect']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if (!/^(0|[1-9][0-9]*)$/.test(args.expect)) throw new Error(`${usage}\n--expect must be the revision read before the refresh`);
      const root = path.resolve(args.root);
      const write = () => writeHostState(root, checkedState ? checkedState() : readJson(args.file), { expect: Number(args.expect) });
      try { console.log(JSON.stringify(checkedState ? withStateMutex(root, write) : write())); }
      catch (error) {
        if (error.code !== 'QA_STATE_STALE') throw error;
        console.log(JSON.stringify({ state: 'stale', revision: error.revision })); console.error(error.message); process.exitCode = 2;
      }
    } else if (command === 'rollback-check') {
      allowedFlags(args, ['root']);
      if (!args.root) throw new Error(`${usage}\nmissing --root`);
      const result = rollbackCheck(path.resolve(args.root));
      console.log(JSON.stringify(result));
      if (result.held.length) process.exitCode = 1;
    } else if (command === 'sleep-check') {
      allowedFlags(args, ['from', 'to', 'root', 'issue', 'head', 'scope']);
      if (!args.from) throw new Error(`${usage}\nmissing --from`);
      console.log(JSON.stringify(sleepCheck({ ...args, to: args.to ?? new Date().toISOString() })));
    } else {
      if (command !== 'prepare') throw new Error(usage);
      allowedFlags(args, ['root', 'config', 'issue', 'head', 'ship-report', 'pr', 'repo', 'risk', 'release']);
      if (!args.config) throw new Error(`${usage}\nmissing --config`);
      let config;
      try { config = readGateConfig(args.config); }
      catch (error) {
        if (error.code === 'ENOENT') throw new Error(`QA: config file not found: ${args.config}`);
        throw error;
      }
      if (qaRecipeSource(config)) {
        for (const key of ['root', 'issue', 'head'])
          if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        if (!args['ship-report'] && !args.pr) throw new Error(`${usage}\nmissing --ship-report or --pr`);
      }
      const qa = prepareQa({ ...args, config, shipReport: args['ship-report'], release: Boolean(args.release) });
      console.log(JSON.stringify(qa));
    }
  } catch (error) {
    // MONO-520 (U7): a refusal prints the gate state with its four lists before the reason.
    if (error.qa) console.log(JSON.stringify(error.qa));
    console.error(error.message);
    const interruption = error.cause?.code === 'QA_RECIPE_INTERRUPTED' ? error.cause.signal : null;
    process.exitCode = interruption ? (interruption === 'SIGINT' ? 130 : 143) : 1;
  }
}

if (isMain(import.meta.url)) await runQaCli();

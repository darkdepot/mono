#!/usr/bin/env node
import { atomicJson, canonical, digest, readJson, isMain, withLockSync, commandFlags, allowedFlags } from '../runtime.mjs';
import path from 'node:path';
import { parseRisk, stricterRisk, recordedRisk, closePolish } from '../qa-gate.mjs';
import { readGateConfig } from '../settings.mjs';
import { acceptScreenRemark, acceptedScreenRemarks, addRemarks, polishRemarks, screenRoundStatus } from '../qa-remarks.mjs';
import { checkWorkbenchState } from '../workbench.mjs';
import { hostKind, wbName, processBudget } from '../workbench-host.mjs';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { requireWorkingGit, withWorkingGitPath } from '../os-tools.mjs';
import { detectSleep, readPmsetLog } from '../qa-sleep.mjs';
import { compareScreenComposition, compareScreens, readScreenDesign, screenCaptureDigest, screenRemarkIssues, selectedScreenFiles } from '../qa-screen.mjs';
import { extractIssueKeys } from '../speed-report.mjs';
import { convertQaVideo } from '../qa-video.mjs';
import { cleanQaWorkspaces, createQaCopy } from '../qa-workspace.mjs';
import { withTaskMutex, withTaskMutexes } from '../qa-mutex.mjs';
import { prepareDirectDesignSnapshot } from './design-snapshot.mjs';

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u;
const SHA40_RE = /^[a-f0-9]{40}$/u;
const LINEAR_COMMENT_RE = /^https:\/\/linear\.app\/([^/\s]+)\/issue\/([^/#\s]+)(?:\/[^/#\s]+)?#comment-[\w-]+$/u;
function parseLinearComment(report) {
  const match = LINEAR_COMMENT_RE.exec(report ?? '');
  if (!match) return null;
  try { if (new URL(report).href !== report) return null; } catch { return null; }
  return { workspace: match[1], issue: match[2] };
}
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

function ensureDirectDir(root, issue, folder) {
  if (!path.isAbsolute(root ?? '')) throw new Error('QA: absolute --root required');
  if (!ISSUE_KEY_RE.test(issue ?? '')) throw new Error('QA: valid --issue KEY required');
  const dir = path.join(path.resolve(root), 'qa', issue, folder);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// What a release check starts from: every task and every commit without a task since the previous release.
// Risky tasks come first, then unrecorded, then ordinary.
export function releaseScope({ root, repo, from, to, risks }) {
  const gitBin = requireWorkingGit(process.env, { cwd: repo });
  const git = (...argv) => execFileSync(gitBin, argv, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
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

// Direct-session live-run recorded under qa/<KEY>/live-run/<head>.json.
export function recordDirectLiveRun({ root, issue, head, outcome, report, reason, replace }) {
  if (!SHA40_RE.test(head ?? '')) throw new Error('live-run: head must be a full commit SHA');
  if (!['passed', 'failed'].includes(outcome)) throw new Error('live-run: outcome must be passed or failed');
  const dir = ensureDirectDir(root, issue, 'live-run');
  const parsedReport = parseLinearComment(report);
  if (!parsedReport || parsedReport.issue.toUpperCase() !== issue.toUpperCase())
    throw new Error('live-run: report must link to the Linear issue comment for this task');
  if ((outcome === 'failed' || replace) && !nonEmpty(reason))
    throw new Error('live-run: --reason required for failed or --replace');
  const file = path.join(dir, `${head}.json`);
  return withLockSync(`${file}.lock`, () => {
    const prior = fs.existsSync(file) ? readJson(file) : null;
    if (Boolean(prior) !== Boolean(replace)) throw new Error(prior
      ? 'live-run: result already recorded; use --replace with a reason'
      : 'live-run: no result on this head to replace');
    const priorWorkspace = parseLinearComment(prior?.report)?.workspace;
    if (priorWorkspace && parsedReport.workspace !== priorWorkspace)
      throw new Error('live-run: report must stay in the same Linear workspace as the recorded run');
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

// Standalone sleep diagnostic using the macOS power journal.
export function sleepCheck({ from, to = new Date().toISOString(), journal = readPmsetLog() }) {
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) throw new Error('sleep-check: --from and --to must be ISO times');
  if (typeof journal === 'string') return detectSleep({ journal, from, to });
  return { sleep: null, source: 'journal', reason: 'power journal unavailable on this host' };
}

const LOCAL_COMMANDS = new Set(['release-scope', 'video', 'screen-compare', 'sleep-check']);

export async function runQaCli(argvInput = process.argv.slice(2)) {
  try {
    const [command, ...argv] = argvInput;
    const args = commandFlags(argv, ['live-run', 'screen-check'].includes(command) ? ['replace'] : []);
    const budget = processBudget();
    const workbench = !LOCAL_COMMANDS.has(command) && (wbName(args.name) || Boolean(args.session) || (args.root || args.config) && hostKind('QA', budget) === 'workbench');
    if (workbench) checkWorkbenchState(args, 'QA', command, budget);
    const usage = 'Usage: qa.mjs copy --root <root> --issue <KEY> --head <SHA> --source <checkout> [--base <SHA>] [--mode ship|given-version|main-final] [--scope task|project] [--name <name>] [--version <SHA>] [--launch-id <uuid>]' +
      ' | clean --root <root> --issue <KEY> [--head <SHA>] [--launch-id <uuid>] [--scope task|project]' +
      ' | video --from <recording.cast|webm> --to <main video.mp4>' +
      ' | release-scope --root <root> --repo <checkout> --from <previous release tag|SHA> --to <release SHA> [--risks <json|file>]' +
      ' | design-snapshot --root <root> --issue <KEY> --config <file> --issue-file <markdown> --dump <dir> (--project-id <uuid> | --polish-of <KEY>)' +
      ' | screen-compare --approved <composition.json> --build <composition.json> [--tool paper|wonder|figma|page]' +
      ' | screen-items --root <root> --issue <KEY> [--design <file>] --head <SHA> --items <file>' +
      ' | screen-check --root <root> --issue <KEY> [--design <file>] --head <SHA> (--outcome passed|mismatches [--replace --reason <text>] | --findings <file>) --report <link>' +
      ' | screen-accept --root <root> --issue <KEY> --screen <name> --point <state>/<point> --description <text> --decision accept|update-design --reason <text> [--link <screen URL>]' +
      ' | live-run --root <root> --issue <KEY> --head <SHA> --outcome passed|failed --report <link> [--reason <text>] [--replace]' +
      ' | polish-remarks --root <root> --sources <file: [{issue, head}]> [--noise-only true]' +
      ' | close-polish --root <root> --config <file> --issue <KEY> --head <current main SHA> --repo <owner/name> [--qa <json|file>] [--remarks <json|file>]' +
      ' | sleep-check --from <ISO> [--to <ISO>]';

    if (command === 'copy') {
      allowedFlags(args, ['root', 'issue', 'head', 'base', 'mode', 'scope', 'launch-id', 'source', 'name', 'version', 'session']);
      for (const key of ['root', 'issue', 'head', 'source']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify(createQaCopy({
        root: path.resolve(args.root),
        issue: args.issue,
        head: args.head,
        repo: args.source,
        ...(args.base !== undefined ? { base: args.base } : {}),
        ...(args.mode !== undefined ? { mode: args.mode } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args['launch-id'] !== undefined ? { launchId: args['launch-id'] } : {}),
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.version !== undefined ? { version: args.version } : {}),
      })));
    } else if (command === 'clean') {
      allowedFlags(args, ['root', 'issue', 'head', 'launch-id', 'scope', 'session']);
      for (const key of ['root', 'issue']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify(cleanQaWorkspaces({
        root: path.resolve(args.root),
        issue: args.issue,
        ...(args.head !== undefined ? { head: args.head } : {}),
        ...(args['launch-id'] !== undefined ? { launchId: args['launch-id'] } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
      })));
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
      allowedFlags(args, ['root', 'issue', 'design', 'head', 'outcome', 'findings', 'report', 'replace', 'reason', 'session']);
      for (const key of ['root', 'issue', 'head', 'report']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if ((args.outcome === undefined) === (args.findings === undefined)) throw new Error(`${usage}\nexactly one of --outcome and --findings`);
      const recorded = recordDirectScreenCheck(args);
      if (recorded?.unmatchedAccepted?.length) {
        const list = recorded.unmatchedAccepted.map(row => `${row.screen}/${row.point}`).join(', ');
        console.error(`screen-check: принятые записи не совпали с расхождениями снимка: ${list}`);
      }
      console.log(JSON.stringify(typeof recorded === 'string' ? { file: recorded } : recorded));
    } else if (command === 'live-run') {
      allowedFlags(args, ['root', 'issue', 'head', 'outcome', 'report', 'reason', 'replace', 'session']);
      for (const key of ['root', 'issue']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify({ file: recordDirectLiveRun(args) }));
    } else if (command === 'screen-items') {
      allowedFlags(args, ['root', 'issue', 'design', 'head', 'items', 'session']);
      for (const key of ['root', 'issue', 'head', 'items']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify({ file: recordDirectScreenItems(args) }));
    } else if (command === 'design-snapshot') {
      allowedFlags(args, ['root', 'issue', 'config', 'issue-file', 'dump', 'project-id', 'polish-of', 'session']);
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
      allowedFlags(args, ['root', 'issue', 'screen', 'point', 'description', 'decision', 'reason', 'link', 'session']);
      if (!args.root || !args.issue) throw new Error(usage);
      const saved = acceptScreenRemark(path.resolve(args.root), args.issue, args);
      if (saved.warning) console.error(saved.warning);
      console.log(JSON.stringify(saved));
    } else if (command === 'polish-remarks') {
      allowedFlags(args, ['root', 'sources', 'noise-only', 'session']);
      for (const key of ['root', 'sources']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if (![undefined, 'true'].includes(args['noise-only'])) throw new Error(usage);
      console.log(JSON.stringify({ remarks: polishRemarks(path.resolve(args.root), readJson(args.sources), { noiseOnly: args['noise-only'] === 'true' }) }));
    } else if (command === 'close-polish') {
      allowedFlags(args, ['root', 'config', 'issue', 'head', 'repo', 'qa', 'remarks', 'session']);
      for (const key of ['root', 'config', 'issue', 'head', 'repo']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const qa = parseJsonObjectFlag(args.qa, '--qa');
      let remarks;
      if (args.remarks !== undefined) {
        const text = String(args.remarks).trim();
        const raw = text.startsWith('[') ? text : fs.readFileSync(path.resolve(args.remarks), 'utf8');
        remarks = JSON.parse(raw);
      }
      const mainTip = () => JSON.parse(execFileSync('gh', ['api', `repos/${args.repo}/commits/main`], { encoding: 'utf8', env: withWorkingGitPath(process.env), timeout: 60_000,
        stdio: ['ignore', 'pipe', 'pipe'] })).sha;
      const closed = closePolish({ root: path.resolve(args.root), config: readGateConfig(args.config), issue: args.issue, head: args.head, qa, remarks, mainTip });
      console.log(JSON.stringify(closed));
      if (closed.state !== 'closed') process.exitCode = closed.state === 'waiting' ? 2 : 1;
    } else if (command === 'sleep-check') {
      allowedFlags(args, ['from', 'to']);
      if (!args.from) throw new Error(`${usage}\nmissing --from`);
      console.log(JSON.stringify(sleepCheck({ from: args.from, to: args.to ?? new Date().toISOString() })));
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    if (error.qa) console.log(JSON.stringify(error.qa));
    console.error(error.message);
    const interruption = error.cause?.code === 'QA_RECIPE_INTERRUPTED' ? error.cause.signal : null;
    process.exitCode = interruption ? (interruption === 'SIGINT' ? 130 : 143) : 1;
  }
}

if (isMain(import.meta.url)) await runQaCli();

#!/usr/bin/env node
import { readJson, isMain } from '../runtime.mjs';
import path from 'node:path';
import { commandFlags, allowedFlags, sha256File } from './command-state.mjs';
import { recordedRisk, qaRecipeSource, qaDeliveryState, qaRecipeDigest, requireQaPassed, closePolish, writeHostState } from '../qa-gate.mjs';
import { readGateConfig } from '../settings.mjs';
import { launchProfile } from '../model-profiles.mjs';
import { acceptScreenRemark, polishRemarks, readRemarks } from '../qa-remarks.mjs';
import { normalizeShipBinding } from '../ship-certificate.mjs';
import { writeScreenCheck, writeScreenItems, writeScreenFindings, writeLiveRun } from '../review-rounds.mjs';
import { startPass, openQaPass, recordStep, pausePass, settlePass, openPassReason, newRulesBuild, progressFile, publishPassFile } from '../qa-progress.mjs';
import { activeClaudeQaPublication, beginQaPublication, confirmQaPublication, endQaPublication, formatQaPublication, publicationDigest, qaPassFolder, qaPublicationPrompt, readQaLaunch } from '../qa-publication.mjs';
import { checkWorkbenchState } from '../workbench.mjs';
import { hostKind, wbName, processBudget } from '../workbench-host.mjs';
import { checkOwnerQaSession, prepareAgentLaunch, verifyClaudeQaLog } from '../agent-launch.mjs';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { detectSleep, readPmsetLog } from '../qa-sleep.mjs';
import { compareScreenComposition } from '../qa-screen.mjs';
import { launchGptQa, publishGptQa } from '../qa-gpt-launch.mjs';
import { extractIssueKeys } from '../speed-report.mjs';
import { RECORDINGS, convertQaVideo, recordingBeside, requireVideoTools } from '../qa-video.mjs';
import { createQaCopy, spawnQaWorkspaceCleanup } from '../qa-workspace.mjs';
import { withTaskMutex, withStateMutex } from '../qa-mutex.mjs';

// Read-only deploy preparation; the caller supplies the freshly read PR head.
// MONO-532 (R9): the attempt (issue and head) decides the earlier order, against the host's own records.
export function prepareQa({ root, config, issue, head, shipReport }) {
  if (!qaRecipeSource(config)) return qaDeliveryState({ root, config, issue, head });
  const report = readJson(shipReport);
  if (report.issue !== issue || report.head !== head) throw new Error('QA: current issue/PR head differs from ship');
  const ship = normalizeShipBinding(report, { issue, head });
  return requireQaPassed({ root, config, issue, head, ship });
}

// MONO-1135: what a release check starts from: every task and every commit without a task since the previous release.
// A task is risky when any of its attempts was. Risky ones come first, then those whose risk nobody recorded.
export function releaseScope({ root, repo, from, to }) {
  const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
  const sha = name => git('rev-parse', '--verify', '--end-of-options', `${name}^{commit}`);
  const base = sha(from), head = sha(to);
  try { git('merge-base', '--is-ancestor', base, head); } catch { throw new Error(`release-scope: ${from} is not an ancestor of ${to}`); }
  const changes = new Map();
  for (const line of git('log', '--reverse', '--format=%H%x09%s', `${base}..${head}`).split('\n').filter(Boolean)) {
    const commit = line.slice(0, 40), title = line.slice(41), keys = extractIssueKeys(title);
    for (const issue of keys.length ? keys : [null]) {
      const id = issue ?? commit;
      if (!changes.has(id)) changes.set(id, { issue, risk: issue && highestRisk(root, issue), commits: [] });
      changes.get(id).commits.push({ commit, title });
    }
  }
  const order = change => change.risk === 'risky' ? 0 : change.risk === null ? 1 : 2;
  return { base, head, changes: [...changes.values()].sort((a, b) => order(a) - order(b)) };
}
function highestRisk(root, issue) {
  const { risk } = recordedRisk(root, issue), dir = path.join(root, 'dispatch');
  const attempts = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.startsWith(`${issue}-a`)) : [];
  return attempts.some(name => { try { return readJson(path.join(dir, name, 'pins.json')).risk === 'risky'; } catch { return false; } }) ? 'risky' : risk;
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

// MONO-822: the personal profile of one QA launch, read once. A task's attempt answers with its own record, an empty one
// included; a check without an attempt or of a whole project takes the live profile.
export function qaProfile({ root, issue, scope }) {
  const routes = scope === 'task' ? recordedRisk(root, issue).modelRoutes : null;
  return routes ? { roles: routes.personalRoles ?? {} } : launchProfile();
}

function unpublishedClosedPassWarning({ root, issue, head, scope }) {
  try {
    const dir = qaPassFolder(root, issue, head);
    const progress = readJson(path.join(dir, `${scope}-progress.json`));
    if (!(typeof progress?.closedAt === 'string' && progress.closedAt && progress.closedBy === 'certificate')) return null;
    const reportBytes = fs.readFileSync(path.join(dir, `${scope}-report.json`));
    const reportDigest = publicationDigest(reportBytes);
    if (progress.certificate !== reportDigest) return null;
    const report = JSON.parse(reportBytes), launch = readJson(path.join(dir, `${scope}-launch.json`));
    if (report?.launchId !== launch?.id || typeof report?.certificate !== 'string') return null;
    let confirmed = false;
    try {
      const conf = readJson(path.join(dir, `${scope}-publication.json`));
      const hasAttachment = launch.mainVideo === null ? conf?.attachment === null : typeof conf?.attachment?.id === 'string' && conf.attachment.id.trim().length > 0;
      confirmed = Boolean(conf?.launchId === launch.id && typeof conf.commentId === 'string' && conf.commentId.trim()
        && conf.report === reportDigest && conf.certificate === publicationDigest(report.certificate) && hasAttachment
        && (!launch.agent || (typeof conf.claudeVerification === 'string' && conf.claudeVerification.trim().length > 0)));
    } catch {}
    if (confirmed) return null;
    return `QA: на ${head} уже есть закрытый, но не подтверждённый проход (${scope}, запуск ${launch.id}): его ещё можно опубликовать, новый проход его заменит`;
  } catch {
    return null;
  }
}

async function launchClaudeQa(identity, args, checkExpected, budget) {
  const name = args.name ?? 'mono:qa';
  const isWorkbench = Boolean(checkExpected) || wbName(name);
  const route = await prepareAgentLaunch({ role: 'qa', host: 'claude-code', delegated: true, file: args.config, profile: qaProfile(identity),
    expectedEngine: 'claude', issue: identity.issue, session: args.session, target: args.target, read: args.read,
    definition: args.definition, name, 'session-started': args['session-started'] }, {}, budget);
  const { recording } = args;
  const videoOmissionReason = args['video-omission-reason'];
  if ((recording === undefined) === (videoOmissionReason === undefined) ||
      (recording !== undefined && !RECORDINGS.includes(recording))) {
    throw new Error(`qa (${route.model}): укажите --recording cast|webm|mp4 или --video-omission-reason`);
  }
  if (recording) requireVideoTools(recording);
  const warning = unpublishedClosedPassWarning(identity);
  const open = () => openQaPass({ ...identity, checkExpected, config: readGateConfig(args.config), family: 'claude', agent: name,
    ...(isWorkbench ? { workbench: { root: identity.root, session: args.session, order: { read: args.read, target: JSON.parse(args.target) } } } : {}),
    model: route.model, effort: route.effort, ...(recording && { recordingExtension: 'mp4' }), videoOmissionReason });
  const opened = checkExpected && identity.scope === 'project' ? withStateMutex(identity.root, open) : open();
  if (warning) console.error(warning);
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
    const args = commandFlags(command === 'progress' ? argv.slice(1) : argv, command === 'live-run' ? ['replace'] : []);
    const budget = processBudget();
    // release-scope only reads git and the host's own records.
    const workbench = command !== 'release-scope' && (wbName(args.name) || Boolean(args.session) || (args.root || args.config || args.pins) && hostKind('QA', budget) === 'workbench');
    const checkedState = workbench ? checkWorkbenchState(args, 'QA', command === 'progress' ? 'progress ' + argv[0] : command, budget) : undefined;
    const usage = 'Usage: qa.mjs prepare --config <file> [--root <root> --issue <KEY> --head <SHA> --ship-report <file>] | digest --config <file>' +
      ' | release-scope --root <root> --repo <checkout> --from <previous release tag|SHA> --to <release SHA>' +
      ' | screen-check --pins <dispatch/KEY-aN/pins.json> --head <SHA> (--outcome passed|mismatches | --findings <file>) --report <link>' +
      ' | live-run --pins <dispatch/KEY-aN/pins.json> --head <SHA> --outcome passed|failed --report <link> [--reason <text>] [--replace]' +
      ' | screen-items --pins <dispatch/KEY-aN/pins.json> --head <SHA> --items <file>' +
      ' | screen-compare --approved <composition.json> --build <composition.json> [--tool paper|wonder|figma|page]' +
      ' | screen-accept --root <root> --issue <KEY> --screen <name> --point <state>/<point> --description <text> --decision accept|update-design --reason <text> [--link <screen URL>]' +
      ' | progress start|step|pause|settle --root <root> --issue <KEY> --head <SHA> [--scope task|project]' +
      ' [--config <file>] [--launch-id <id> (Workbench progress)] [--ship-report <file>] [--pass <n> (step, pause)] [--item <id> --result <outcome> --evidence <file,file> --reason <text> (step)] [--stand ok|failed] [--reason limit|stand|refused|sleep|invalid (pause)]' +
      ' | sleep-check --from <ISO> [--to <ISO>] [--root <root> --issue <KEY> --head <SHA> [--scope task|project]] | rollback-check --root <root> | state-write --root <root> --file <state.json> --expect <revision>' +
      ' | publish --root <root> --issue <KEY> --head <SHA> [--scope task|project] --part expected|report --file <json> [--session <id> (Workbench)] [--launch-id <id> (Workbench report)]' +
      ' | check-owner [--session <id> --target <json> (Workbench)] --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --config <file> --family gpt|claude|antigravity [--model <session model> --effort <session effort>]' +
      ' | open [--session <id> --target <json> (Workbench)] --root <root> --issue <KEY> --head <SHA> [--scope task|project] --config <file> --family gpt|claude|antigravity [--model <session model> --effort <session effort>] (--main-video <path> | --video-omission-reason <text>)' +
      ' | copy --root <root> --issue <KEY> --head <SHA> [--scope task|project] --launch-id <id> --source <checkout> [--name <name>] [--version <SHA>]' +
      ' | launch-claude --root <root> --issue <KEY> --head <SHA> [--scope task|project] --config <file> [--name <agent>] [--definition <file> --session-started <ISO>] (--recording cast|webm|mp4 | --video-omission-reason <text>)' +
      ' | video --from <recording.cast|webm> --to <main video.mp4>' +
      ' | launch-gpt --root <root> --issue <KEY> --head <SHA> [--scope task|project] --repo <checkout> --config <file> --expected <json> --issue-file <markdown> [--ship-report <file>] [--video-omission-reason <text>]' +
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
      allowedFlags(args, ['root', 'repo', 'from', 'to']);
      for (const key of ['root', 'repo', 'from', 'to']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify(releaseScope({ ...args, root: path.resolve(args.root) }), null, 2));
    } else if (command === 'screen-check') {
      allowedFlags(args, ['pins', 'head', 'outcome', 'findings', 'report']);
      for (const key of ['pins', 'head', 'report']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      if ((args.outcome === undefined) === (args.findings === undefined)) throw new Error(`${usage}\nexactly one of --outcome and --findings`);
      const recorded = recordScreenCheck(args);
      if (recorded?.unmatchedAccepted?.length) {
        const list = recorded.unmatchedAccepted.map(row => `${row.screen}/${row.point}`).join(', ');
        console.error(`screen-check: принятые записи не совпали с расхождениями снимка: ${list}`);
      }
      console.log(JSON.stringify(typeof recorded === 'string' ? { file: recorded } : recorded));
    } else if (command === 'live-run') {
      allowedFlags(args, ['pins', 'head', 'outcome', 'report', 'reason', 'replace']);
      if (!args.pins) throw new Error(`${usage}\nmissing --pins`);
      const file = path.resolve(args.pins), digest = sha256File(file);
      if (readJson(file).liveRun !== true) throw new Error('live-run: the attempt has no liveRun pin');
      console.log(JSON.stringify({ file: writeLiveRun(args, { file, digest }) }));
    } else if (command === 'screen-items') {
      allowedFlags(args, ['pins', 'head', 'items']);
      for (const key of ['pins', 'head', 'items']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify({ file: recordScreenItems(args) }));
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
        open: ['session', 'target', 'config', 'family', 'model', 'effort', 'main-video', 'video-omission-reason'],
        copy: ['launch-id', 'source', 'name', 'version'],
        'check-owner': ['session', 'target', 'config', 'family', 'model', 'effort', 'launch-id'],
        'launch-claude': ['session', 'target', 'read', 'config', 'definition', 'name', 'session-started', 'recording', 'video-omission-reason'],
        'launch-gpt': ['config', 'repo', 'expected', 'issue-file', 'ship-report', 'video-omission-reason'],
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
        const verified = checkOwnerQaSession({ ...session, file: args.config, launch, profile: launch ? undefined : qaProfile(identity) });
        const config = readGateConfig(args.config);
        if (!launch && args['main-video']) requireVideoTools({ web: 'webm', mobile: 'mp4' }[config.qa?.mode] ?? 'cast');
        if (launch) checkedState?.(readJson(path.join(qaPassFolder(identity.root, identity.issue, identity.head), `${identity.scope}-expected.json`)));
        const warning = !launch ? unpublishedClosedPassWarning(identity) : null;
        const open = () => openQaPass({ ...identity, ...session, ...verified, session: args.session, checkExpected: checkedState, config,
          mainVideo: args['main-video'], videoOmissionReason: args['video-omission-reason'] });
        const output = launch ? { launch } : checkedState && identity.scope === 'project' ? withStateMutex(identity.root, open) : open();
        if (warning) console.error(warning);
        console.log(JSON.stringify(output));
      } else if (command === 'launch-claude') {
        if (!args.config) throw new Error(`${usage}\nmissing --config`);
        console.log(JSON.stringify(await launchClaudeQa(identity, args, checkedState, budget)));
      } else if (command === 'launch-gpt') {
        for (const key of ['config', 'repo', 'expected', 'issue-file']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
        // A pass that fails after opening has replaced the previous launch all the same.
        try { console.log(JSON.stringify(await launchGptQa(identity, { ...args, profile: qaProfile(identity) }, budget))); } finally { spawnQaWorkspaceCleanup(identity); }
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
      allowedFlags(args, ['root', 'issue', 'head', 'scope', 'part', 'file', ...(checkedState ? ['session', 'launch-id'] : [])]);
      for (const key of ['root', 'issue', 'head', 'part', 'file']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const publish = () => publishPassFile({ root: path.resolve(args.root), issue: args.issue, head: args.head, scope: args.scope ?? 'task',
        part: args.part, ...(checkedState && args.part === 'expected' ? { value: checkedState(), checkExpected: checkedState }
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
      allowedFlags(args, ['root', 'config', 'issue', 'head', 'ship-report']);
      if (!args.config) throw new Error(`${usage}\nmissing --config`);
      let config;
      try { config = readGateConfig(args.config); }
      catch (error) {
        if (error.code === 'ENOENT') throw new Error(`QA: config file not found: ${args.config}`);
        throw error;
      }
      if (qaRecipeSource(config)) for (const key of ['root', 'issue', 'head', 'ship-report'])
        if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      const qa = prepareQa({ ...args, config, shipReport: args['ship-report'] });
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

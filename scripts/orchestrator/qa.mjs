#!/usr/bin/env node
import { atomicJson, readJson, isMain, withLockSync, commandFlags, allowedFlags } from '../runtime.mjs';
import path from 'node:path';
import { parseRisk, stricterRisk, recordedRisk } from '../qa-gate.mjs';
import { checkWorkbenchState } from '../workbench.mjs';
import { hostKind, wbName, processBudget } from '../workbench-host.mjs';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { requireWorkingGit } from '../os-tools.mjs';
import { detectSleep, readPmsetLog } from '../qa-sleep.mjs';
import { extractIssueKeys } from '../speed-report.mjs';
import { convertQaVideo } from '../qa-video.mjs';
import { cleanQaWorkspaces, createQaCopy } from '../qa-workspace.mjs';

const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-\d+$/u;
const SHA40_RE = /^[a-f0-9]{40}$/u;
const LINEAR_COMMENT_RE = /^https:\/\/linear\.app\/([^/\s]+)\/issue\/([^/#\s]+)(?:\/[^/#\s]+)?#comment-[\w-]+$/u;
function parseLinearComment(report) {
  const match = LINEAR_COMMENT_RE.exec(report ?? '');
  if (!match) return null;
  try { if (new URL(report).href !== report) return null; } catch { return null; }
  return { workspace: match[1], issue: match[2] };
}
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;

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

// Standalone sleep diagnostic using the macOS power journal.
export function sleepCheck({ from, to = new Date().toISOString(), journal = readPmsetLog() }) {
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(to))) throw new Error('sleep-check: --from and --to must be ISO times');
  if (typeof journal === 'string') return detectSleep({ journal, from, to });
  return { sleep: null, source: 'journal', reason: 'power journal unavailable on this host' };
}

const LOCAL_COMMANDS = new Set(['release-scope', 'video', 'sleep-check']);

export async function runQaCli(argvInput = process.argv.slice(2)) {
  try {
    const [command, ...argv] = argvInput;
    const args = commandFlags(argv, command === 'live-run' ? ['replace'] : []);
    const budget = processBudget();
    const workbench = !LOCAL_COMMANDS.has(command) && (wbName(args.name) || Boolean(args.session) || (args.root || args.config) && hostKind('QA', budget) === 'workbench');
    if (workbench) checkWorkbenchState(args, 'QA', command, budget);
    const usage = 'Usage: qa.mjs copy --root <root> --issue <KEY> --head <SHA> --source <checkout> [--base <SHA>] [--mode ship|given-version|main-final] [--scope task|project] [--name <name>] [--version <SHA>] [--launch-id <uuid>]' +
      ' | clean --root <root> --issue <KEY> [--head <SHA>] [--launch-id <uuid>] [--scope task|project]' +
      ' | video --from <recording.cast|webm> --to <main video.mp4>' +
      ' | release-scope --root <root> --repo <checkout> --from <previous release tag|SHA> --to <release SHA> [--risks <json|file>]' +
      ' | live-run --root <root> --issue <KEY> --head <SHA> --outcome passed|failed --report <link> [--reason <text>] [--replace]' +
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
    } else if (command === 'live-run') {
      allowedFlags(args, ['root', 'issue', 'head', 'outcome', 'report', 'reason', 'replace', 'session']);
      for (const key of ['root', 'issue']) if (!args[key]) throw new Error(`${usage}\nmissing --${key}`);
      console.log(JSON.stringify({ file: recordDirectLiveRun(args) }));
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

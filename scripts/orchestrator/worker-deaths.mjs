import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { currentName, currentNames, formerName } from '../mono-home.mjs';
import { cleanRounds, dispatchEvidenceRoots, hostRunsInProgress, readLedger } from '../review-rounds.mjs';
import {
  entityTypeOf,
  extractCommentsPayload,
  extractEntities,
  fieldSelection,
  isAnyUuid,
  normalizeIssueEntity,
  selectionTruncatesComments,
  selectionTruncatesField,
  stripLinearPrefix,
  unwrapSingleEntity,
} from '../linear-tools.mjs';
import { atomicJson, digest, readJson, USAGE_LIMIT, workerDeath, withLockSync } from '../runtime.mjs';
import { stripDeprecatedDecisionFields, validatePhase } from '../delivery-state.mjs';
import { TRANSPORT_ENGINES } from '../settings.mjs';

export const RETRY_MINUTES = [1, 5, 15];
// MONO-1245: an overload and a short 429 pass by themselves, so they share one count and use every pause before parking.
const TRANSIENT = ['capacity', 'rate-limit'];
export const DEATH_EXITS = 'resume.mjs to continue, retire.mjs --mode retry then dispatch.mjs --approach-changed for a new approach, or retire.mjs --mode retry to remove';
export const RESUME_RECONCILIATION = 'Перед повтором PR, комментария или статуса в Linear найди уже сделанное и сверь результат.';
const journalFile = (root, issue, attempt) => path.join(root, 'dispatch', `${issue}-a${attempt}`, 'worker-deaths.json');

export function workerDeaths(root, issue, attempt) {
  const file = journalFile(root, issue, attempt);
  return fs.existsSync(file) ? readJson(file) : [];
}

// MONO-1246: the ready commands, in order, that continue a parked attempt on another engine; null when its death does
// not blame the model's subscription. The launch repeats the flags its dispatch saved in spawn.json, except the comment
// files, which are read anew for every launch, and the engines whose limit was reset during this attempt.
export function switchCommands(root, entry, cause, resetsAt) {
  const engine = TRANSPORT_ENGINES[entry.transport], { issue } = entry;
  if (!engine || ![USAGE_LIMIT, ...TRANSIENT].includes(cause)) return null;
  const { exhausted, ...flags } = savedFlags(root, entry);
  const resets = knownResets(root), started = Date.parse(entry.spawned_at);
  const spent = (exhausted?.split(',') ?? []).map(item => item.trim()).filter(item => {
    const [name, reset] = item.split('@');
    return name !== engine && !(Date.parse(reset) <= Date.now()) && !(resets[name] > started && resets[name] <= Date.now());
  });
  return [command('stop.mjs', { root, reason: cause }, issue), ...restart(root, entry, { ...flags,
    exhausted: [...spent, resetsAt ? `${engine}@${new Date(resetsAt).toISOString()}` : engine].join(',') })].join(' && ');
}

function savedFlags(root, { issue, attempt }) {
  let saved = {};
  try { saved = readJson(path.join(root, 'dispatch', `${issue}-a${attempt}`, 'spawn.json')).dispatchArgs ?? {}; } catch {}
  const { 'approach-changed': _approach, ...flags } = saved;
  for (const name of ['owner-comments', 'source-comments']) if (flags[name]) flags[name] = `<fresh ${name}>`;
  return flags;
}
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const command = (script, options, ...words) => ['node', quote(path.join(import.meta.dirname, script)), ...words,
  ...Object.entries(options).flatMap(([name, value]) => value === true ? [`--${name}`] : [`--${name}`, quote(value)])].join(' ');
const restart = (root, entry, flags) => [command('retire.mjs', { root, issue: entry.issue, attempt: entry.attempt, mode: 'retry' }),
  command('dispatch.mjs', { issue: entry.issue, root, config: entry.config ?? '<config>', snapshot: '<snapshot>', ...flags })];

// MONO-1268: an attempt works with the scripts of its own version. Before 0.93.0 they refuse Mono's folder once it has
// moved to ~/.mono, so the attempt cannot ask for a review. Returns why and the commands of a new attempt on the same
// branch; null when the attempt can go on: nothing moved, its version knows the new folder, or its last round passed.
export function strandedByMove(root, entry, { newRound = false } = {}) {
  const current = currentName(path.resolve(root));
  if (formerName(current) === current || fs.existsSync(path.join(entry.packRoot, 'scripts/mono-home.mjs'))) return null;
  const rounds = readLedger(current, entry.issue, entry.attempt);
  if (!newRound && rounds.length && cleanRounds(rounds).at(-1) === rounds.at(-1)) return null;
  const flags = currentNames({ ...savedFlags(current, entry), root: current });
  // The saved skills folder belongs to the old version; the new attempt starts on the version that runs this command.
  if (flags['skills-root']) flags['skills-root'] = path.resolve(import.meta.dirname, '../../skills');
  return `${entry.issue} a${entry.attempt} started on Mono ${entry.packVersion}, which cannot request a review after the Mono folder moved to ~/.mono; ` +
    `the branch, commits and PR stay, start a new attempt on them: ${restart(current, entry, flags).join(' && ')}`;
}

// The latest known reset of each engine's spent limit, from the death journals of every attempt.
export function knownResets(root) {
  const resets = {}, directory = path.join(root, 'dispatch');
  for (const name of fs.existsSync(directory) ? fs.readdirSync(directory) : []) try {
    const rows = readJson(path.join(directory, name, 'worker-deaths.json')).filter(row => row.cause === USAGE_LIMIT && row.resetsAt);
    if (!rows.length) continue;
    const engine = TRANSPORT_ENGINES[readJson(path.join(directory, name, 'pins.json')).modelRoutes?.workerTransport];
    if (engine) resets[engine] = Math.max(resets[engine] ?? 0, ...rows.map(row => row.resetsAt));
  } catch { /* an attempt without a journal or with an unreadable one names no time */ }
  return resets;
}

function parse(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { return null; }
}

function toolData(content) {
  return parse(typeof content === 'string' ? content : Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content);
}

const TRACKED_WORKER_TOOLS = new Set([
  'UpdateIssue', 'PostComment', 'EditComment', 'RetrieveEntities',
]);

// Transport results are progress only after a matching read-back. Store
// fingerprints of observed writes, never tool arguments, tokens or bodies.
export function confirmedLinearWrites(log, issue) {
  const writes = new Map(), confirmed = new Set(), claudeCalls = new Map();
  let issueUuid = null;
  function bindIssue(iss, { requireUuid = false } = {}) {
    if (!iss || iss.trashed) return false;
    const matches = iss.key === issue || iss.uuid === issue;
    if (!matches) return false;
    if (requireUuid && !isAnyUuid(iss.uuid)) return false;
    if (isAnyUuid(iss.uuid)) {
      if (issueUuid !== null && iss.uuid !== issueUuid) return false;
      issueUuid = iss.uuid;
    }
    return true;
  }
  function commentBelongsToIssue(item) {
    if (!item || item.trashed === true) return false;
    const cKey = item.issue?.identifier ?? item.issueKey ?? null;
    const cId = item.issue?.id ?? item.issueId ?? null;
    if (cKey && cKey !== issue) return false;
    if (cId && issueUuid && cId !== issueUuid) return false;
    return Boolean(cKey === issue || (issueUuid && cId === issueUuid));
  }
  function observeComments(list) {
    for (const item of list ?? []) {
      if (item && item.trashed !== true && typeof item.body === 'string' && writes.get(item.id)?.body === item.body)
        confirmed.add(digest([item.id, item.body]));
    }
  }
  function observeIssueRead(entity, { requireUuid = false } = {}) {
    const iss = normalizeIssueEntity(entity);
    if (!bindIssue(iss, { requireUuid })) return false;
    const write = writes.get(issue);
    const id = iss.uuid ?? iss.key;
    const status = iss.statusName ?? iss.status;
    if (write?.id && id && write.status === status &&
        (write.id === id || write.id === issue || id === issue) &&
        (!iss.updatedAt || !write.updatedAt || iss.updatedAt === write.updatedAt))
      confirmed.add(digest([issue, write.status, write.updatedAt]));
    return true;
  }
  function observe(tool, result, input = {}) {
    const bare = stripLinearPrefix(tool);
    if (!result) return;
    const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    if (bare === 'PostComment' || bare === 'EditComment') {
      const ent = unwrapSingleEntity(result, 'Comment');
      if (!ent || ent.trashed === true) return;
      if (bare === 'PostComment' && args.target && typeof args.target === 'object') {
        if (args.target.type !== 'Issue' && args.target.type !== 'Comment') return;
        if (args.target.type === 'Issue' && issueUuid && args.target.id && args.target.id !== issueUuid) return;
      }
      const cKey = ent.issue?.identifier ?? ent.issueKey ?? null;
      const cId = ent.issue?.id ?? ent.issueId ?? null;
      if (cKey && cKey !== issue) return;
      if (cId && issueUuid && cId !== issueUuid) return;
      if (ent.projectId || ent.project?.id || ent.documentId || ent.document?.id) {
        if (!cKey && !cId) return;
      }
      if (ent.id && typeof ent.body === 'string') writes.set(ent.id, { body: ent.body });
    } else if (bare === 'UpdateIssue') {
      const ent = unwrapSingleEntity(result, 'Issue');
      const iss = normalizeIssueEntity(ent);
      const status = iss?.statusName ?? iss?.status;
      if (bindIssue(iss, { requireUuid: true }) && status) {
        writes.set(issue, { id: iss.uuid ?? iss.key, status, updatedAt: iss.updatedAt ?? null });
      }
    } else if (bare === 'RetrieveEntities') {
      const commentSel = fieldSelection(args.selectByType, 'Issue', 'comments');
      const commentsTruncated = commentSel !== undefined && selectionTruncatesComments(commentSel, { allowWindow: true });
      const standaloneBodyTruncated = selectionTruncatesField(fieldSelection(args.selectByType, 'Comment', 'body'));
      for (const entity of extractEntities(result)) {
        if (!entity || entity.trashed === true) continue;
        const type = entityTypeOf(entity);
        if (type === 'Issue') {
          if (!observeIssueRead(entity, { requireUuid: true })) continue;
          if (!commentsTruncated && Object.hasOwn(entity, 'comments')) {
            const extracted = extractCommentsPayload(entity.comments);
            if (extracted && !extracted.incompleteReplies) observeComments(extracted.comments);
          }
        } else if (type === 'Comment') {
          if (!standaloneBodyTruncated && commentBelongsToIssue(entity)) {
            observeComments([entity]);
          }
        }
      }
    }
  }
  const isTrackedTool = name => TRACKED_WORKER_TOOLS.has(stripLinearPrefix(name));
  for (const line of log.split('\n')) {
    const event = parse(line), item = event?.item;
    if (event?.type === 'item.completed' && item?.type === 'mcp_tool_call' && item.status === 'completed' &&
        (item.server === 'linear' || /^linear\./.test(item.tool ?? '')) && !item.error && !item.result?.is_error && !item.result?.isError) {
      observe(item.tool, item.result?.structured_content ?? toolData(item.result?.content), item.arguments);
    } else if (event?.type === 'assistant') {
      for (const call of event.message?.content ?? []) {
        if (call.type === 'tool_use' && /^mcp__[^ ]*linear[^ ]*__/i.test(call.name) && isTrackedTool(call.name))
          claudeCalls.set(call.id, call);
      }
    } else if (event?.type === 'user') {
      for (const result of event.message?.content ?? []) {
        if (result.type !== 'tool_result') continue;
        const call = claudeCalls.get(result.tool_use_id);
        if (call && !result.is_error) observe(call.name, toolData(result.content), call.input);
        claudeCalls.delete(result.tool_use_id);
      }
    } else if (event?.event === 'step_update') {
      const update = event.step_update, info = update?.tool_info;
      if (update?.step_type === 'tool' && update.state === 'DONE' && !update.error && !info?.error && !info?.is_error && !info?.isError) {
        const name = update.tool_name || info?.name || '';
        let tool = null;
        let toolArgs = info?.parameters;
        if (name === 'call_mcp_tool') {
          const params = info?.parameters;
          const server = params?.ServerName ?? params?.server_name;
          const target = params?.ToolName ?? params?.tool_name;
          if (typeof server === 'string' && server.toLowerCase() === 'linear' &&
              typeof target === 'string' && TRACKED_WORKER_TOOLS.has(target)) {
            tool = target;
            toolArgs = params?.Arguments ?? params?.arguments;
          }
        } else if (/^(?:mcp__[^ ]*linear[^ ]*__|linear[._])/i.test(name) && isTrackedTool(name)) {
          tool = name;
        }
        if (tool) {
          const data = toolData(info?.output ?? info?.result);
          if (data && !data.isError && !data.is_error) observe(tool, data, toolArgs);
        }
      }
    }
  }
  return [...confirmed].sort();
}

function progress(root, entry) {
  let head = null, writes = [];
  try { head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: entry.worktree, encoding: 'utf8', timeout: 5000 }).trim(); } catch {}
  try { writes = confirmedLinearWrites(fs.readFileSync(entry.log, 'utf8'), entry.issue); } catch {}
  const reports = [];
  const directories = [path.join(root, 'reports')];
  if (entry.worktree) directories.push(path.join(entry.worktree, '.orchestrator'));
  for (const directory of directories) {
    for (const name of ['mono-deliver', 'phase-code', 'phase-preflight', 'phase-ship']) {
      try {
        const raw = readJson(path.join(directory, `${entry.issue}-${name}.json`));
        if (raw.issue === entry.issue && raw.attempt === entry.attempt)
          reports.push(digest(raw.kind === 'phase' ? validatePhase(raw) : stripDeprecatedDecisionFields(raw, null)));
      } catch {}
    }
  }
  return { head, reports: reports.sort(), writes };
}

export const workerInstance = entry => `${entry.pid ?? 'none'}:${entry.procStart ?? entry.spawned_at}`;

export function recordWorkerDeath(root, entry, now = Date.now()) {
  if (!/^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(entry.issue ?? '') || !Number.isSafeInteger(entry.attempt) || entry.attempt < 1) return null;
  const file = journalFile(root, entry.issue, entry.attempt);
  if (!fs.existsSync(path.join(path.dirname(file), 'pins.json'))) return null;
  const previous = workerDeaths(root, entry.issue, entry.attempt).find(row => row.instance === workerInstance(entry));
  if (previous) return previous;
  // Compute git HEAD, log parsing and pin discovery outside launch.lock so the lock is held only for the quick write.
  try { dispatchEvidenceRoots(root); } catch {}
  const { cause, resetsAt } = workerDeath(entry.log, undefined, entry, now) ?? { cause: 'other', resetsAt: null };
  const transient = TRANSIENT.includes(cause);
  const observed = progress(root, entry);
  return withLockSync(path.join(root, 'launch.lock'), () => {
    if (hostRunsInProgress(root).length) throw new Error('waiting for host verification to settle before recording the death');
    const journal = workerDeaths(root, entry.issue, entry.attempt);
    const instance = workerInstance(entry);
    const existing = journal.find(row => row.instance === instance);
    if (existing) return existing;
    const last = journal.at(-1);
    const advanced = !last || (observed.head && observed.head !== last.progress.head) ||
      observed.reports.some(item => !last.progress.reports.includes(item)) ||
      observed.writes.some(item => !last.progress.writes.includes(item));
    const same = last?.cause === cause || (transient && TRANSIENT.includes(last?.cause));
    const repeat = same && !advanced ? last.repeat + 1 : 1;
    const parks = cause === USAGE_LIMIT || repeat > (transient ? RETRY_MINUTES.length : 1);
    const pause = RETRY_MINUTES[Math.min(transient ? repeat - 1 : journal.length, RETRY_MINUTES.length - 1)];
    const row = { instance, cause, at: now, progress: observed, repeat, retryAt: parks ? null : now + pause * 60_000, resetsAt };
    atomicJson(file, [...journal, row]);
    return row;
  }, { tries: 1 });
}

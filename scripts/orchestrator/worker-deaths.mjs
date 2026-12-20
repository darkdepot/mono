import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hostRunsInProgress } from '../review-rounds.mjs';
import { atomicJson, digest, readJson, workerDeathCause, withLockSync } from '../runtime.mjs';

export const RETRY_MINUTES = [1, 5, 15];
export const DEATH_EXITS = 'resume.mjs to continue, retire.mjs --mode retry then dispatch.mjs --approach-changed for a new approach, or retire.mjs --mode retry to remove';
export const RESUME_RECONCILIATION = 'Перед повтором PR, комментария или статуса в Linear найди уже сделанное и сверь результат.';
const journalFile = (root, issue, attempt) => path.join(root, 'dispatch', `${issue}-a${attempt}`, 'worker-deaths.json');

export function workerDeaths(root, issue, attempt) {
  const file = journalFile(root, issue, attempt);
  return fs.existsSync(file) ? readJson(file) : [];
}

function parse(value) {
  try { return typeof value === 'string' ? JSON.parse(value) : value; }
  catch { return null; }
}

function toolData(content) {
  return parse(typeof content === 'string' ? content : Array.isArray(content) ? content.find(block => block?.type === 'text')?.text : content);
}

// Transport results are progress only after a matching read-back. Store
// fingerprints of observed writes, never tool arguments, tokens or bodies.
export function confirmedLinearWrites(log, issue) {
  const writes = new Map(), confirmed = new Set(), claudeCalls = new Map();
  function observe(tool, result) {
    const key = tool.toLowerCase().split(/[._]/).slice(-2).join('_');
    if (!result) return;
    if (key === 'save_comment' && result.id && typeof result.body === 'string') {
      writes.set(result.id, { body: result.body });
    } else if (key === 'save_issue' && (result.identifier ?? result.id) === issue && result.status) {
      writes.set(issue, { id: result.id, status: result.status, updatedAt: result.updatedAt ?? null });
    } else if (key === 'list_comments') {
      for (const item of result.comments ?? (Array.isArray(result) ? result : [])) {
        if (typeof item.body === 'string' && writes.get(item.id)?.body === item.body)
          confirmed.add(digest([item.id, item.body]));
      }
    } else if (key === 'get_issue' && (result.identifier ?? result.id) === issue) {
      const write = writes.get(issue);
      if (write?.id && result.id && write.status === result.status &&
          (write.id === result.id || write.id === issue || result.id === issue) &&
          (!result.updatedAt || result.updatedAt === write.updatedAt))
        confirmed.add(digest([issue, write.status, write.updatedAt]));
    }
  }
  for (const line of log.split('\n')) {
    const event = parse(line), item = event?.item;
    if (event?.type === 'item.completed' && item?.type === 'mcp_tool_call' && item.status === 'completed' &&
        (item.server === 'linear' || /^linear\./.test(item.tool ?? '')) && !item.error && !item.result?.is_error && !item.result?.isError) {
      observe(item.tool, item.result?.structured_content ?? toolData(item.result?.content));
    } else if (event?.type === 'assistant') {
      for (const call of event.message?.content ?? []) {
        if (call.type === 'tool_use' && /^mcp__[^ ]*linear[^ ]*__(?:save_(?:issue|comment)|get_issue|list_comments)$/i.test(call.name))
          claudeCalls.set(call.id, call);
      }
    } else if (event?.type === 'user') {
      for (const result of event.message?.content ?? []) {
        if (result.type !== 'tool_result') continue;
        const call = claudeCalls.get(result.tool_use_id);
        if (call && !result.is_error) observe(call.name, toolData(result.content));
        claudeCalls.delete(result.tool_use_id);
      }
    } else if (event?.event === 'step_update') {
      const update = event.step_update, info = update?.tool_info;
      if (update?.step_type === 'tool' && update.state === 'DONE' && !update.error && !info?.error && !info?.is_error && !info?.isError) {
        const name = update.tool_name || info?.name || '';
        let tool = null;
        if (name === 'call_mcp_tool') {
          const params = info?.parameters;
          const server = params?.ServerName ?? params?.server_name;
          const target = params?.ToolName ?? params?.tool_name;
          if (typeof server === 'string' && server.toLowerCase() === 'linear' &&
              typeof target === 'string' && /^(?:save_(?:issue|comment)|get_issue|list_comments)$/i.test(target)) {
            tool = target;
          }
        } else if (/^(?:mcp__[^ ]*linear[^ ]*__|linear[._])(?:save_(?:issue|comment)|get_issue|list_comments)$/i.test(name)) {
          tool = name;
        }
        if (tool) {
          const data = toolData(info?.output ?? info?.result);
          if (data && !data.isError && !data.is_error) observe(tool, data);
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
    for (const phase of ['code', 'preflight', 'ship', 'mono-deliver']) {
      const name = phase === 'mono-deliver' ? '' : 'phase-';
      try {
        const value = readJson(path.join(directory, `${entry.issue}-${name}${phase}.json`));
        if (value.issue === entry.issue && value.attempt === entry.attempt) reports.push(digest(value));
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
  return withLockSync(path.join(root, 'launch.lock'), () => {
    if (hostRunsInProgress(root).length) throw new Error('waiting for host verification to settle before recording the death');
    const journal = workerDeaths(root, entry.issue, entry.attempt);
    const instance = workerInstance(entry);
    const existing = journal.find(row => row.instance === instance);
    if (existing) return existing;
    const cause = workerDeathCause(entry.log, undefined, entry) ?? 'other', observed = progress(root, entry);
    const last = journal.at(-1);
    const advanced = !last || (observed.head && observed.head !== last.progress.head) ||
      observed.reports.some(item => !last.progress.reports.includes(item)) ||
      observed.writes.some(item => !last.progress.writes.includes(item));
    const repeat = last?.cause === cause && !advanced ? last.repeat + 1 : 1;
    const delay = RETRY_MINUTES[Math.min(journal.length, RETRY_MINUTES.length - 1)] * 60_000;
    const row = { instance, cause, at: now, progress: observed, repeat, retryAt: repeat >= 2 ? null : now + delay };
    atomicJson(file, [...journal, row]);
    return row;
  }, { tries: 1 });
}

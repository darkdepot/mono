// Fake GitHub used by the installed gate. Every request rereads the scenario,
// including the counters advanced by previous requests.
import fs from 'node:fs';
import { assertValidGithubGraphql } from './graphql-schema.mjs';

export function shipReply(file, args) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const save = () => fs.writeFileSync(file, JSON.stringify(data));
  const connection = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  const query = args.find(value => value.startsWith('query=')) || '';
  const ok = value => ({ status: 0, out: JSON.stringify(value) + '\n', err: '' });
  const fail = (message, out = '') => ({ status: 1, out, err: message + '\n' });
  if (query) {
    try { assertValidGithubGraphql(query.slice('query='.length)); }
    catch (err) { return fail(err.message, JSON.stringify({ errors: [{ message: err.message }] })); }
  }
  if (args.includes('user')) return ok({ login: 'worker' });
  if (args.includes('--slurp')) return ok([[]]);
  if (args.some(value => value.includes('/rules/branches/'))) {
    if (args.some(value => value.includes('%2F'))) return fail('branch slash must remain a path separator');
    if (data.rulesStatus) {
      const status = data.rulesStatus;
      if (data.rulesFailuresLeft > 0) {
        if (!--data.rulesFailuresLeft) delete data.rulesStatus;
        save();
      }
      const body = { status: String(status), message: 'fixture rules unavailable' };
      return fail(`gh: fixture rules unavailable (HTTP ${status})`, JSON.stringify(body) + '\n');
    }
    return ok([]);
  }
  if (query.includes('statusCheckRollup')) {
    let checks = data.checks;
    if (data.pendingReads > 0) {
      const mode = data.pendingMode;
      if (['empty', 'unknown'].includes(mode)) checks = [];
      else if (mode !== 'unknown-green') checks = checks.map(check =>
        check.name === 'validate' ? { ...check, status: 'IN_PROGRESS', conclusion: null } : check);
      data.pendingReads--;
      data.pendingMerge = mode === 'blocked' ? 'BLOCKED' : mode === 'unstable' ? 'UNSTABLE'
        : ['unknown', 'unknown-green'].includes(mode) ? 'UNKNOWN' : null;
      save();
    }
    return ok({ data: { repository: { object: { statusCheckRollup: { contexts: connection(checks) } } } } });
  }
  if (query.includes('timelineItems')) {
    return ok({ data: { repository: { pullRequest: { timelineItems: connection(data.rewrites ?? []) } } } });
  }
  if (query.includes('reviewThreads')) {
    return ok({ data: { repository: { pullRequest: { reviewThreads: connection([]) } } } });
  }
  const pullRequest = data.pendingMerge ? {
    ...data.github, mergeStateStatus: data.pendingMerge,
    mergeable: data.pendingMerge === 'UNKNOWN' ? 'UNKNOWN' : data.github.mergeable,
  } : data.github;
  if (data.pendingReads === 0 && data.pendingMerge) {
    delete data.pendingMerge;
    save();
  }
  return ok({ data: { repository: { pullRequest } } });
}

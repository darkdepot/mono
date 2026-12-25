// QA stand: the few `gh` commands Ship needs, over the stand's own bare repository. Nothing leaves the machine.
// Unknown commands answer 404 and stay in gh-calls.jsonl. STAND_GH_USER='greptile-apps[bot]' comments as a bot.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const folder = process.env.STAND_DATA, stateFile = path.join(folder, 'gh-state.json'), args = process.argv.slice(2);
const login = process.env.STAND_GH_USER || 'qa-stand', now = new Date().toISOString();
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { prs: [] };
const git = (...argv) => execFileSync('git', ['--git-dir', path.join(folder, 'origin.git'), ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const flag = (...names) => { const at = args.findIndex(arg => names.includes(arg)); return at < 0 ? undefined : args[at + 1]; };
const missing = () => { throw new Error(`HTTP 404: the QA stand has no answer for: gh ${args.join(' ').slice(0, 200)}`); };
const list = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
const find = number => state.prs.find(pr => pr.number === Number(number) || pr.url === number || pr.headRefName === number) ?? missing();
const text = () => { const file = flag('--body-file', '-F'); return file ? fs.readFileSync(file === '-' ? 0 : file, 'utf8') : flag('--body', '-b'); };
// CI is played by one green check: it proves nothing about the product.
const check = head => ({ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: committed(head), completedAt: committed(head),
  checkSuite: { commit: { oid: head }, app: { slug: 'github-actions' } } });
const committed = head => new Date(git('show', '-s', '--format=%cI', head)).toISOString();
function view(pr) {
  const headRefOid = git('rev-parse', `refs/heads/${pr.headRefName}`);
  return { ...pr, headRefOid, baseRefOid: git('rev-parse', `refs/heads/${pr.baseRefName}`), baseRef: { branchProtectionRule: null }, author: { login: 'qa-stand' },
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', isCrossRepository: false, statusCheckRollup: [check(headRefOid)], reviews: [] };
}
// Against the merge base, as on GitHub: later commits of main are not files of the PR.
function files(pr) {
  const range = `refs/heads/${pr.baseRefName}...refs/heads/${pr.headRefName}`, rows = git('diff', '--no-renames', '--name-status', '-z', range).split('\0');
  return Array.from({ length: Math.floor(rows.length / 2) }, (_, at) => ({ filename: rows[at * 2 + 1], status: { A: 'added', D: 'removed' }[rows[at * 2]] ?? 'modified',
    patch: git('diff', '--no-renames', range, '--', `:(literal)${rows[at * 2 + 1]}`).replace(/^[^]*?(?=^@@ )/m, '') }));
}
const rest = pr => ({ number: pr.number, html_url: pr.url, title: pr.title, body: pr.body, draft: pr.isDraft, state: pr.state.toLowerCase(), created_at: pr.createdAt,
  updated_at: pr.updatedAt, user: { login: 'qa-stand' }, head: { sha: view(pr).headRefOid, ref: pr.headRefName }, base: { sha: view(pr).baseRefOid, ref: pr.baseRefName }, changed_files: files(pr).length });

function pullRequest(command) {
  if (command === 'list') return state.prs.filter(pr => !flag('--head') || pr.headRefName === flag('--head')).map(view);
  if (command === 'create') {
    const number = state.prs.length + 1, url = `https://github.com/${flag('--repo', '-R') ?? 'qa-stand/mono'}/pull/${number}`;
    state.prs.push({ number, url, title: flag('--title', '-t'), body: text() ?? '', headRefName: flag('--head', '-H') ?? missing(), baseRefName: flag('--base', '-B') ?? 'main',
      state: 'OPEN', isDraft: args.includes('--draft') || args.includes('-d'), createdAt: now, updatedAt: now, comments: [] });
    return url;
  }
  const pr = find(args[2]);
  if (command === 'view') return view(pr);
  if (command === 'checks') return view(pr).statusCheckRollup.map(row => ({ name: row.name, state: row.conclusion, bucket: 'pass' }));
  if (command === 'edit') Object.assign(pr, { title: flag('--title', '-t') ?? pr.title, body: text() ?? pr.body });
  else if (command === 'ready') pr.isDraft = args.includes('--undo');
  else if (command === 'comment') pr.comments.push({ id: pr.comments.length + 1, node_id: `stand-${pr.number}-${pr.comments.length + 1}`, body: text(), created_at: now, updated_at: now,
    html_url: `${pr.url}#issuecomment-${pr.comments.length + 1}`, user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' } });
  else missing();
  pr.updatedAt = now;
  return pr.url;
}
function api() {
  const endpoint = args.slice(1).find((arg, at, all) => (arg === 'graphql' || arg === 'user' || arg.startsWith('repos/')) && !['-f', '-F', '--jq', '-q'].includes(all[at - 1])) ?? missing();
  const pages = rows => (args.includes('--slurp') ? [rows] : rows);
  if (endpoint === 'user') return { id: 1, login: 'qa-stand', type: 'User' };
  if (endpoint === 'graphql') {
    const vars = Object.fromEntries(args.filter((_, at) => ['-f', '-F'].includes(args[at - 1])).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
    const pr = vars.number && find(vars.number), empty = list([]);
    return { data: { repository: { pullRequest: pr ? { ...view(pr), comments: empty, reviews: empty, reviewThreads: empty, timelineItems: empty } : null,
      object: vars.head ? { committedDate: committed(vars.head), statusCheckRollup: { contexts: list([check(vars.head)]) } } : null } } };
  }
  const [, repo, tail = ''] = /^repos\/([^/]+\/[^/?]+)\/?([^?]*)/.exec(endpoint) ?? missing();
  if (!tail) return { full_name: repo, default_branch: 'main', private: true };
  if (tail.startsWith('rules/branches/')) return [];
  const [kind, id, sub] = tail.split('/');
  if (kind === 'commits' && sub === 'check-runs') return { total_count: 1, check_runs: [{ id: 1, name: 'validate', head_sha: git('rev-parse', id), status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] };
  if (kind === 'commits' && !sub) return { sha: git('rev-parse', id), tree: { sha: git('rev-parse', `${id}^{tree}`) } };
  if (args.some(arg => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(arg))) missing();
  if (kind === 'issues' && sub === 'comments') return pages(find(id).comments);
  if (kind === 'pulls' && !id) return pages(state.prs.map(rest));
  if (kind === 'pulls' && !sub) return rest(find(id));
  if (kind === 'pulls' && ['comments', 'reviews'].includes(sub)) return pages([]);
  if (kind === 'pulls' && sub === 'files') return pages(files(find(id)));
  if (kind === 'pulls' && sub === 'commits') return pages(git('rev-list', '--reverse', `refs/heads/${find(id).baseRefName}..refs/heads/${find(id).headRefName}`).split('\n').filter(Boolean).map(sha => ({ sha })));
  return missing();
}

let ok = true;
try {
  let answer = args[0] === 'pr' ? pullRequest(args[1]) : args[0] === 'api' ? api()
    : args[0] === 'auth' && args[1] === 'status' ? 'github.com: QA stand, no real account' : args[0] === '--version' ? 'gh version 2.0.0 (QA stand)' : missing();
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  const fields = flag('--json')?.split(','), pick = row => Object.fromEntries(fields.map(name => [name, row[name] ?? null]));
  if (fields) answer = Array.isArray(answer) ? answer.map(pick) : pick(answer);
  const filter = flag('--jq', '-q'), output = typeof answer === 'string' ? answer : JSON.stringify(answer);
  if (!filter) console.log(output);
  else {
    const jq = spawnSync('jq', ['-r', filter], { input: output, encoding: 'utf8' });
    if (jq.status !== 0) throw new Error(`jq: ${jq.error?.message ?? jq.stderr}`);
    process.stdout.write(jq.stdout);
  }
} catch (error) { ok = false; console.error(error.message); process.exitCode = 1; }
fs.appendFileSync(path.join(folder, 'gh-calls.jsonl'), JSON.stringify({ at: now, args, ok }) + '\n');

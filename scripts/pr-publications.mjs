import { execFileSync } from 'node:child_process';
import { withWorkingGitPath } from './os-tools.mjs';
import { digest } from './runtime.mjs';

export const SHIP_MARKER = '<!-- mono:ship -->';
export const urgentRemark = body => /\bP[01]\b|badges\/p[01]\.svg/i.test(body);
export const commentId = comment => comment?.node_id ?? comment?.id;
export const isShipReply = (comment, viewer) => !!viewer && (comment?.user ?? comment?.author)?.login === viewer && comment.body?.includes(SHIP_MARKER);
export const clipRemark = (value, limit) => {
  const body = String(value ?? '').trim();
  return body.length > limit ? `${body.slice(0, limit - 90)}…\n[full text sha256 ${digest(body)}]` : body;
};
export const namesRemark = (text, id) => (String(text ?? '').match(/[A-Za-z0-9_.:/-]+/g) ?? [])
  .some(token => token === id || token.replace(/\.+$/, '') === id);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

export function githubRepo(url) {
  const match = /^(?:https:\/\/(?:[^\s\\/?#@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(String(url ?? '').trim());
  return match && `${match[1]}/${match[2]}`;
}

export function pushesTo(url, repo) {
  return githubRepo(url)?.toLowerCase() === String(repo).toLowerCase();
}

export function readPrIssueComments(repo, number, json = ghJson) {
  return json('api', '--paginate', '--slurp', `repos/${repo}/issues/${number}/comments`).flat();
}

export const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', env: withWorkingGitPath(process.env), maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }).trim();
export const ghJson = (...args) => JSON.parse(gh(...args) || 'null');
export function readPrPublications(repo, number, { includeReviews = false } = {}) {
  let reviewBodies;
  if (includeReviews) {
    reviewBodies = [];
    const [owner, name] = repo.split('/');
    let cursor = null;
    do {
      const query = 'query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100,after:$after){nodes{id body submittedAt updatedAt author{login} commit{oid}} pageInfo{hasNextPage endCursor}}}}}';
      const data = ghJson('api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`, ...(cursor ? ['-f', `after=${cursor}`] : []));
      const page = data.data?.repository?.pullRequest?.reviews;
      requireThat(Array.isArray(page?.nodes) && typeof page.pageInfo?.hasNextPage === 'boolean', 'PR review update times unavailable');
      for (const review of page.nodes) {
        requireThat(review && Number.isFinite(Date.parse(review.updatedAt)), 'PR review updatedAt missing');
        reviewBodies.push({ ...review, commit_id: review.commit?.oid, submitted_at: review.submittedAt });
      }
      cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      requireThat(!page.pageInfo.hasNextPage || cursor, 'PR reviews pagination cursor missing');
    } while (cursor);
  }
  return { issueComments: readPrIssueComments(repo, number),
    reviewComments: ghJson('api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/comments`).flat(),
    pr: ghJson('api', `repos/${repo}/pulls/${number}`), ...(includeReviews ? { reviewBodies } : {}) };
}

// Strict allowlist of real GitHub GraphQL fields queried by Mono scripts.
// Keeps test fixtures honest against GitHub's live schema (rejects non-existent fields like CheckRun.createdAt).
export const GITHUB_GRAPHQL_SCHEMA = {
  CheckRun: new Set([
    '__typename', 'annotations', 'checkSuite', 'completedAt', 'conclusion', 'databaseId',
    'deployment', 'detailsUrl', 'externalId', 'id', 'isRequired', 'name',
    'pendingDeploymentRequest', 'permalink', 'repository', 'resourcePath', 'startedAt',
    'status', 'steps', 'summary', 'text', 'title', 'url',
  ]),
  StatusContext: new Set([
    '__typename', 'avatarUrl', 'commit', 'context', 'createdAt', 'creator',
    'description', 'id', 'isRequired', 'state', 'targetUrl', 'updatedAt',
  ]),
  CheckSuite: new Set([
    '__typename', 'app', 'branch', 'checkRuns', 'commit', 'conclusion', 'createdAt',
    'creator', 'databaseId', 'id', 'matchingPullRequests', 'push', 'repository',
    'resourcePath', 'status', 'updatedAt', 'url', 'workflowRun',
  ]),
  App: new Set([
    '__typename', 'clientId', 'createdAt', 'databaseId', 'description', 'id',
    'ipAllowListEntries', 'logoBackgroundColor', 'logoUrl', 'name', 'slug', 'updatedAt', 'url',
  ]),
  Commit: new Set([
    '__typename', 'committedDate', 'oid', 'statusCheckRollup', 'tree',
  ]),
  BranchProtectionRule: new Set([
    '__typename', 'databaseId', 'id', 'pattern', 'requiredStatusCheckContexts',
    'requiredStatusChecks', 'requiresStatusChecks',
  ]),
  RequiredStatusCheckDescription: new Set([
    '__typename', 'app', 'context',
  ]),
  PullRequest: new Set([
    '__typename', 'author', 'baseRef', 'baseRefName', 'baseRefOid', 'body', 'createdAt',
    'headRefName', 'headRefOid', 'id', 'isDraft', 'mergeStateStatus', 'mergeable',
    'number', 'reviewThreads', 'reviews', 'state', 'timelineItems', 'title', 'updatedAt',
  ]),
  PullRequestReviewThreadConnection: new Set(['__typename', 'nodes', 'pageInfo']),
  PullRequestReviewThread: new Set([
    '__typename', 'comments', 'id', 'isOutdated', 'isResolved',
  ]),
  PullRequestReviewCommentConnection: new Set(['__typename', 'nodes', 'pageInfo']),
  PullRequestReviewComment: new Set([
    '__typename', 'author', 'body', 'commit', 'id', 'lastEditedAt', 'publishedAt', 'pullRequestReview',
  ]),
  PullRequestReviewConnection: new Set(['__typename', 'nodes', 'pageInfo']),
  PullRequestReview: new Set([
    '__typename', 'author', 'body', 'commit', 'id', 'state', 'submittedAt', 'updatedAt',
  ]),
  HeadRefForcePushedEvent: new Set([
    '__typename', 'afterCommit', 'beforeCommit', 'createdAt', 'id',
  ]),
};

const CHILD_TYPE_BY_FIELD = {
  checkSuite: 'CheckSuite',
  app: 'App',
  baseRef: null,
  branchProtectionRule: 'BranchProtectionRule',
  requiredStatusChecks: 'RequiredStatusCheckDescription',
  pullRequest: 'PullRequest',
  reviews: 'PullRequestReviewConnection',
  reviewThreads: 'PullRequestReviewThreadConnection',
};

function parseSelectionFields(source, openBraceIndex) {
  const fields = [];
  let i = openBraceIndex + 1;
  const len = source.length;
  const skipWs = () => { while (i < len && /[\s,]/.test(source[i])) i++; };
  const skipParens = () => {
    if (source[i] !== '(') return;
    let depth = 0;
    while (i < len) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')') { depth--; if (depth === 0) { i++; return; } }
      i++;
    }
  };
  const findClosing = () => {
    let depth = 0;
    while (i < len) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') { depth--; if (depth === 0) { const end = i; i++; return end; } }
      i++;
    }
    return len;
  };
  while (i < len) {
    skipWs();
    if (i >= len || source[i] === '}') break;
    if (source.startsWith('... on ', i)) {
      i += 7;
      skipWs();
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
      const typeName = m?.[0] ?? '';
      i += typeName.length;
      skipWs();
      if (source[i] === '{') {
        const subStart = i;
        const subEnd = findClosing();
        fields.push({ inlineType: typeName, subStart, subEnd });
      }
      continue;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
    if (!m) { i++; continue; }
    let name = m[0];
    i += name.length;
    skipWs();
    if (source[i] === ':') {
      i++;
      skipWs();
      const real = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
      if (real) { name = real[0]; i += name.length; skipWs(); }
    }
    skipParens();
    skipWs();
    let subStart = null, subEnd = null;
    if (source[i] === '{') {
      subStart = i;
      subEnd = findClosing();
    }
    fields.push({ name, subStart, subEnd });
  }
  return fields;
}

function validateBlock(source, openBraceIndex, typeName) {
  const allowed = typeName ? GITHUB_GRAPHQL_SCHEMA[typeName] : null;
  for (const entry of parseSelectionFields(source, openBraceIndex)) {
    if (entry.inlineType) {
      validateBlock(source, entry.subStart, entry.inlineType);
      continue;
    }
    if (allowed && !allowed.has(entry.name)) {
      throw new Error(`GraphQL schema error: field '${entry.name}' does not exist on type '${typeName}'`);
    }
    if (entry.subStart !== null) {
      let nextType = CHILD_TYPE_BY_FIELD[entry.name] ?? null;
      if (entry.name === 'nodes' && typeName === 'PullRequestReviewConnection') nextType = 'PullRequestReview';
      if (entry.name === 'comments' && typeName === 'PullRequestReviewThread') nextType = 'PullRequestReviewCommentConnection';
      if (entry.name === 'nodes' && typeName === 'PullRequestReviewCommentConnection') nextType = 'PullRequestReviewComment';
      if (entry.name === 'nodes' && typeName === 'PullRequestReviewThreadConnection') nextType = 'PullRequestReviewThread';
      validateBlock(source, entry.subStart, nextType);
    }
  }
}

export function assertValidGithubGraphql(query) {
  const text = String(query ?? '');
  const firstBrace = text.indexOf('{');
  if (firstBrace < 0) return;
  validateBlock(text, firstBrace, null);
}

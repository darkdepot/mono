// Shared GitHub PR snapshot, required check evaluation, and direct Ship readiness checks.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { atomicJson, baseModelConfig, canonical, digest, readJson, shipBotChecks, shipBotMode } from "./runtime.mjs";
import { packDefaults, readBaseConfig } from "./settings.mjs";
import { isShipReply, readPrIssueComments, urgentRemark } from "./pr-publications.mjs";
import { GREPTILE_CHECK, checkName, greptileAppCheck, greptileAuthor, greptileModeAtBase, greptilePublications, urgentBotReplies } from "./greptile-ship.mjs";
import { shipReportFromPr } from "./ship-certificate.mjs";

const BOTS = packDefaults().reviewBots;
const requireThat = (truth, reason) => { if (!truth) throw new Error(reason); };

const safeGitArgs = ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat", "-c", "advice.graftFileDeprecated=false"];
function safeGitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0",
  });
  return env;
}
function rejectExecutableFilters(cwd, env = safeGitEnv()) {
  const result = spawnSync("git", [...safeGitArgs, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { cwd, env, encoding: "utf8" });
  requireThat([0, 1].includes(result.status), "cannot inspect repository Git filter configuration");
  requireThat(!result.stdout.split("\0").some(item => item.slice(item.indexOf("\n") + 1).trim()),
    "repository Git filters require a trusted isolation policy before privileged reads");
}
function git(cwd, ...args) {
  const env = safeGitEnv();
  rejectExecutableFilters(cwd, env);
  return execFileSync("git", [...safeGitArgs, ...args], { cwd, env, encoding: "utf8" }).trim();
}

export class ShipPending extends Error {}

const checkTerminal = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED"
  : check.__typename === "StatusContext" && ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
const checkPassing = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion)
  : check.__typename === "StatusContext" && check.state === "SUCCESS";
const checkAppKey = check => String(check.checkSuite?.app?.slug ?? check.checkSuite?.app?.id ?? check.app?.slug ?? check.app?.id ?? check.creator?.login ?? "");

// Keep the latest check event per (check name, app) for `head`, so reruns supersede older runs.
export function latestChecksForHead(checks = [], head) {
  const byKey = new Map();
  for (const check of checks) {
    if (check.head !== head) continue;
    const key = `${checkName(check)}\0${checkAppKey(check)}`;
    const at = Date.parse(check.completedAt ?? check.startedAt ?? check.createdAt ?? "");
    const pending = !checkTerminal(check);
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { check, at, pending });
      continue;
    }
    // A live non-terminal check without timestamps (e.g. QUEUED before startedAt) never loses to an older terminal run.
    if (pending && !Number.isFinite(at)) {
      byKey.set(key, { check, at, pending });
      continue;
    }
    if (prev.pending && !Number.isFinite(prev.at)) continue;
    if ((Number.isFinite(at) && (!Number.isFinite(prev.at) || at >= prev.at)) || (!Number.isFinite(at) && !Number.isFinite(prev.at))) {
      byKey.set(key, { check, at, pending });
    }
  }
  return [...byKey.values()].map(item => item.check);
}

// Resolve required status checks from branch protection and active rulesets while dropping checks
// from inactive rulesets (evaluate/disabled).
export function filterEnforcedRulesetChecks({ rules = [], rulesetEnforcement = () => null, branchProtectionChecks = [] }) {
  requireThat(branchProtectionChecks.every(name => typeof name === "string" && name.trim()), "invalid required checks");
  const activeChecks = [], inactiveIgnored = [];
  for (const rule of rules.filter(item => item?.type === "required_status_checks")) {
    requireThat(Array.isArray(rule.parameters?.required_status_checks), "required status rule incomplete");
    const contexts = rule.parameters.required_status_checks.map(check => check?.context);
    requireThat(contexts.every(name => typeof name === "string" && name.trim()), "invalid required checks");
    const enforcement = typeof rule.enforcement === "string"
      ? rule.enforcement
      : Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0 ? rulesetEnforcement(rule.ruleset_id) : null;
    if (["evaluate", "disabled"].includes(enforcement)) {
      for (const name of contexts)
        inactiveIgnored.push({ name, kind: "inactive-ruleset", reason: `ruleset enforcement is ${enforcement}`, ...(Number.isInteger(rule.ruleset_id) ? { rulesetId: rule.ruleset_id } : {}) });
      continue;
    }
    activeChecks.push(...contexts);
  }
  const requiredChecks = [...new Set([...branchProtectionChecks, ...activeChecks])];
  const requiredSet = new Set(requiredChecks);
  const seenIgnored = new Set();
  const effectiveIgnored = inactiveIgnored.filter(item => {
    if (requiredSet.has(item.name) || seenIgnored.has(item.name)) return false;
    seenIgnored.add(item.name);
    return true;
  });
  return { requiredChecks, ignored: effectiveIgnored };
}

export function readShipSnapshot(repo, number, deadline = Infinity, botSince = null, { greptileCalls = false, managed = false, accepted = [], botChecks = [] } = {}) {
  const gh = (...args) => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) throw new ShipPending("GitHub evidence read timed out; repeat the PR check");
    try {
      return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1, Math.min(60_000, remaining)) }));
    } catch (error) {
      if (Date.now() >= deadline) throw new ShipPending("GitHub evidence read timed out; repeat the PR check");
      let response;
      try { response = JSON.parse(error.stdout?.toString() ?? ""); } catch {}
      const status = Number(response?.status ?? error.stderr?.toString().match(/HTTP (\d{3})/)?.[1]) || null;
      const failure = new ShipPending(`GitHub read unavailable${status ? ` (HTTP ${status})` : ""}: ${response?.message ?? error.message}`);
      failure.httpStatus = status;
      throw failure;
    }
  };
  function graphql(query, variables) {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(variables)) if (value !== null) args.push(typeof value === "number" ? "-F" : "-f", `${key}=${value}`);
    const data = gh(...args);
    if (data.errors) throw new ShipPending("GitHub GraphQL response incomplete");
    return data.data;
  }
  function pages(query, variables, select) {
    const nodes = []; let after = null;
    do {
      const connection = select(graphql(query, { ...variables, after }));
      requireThat(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === "boolean", "incomplete GitHub pagination");
      nodes.push(...connection.nodes);
      const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      requireThat(!connection.pageInfo.hasNextPage || (next && next !== after), "invalid GitHub pagination cursor"); after = next;
    } while (after);
    return nodes;
  }
  requireThat(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && Number.isInteger(number) && number > 0, "repo and PR required");
  const [owner, name] = repo.split("/"); const variables = { owner, name, number };
  const pr = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts}}}}}', variables).repository.pullRequest;
  requireThat(pr?.headRefOid, "PR not found");
  const head = pr.headRefOid;
  if (botSince === 0 && Number.isFinite(Date.parse(pr.createdAt))) botSince = Date.parse(pr.createdAt);
  requireThat(pr.baseRefName, "PR base branch unavailable");
  let rules = [], rulesEvidence;
  try {
    rules = gh("api", `repos/${repo}/rules/branches/${pr.baseRefName.split("/").map(encodeURIComponent).join("/")}`);
    if (!Array.isArray(rules)) throw new ShipPending("branch rules response incomplete");
    rulesEvidence = { available: true, reason: null };
  } catch (error) {
    if (![403, 404].includes(error.httpStatus)) throw error;
    rulesEvidence = { available: false, reason: `rules unavailable on this plan/visibility (HTTP ${error.httpStatus})` };
  }
  const branchProtectionChecks = pr.baseRef?.branchProtectionRule?.requiredStatusCheckContexts ?? [];
  requireThat(branchProtectionChecks.every(name => typeof name === "string" && name.trim()), "invalid required checks");
  const rulesetEnforcementMap = new Map();
  for (const rule of rules.filter(item => item?.type === "required_status_checks")) {
    requireThat(Array.isArray(rule.parameters?.required_status_checks), "required status rule incomplete");
    requireThat(rule.parameters.required_status_checks.every(check => typeof check?.context === "string" && check.context.trim()), "invalid required checks");
    if (typeof rule.enforcement !== "string" && Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0 && !rulesetEnforcementMap.has(rule.ruleset_id)) {
      let enforcement = null;
      try {
        const ruleset = gh("api", `repos/${repo}/rulesets/${rule.ruleset_id}`);
        if (!ruleset || typeof ruleset !== "object" || Array.isArray(ruleset))
          throw new ShipPending("ruleset response incomplete");
        enforcement = typeof ruleset.enforcement === "string" ? ruleset.enforcement : null;
      } catch (error) {
        if (![403, 404].includes(error.httpStatus)) throw error;
      }
      rulesetEnforcementMap.set(rule.ruleset_id, enforcement);
    }
  }
  function checksFor(commitHead) {
    let headStartedAt;
    const checks = pages('query($owner:String!,$name:String!,$head:GitObjectID!,$after:String){repository(owner:$owner,name:$name){object(oid:$head){... on Commit{committedDate statusCheckRollup{contexts(first:100,after:$after){nodes{__typename ... on CheckRun{name status conclusion createdAt startedAt completedAt checkSuite{commit{oid} app{slug}}} ... on StatusContext{context state createdAt targetUrl creator{__typename login}}} pageInfo{hasNextPage endCursor}}}}}}}',
      { owner, name, head: commitHead }, d => { headStartedAt = d.repository.object?.committedDate; return d.repository.object?.statusCheckRollup?.contexts ?? { nodes: [], pageInfo: { hasNextPage: false } }; })
      .map(check => ({ ...check, head: check.__typename === "CheckRun" ? check.checkSuite?.commit?.oid : commitHead }));
    return { head: commitHead, headStartedAt, checks };
  }
  const { checks, headStartedAt } = checksFor(head);
  const viewer = gh("api", "user").login;
  const comments = readPrIssueComments(repo, number, gh);
  const greptile = greptilePublications(comments, viewer, pr.author?.login, managed, accepted);
  const historyHeads = new Set(botSince === null ? [] : gh("api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/commits`).flat().map(commit => commit.sha));
  if (botSince !== null) {
    const rewrites = pages('query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){timelineItems(first:100,after:$after,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt beforeCommit{oid} afterCommit{oid}}} pageInfo{hasNextPage endCursor}}}}}', variables, d => d.repository.pullRequest.timelineItems);
    for (const event of rewrites) {
      if (Date.parse(event?.createdAt) < botSince) continue;
      for (const commit of [event?.beforeCommit, event?.afterCommit]) {
        requireThat(/^[a-f0-9]{40}$/.test(commit?.oid), "missing PR head in force push history");
        historyHeads.add(commit.oid);
      }
    }
  }
  if (greptileCalls) for (const call of greptile.calls) historyHeads.add(call.head);
  historyHeads.delete(head);
  const ciHistory = [...historyHeads].map(checksFor);
  const threads = pages('query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){nodes{id isResolved isOutdated comments(first:100){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}} pageInfo{hasNextPage endCursor}}}}}', variables, d => d.repository.pullRequest.reviewThreads);
  for (const thread of threads) {
    const inline = thread.comments;
    if (Array.isArray(inline?.nodes) && inline.pageInfo?.hasNextPage === false) {
      thread.comments = inline.nodes;
      continue;
    }
    const existing = Array.isArray(inline?.nodes) ? [...inline.nodes] : [];
    const cursor = inline?.pageInfo?.hasNextPage ? inline.pageInfo.endCursor : null;
    if (cursor) {
      let after = cursor;
      do {
        const connection = graphql('query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}}}}', { id: thread.id, after }).node.comments;
        requireThat(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === "boolean", "incomplete GitHub pagination");
        existing.push(...connection.nodes);
        const next = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
        requireThat(!connection.pageInfo.hasNextPage || (next && next !== after), "invalid GitHub pagination cursor");
        after = next;
      } while (after);
      thread.comments = existing;
    } else {
      thread.comments = pages('query($id:ID!,$after:String){node(id:$id){... on PullRequestReviewThread{comments(first:100,after:$after){nodes{id body publishedAt lastEditedAt author{login} pullRequestReview{state}} pageInfo{hasNextPage endCursor}}}}}', { id: thread.id }, d => d.node.comments);
    }
  }
  const reviews = gh("api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/reviews`).flat();
  const inlineComments = greptileCalls ? gh("api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/comments`).flat() : [];
  const botComments = [...comments, ...reviews].filter(comment => (comment.user?.type === "Bot" || isReviewBot(comment.user)) && comment.body?.trim())
    .map(comment => ({ id: comment.node_id, body: comment.body, user: comment.user, reviewBot: isReviewBot(comment.user), head: comment.commit_id, createdAt: comment.created_at ?? comment.submitted_at, updatedAt: comment.updated_at ?? comment.submitted_at }));
  const final = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts}}}}}', variables).repository.pullRequest;
  requireThat(final.headRefOid === head && final.updatedAt === pr.updatedAt && final.baseRefName === pr.baseRefName && final.baseRefOid === pr.baseRefOid && canonical(final.baseRef) === canonical(pr.baseRef), "head/base policy changed during GitHub read");
  const { requiredChecks, ignored } = filterEnforcedRulesetChecks({
    rules,
    rulesetEnforcement: id => rulesetEnforcementMap.get(id) ?? null,
    pr, final, checks, head, branchProtectionChecks, botChecks,
  });
  if (rulesEvidence.available && ignored.length) rulesEvidence = { ...rulesEvidence, unenforcedChecks: ignored };
  const updated = [final.updatedAt, ...comments.map(row => row.updated_at ?? row.created_at),
    ...reviews.map(row => row.updated_at ?? row.submitted_at),
    ...threads.flatMap(thread => thread.comments.map(row => row.lastEditedAt ?? row.publishedAt)),
    ...checks.map(row => row.completedAt ?? row.createdAt ?? row.startedAt)].map(Date.parse);
  const githubEventAt = updated.every(Number.isFinite) ? Math.max(...updated) : null;
  return { ...final, githubEventAt, head, headStartedAt, ciHistory, botSince, rules: rulesEvidence, requiredChecks, checks, threads, viewer, reviews, botComments, greptile,
    ...(greptileCalls ? { inlineComments } : {}) };
}

const reviewBotLogin = check => {
  const login = check.__typename === "StatusContext"
    ? (check.creator?.__typename === "Bot" ? check.creator.login : null) : check.checkSuite?.app?.slug;
  return login ? (login.endsWith("[bot]") ? login : `${login}[bot]`) : null;
};

export const isReviewBot = (user, names = BOTS.recognized, checks = []) =>
  (names.includes(GREPTILE_CHECK) && greptileAuthor(user)) ||
  (names.includes("Devin Review") && ["devin-ai-integration[bot]", "devin-ai[bot]"].includes(user?.login)) ||
  (user?.login !== "github-actions[bot]" && checks.some(check => names.includes(check.name ?? check.context) &&
    reviewBotLogin(check) === user?.login));

function solelyGreptile(name, snapshot) {
  const matching = (snapshot.checks ?? []).filter(check => checkName(check) === name);
  return matching.length > 0 && matching.every(greptileAppCheck);
}

function hasNonGreptileCheckOnHead(name, snapshot) {
  return latestChecksForHead(snapshot.checks ?? [], snapshot.head)
    .some(check => checkName(check) === name && !greptileAppCheck(check));
}

export function requiredShipChecks(snapshot, policy = {}) {
  return [...new Set([...(snapshot.requiredChecks ?? []), ...(policy.requiredChecks ?? [])])];
}

export function isBotCheck(checkOrName, snapshot, policy = {}) {
  const required = requiredShipChecks(snapshot, policy);
  if (checkOrName && typeof checkOrName === "object") {
    const name = checkName(checkOrName);
    if (greptileAppCheck(checkOrName)) {
      return !required.includes(name) || hasNonGreptileCheckOnHead(name, snapshot);
    }
    if (required.includes(name)) return false;
    return [...(policy.botChecks ?? []), ...BOTS.recognized].includes(name);
  }
  if (required.includes(checkOrName)) return false;
  return solelyGreptile(checkOrName, snapshot) ||
    [...(policy.botChecks ?? []), ...BOTS.recognized].includes(checkOrName);
}

export const ignoresGreptileCheck = (name, snapshot, policy = {}) =>
  !requiredShipChecks(snapshot, policy).includes(name) && (
    solelyGreptile(name, snapshot) ||
    (["none", "on-demand"].includes(policy.shipBotMode) && name === GREPTILE_CHECK && isBotCheck(name, snapshot, policy))
  );

const greenCheck = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED" && check.conclusion === "SUCCESS"
  : check.__typename === "StatusContext" && check.state === "SUCCESS";

export function botRemarkDigest(comment) { return digest({ body: comment.body, updatedAt: comment.updatedAt ?? null }); }

export function evaluateShip(snapshot, judgment = null, policy = {}, verifiedBotFix = null) {
  const s = snapshot;
  requireThat(s.state === "OPEN", "PR is not open");
  requireThat(s.isDraft !== true, "PR is still a draft");
  if (judgment) {
    requireThat(judgment.head === s.head, "judgment missing or stale");
    if (judgment.documentation === "намеренно недоступен")
      requireThat(judgment.documentationReason?.trim(), "documentation unavailability requires a reason");
  }
  requireThat(Array.isArray(s.checks), "check evidence unavailable");
  const onHead = latestChecksForHead(s.checks, s.head);
  const headNames = new Set(onHead.map(checkName));
  const required = requiredShipChecks(s, policy);
  const isExcludedBot = (check, name) =>
    isBotCheck(check, s, policy) || (!required.includes(name) && ignoresGreptileCheck(name, s, policy));
  let pendingReason = onHead.length || !required.length ? null : "checks not created on head";
  if (!s.checks.length) pendingReason = "checks not created on head";
  const pending = reason => { pendingReason ??= reason; };
  const successful = new Set(), pendingChecks = new Set();
  let acceptedFailure = false, excludedBotFailure = false;
  for (const check of s.checks) {
    if (check.head === s.head) continue;
    const name = checkName(check);
    if (isExcludedBot(check, name) || headNames.has(name)) continue;
    requireThat(false, `check ${name} belongs to an old head`);
  }
  for (const check of onHead) {
    const name = checkName(check);
    if (isExcludedBot(check, name)) {
      excludedBotFailure ||= !greenCheck(check); continue;
    }
    const pass = check.__typename === "CheckRun"
      ? check.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion)
      : check.__typename === "StatusContext" && check.state === "SUCCESS";
    const nonBlocking = policy.nonBlockingChecks?.find(item => item.name === name && item.reason?.trim())
      || (required.length > 0 && !required.includes(name));
    const terminal = check.__typename === "CheckRun" ? check.status === "COMPLETED" : ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
    const awaiting = check.__typename === "CheckRun"
      ? ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"].includes(check.status)
      : check.__typename === "StatusContext" && ["PENDING", "EXPECTED"].includes(check.state);
    requireThat(pass || (nonBlocking && terminal) || awaiting, `check ${name} not green or accepted non-blocking`);
    if (awaiting) { pendingChecks.add(name); pending(`check ${name} pending on head`); }
    if (!pass && nonBlocking && terminal) acceptedFailure = true;
    if (pass) successful.add(name);
  }
  for (const name of required) {
    const present = onHead.some(c => checkName(c) === name && !isExcludedBot(c, name));
    if (!present || pendingChecks.has(name)) {
      const ciPending = [...pendingChecks].some(check => !isBotCheck(check, s, policy));
      pending(!present && onHead.length > 0 && !ciPending
        ? `required check ${name} absent or pending (not among current CI checks on head)`
        : `required check ${name} absent or pending`);
    } else requireThat(successful.has(name), `required check ${name} not successful`);
  }
  requireThat(s.viewer && Array.isArray(s.reviews), "own review state unavailable");
  requireThat(!s.reviews.some(review => review.state === "PENDING" && review.user?.login === s.viewer), "unpublished own PENDING review");
  const decisions = new Map();
  for (const review of [...s.reviews].sort((a, b) =>
    (Date.parse(a.submitted_at) || 0) - (Date.parse(b.submitted_at) || 0) || a.id - b.id)) {
    if (!["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
    requireThat(review.user?.login && Number.isInteger(review.id), "review decision identity unavailable");
    decisions.set(review.user.login, review.state);
  }
  for (const [reviewer, decision] of decisions) requireThat(decision !== "CHANGES_REQUESTED", `outstanding changes requested by ${reviewer}`);
  if (judgment) {
    requireThat(Array.isArray(s.threads), "review thread/reply evidence missing");
    for (const thread of s.threads) {
      requireThat(thread.isResolved === true, `unresolved thread ${thread.id}`);
    }
    const byNode = new Map(s.inlineComments?.map(comment => [comment.node_id, comment]));
    if (Array.isArray(judgment.closures)) {
      for (const thread of s.threads) {
        if (verifiedBotFix) for (const { id, comment, head: origin, at } of urgentBotReplies(thread, byNode)) {
          requireThat(verifiedBotFix(id, comment.body, at, origin), `urgent Greptile thread ${thread.id} needs a reviewed fix`);
        }
        const closure = judgment.closures.find(item => item.threadId === thread.id);
        const reply = thread.comments?.find(comment => comment.id === closure?.replyId);
        requireThat(reply && thread.comments.indexOf(reply) > 0 && reply.publishedAt && reply.body?.trim() &&
          reply.pullRequestReview?.state !== "PENDING", `closure reply for ${thread.id} is not published`);
      }
    }
    if (Array.isArray(judgment.botRemarks)) {
      requireThat(Array.isArray(s.botComments), "outside-thread bot remarks not inspected");
      for (const comment of s.botComments) {
        const disposition = judgment.botRemarks.find(item => item.id === comment.id);
        requireThat(disposition && ["fixed", "rejected", "deferred", "informational"].includes(disposition.outcome) && disposition.evidence?.trim(), `unaddressed bot remark ${comment.id}`);
        requireThat(disposition.commentDigest === botRemarkDigest(comment), `bot remark ${comment.id} changed since disposition`);
        if (verifiedBotFix && greptileAuthor(comment.user) && urgentRemark(comment.body))
          requireThat(disposition.outcome === "fixed" && verifiedBotFix(comment.id, comment.body, comment.updatedAt ?? comment.createdAt, comment.head, comment.observedHeads),
            `urgent Greptile remark ${comment.id} needs a reviewed fix`);
      }
    }
  } else if (Array.isArray(s.threads)) {
    const botNames = [...new Set([...(policy.botChecks ?? []), ...BOTS.recognized])];
    const allChecks = [...(s.checks ?? []), ...(s.ciHistory ?? []).flatMap(item => item.checks ?? [])];
    const isBotAuthor = user => !user || user.type === "Bot" || /\[bot\]$/i.test(user.login ?? "") || isReviewBot(user, botNames, allChecks);
    for (const thread of s.threads) {
      if (thread.isResolved === true) continue;
      const published = (thread.comments ?? []).filter(comment => comment.pullRequestReview?.state !== "PENDING");
      const first = thread.comments?.[0];
      const last = published.at(-1);
      const startedByHuman = !first || !isBotAuthor(first.author ?? first.user);
      const humanLastWord = Boolean(last && !isBotAuthor(last.author ?? last.user) && !isShipReply(last, s.viewer));
      const urgentBot = published.some(comment => !isShipReply(comment, s.viewer) && urgentRemark(comment.body ?? ""));
      requireThat(!startedByHuman && !humanLastWord && !urgentBot, `unresolved thread ${thread.id}`);
    }
  }
  requireThat(s.mergeable !== "CONFLICTING" && !["DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"].includes(s.mergeStateStatus), "merge state is not clean");
  if (pendingReason && ["CLEAN", "UNSTABLE", "BLOCKED", "UNKNOWN"].includes(s.mergeStateStatus) &&
    ["MERGEABLE", "UNKNOWN"].includes(s.mergeable)) throw new ShipPending(pendingReason);
  if (s.mergeable === "UNKNOWN" || s.mergeStateStatus === "UNKNOWN") throw new ShipPending("mergeability pending (UNKNOWN)");
  requireThat(s.mergeable === "MERGEABLE" && (s.mergeStateStatus === "CLEAN" ||
    (s.mergeStateStatus === "UNSTABLE" && (acceptedFailure || excludedBotFailure))), "merge state is not clean");
  return "all ship conditions satisfied";
}

export function shipPolicyAtBase(worktree, head, baseRef, base = null) {
  base ??= git(worktree, "merge-base", head, baseRef);
  const config = baseModelConfig(worktree, base);
  const mode = shipBotMode(config);
  return {
    botChecks: shipBotChecks(config),
    botUnavailable: null,
    ...(mode === null ? {} : { shipBotMode: mode }),
    ...(mode === "own" ? { effectiveGreptileMode: greptileModeAtBase(mode, () => readBaseConfig(worktree, base, ".greptile/config.json")) } : {}),
  };
}

// Single-pass Ship readiness check for direct visible sessions: respects host branch protection
// and latest check events for HEAD without background collector preflight or receipts.
export async function directShipGateResult(request, { readSnapshot = readShipSnapshot, snapshot: providedSnapshot = null } = {}) {
  const head = request.head;
  requireThat(/^[a-f0-9]{40}$/.test(head ?? ""), "ship requires a full head SHA");
  const worktree = request.worktree ?? null;
  const baseRef = request.baseRef ?? null;
  const trusted = worktree && baseRef ? shipPolicyAtBase(worktree, head, baseRef) : {};
  const policy = { ...trusted, ...(request.policy ?? {}) };
  if (trusted.effectiveGreptileMode) policy.shipBotMode = trusted.effectiveGreptileMode;
  const snapshot = providedSnapshot ?? readSnapshot(request.repo, request.number, Date.now() + 120_000, null, { botChecks: policy.botChecks });
  requireThat(snapshot.head === head, `PR head moved: expected ${head}, found ${snapshot.head}`);
  let judgment = null;
  if (typeof request.judgmentFile === "string" && request.judgmentFile.trim()) {
    judgment = readJson(request.judgmentFile);
  }
  const prReport = shipReportFromPr({
    repo: request.repo, number: request.number, issue: request.issue ?? null,
    head: snapshot.head, snapshot,
  });
  if (typeof request.stateFile === "string" && request.stateFile.trim()) {
    atomicJson(request.stateFile, {
      scope: { repo: request.repo, number: request.number },
      head: snapshot.head,
      rules: snapshot.rules,
      report: prReport,
    });
  }
  try { evaluateShip(snapshot, judgment, policy); }
  catch (error) { error.prReport = prReport; throw error; }
  const line = `PR ${request.repo}#${request.number} ready on ${snapshot.head}; ${prReport.checks.passed}/${prReport.checks.total} checks passed; merge=${prReport.mergeState}`;
  return { line, prReport };
}

// Shared GitHub PR snapshot, required check evaluation, and direct Ship readiness checks.
import { execFileSync, spawnSync } from "node:child_process";
import { requireWorkingGit, withWorkingGitPath } from "./os-tools.mjs";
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
  const result = spawnSync(requireWorkingGit(env, { cwd }), [...safeGitArgs, "config", "--null", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], { cwd, env, encoding: "utf8" });
  requireThat([0, 1].includes(result.status), "cannot inspect repository Git filter configuration");
  requireThat(!result.stdout.split("\0").some(item => item.slice(item.indexOf("\n") + 1).trim()),
    "repository Git filters require a trusted isolation policy before privileged reads");
}
function git(cwd, ...args) {
  const env = safeGitEnv();
  rejectExecutableFilters(cwd, env);
  return execFileSync(requireWorkingGit(env, { cwd }), [...safeGitArgs, ...args], { cwd, env, encoding: "utf8" }).trim();
}

export class ShipPending extends Error {}
export const RULES_UNAVAILABLE_NO_CHECKS_REASON = "branch rules unavailable and no checks on head: добавь проверку или влей в GitHub вручную";

const checkTerminal = check => check.__typename === "CheckRun"
  ? check.status === "COMPLETED"
  : check.__typename === "StatusContext" && ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
const checkAppId = check => {
  const id = check?.checkSuite?.app?.databaseId ?? check?.app?.databaseId ?? check?.app?.id;
  return Number.isSafeInteger(id) ? id : null;
};
const checkAppSlug = check => {
  const slug = check?.checkSuite?.app?.slug ?? check?.app?.slug;
  return typeof slug === "string" && slug.trim() ? slug.trim() : null;
};
const checkAppKey = check => String(checkAppId(check) ?? checkAppSlug(check) ?? check.creator?.login ?? "");
const checkStartTime = check => Date.parse(check.startedAt ?? check.createdAt ?? check.completedAt ?? "");
const checkRunNumber = check => Number.isSafeInteger(check.databaseId) ? check.databaseId : null;

// Keep the effective check event per (check name, app) for `head`:
// - If ANY run for that (name, app) on `head` is still unfinished, wait on it.
// - Among completed runs, pick the latest by start time, breaking ties by run number (databaseId).
export function latestChecksForHead(checks = [], head) {
  const groups = new Map();
  for (const check of checks) {
    if (check.head !== head) continue;
    const key = `${checkName(check)}\0${checkAppKey(check)}`;
    let list = groups.get(key);
    if (!list) { list = []; groups.set(key, list); }
    list.push(check);
  }
  const latest = [];
  for (const list of groups.values()) {
    const unfinished = list.filter(check => !checkTerminal(check));
    if (unfinished.length) {
      latest.push(unfinished.at(-1));
      continue;
    }
    let best = list[0];
    let bestAt = checkStartTime(best);
    let bestId = checkRunNumber(best);
    for (let i = 1; i < list.length; i++) {
      const candidate = list[i];
      const at = checkStartTime(candidate);
      const id = checkRunNumber(candidate);
      let wins = false;
      if (Number.isFinite(at) && Number.isFinite(bestAt)) {
        if (at > bestAt) wins = true;
        else if (at === bestAt) {
          if (id !== null && bestId !== null) wins = id > bestId;
          else if (id !== null && bestId === null) wins = true;
          else if (id === null && bestId === null) wins = true;
        }
      } else if (Number.isFinite(at) && !Number.isFinite(bestAt)) {
        wins = true;
      } else if (!Number.isFinite(at) && !Number.isFinite(bestAt)) {
        if (id !== null && bestId !== null) wins = id > bestId;
        else wins = true;
      }
      if (wins) { best = candidate; bestAt = at; bestId = id; }
    }
    latest.push(best);
  }
  return latest;
}

const normalizeRequiredSpec = spec => {
  if (typeof spec === "string") return { context: spec, appId: null, appSlug: null };
  return {
    context: spec.context,
    appId: Number.isSafeInteger(spec.appId) ? spec.appId : (Number.isSafeInteger(spec.integration_id) ? spec.integration_id : null),
    appSlug: typeof spec.appSlug === "string" && spec.appSlug.trim() ? spec.appSlug.trim() : null,
  };
};
const requiredSpecKey = spec => `${spec.context}\0${spec.appId ?? ""}\0${spec.appSlug ?? ""}`;

export function checkMatchesRequired(check, spec) {
  const normalized = normalizeRequiredSpec(spec);
  if (checkName(check) !== normalized.context) return false;
  if (normalized.appId !== null) return checkAppId(check) === normalized.appId;
  if (normalized.appSlug !== null) return checkAppSlug(check) === normalized.appSlug;
  return true;
}

// Resolve required status checks (preserving app identity) from branch protection and active rulesets
// while dropping checks from inactive rulesets (evaluate/disabled).
export function filterEnforcedRulesetChecks({ rules = [], rulesetEnforcement = () => null, branchProtectionChecks = [], branchProtectionSpecs = [] }) {
  requireThat(branchProtectionChecks.every(name => typeof name === "string" && name.trim()), "invalid required checks");
  const activeSpecs = [], inactiveIgnored = [];
  const bpSpecs = branchProtectionSpecs.length
    ? branchProtectionSpecs.map(item => {
        requireThat(typeof item?.context === "string" && item.context.trim(), "invalid required checks");
        const appId = Number.isSafeInteger(item.app?.databaseId) ? item.app.databaseId : (Number.isSafeInteger(item.appId) ? item.appId : null);
        const appSlug = typeof item.app?.slug === "string" && item.app.slug.trim() ? item.app.slug.trim() : (typeof item.appSlug === "string" && item.appSlug.trim() ? item.appSlug.trim() : null);
        return { context: item.context, appId, appSlug };
      })
    : branchProtectionChecks.map(context => ({ context, appId: null, appSlug: null }));
  for (const rule of rules.filter(item => item?.type === "required_status_checks")) {
    requireThat(Array.isArray(rule.parameters?.required_status_checks), "required status rule incomplete");
    const entries = rule.parameters.required_status_checks;
    requireThat(entries.every(check => typeof check?.context === "string" && check.context.trim()), "invalid required checks");
    const enforcement = typeof rule.enforcement === "string"
      ? rule.enforcement
      : Number.isInteger(rule.ruleset_id) && rule.ruleset_id > 0 ? rulesetEnforcement(rule.ruleset_id) : null;
    if (["evaluate", "disabled"].includes(enforcement)) {
      for (const check of entries)
        inactiveIgnored.push({ name: check.context, kind: "inactive-ruleset", reason: `ruleset enforcement is ${enforcement}`, ...(Number.isInteger(rule.ruleset_id) ? { rulesetId: rule.ruleset_id } : {}) });
      continue;
    }
    for (const check of entries) {
      activeSpecs.push({
        context: check.context,
        appId: Number.isSafeInteger(check.integration_id) ? check.integration_id : null,
        appSlug: null,
      });
    }
  }
  const seenSpecs = new Map();
  for (const spec of [...bpSpecs, ...activeSpecs]) {
    const key = requiredSpecKey(spec);
    if (!seenSpecs.has(key)) seenSpecs.set(key, spec);
  }
  const requiredCheckSpecs = [...seenSpecs.values()];
  const requiredChecks = [...new Set(requiredCheckSpecs.map(spec => spec.context))];
  const requiredSet = new Set(requiredChecks);
  const seenIgnored = new Set();
  const effectiveIgnored = inactiveIgnored.filter(item => {
    if (requiredSet.has(item.name) || seenIgnored.has(item.name)) return false;
    seenIgnored.add(item.name);
    return true;
  });
  return { requiredChecks, requiredCheckSpecs, ignored: effectiveIgnored };
}

export function readShipSnapshot(repo, number, deadline = Infinity, botSince = null, { greptileCalls = false, managed = false, accepted = [], botChecks = [] } = {}) {
  const gh = (...args) => {
    const remaining = deadline - Date.now();
    if (!(remaining > 0)) throw new ShipPending("GitHub evidence read timed out; repeat the PR check");
    try {
      return JSON.parse(execFileSync("gh", args, { encoding: "utf8", env: withWorkingGitPath(process.env), maxBuffer: 64 * 1024 * 1024, timeout: Math.max(1, Math.min(60_000, remaining)) }));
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
  const pr = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts requiredStatusChecks{context app{slug databaseId}}}}}}}', variables).repository.pullRequest;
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
  const branchProtectionSpecs = pr.baseRef?.branchProtectionRule?.requiredStatusChecks ?? [];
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
    const checks = pages('query($owner:String!,$name:String!,$head:GitObjectID!,$after:String){repository(owner:$owner,name:$name){object(oid:$head){... on Commit{committedDate statusCheckRollup{contexts(first:100,after:$after){nodes{__typename ... on CheckRun{name status conclusion startedAt completedAt databaseId checkSuite{commit{oid} app{slug databaseId}}} ... on StatusContext{context state createdAt targetUrl creator{__typename login}}} pageInfo{hasNextPage endCursor}}}}}}}',
      { owner, name, head: commitHead }, d => {
        const obj = d?.repository?.object;
        if (!obj || typeof obj !== "object") {
          throw new ShipPending(`GitHub check response incomplete: commit object ${commitHead} unavailable`);
        }
        headStartedAt = obj.committedDate;
        if (obj.statusCheckRollup === null) {
          return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
        }
        if (!obj.statusCheckRollup || typeof obj.statusCheckRollup !== "object" || !obj.statusCheckRollup.contexts) {
          throw new ShipPending(`GitHub check response incomplete: statusCheckRollup.contexts missing for ${commitHead}`);
        }
        return obj.statusCheckRollup.contexts;
      })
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
  const final = graphql('query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid headRefName title createdAt updatedAt state isDraft author{login} mergeStateStatus mergeable baseRefName baseRefOid baseRef{branchProtectionRule{requiredStatusCheckContexts requiredStatusChecks{context app{slug databaseId}}}}}}}', variables).repository.pullRequest;
  requireThat(final.headRefOid === head && final.updatedAt === pr.updatedAt && final.baseRefName === pr.baseRefName && final.baseRefOid === pr.baseRefOid && canonical(final.baseRef) === canonical(pr.baseRef), "head/base policy changed during GitHub read");
  const { requiredChecks, requiredCheckSpecs, ignored } = filterEnforcedRulesetChecks({
    rules,
    rulesetEnforcement: id => rulesetEnforcementMap.get(id) ?? null,
    branchProtectionChecks,
    branchProtectionSpecs,
  });
  if (rulesEvidence.available && ignored.length) rulesEvidence = { ...rulesEvidence, unenforcedChecks: ignored };
  const updated = [final.updatedAt, ...comments.map(row => row.updated_at ?? row.created_at),
    ...reviews.map(row => row.updated_at ?? row.submitted_at),
    ...threads.flatMap(thread => thread.comments.map(row => row.lastEditedAt ?? row.publishedAt)),
    ...checks.map(row => row.completedAt ?? row.createdAt ?? row.startedAt)].map(Date.parse);
  const githubEventAt = updated.every(Number.isFinite) ? Math.max(...updated) : null;
  return { ...final, githubEventAt, head, headStartedAt, ciHistory, botSince, rules: rulesEvidence, requiredChecks, requiredCheckSpecs, checks, threads, viewer, reviews, botComments, greptile,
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

export function requiredShipCheckSpecs(snapshot, policy = {}) {
  const fromSnap = Array.isArray(snapshot.requiredCheckSpecs) && snapshot.requiredCheckSpecs.length
    ? snapshot.requiredCheckSpecs.map(normalizeRequiredSpec)
    : (snapshot.requiredChecks ?? []).map(normalizeRequiredSpec);
  const fromPolicy = (policy.requiredChecks ?? []).map(normalizeRequiredSpec);
  const byKey = new Map();
  for (const spec of [...fromSnap, ...fromPolicy]) {
    const key = requiredSpecKey(spec);
    if (!byKey.has(key)) byKey.set(key, spec);
  }
  return [...byKey.values()];
}

export function requiredShipChecks(snapshot, policy = {}) {
  return [...new Set(requiredShipCheckSpecs(snapshot, policy).map(spec => spec.context))];
}

export function isBotCheck(checkOrName, snapshot, policy = {}) {
  const specs = requiredShipCheckSpecs(snapshot, policy);
  const required = specs.map(spec => spec.context);
  if (checkOrName && typeof checkOrName === "object") {
    const name = checkName(checkOrName);
    const matchedRequired = specs.some(spec => checkMatchesRequired(checkOrName, spec));
    if (greptileAppCheck(checkOrName)) {
      if (!matchedRequired) return true;
      const appBound = specs.some(spec => checkMatchesRequired(checkOrName, spec) && (spec.appId !== null || spec.appSlug !== null));
      return !appBound && hasNonGreptileCheckOnHead(name, snapshot);
    }
    if (matchedRequired) return false;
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

const checkPassing = check => check.__typename === "StatusContext"
  ? check.state === "SUCCESS"
  : check.status === "COMPLETED" && ["SUCCESS", "SKIPPED", "NEUTRAL"].includes(check.conclusion);
const checkPending = check => check.__typename === "StatusContext"
  ? !["SUCCESS", "FAILURE", "ERROR"].includes(check.state)
  : check.status !== "COMPLETED";

function formatGitHubMergeState(snapshot, prMergeableState = null) {
  const status = typeof snapshot?.mergeStateStatus === "string" && snapshot.mergeStateStatus.trim()
    ? snapshot.mergeStateStatus.trim().toUpperCase()
    : null;
  const restState = typeof prMergeableState === "string" && prMergeableState.trim()
    ? prMergeableState.trim().toUpperCase()
    : null;
  const mergeable = typeof snapshot?.mergeable === "string" && snapshot.mergeable.trim()
    ? snapshot.mergeable.trim().toUpperCase()
    : null;
  const primary = (status && status !== "CLEAN")
    ? status
    : (restState && restState !== "CLEAN")
      ? restState
      : (mergeable && mergeable !== "MERGEABLE")
        ? mergeable
        : (status ?? restState ?? mergeable ?? "UNKNOWN");
  const parts = [primary];
  if (restState && restState !== "CLEAN" && restState !== primary) parts.push(restState);
  if (mergeable && mergeable !== "MERGEABLE" && !parts.includes(mergeable)) parts.push(mergeable);
  return parts.length === 1 ? parts[0] : `${parts[0]} (${parts.slice(1).join(", ")})`;
}

export function mergeStateNotCleanReason(snapshot, policy = {}, { head = snapshot?.head, prMergeableState = null } = {}) {
  const onHead = latestChecksForHead(snapshot?.checks ?? [], head);
  const requiredSpecs = requiredShipCheckSpecs(snapshot ?? {}, policy);
  const isExcluded = check => {
    const name = checkName(check);
    if (isBotCheck(check, snapshot, policy)) return true;
    if (requiredSpecs.length > 0) return !requiredSpecs.some(spec => checkMatchesRequired(check, spec));
    if (ignoresGreptileCheck(name, snapshot, policy)) return true;
    if (policy.nonBlockingChecks?.some(item => item?.name === name && item?.reason?.trim())) return true;
    return false;
  };
  const issues = [];
  const seen = new Set();
  const addIssue = (name, state) => {
    const key = `${name}\0${state}`;
    if (!seen.has(key)) { seen.add(key); issues.push(`${name} — ${state}`); }
  };
  if (requiredSpecs.length > 0) {
    for (const spec of requiredSpecs) {
      const name = spec.context;
      const matching = onHead.filter(c => checkMatchesRequired(c, spec) && !isExcluded(c));
      if (!matching.length) {
        addIssue(name, "не запускалась");
      } else if (matching.some(c => !checkPending(c) && !checkPassing(c))) {
        addIssue(name, "упала");
      } else if (matching.some(checkPending)) {
        addIssue(name, "ещё идёт");
      }
    }
  } else {
    const blockingOnHead = onHead.filter(c => !isExcluded(c));
    const headBlockingNames = new Set(blockingOnHead.map(checkName));
    for (const check of blockingOnHead) {
      if (checkPassing(check)) continue;
      addIssue(checkName(check), checkPending(check) ? "ещё идёт" : "упала");
    }
    for (const check of snapshot?.checks ?? []) {
      if (check.head === head || isExcluded(check)) continue;
      const name = checkName(check);
      if (!headBlockingNames.has(name)) addIssue(name, "не запускалась");
    }
  }
  const ghState = formatGitHubMergeState(snapshot, prMergeableState);
  const structural = snapshot?.mergeable === "CONFLICTING" ||
    ["DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"].includes(snapshot?.mergeStateStatus) ||
    ["dirty", "behind", "draft", "has_hooks"].includes(String(prMergeableState ?? "").toLowerCase());
  if (issues.length) {
    return structural && ghState
      ? `merge state is not clean: ${issues.join(", ")}; состояние GitHub: ${ghState}`
      : `merge state is not clean: ${issues.join(", ")}`;
  }
  return `merge state is not clean: состояние GitHub ${ghState}`;
}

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
  const requiredSpecs = requiredShipCheckSpecs(s, policy);
  const isExcludedBot = (check, name) =>
    isBotCheck(check, s, policy) || (!requiredSpecs.some(spec => checkMatchesRequired(check, spec)) && ignoresGreptileCheck(name, s, policy));
  const blockingOnHead = onHead.filter(check => !isExcludedBot(check, checkName(check)));
  if (s.rules?.available === false && blockingOnHead.length === 0) {
    requireThat(false, RULES_UNAVAILABLE_NO_CHECKS_REASON);
  }
  const readableEmptyRepo = s.rules?.available === true && requiredSpecs.length === 0 && s.checks.length === 0;
  let pendingReason = readableEmptyRepo ? null : (onHead.length || !requiredSpecs.length ? null : "checks not created on head");
  if (!readableEmptyRepo && !s.checks.length) pendingReason = "checks not created on head";
  const pending = reason => { pendingReason ??= reason; };
  const pendingChecks = new Set();
  const passingOnHead = [];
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
    const matchesAnyRequired = requiredSpecs.some(spec => checkMatchesRequired(check, spec));
    const nonBlocking = policy.nonBlockingChecks?.find(item => item.name === name && item.reason?.trim())
      || (requiredSpecs.length > 0 && !matchesAnyRequired);
    const terminal = check.__typename === "CheckRun" ? check.status === "COMPLETED" : ["SUCCESS", "FAILURE", "ERROR"].includes(check.state);
    const awaiting = check.__typename === "CheckRun"
      ? ["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED"].includes(check.status)
      : check.__typename === "StatusContext" && ["PENDING", "EXPECTED"].includes(check.state);
    requireThat(pass || (nonBlocking && terminal) || awaiting, `check ${name} not green or accepted non-blocking`);
    if (awaiting) { pendingChecks.add(name); pending(`check ${name} pending on head`); }
    if (!pass && nonBlocking && terminal) acceptedFailure = true;
    if (pass) passingOnHead.push(check);
  }
  for (const spec of requiredSpecs) {
    const name = spec.context;
    const matching = onHead.filter(c => checkMatchesRequired(c, spec) && !isExcludedBot(c, name));
    const anyPending = matching.some(c => !checkTerminal(c));
    if (!matching.length || anyPending) {
      const ciPending = [...pendingChecks].some(check => !isBotCheck(check, s, policy));
      pending(!matching.length && onHead.length > 0 && !ciPending
        ? `required check ${name} absent or pending (not among current CI checks on head)`
        : `required check ${name} absent or pending`);
    } else {
      requireThat(matching.some(c => passingOnHead.includes(c)), `required check ${name} not successful`);
    }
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
  if (!(s.mergeable !== "CONFLICTING" && !["DIRTY", "BEHIND", "DRAFT", "HAS_HOOKS"].includes(s.mergeStateStatus))) {
    requireThat(false, mergeStateNotCleanReason(s, policy));
  }
  if (pendingReason && ["CLEAN", "UNSTABLE", "BLOCKED", "UNKNOWN"].includes(s.mergeStateStatus) &&
    ["MERGEABLE", "UNKNOWN"].includes(s.mergeable)) throw new ShipPending(pendingReason);
  if (s.mergeable === "UNKNOWN" || s.mergeStateStatus === "UNKNOWN") throw new ShipPending("mergeability pending (UNKNOWN)");
  if (!(s.mergeable === "MERGEABLE" && (s.mergeStateStatus === "CLEAN" ||
    (s.mergeStateStatus === "UNSTABLE" && (acceptedFailure || excludedBotFailure))))) {
    requireThat(false, mergeStateNotCleanReason(s, policy));
  }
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

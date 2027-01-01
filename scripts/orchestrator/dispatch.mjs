#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { atomicJson, canonical, createGrantIndex, readJson, digest, isMain, deliveryConfig, shipBotChecks, shipBotMode, RISK_KEYS, withLock, baseModelConfig, validateLanding, attemptModelConfig, ownFragment, packLayout, resolveWorkerRole, runtimePackRoot } from "../runtime.mjs";
import { commentsPath, decisionRoots, evidenceStorage, localGrantStamp, outsideUserTemp, protectedInput, protectedLocation, workerGrants } from "../decision-storage.mjs";
import { commandFlags, allowedFlags, sha256File, dispatchIdea, ideaBinding, verifyIssueOnlyOwner } from "./command-state.mjs";
import { extractSnapshot, section, extractSizeForecast, countOpenPrdQuestions } from "./snapshot.mjs";
import { TSHIRT_SIZES } from "../change-size.mjs";
import { copyDesignSnapshot } from "./design-snapshot.mjs";
import { copyChainSnapshot, formatChainContext, verifyExternalChainPredecessors } from './chain-snapshot.mjs';
import { preapplyManifest, preapplyMandate, applyPreapply, validatePreapplyDelivery } from "./preapply.mjs";
import { githubRepo } from '../pr-publications.mjs';
import { fetchMain, fetchTaskBranch, requireAuthor, prepareWorktree, mergeBaseOnLaunch, rollbackLaunchMerge, launchTreeChanges, removeCreatedWorktree, onBranch } from "./launch-merge.mjs";
import { deliveryCapability, selectWorkerAttempt } from "../worker-transport.mjs";
import { spawnWorker, finishSpawn, approachChange, attemptLockFile, checkWorkerVolumes, guard, isLiveRegisteredWorker, assertNoLivePendingSpawn, readRegistrySafe, recordLaunchRefusal, resolveWorkerPins, unresolvedStartup, hasActivePreapplyLedger, appendLedgerLine, preapplyRollbackBody } from "./launch.mjs";
import { spawnWorktreeCleanup } from "../cleanup.mjs";
import { settleRetiredHostRunsSync } from "../review-rounds.mjs";
import { IDEA_GATE_DEFAULT_SINCE, checkResearchSnapshot, isDirectIdeaApproval, parsePackageStart } from '../idea-gate.mjs';
import { SCREEN_HOST_CONFLICT, screenHostConflict } from '../qa-recipe.mjs';
import { qaRecipeSource } from '../qa-gate.mjs';
import { allExhausted, attemptPersonalRoles, exhaustedEngines, spareRoles, withProfile } from '../model-profiles.mjs';
import { knownResets, workerDeaths, workerInstance } from './worker-deaths.mjs';
import { configName, orchestrationTools, pinToolAddress, productId, readBaseConfig, roleRoute, settingsFile, withQaChoices, CHOICES_FILE, TRANSPORT_ENGINES } from '../settings.mjs';
import { home, hostKind, processBudget, beforeStateChange, workbenchClient } from '../workbench-host.mjs';
import { sessionDirectory } from '../workbench-profiles.mjs';
import { monoHome, productFolder } from "../mono-home.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const q = value => `'${String(value).replaceAll("'", "'\\''")}'`;
const git = (cwd, ...args) => execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" }).trim();
const run = (script, args, options = {}) => {
  try { return execFileSync(process.execPath, [path.join(directory, script), ...args], { encoding: "utf8", ...options }); }
  catch (error) { throw new Error([error.stdout, error.stderr, error.message].filter(Boolean).join("\n")); }
};
const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");

function isValidVerification(verification) {
  return typeof verification?.command === "string" && verification.command.trim().length > 0 &&
    Array.isArray(verification.args) && verification.args.every(arg => typeof arg === "string");
}

function hasGitFile(repo, base, file) {
  try {
    execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "cat-file", "-e", `${base}:${file}`], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function defaultVerificationAtBase(repo, base, baseConfig) {
  const configured = baseConfig?.orchestration?.dispatch?.verification;
  if (configured !== undefined) return configured;
  if (hasGitFile(repo, base, "scripts/verify.mjs")) return { command: "node", args: ["scripts/verify.mjs"] };
  if (hasGitFile(repo, base, "package.json")) {
    try {
      const pkg = JSON.parse(git(repo, "show", `${base}:package.json`));
      if (typeof pkg?.scripts?.test === "string" && pkg.scripts.test.trim()) return { command: "npm", args: ["test"] };
    } catch {}
  }
  return null;
}

export function renderDispatch(template, values) {
  let source = template.replace(/<!-- generator:start -->[\s\S]*?<!-- generator:end -->\s*/u, "");
  if (values.landing_paths === undefined) source = source.replace(/<!-- landing:start -->[\s\S]*?<!-- landing:end -->\s*/u, "");
  if (values.transport !== "claude-cli" || values.visible_session === true) source = source.replace(/<!-- claude-delivery:start -->[\s\S]*?<!-- claude-delivery:end -->\s*/u, "");
  if (values.visible_session !== true) source = source.replace(/<!-- visible-session:start -->[\s\S]*?<!-- visible-session:end -->\s*/u, "");
  if (values.host_verification !== true) source = source.replace(/<!-- host-verification:start -->[\s\S]*?<!-- host-verification:end -->\s*/u, "");
  if (values.ci_verification !== true) source = source.replace(/<!-- ci-verification:start -->[\s\S]*?<!-- ci-verification:end -->\s*/u, "");
  if (values.live_run !== true) source = source.replace(/<!-- live-run:start -->[\s\S]*?<!-- live-run:end -->\s*/u, "");
  if (values.screen_check !== true) source = source.replace(/<!-- screen-check:start -->[\s\S]*?<!-- screen-check:end -->\s*/u, "");
  if (values.issue_only !== true) source = source.replace(/<!-- issue-only:start -->[\s\S]*?<!-- issue-only:end -->\s*/u, "");
  if (values.include_brief !== true) source = source.replace(/<!-- project-brief:start -->[\s\S]*?<!-- project-brief:end -->\s*/u, "");
  if (values.previous_attempt === undefined) source = source.replace(/<!-- continuation:start -->[\s\S]*?<!-- continuation:end -->\s*/u, "");
  if (values.model_line === undefined) source = source.replace(/<!-- model-line:start -->[\s\S]*?<!-- model-line:end -->\s*/u, "");
  const rendered = source.replace(/\{\{([^{}]*)\}\}/gu, (_, key) => {
    if (!Object.hasOwn(values, key) || values[key] === undefined || values[key] === null || String(values[key]).trim() === "")
      throw new Error(`unfilled dispatch placeholder: ${key}`);
    return String(values[key]);
  });
  return rendered;
}

const LATEST_MODEL_NAMES = { "gpt-latest": "GPT", "claude-latest": "Claude", "gemini-latest": "Gemini" };
// MONO-1247: a model the way the owner calls it, by its own word: Opus, Astra, Neon; without the family, version and effort.
export function modelName(model) {
  const text = String(model);
  if (Object.hasOwn(LATEST_MODEL_NAMES, text)) return LATEST_MODEL_NAMES[text];
  const word = text.split(/[^a-z]+/iu).find(part => part && !/^(claude|gpt|gemini|latest|low|medium|high|xhigh|max)$/iu.test(part));
  return word ? word[0].toUpperCase() + word.slice(1) : text;
}
const REASONS = { "usage-limit": name => `у ${name} кончился лимит`, capacity: name => `перегрузка у ${name}`,
  "rate-limit": name => `у ${name} временное ограничение запросов`, network: () => "сбой сети", model: name => `модель ${name} недоступна` };
const reasonText = (cause, name) => cause ? REASONS[cause]?.(name) ?? cause : "причина не записана";
const attemptModels = (worker, review) => ({ worker: modelName(worker ?? "не записана"), review: modelName(review ?? "не записана") });

// What an attempt launched with --exhausted is told about the earlier ones, only from their records: the registry entry
// retire.mjs kept, the death journal, the stop reason and `own`, saved by its dispatch: the models without the flag and
// the engines the flag named. `now` names the models of this attempt. An unreadable record never stops the launch.
export function continuation({ root, issue, attempt, existing, now, own }) {
  const read = file => { try { return readJson(file); } catch { return null; } };
  const earlier = [];
  for (let number = 1; number < attempt; number++) {
    const entry = existing?.attempt === number ? existing : read(path.join(root, "consumed", `${issue}-a${number}`, "retired/entry.json"));
    if (!entry) continue;
    let death = null;
    try { death = workerDeaths(root, issue, number).findLast(row => row.instance === workerInstance(entry) && row.cause !== "other")?.cause ?? null; } catch {}
    const stop = entry.stopRequested?.by === "retire" ? null : entry.stopRequested?.reason?.replace(/\s+/gu, " ").trim().replace(/\.$/u, "") || null;
    earlier.push({ number, entry, death, cause: death ?? stop, models: attemptModels(entry.model, entry.modelRoutes?.roles?.["code-review"]?.model), own: read(path.join(root, "dispatch", `${issue}-a${number}`, "spawn.json"))?.ownModels });
  }
  const attempts = [...earlier, { models: now, own }], first = attempts[0];
  const limit = name => reasonText("usage-limit", name);
  const story = []; // One sentence per change in the order it happened; worker changes in a row share one.
  let replaced = "", chained = false, reason = null;
  if (first.own && first.own.worker !== first.models.worker) replaced = limit(first.own.worker);
  else if (first.own && first.own.review !== first.models.review)
    story.push(`Проверка шла на ${first.models.review}: ${limit(first.own.review)}; исполнитель ${first.models.worker}`);
  if (replaced) story.push(`Шла на ${first.models.worker}: ${replaced}`);
  for (let index = 1; index < attempts.length; index++) {
    const from = attempts[index - 1], to = attempts[index], next = to.models;
    const workerMoved = from.models.worker !== next.worker, reviewMoved = from.models.review !== next.review;
    // A worker stopped only to move the review did not hit the limit itself, even when it changes too.
    const spent = to.own?.exhausted?.includes(TRANSPORT_ENGINES[from.entry.transport]) ?? true;
    reason = reasonText(from.cause, from.death || !reviewMoved || (workerMoved && spent) ? from.models.worker : from.models.review);
    if (workerMoved) {
      if (chained) story[story.length - 1] += `, затем на ${next.worker}: ${reason}`;
      else if (story.length === (replaced ? 1 : 0)) story[0] = `Начал на ${from.models.worker}${replaced ? ` (${replaced})` : ""}, продолжил на ${next.worker}: ${reason}`;
      else story.push(`Затем исполнитель перешёл с ${from.models.worker} на ${next.worker}: ${reason}`);
      chained = true;
    } else if (reviewMoved) {
      story.push(`Проверку перевели с ${from.models.review} на ${next.review}: ${reason}; исполнитель прежний, ${next.worker}`);
      chained = false;
    }
  }
  const line = story.join(". "), last = earlier.at(-1);
  return { ...(line ? { model_line: line } : {}),
    ...(last ? { previous_attempt: last.number, previous_model: last.models.worker, previous_reason: reason,
      previous_log: `${last.entry.log ?? "не записан"}${last.entry.visible ? " (попытка шла в видимой сессии: в журнале только запуск, переписки нет)" : ""}` } : {}) };
}

const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
// MONO-481/506: the screen check before review is on by default for a task with a mockup in its snapshot when the
// product has a QA recipe (config or registry: someone must be able to run it); `qa.screenCheck: false` or the owner's
// `qa.enabled: false` turns it off.
// It steps aside under host verification (worker code with host rights could forge it); only an explicit
// `screenCheck: true` together with hostVerification refuses.
export function screenCheckPinned(baseConfig, designSnapshot) {
  if (screenHostConflict(baseConfig)) throw new Error(SCREEN_HOST_CONFLICT);
  if (!designSnapshot || baseConfig?.qa?.screenCheck === false || baseConfig?.qa?.enabled === false || baseConfig?.orchestration?.delivery?.hostVerification === true) return false;
  return qaRecipeSource(baseConfig ?? {}) !== null;
}
export function dispatchDeliveryPins(baseConfig, packRoot) {
  const delivery = deliveryConfig(baseConfig, packRoot);
  return {
    ...(delivery.hostVerification ? { hostVerification: true } : {}),
    ...(delivery.hostVerificationDarwinUserTemp ? { hostVerificationDarwinUserTemp: true } : {}),
    ...(delivery.ciVerification ? { ciVerification: { ...delivery.ciVerification } } : {}),
  };
}
export async function dispatch(args) {
  if (!path.isAbsolute(args.root ?? "")) throw new Error("absolute --root required");
  let checkSnapshot;
  const budget = processBudget();
  if (hostKind('dispatch', budget) === 'workbench') {
    const { checkWorkbenchState } = await import('../workbench.mjs');
    checkSnapshot = checkWorkbenchState(args, 'dispatch', undefined, budget);
  }
  allowedFlags(args, [...(checkSnapshot ? ["session", "target", "read"] : []), "issue", "root", "config", "snapshot", "risk", "critical", "profile", "role", "reason", "full-snapshot", "preapply",
    "skills-root", "moves", "open-decisions", "verification", "worker-writable-roots", "release", "approach-changed", "owner-comments", "source-comments", "live-run", "size-forecast", "visible-session", "exhausted", "branch"]);
  if (args["visible-session"] !== undefined && !String(args["visible-session"]).trim()) throw new Error("--visible-session requires the Issue title");
  // MONO-505: a new attempt after a stalled pass names what changes in the approach.
  const approach = args["approach-changed"] === undefined ? undefined : { changed: true, reason: String(args["approach-changed"]) };
  approachChange(approach);
  if (args.release !== undefined && !["true", "false"].includes(args.release)) throw new Error("--release must be true or false");
  const release = args.release === "true";
  let explicitForecast = null;
  if (args["size-forecast"] !== undefined) {
    const candidate = String(args["size-forecast"]).trim();
    if (!TSHIRT_SIZES.includes(candidate)) throw new Error(`--size-forecast must be one of: ${TSHIRT_SIZES.join(", ")}`);
    explicitForecast = candidate;
  }
  const issue = args.issue;
  if (!/^[A-Z][A-Z0-9]*-\d+$/.test(issue)) throw new Error("valid --issue required");
  for (const key of ["root", "config", "snapshot"]) if (!path.isAbsolute(args[key] ?? "")) throw new Error(`absolute --${key} required`);
  args.config = settingsFile(args.config);
  // MONO-1246: engines with a spent subscription limit; this attempt's roles leave them.
  // An empty list still marks a continuation: every named limit was reset, the uncommitted work stays.
  const exhausted = args.exhausted === undefined ? null : exhaustedEngines(args.exhausted);
  if (exhausted && allExhausted(exhausted)) {
    const resets = knownResets(args.root);
    throw new Error(`no engine is free: ${exhausted.map(name => `${name} ${resets[name] ? `resets ${new Date(resets[name]).toISOString()}` : "reset time unknown"}`).join(", ")}; nothing changed, attempt not spent`);
  }
  // Validate grants and explicit owner halt before touching the network or acquiring any lock.
  const preGrants = dispatchGrants(args);
  guard(args.root);
  return prepareDispatch(args, checkSnapshot, budget, { approach, release, explicitForecast, preGrants, exhausted });
}

// The attempt's own record of the replaced roles; the product settings and the owner's profile stay as they are.
function withoutExhausted(repo, base, personalRoles, { exhausted, requestedRole, packRoot }) {
  const { config, transport: pinned, personalWorker } = attemptModelConfig(repo, base, { personalRoles, packRoot });
  const { transport, role: ownRole } = selectWorkerAttempt(config, requestedRole, { transport: pinned, personalWorker, packRoot });
  const workerRole = requestedRole === "worker-complex" ? requestedRole : "worker-default";
  const engine = (role, settings = config) => roleRoute(role, settings, { packRoot }).engine;
  const spare = spareRoles(personalRoles, { exhausted, workerRole, engines: { [workerRole]: TRANSPORT_ENGINES[transport.transport],
    "code-review": engine("code-review"), "code-review-checker": engine("code-review-checker"),
    qa: engine("qa", withProfile(config, "qa", { packRoot, active: { roles: personalRoles ?? {} } }).config) } });
  if (spare.qaWaits) console.error("warning: QA has no free engine and stays on its own until the limit resets");
  const own = attemptModels(resolveWorkerRole(ownRole, config, transport.transport, { packRoot }).model, roleRoute("code-review", config, { packRoot }).model);
  return { personalRoles: spare.personalRoles, ownModels: { ...own, exhausted } };
}

function dispatchGrants(args, prior = null) {
  const repo = path.dirname(path.dirname(args.config));
  outsideUserTemp(args.root, "orchestrator root");
  const worktree = path.join(repo, ".worktrees", args.issue);
  const common = git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
  let stamp = prior?.stamp ?? null;
  let hostGrants = prior?.hostGrants ?? null;
  if (!hostGrants || localGrantStamp(args.root) !== stamp) {
    stamp = localGrantStamp(args.root);
    hostGrants = workerGrants(args.root);
  }
  const inputGrants = [...hostGrants, path.join(args.root, "reports"), worktree, common];
  const extras = args["worker-writable-roots"]
    ? readJson(protectedInput(args["worker-writable-roots"], "--worker-writable-roots", inputGrants))
    : [fs.realpathSync(os.tmpdir())];
  if (!Array.isArray(extras) || extras.some(root => !path.isAbsolute(root))) throw new Error("absolute worker writable roots required");
  checkWorkerVolumes({ worktree, writable_roots: [common, ...extras] }, args.root);
  inputGrants.push(...extras);
  const grantIndex = createGrantIndex(inputGrants);
  const control = key => readJson(protectedInput(args[key], "--" + key, inputGrants, false, { grantIndex }));
  return { repo, worktree, inputGrants, grantIndex, control, extras, stamp, hostGrants };
}

async function prepareDispatch(args, checkSnapshot, budget, { approach, release, explicitForecast, preGrants, exhausted }) {
  const issue = args.issue;
  const layout = packLayout(runtimePackRoot()), packRoot = layout.root;
  const skillsRoot = args["skills-root"] ?? path.join(os.homedir(), '.codex/skills');
  const installed = layout.identity();
  const { repo, worktree, inputGrants, grantIndex, control, extras } = preGrants;
  const controls = ["config", "worker-writable-roots", "moves", "verification"].filter(key => args[key]);
  for (const key of controls) protectedInput(args[key], "--" + key, inputGrants, false, { grantIndex });
  const config = control("config"), settings = config.orchestration?.dispatch ?? {};
  protectedLocation(path.join(args.root, 'dispatch'), 'dispatch', inputGrants, { grantIndex });
  protectedLocation(path.join(args.root, 'consumed'), 'consumed', inputGrants, { grantIndex });
  protectedInput(args.snapshot, "--snapshot", inputGrants, true, { grantIndex });
  let body = read(args.snapshot, `issue-${issue}.md`), approval = read(args.snapshot, "approval.md");
  const issueOnly = fs.existsSync(path.join(args.snapshot, "issue-only.json"));
  const lane = issueOnly ? readJson(path.join(args.snapshot, "issue-only.json")) : null;
  let workbench;
  if (checkSnapshot) {
    if (issueOnly && !path.isAbsolute(args["owner-comments"] ?? ""))
      throw new Error("issue-only start requires --owner-comments: an absolute file with a fresh RetrieveEntities comments read of the Issue");
    const context = readJson(issueOnly ? commentsPath(args["owner-comments"], "--owner-comments", inputGrants) : path.join(args.snapshot, "issue-context.json"));
    workbench = checkSnapshot(body, context?.issueId, issueOnly ? null : context?.projectId, context);
  }
  let shortStart = null;
  try { shortStart = !issueOnly ? parsePackageStart(approval) : null; } catch {}
  const isIdeaConsent = !issueOnly && isDirectIdeaApproval(approval);
  const isShortPackage = shortStart?.mode === "short" || (isIdeaConsent && !fs.existsSync(path.join(args.snapshot, "prd.md")));
  const optionalDoc = name => fs.existsSync(path.join(args.snapshot, name)) ? read(args.snapshot, name) : null;
  const briefFile = issueOnly ? null : optionalDoc("project-brief.md");
  const prdFile = issueOnly ? null : (isShortPackage ? optionalDoc("prd.md") : read(args.snapshot, "prd.md"));
  const specFile = issueOnly ? null : (isShortPackage ? optionalDoc("tech-spec.md") : read(args.snapshot, "tech-spec.md"));
  const prd = issueOnly ? "n/a (issue-only)" : (prdFile ?? "n/a (short package)");
  const spec = issueOnly ? "n/a (issue-only)" : (specFile ?? "n/a (short package)");
  const includeBrief = !issueOnly && prdFile === null && Boolean(briefFile?.trim());
  const manifest = preapplyManifest(body, prd, spec, issueOnly), mandate = preapplyMandate(config);
  if (manifest && !mandate) throw new Error("preapply section requires orchestration.preapply.mandate");
  if (manifest && !args.preapply) throw new Error("preapply section requires --preapply before spawn");
  if (args.preapply && !manifest) throw new Error("--preapply requires a preapply manifest");
  if (manifest && !issueOnly && !manifest.alreadyMaterialized) body = body.replace(/\n*$/u, "\n\n") + manifest.materialized;
  const bodyForecast = issueOnly ? null : extractSizeForecast(body);
  if (explicitForecast && bodyForecast && explicitForecast !== bodyForecast) {
    throw new Error(`--size-forecast (${explicitForecast}) differs from Issue Размер: (${bodyForecast})`);
  }
  const sizeForecast = explicitForecast ?? bodyForecast;
  const risk = args.risk ?? settings.risk ?? lane?.seam?.risk_class ?? /(?:Риск|risk_class)\s*[:=]\s*(tiny|standard|deep|risky)/u.exec(body)?.[1];
  const critical = args.critical ?? settings.critical ?? null;
  if (!RISK_KEYS.slice(0, 4).includes(risk) || (critical !== null && (risk !== "risky" || !critical.trim()))) throw new Error("approved risk/critical required");
  const afk = /^\s*AFK\b/u.test(section(body, "Готовность агента", true).split("\n").slice(1).join("\n"));
  const rawOpenDecisions = args["open-decisions"] ?? settings.openDecisions;
  const openDecisions = rawOpenDecisions !== undefined
    ? Number(rawOpenDecisions)
    : (prdFile !== null ? countOpenPrdQuestions(prdFile) : 0);
  if (!Number.isInteger(openDecisions) || openDecisions < 0) throw new Error("--open-decisions must explicitly count unresolved decisions");
  let profile = args.profile ?? (args["full-snapshot"] || !["tiny", "standard"].includes(risk) || critical || !afk || openDecisions ? "full" : "short");
  if (!["short", "full"].includes(profile)) throw new Error("invalid profile");
  if (profile === "short" && (!["tiny", "standard"].includes(risk) || critical !== null || !afk || openDecisions !== 0)) throw new Error("short requires tiny/standard, critical null, afk true, openDecisions 0");
  const canExtract = !issueOnly && profile === "short" && !args["full-snapshot"] && prdFile !== null && specFile !== null;
  const extracts = canExtract ? extractSnapshot(body, prd, spec) : { full: profile === "full" || (isShortPackage && (prdFile === null || specFile === null)), prd, spec, note: issueOnly ? "Issue-only snapshot: Issue, approval, marker and label." : isShortPackage ? "Short package snapshot: Issue, short decision and approval." : "Full snapshot requested." };
  if (args["full-snapshot"] || extracts.full) profile = "full";
  const moves = args.moves ? control("moves") : (settings.lifecycle_moves ?? []);
  if (!Array.isArray(moves)) throw new Error("--moves or orchestration.dispatch.lifecycle_moves must be an array");
  let verification = args.verification ? control("verification") : settings.verification;
  if (verification !== undefined && !isValidVerification(verification)) throw new Error("explicit verification command/args required");
  if (args.verification && settings.verification && canonical(verification) !== canonical(settings.verification)) {
    console.error(`Warning: --verification (${verification.command} ${verification.args.join(" ")}) differs from orchestration.dispatch.verification (${settings.verification.command} ${settings.verification.args.join(" ")}); release verification uses orchestration.dispatch.verification`);
  }
  if (!approval.trim()) throw new Error("nonempty approval record required");
  const seam = lane?.seam ?? { package_kind: "project-first", lifecycle_state_entity: "project", behavioral_oracle: null, risk_class: null,
    approval_status: 'absent' };
  if (issueOnly && (seam.package_kind !== "issue-only" || seam.approval_status !== "approved-fresh" || !lane.marker || !lane.label || !lane.ownerApproval || !lane.config ||
      typeof lane.fingerprint !== "string" || !lane.fingerprint.trim())) throw new Error("complete issue-only snapshot with nonempty fingerprint required");
  const ideaResult = dispatchIdea(args.snapshot, config, issue, lane);
  const researchResult = checkResearchSnapshot(args.snapshot, config, ideaResult);
  if (!researchResult.ok) throw new Error(`research-gate: fail: ${researchResult.code} project=${researchResult.projectId}`);
  if (issueOnly && run("../resolve-issue-context.mjs", ["--emit-fingerprint", "--issue",
    path.join(args.snapshot, "issue-" + issue + ".md")]).trim() !== lane.fingerprint)
    throw new Error("issue-only snapshot body differs from the approval fingerprint");
  // MONO-548: the owner's approval is verified again on a fresh comment read, not taken from the saved snapshot.
  const ownerCheck = issueOnly
    ? verifyIssueOnlyOwner(lane, args["owner-comments"], args.config, { root: args.root, sourceComments: args["source-comments"], risk, release, ...(release ? { repo } : {}), workerWritableRoots: inputGrants })
    : null;
  if (!issueOnly && (args["owner-comments"] !== undefined || args["source-comments"] !== undefined))
    throw new Error("--owner-comments and --source-comments are for an issue-only start");
  // Network calls (fetchMain) and read-only checks run completely outside any lock.
  const branch = args.branch ?? `mono/${issue.toLowerCase()}`;
  const client = checkSnapshot && (workbench?.client ?? workbenchClient('dispatch', budget));
  const origin = beforeStateChange('dispatch', client === 'codex' || client === 'antigravity' ? client : checkSnapshot && sessionDirectory(home), budget);
  fetchMain(repo);
  if (args.branch !== undefined) fetchTaskBranch(repo, branch);
  const base = git(repo, "rev-parse", "origin/main");
  if (ownerCheck?.standingRelease && ownerCheck.standingRelease.candidate !== base) {
    throw new Error(`owner approval: standing release candidate changed after verification (approved ${ownerCheck.standingRelease.candidate}, current origin/main ${base}); the task does not start`);
  }
  const baseConfig = baseModelConfig(repo, base);
  if (verification === undefined) {
    verification = defaultVerificationAtBase(repo, base, baseConfig);
    if (!isValidVerification(verification)) {
      throw new Error("Не задана команда проверки: укажи --verification, настрой orchestration.dispatch.verification или добавь scripts/verify.mjs либо scripts.test в package.json на origin/main.");
    }
  }
  screenCheckPinned(baseConfig, null); // Refuse both switches on BASE before any worktree or snapshot work.
  const deliveryPins = dispatchDeliveryPins(baseConfig, packRoot);
  if (manifest) validatePreapplyDelivery(manifest, { baseConfig, root: args.root, packRoot });
  const landing = validateLanding(baseConfig);
  const baseChoices = readBaseConfig(repo, base, CHOICES_FILE, null);
  // MONO-822: the only read of the personal profile; the attempt records the entries it uses.
  const ownRoles = attemptPersonalRoles(args.role);
  const { personalRoles, ownModels } = exhausted ? withoutExhausted(repo, base, ownRoles, { exhausted, requestedRole: args.role, packRoot }) : { personalRoles: ownRoles };
  const { config: attemptConfig, transport: pinnedTransport, personalWorker } = attemptModelConfig(repo, base, { personalRoles, packRoot });
  const { transport, role } = selectWorkerAttempt(attemptConfig, args.role, { transport: pinnedTransport, personalWorker, packRoot });
  const reason = args.reason ?? null;
  if (role === transport.complexRole && !reason?.trim()) throw new Error("complex worker requires --reason");
  const capability = deliveryCapability(transport.transport); // MONO-572: the transport's declared delivery capability
  if (!capability.ok) throw new Error(capability.reason + "; set orchestration.transport to codex-cli, claude-cli or agy-cli on BASE");
  const configuredTools = orchestrationTools(attemptConfig, packRoot);
  requireAuthor(fs.existsSync(worktree) ? worktree : repo); // MONO-543: before the first change, even when no commit follows
  const gateBase = { worktree: repo, branch, base, packRoot, skillsRoot, packVersion: installed.packVersion, sourceCommit: installed.sourceCommit, surfaceRevision: installed.surfaceRevision };
  const modelRoutes = resolveWorkerPins({ ...gateBase, role, transport: transport.transport, modelReason: reason, personalRoles });
  const mode = shipBotMode(baseConfig);
  const shipRepo = githubRepo(git(repo, 'remote', 'get-url', 'origin'));
  const product = productId(config); // MONO-528: the same id as `sim-seats.mjs hold --config`
  if (!product) throw new Error("product slug required");
  const evidenceRoot = settings.evidenceRoot ?? productFolder(path.join(monoHome(), "evidence"), product);
  const verifiedChainRepos = verifyExternalChainPredecessors(args.snapshot, issue, approval, repo, { currentRepo: shipRepo });
  // Lock ONLY local state writes for this single issue/attempt; zero network calls inside.
  const prepared = await withLock(attemptLockFile(args.root, issue), async () => {
    const cleanup = {};
    try {
      guard(args.root);
      const lockedGrants = dispatchGrants(args, preGrants);
      const attemptsFile = path.join(args.root, "attempts.json");
      const existing = readRegistrySafe(args.root)[issue];
      assertNoLivePendingSpawn(existing);
      if (isLiveRegisteredWorker(existing)) throw new Error("Issue already registered; live worker is still running");
      const attemptsUsed = fs.existsSync(attemptsFile) ? readJson(attemptsFile)[issue] ?? 0 : 0;
      const attempt = Math.max(attemptsUsed, Number.isInteger(existing?.attempt) ? existing.attempt : 0) + 1;
      const consumed = path.join(args.root, "consumed", `${issue}-a${attempt}`);
      for (const child of ["rounds", "collections"]) protectedLocation(path.join(consumed, child), "consumed/" + child, lockedGrants.inputGrants, { grantIndex: lockedGrants.grantIndex });
      if (unresolvedStartup(args.root, issue, attempt)) throw new Error("a refused Claude startup group is unverified; reconcile its process group and retained log before retry");
      const createdWorktree = prepareWorktree(repo, worktree, branch, base);
      cleanup.run = () => {
        const usedNow = fs.existsSync(attemptsFile) ? readJson(attemptsFile)[issue] ?? 0 : 0;
        if (usedNow < attempt) removeCreatedWorktree(repo, worktree, createdWorktree);
      };
      const actualBranch = git(worktree, "branch", "--show-current");
      if (actualBranch !== branch) throw new Error("existing dispatch worktree has another branch");
      const tools = configuredTools.map(pinToolAddress);
      fs.mkdirSync(path.join(args.root, "reports"), { recursive: true });
      const roots = [...new Set([path.join(args.root, "reports"), worktree, git(worktree, "rev-parse", "--absolute-git-dir"), git(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"), ...lockedGrants.extras].map(value => fs.realpathSync(value)))].sort();
      evidenceStorage(evidenceRoot, [args.root, ...lockedGrants.inputGrants, ...roots], transport.transport);
      for (const key of controls) protectedInput(args[key], "--" + key, roots);
      protectedInput(args.snapshot, "--snapshot", roots, true);
      workerGrants(args.root, { proposed: roots, transport: transport.transport });
      decisionRoots([...lockedGrants.inputGrants, ...roots]);
      fs.mkdirSync(evidenceRoot, { recursive: true });
      const output = path.join(args.root, "dispatch", `${issue}-a${attempt}`);
      protectedLocation(output, "dispatch attempt", [...lockedGrants.inputGrants, ...roots]);
      fs.mkdirSync(output, { recursive: true });
      const gateFile = path.join(output, "start-gate.json"), spawnFile = path.join(output, "spawn.json"), pinsFile = path.join(output, "pins.json"), dispatchFile = path.join(output, "dispatch.md");
      const gate = { worktree, branch, base, packRoot, skillsRoot, packVersion: installed.packVersion, sourceCommit: installed.sourceCommit, surfaceRevision: installed.surfaceRevision };
      const pins = { ...gate, ...(shipRepo ? { shipRepo } : {}), release, modelRoutes, shipBotChecks: shipBotChecks(baseConfig), ...(mode === null ? {} : { shipBotMode: mode }), product, root: args.root, skillsRoot, evidenceRoot, verification, baseRef: "origin/main", profile,
        risk, critical, afk, openDecisions, workerWritableRoots: roots, packageKind: seam.package_kind,
        ...(sizeForecast ? { sizeForecast } : {}),
        tools,
        ...(args["live-run"] === true ? { liveRun: true } : {}),
        ...(exhausted ? { exhausted } : {}),
        // From BASE, immutable for the attempt: hostVerification and ciVerification pins.
        ...deliveryPins };
      atomicJson(gateFile, gate);
      const snapshot = path.join(output, "snapshot"), preparedSnapshot = fs.mkdtempSync(path.join(output, "snapshot-"));
      let designSnapshot, chainSnapshot;
      try {
        designSnapshot = copyDesignSnapshot(args.snapshot, preparedSnapshot, issue, body, args.config, ideaResult.projectId);
        chainSnapshot = copyChainSnapshot(args.snapshot, preparedSnapshot, issue, approval, worktree, base, {
          currentRepo: shipRepo,
          verifiedRemoteCommits: verifiedChainRepos,
          allowNetwork: false,
        });
        for (const name of [`issue-${issue}.md`, "approval.md", ...(issueOnly ? ["issue-only.json"] : ["project-brief.md", ...(profile === "full" ? ["prd.md", "tech-spec.md"] : [])])]) {
          if ((isShortPackage || name === "project-brief.md") && !fs.existsSync(path.join(args.snapshot, name))) continue;
          fs.copyFileSync(path.join(args.snapshot, name), path.join(preparedSnapshot, name));
        }
        if (!issueOnly) {
          fs.cpSync(path.join(args.snapshot, 'idea'), path.join(preparedSnapshot, 'idea'), { recursive: true });
          for (const name of ['approval.json', 'issue-context.json']) fs.copyFileSync(path.join(args.snapshot, name), path.join(preparedSnapshot, name));
        }
        if (fs.existsSync(path.join(args.snapshot, 'research')))
          fs.cpSync(path.join(args.snapshot, 'research'), path.join(preparedSnapshot, 'research'), { recursive: true });
        atomicJson(path.join(preparedSnapshot, 'idea/gate-config.json'), { ideaGate: { since: config.ideaGate?.since ?? IDEA_GATE_DEFAULT_SINCE, ...(config.ideaGate?.headings ? { headings: config.ideaGate.headings } : {}) } });
        const selected = ideaResult.recordId ? readJson(path.join(preparedSnapshot, 'idea/idea-records.json')).comments.find(comment => comment.id === ideaResult.recordId) : null;
        atomicJson(path.join(preparedSnapshot, 'idea/selected-record.json'), selected);
        const savedResult = dispatchIdea(preparedSnapshot, config, issue, lane);
        if (savedResult.digest !== ideaResult.digest) throw new Error('idea snapshot changed during dispatch');
        fs.writeFileSync(path.join(preparedSnapshot, `issue-${issue}.md`), body);
        if (!issueOnly && profile === "short") { fs.writeFileSync(path.join(preparedSnapshot, "prd-extract.md"), extracts.prd); fs.writeFileSync(path.join(preparedSnapshot, "spec-extract.md"), extracts.spec); }
        // A refused attempt reuses its directory. Replace its complete composition
        // only after capturing inputs, which may themselves be the prior snapshot.
        fs.rmSync(snapshot, { recursive: true, force: true }); fs.renameSync(preparedSnapshot, snapshot);
      } finally { fs.rmSync(preparedSnapshot, { recursive: true, force: true }); }
      pins.idea = ideaBinding(snapshot, ideaResult);
      if (workbench) pins.workbench = { ...workbench, body: digest(body) };
      if (!pins.hostVerification && screenCheckPinned(withQaChoices(baseConfig, baseChoices), designSnapshot)) pins.screenCheck = true;
      settleRetiredHostRunsSync(args.root);
      if (manifest) validatePreapplyDelivery(manifest, { baseConfig, root: args.root, packRoot });
      atomicJson(pinsFile, pins);
      const pinsDigest = sha256File(pinsFile);
      Object.assign(gate, { root: args.root, issue, attempt, risk, critical, pins: { file: pinsFile, digest: pinsDigest } });
      atomicJson(gateFile, gate);
      fs.writeFileSync(path.join(output, "pins.sha256"), `${pinsDigest}\n`);
      const request = { ...gate, root: args.root, issue, dispatchArgs: args, ...(ownModels ? { ownModels } : {}), role, modelRoutes, modelReason: reason, transport: transport.transport, dispatchFile, evidenceRoot,
        delivery_skill: layout.skill("delivery"),
        writable_roots: lockedGrants.extras, workerWritableRoots: roots, lifecycle_moves: moves, config: args.config, product_name: product, profile,
        pins: { file: pinsFile, digest: pinsDigest }, risk, critical, afk, openDecisions, ...(approach ? { approach } : {}),
        ...(args["visible-session"] ? { visibleSession: String(args["visible-session"]).trim() } : {}) };
      const identityCommand = `node ${q(path.join(directory, "../verify-pack-state.mjs"))} identity --pack-root ${q(packRoot)} --pack-version ${q(installed.packVersion)}${installed.sourceCommit ? ` --source-commit ${q(installed.sourceCommit)}` : ""} --surface-revision ${q(installed.surfaceRevision)}`;
      const collectionRequest = { product, root: pins.root, worktree, head: "HEAD", collectionId: "preflight-collect:HEAD:1", packRoot, skillsRoot,
        baseRef: pins.baseRef, evidenceRoot, modelRoutes: pins.modelRoutes, verification: pins.verification, risk: pins.risk, critical: pins.critical,
        workerWritableRoots: pins.workerWritableRoots, idea: pins.idea, pins: { file: pinsFile, digest: pinsDigest },
        ...(!pins.hostVerification && !pins.ciVerification ? { workerVerification: { head: "HEAD", exitCode: 0 } } : {}), collect: false };
      section(body, "Что сделать", true);
      section(body, "Как проверить", true);
      if (!section(body, "Ключевые контракты")) section(body, "Что не входит", true);
      const values = { issue, title: body.split("\n")[0].replace(/^#+\s*/u, ""), attempt, profile, pins_file: pinsFile, pins_digest: pinsDigest,
        collection_request: JSON.stringify(collectionRequest, null, 2), host_verification: pins.hostVerification === true,
        ci_verification: Boolean(pins.ciVerification), ...(pins.ciVerification ? { ci_verification_check: pins.ciVerification.check } : {}),
        live_run: pins.liveRun === true, visible_session: Boolean(request.visibleSession), screen_check: pins.screenCheck === true, issue_only: issueOnly, include_brief: includeBrief,
        gate_request: gateFile, runtime_scripts: path.resolve(directory, ".."), product, evidence_root: evidenceRoot,
        writable_roots: JSON.stringify(roots),
        round_request: path.join(args.root, "reports", `${issue}-round-a${attempt}.json`),
        wait_round: `node ${q(path.join(directory, "../delivery-state.mjs"))} wait-round --request ${q(path.join(args.root, "reports", `${issue}-round-a${attempt}.json`))}`,
        worktree, branch, pack_version: installed.packVersion, source_commit: installed.sourceCommit ?? "not provided (plugin)", pack_root: packRoot, surface_revision: installed.surfaceRevision,
        transport: transport.transport, delivery_skill: layout.skill("delivery"), identity_command: identityCommand,
        product_config: configName(name => hasGitFile(repo, base, name)),
        mailbox: path.join(args.root, "reports"), fallback: path.join(worktree, ".orchestrator"),
        ...(includeBrief ? { project_brief: briefFile } : {}), prd: extracts.prd, spec: extracts.spec, issue_body: body, approval,
        ...(issueOnly ? {
          marker: lane.marker,
          label: lane.label,
          fingerprint: lane.fingerprint,
          issue_only_config: lane.config,
          owner_approval: typeof lane.ownerApproval === "string" ? lane.ownerApproval : JSON.stringify(lane.ownerApproval),
        } : {}),
        context_seam: JSON.stringify(seam), moves: JSON.stringify(moves),
        approach_change: approach ? approach.reason : "нет (первый подход или повтор после сбоя среды или критичной причины)",
        snapshot_note: extracts.note === "Issue-only snapshot: Issue, approval, marker and label." ? "Снимок задачи без проекта: задача, утверждение, маркер и метка."
          : extracts.note === "Short package snapshot: Issue, short decision and approval." ? "Снимок короткого пакета: задача, короткое решение и утверждение."
          : extracts.note === "Full snapshot requested." ? "Запрошен полный снимок."
          : (extracts.note ?? "Упомянутые определения с транзитивным покрытием и общие разделы"), spawn_request: spawnFile, base,
        chain_context: chainSnapshot ? JSON.stringify(formatChainContext(chainSnapshot, snapshot), null, 2) : 'В этом пакете нет предшественников из Blocked by.',
        design_context: designSnapshot ? JSON.stringify({ ...designSnapshot, directory: path.join(snapshot, 'design') }) : 'Утверждённого макета для этой задачи нет; опирайся на текстовые правила вкуса из контекста задачи.' };
      if (ownModels) Object.assign(values, continuation({ root: args.root, issue, attempt, existing, own: ownModels,
        now: attemptModels(modelRoutes.roles[role].model, modelRoutes.roles["code-review"].model) }));
      if (landing) Object.assign(values, { landing_paths: landing.serialPaths?.length ? landing.serialPaths.map(p => `\`${p}\``).join(", ") : "не заданы",
        landing_fragments: ownFragment(landing, issue) ? `\`${landing.changelog.fragmentDir}\`; своя запись \`${ownFragment(landing, issue)}\` всегда в границах задачи, чужие записи нет` : "не задан", landing_release: String(release) });
      const dispatchTemplatePath = fs.existsSync(layout.file("skills/orchestrator/templates/orchestrator-dispatch.md"))
        ? layout.file("skills/orchestrator/templates/orchestrator-dispatch.md")
        : layout.file("skills/orchestrate/templates/orchestrator-dispatch.md");
      const template = fs.readFileSync(dispatchTemplatePath, "utf8");
      // Publish the retry request last. A prior spawn.json must never authorize
      // a partially rendered prompt, even when an attempt number is reused.
      let prompt = renderDispatch(template, values);
      fs.writeFileSync(dispatchFile, prompt);
      if (workbench) {
        request.workbenchDispatch = digest(prompt);
        if (manifest) request.workbenchAppliedHead = 'pending';
      }
      atomicJson(spawnFile, request);
      const appendDispatch = suffix => {
        fs.appendFileSync(dispatchFile, suffix);
        prompt += suffix;
      };
      let originalHead, preapplied = null, preapplyLine = null, preapplyLedgerAdded = false, launchMerge = null, rollbackNote = null;
      const ledgerFile = path.join(args.root, "ledger.md");
      const beforeStart = () => {
        // MONO-543: fresh main joins an existing branch as a merge commit before pre-application; a refusal changes nothing.
        // MONO-738: on conflict with main, defer the merge to the worker instead of refusing launch.
        launchMerge = mergeBaseOnLaunch({ worktree, branch, base, issue, attempt, keepChanges: exhausted !== null });
        if (launchMerge.commit) appendDispatch(`\n## Влитый main\n\nЗапуск влил базу ${base} коммитом слияния ${launchMerge.commit}.\n`);
        else if (launchMerge.dirty) appendDispatch(`\n## Слияние main (отложено)\n\nВ рабочей копии остались незакоммиченные правки прошлой попытки, поэтому запуск не вливал базу ${base}. Сначала проверь и закоммить эти правки, затем влей \`git merge ${base}\` сам и продолжай работу.\n`);
        else if (launchMerge.deferred) {
          const detail = launchMerge.conflicts.length ? launchMerge.conflicts.join(", ") : (launchMerge.conflictDetail || "см. git merge");
          appendDispatch(`\n## Слияние main (конфликт)\n\nАвтослияние базы ${base} в ветку ${branch} дало конфликт (${detail}). Ветка оставлена на ${launchMerge.originalHead}: влей \`git merge ${base}\` сам, разреши конфликты (включая файлы в \`.agents/\`, если main их обновил), закоммить слияние и продолжай работу.\n`);
        }
        originalHead = git(worktree, "rev-parse", "HEAD");
        if (manifest) validatePreapplyDelivery(manifest, { baseConfig, root: args.root, packRoot });
        preapplied = manifest ? applyPreapply(worktree, issue, manifest, base, { keepChanges: exhausted !== null }) : null;
        preapplyLine = preapplied ? `PREAPPLY ${issue} ${preapplied.fromBase ? "base " : ""}${preapplied.commit} per mandate ${mandate}` : null;
        if (preapplied && !hasActivePreapplyLedger(ledgerFile, preapplyLine)) {
          appendLedgerLine(ledgerFile, preapplyLine);
          preapplyLedgerAdded = true;
        }
        if (preapplied) appendDispatch(`\n## Предприменённые изменения\n\n${preapplied.fromBase ? "База запуска" : "Коммит"}: ${preapplied.commit}\n\n| path | sha256 |\n| --- | --- |\n${preapplied.files.map(file => `| ${file.path} | ${file.sha256} |`).join("\n")}\n`);
        const gateOutput = run("../gate.mjs", ["start", "--request", gateFile, "--before-spawn", "true"]);
        if (!gateOutput.includes("gate start: pass")) throw new Error(gateOutput.trim());
        if (workbench && (launchMerge.commit || launchMerge.deferred || preapplied)) {
          request.workbenchDispatch = digest(prompt);
          request.workbenchAppliedHead = git(worktree, "rev-parse", "HEAD");
          if (preapplyLine) request.workbenchPreapply = preapplyLine;
          atomicJson(spawnFile, request);
          return request.workbenchDispatch;
        }
      };
      // Reverse order: pre-application first (its saved bytes, already from the merged main), then the launch merge.
      const onRefusal = () => {
        const usedNow = fs.existsSync(attemptsFile) ? readJson(attemptsFile)[issue] ?? 0 : 0;
        if (usedNow >= attempt) return;
        const revertPreapply = preapplied?.created && onBranch(worktree, branch) &&
          git(worktree, "rev-parse", "HEAD") === preapplied.commit && !launchTreeChanges(worktree, launchMerge).length;
        if (revertPreapply) {
          git(worktree, "reset", "--hard", originalHead);
          preapplied.restoreFiles();
        }
        if (preapplyLedgerAdded && (revertPreapply || preapplied.fromBase)) {
          try { appendLedgerLine(ledgerFile, preapplyRollbackBody(preapplyLine)); }
          catch (error) { rollbackNote = `ledger rollback entry for ${preapplyLine} not appended: ${error.message}`; }
        }
        const merge = rollbackLaunchMerge(worktree, launchMerge, branch);
        rollbackNote = [rollbackNote, merge].filter(Boolean).join("; ") || null;
      };
      let started;
      // The fresh owner read goes to the launch, never into spawn.json: a retry of the saved request reads comments again.
      try {
        started = await spawnWorker(
          { ...request, ...(issueOnly ? { ownerComments: args["owner-comments"], sourceComments: args["source-comments"] } : {}) },
          { beforeStart, onRefusal, budget: origin, holdsAttemptLock: true, deferConfirm: true }
        );
      } catch (error) { if (rollbackNote) error.message += `; ${rollbackNote}`; throw error; }
      return { started, request, gateFile, dispatchFile, spawnFile, snapshot, pinsDigest, launchMerge };
    } catch (error) {
      try { if (!error.startupUnstopped) cleanup.run?.(); } catch { /* the refusal stays the reported outcome */ }
      throw error;
    }
  }, { reclaim: true });
  const launched = await finishSpawn(prepared.request, prepared.started.launched, prepared.started.sameFamily);
  spawnWorktreeCleanup({ root: args.root });
  appendLedgerLine(
    path.join(args.root, "ledger.md"),
    `DISPATCHED ${issue} a${launched.attempt}: ${prepared.dispatchFile}; pins ${prepared.pinsDigest}; profile ${profile}${prepared.launchMerge?.commit ? `; merged main ${base} as ${prepared.launchMerge.commit}` : prepared.launchMerge?.deferred ? `; main ${base} merge deferred to worker (${prepared.launchMerge.dirty ? "uncommitted changes kept" : `conflict in ${prepared.launchMerge.conflicts.join(", ") || "git merge"}`})` : ""}${launched.sameFamilyReview ? `; worker and code reviewer of one family (${launched.sameFamilyReview})` : ""}${launched.reviewRounds?.spent > 0 ? `; review rounds spent ${launched.reviewRounds.spent}/${launched.reviewRounds.limit}` : ""}; snapshot ${extracts.note ?? "extracts"}${approach ? `; approach changed: ${approach.reason}` : ""}${exhausted?.length ? `; exhausted ${exhausted.join(",")}: ${prepared.request.transport}, review ${prepared.request.modelRoutes.roles["code-review"].engine}` : ""}`,
  );
  return { ...launched, pins: prepared.request.pins, gateFile: prepared.gateFile, dispatchFile: prepared.dispatchFile, spawnFile: prepared.spawnFile, snapshot: prepared.snapshot };
}

if (isMain(import.meta.url)) {
  try {
    const args = commandFlags(process.argv.slice(2), ["preapply", "full-snapshot", "live-run"]);
    if (args.help) console.log("Usage: dispatch.mjs --issue KEY --root DIR --config FILE --snapshot DIR [--risk tiny|standard|deep|risky] [--critical TEXT] [--profile short|full] [--role worker-default|worker-complex|worker-claude --reason TEXT] [--preapply] [--full-snapshot] [--live-run] [--visible-session TITLE] [--exhausted claude,codex,antigravity] [--release true|false] [--approach-changed REASON] [--size-forecast XS|S|M|L|XL] [--open-decisions N] [--verification JSON] [--moves JSON] [--skills-root DIR] [--worker-writable-roots JSON] [--branch NAME]\nOptional overrides default from orchestration.dispatch (openDecisions defaults to 0 without PRD or counts PRD open questions; verification defaults to config or origin/main scripts/verify.mjs / npm test). Starts directly without watcher pulse or control.state admission; explicit owner control.halt still stops launch. --visible-session registers the attempt without a process and returns spawnAgent, the ready parameters of the Workbench spawn_agent tool. --exhausted names engines with a spent limit: this attempt's worker, review and QA leave them, and uncommitted changes in the worktree stay for the new worker. --branch continues the open PR of another branch (fetched from origin when it is not local) instead of mono/<key>. Only per-attempt local writes are locked (no network calls under lock).");
    else console.log(JSON.stringify(await dispatch(args)));
  } catch (error) { console.error(`dispatch: ${error.message}`); process.exitCode = 1; }
}

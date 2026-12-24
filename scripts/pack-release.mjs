#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { atomicJson, canonical, isMain, readJson, withLock } from "./runtime.mjs";
import { productCatalogsFile, recordProductCatalog } from "./decision-storage.mjs";
import { deliveryConfig, dispatchVerification, readBaseConfig } from "./settings.mjs";
import { MAC_TESTS, missingMacTest, runHostVerification } from "./gate.mjs";
import { directoryEntries, recoverHostRun, settleHostRun } from "./review-rounds.mjs";
import { unfinishedCiPinnedAttempts } from "./orchestrator/command-state.mjs";
import { evaluateNamedCheckRuns, readCommitCheckRuns } from "./orchestrator/landing-guard.mjs";
import { enqueueReleaseUpdate } from "./linear-sync.mjs";
import { extractIssueKey } from "./speed-report.mjs";

export const RELEASE_VERIFICATION_CONTEXT = "mono/release-verification";
export const RELEASE_VERIFICATION_DIR = "landing/release-verification";

const TAG_PATTERN = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const COMMIT_PATTERN = /^[a-f0-9]{40}$/;
const TREE_PATTERN = /^[a-f0-9]{40,64}$/;
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERIFIED_COMMIT_LOG_RE = /Verification passed \(\d+ checks on \d+ machines(, scope docs-only)?, commit ([a-f0-9]{40})\)\./;
const RELEASE_CI_POLL_MS = 15_000;
const DEFAULT_RELEASE_CI_WAIT_SEC = 1800;
const DEFAULT_RELEASE_CI_APPEAR_MS = 0;
const VALIDATE_WORKFLOW_PATH = ".github/workflows/validate.yml";
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

const PUSH_TIMEOUT_MS = 120_000;
const PUSH_SAFE_GIT_ENV_KEEP = new Set([
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_SYSTEM",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_EXEC_PATH",
]);

function cleanGitEnv(env = process.env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_")));
  return { ...clean, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null", GIT_NO_LAZY_FETCH: "1" };
}

export function pushGitEnv(env = process.env) {
  const clean = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("GIT_") || PUSH_SAFE_GIT_ENV_KEEP.has(key))
  );
  return {
    ...clean,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_ASKPASS: "false",
    SSH_ASKPASS_REQUIRE: "never",
  };
}

function git(repo, args, env = process.env) {
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "advice.graftFileDeprecated=false", ...args],
    { cwd: repo, env: cleanGitEnv(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitPush(repo, args, env = process.env) {
  const result = spawnSync(
    "git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "advice.graftFileDeprecated=false", ...args],
    { cwd: repo, env: pushGitEnv(env), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: PUSH_TIMEOUT_MS, detached: true }
  );
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") throw new Error(`git push timed out after ${PUSH_TIMEOUT_MS / 1000}s`);
    throw new Error(`git push failed: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status ?? result.signal}`).trim();
    throw new Error(`git push failed: ${detail}`);
  }
  return (result.stdout ?? "").trim();
}

export function resolveCommit(repo, ref, env = process.env) {
  const sha = git(repo, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], env);
  if (!COMMIT_PATTERN.test(sha)) throw new Error(`invalid commit for ${ref}: ${sha}`);
  return sha;
}

export function resolveTree(repo, commit, env = process.env) {
  const tree = git(repo, ["rev-parse", "--verify", "--end-of-options", `${commit}^{tree}`], env);
  if (!TREE_PATTERN.test(tree)) throw new Error(`invalid tree for ${commit}: ${tree}`);
  return tree;
}

export function compareSemver(leftTag, rightTag) {
  const left = TAG_PATTERN.exec(leftTag ?? ""), right = TAG_PATTERN.exec(rightTag ?? "");
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i++) {
    const a = BigInt(left[i]), b = BigInt(right[i]);
    if (a !== b) return a < b ? -1 : 1;
  }
  if (!left[4] && !right[4]) return 0;
  if (!left[4] || !right[4]) return left[4] ? -1 : 1;
  const a = left[4].split("."), b = right[4].split(".");
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const numA = /^\d+$/.test(a[i]), numB = /^\d+$/.test(b[i]);
    if (numA && numB) {
      const va = BigInt(a[i]), vb = BigInt(b[i]);
      if (va !== vb) return va < vb ? -1 : 1;
    } else if (numA !== numB) return numA ? -1 : 1;
    else if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

export function parseGithubRepo(repo, { env = process.env, githubRepo } = {}) {
  const explicit = githubRepo ?? env?.GH_REPO;
  if (typeof explicit === "string" && REPO_SLUG_PATTERN.test(explicit.trim())) return explicit.trim();
  let remote;
  try { remote = git(repo, ["remote", "get-url", "origin"], env); }
  catch { return null; }
  const match = /^(?:https?:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote);
  return match && REPO_SLUG_PATTERN.test(match[1]) ? match[1] : null;
}

export function releaseVerificationFile(root, tree) {
  if (!TREE_PATTERN.test(tree ?? "")) throw new Error(`invalid tree hash: ${tree}`);
  return path.join(root, RELEASE_VERIFICATION_DIR, `${tree}.json`);
}

export function parseFailedChecks(text, fallback = "verification failed") {
  const names = [];
  const add = raw => {
    const clean = String(raw ?? "").trim().replace(/\s+\(\d+(?:\.\d+)?m?s\)$/, "").trim();
    if (clean && !names.includes(clean)) names.push(clean);
  };
  for (const line of String(text ?? "").split(/\r?\n/)) {
    let match;
    if ((match = /^\s*not ok \d+\s+-\s+(.+)$/.exec(line))) add(match[1]);
    else if ((match = /^\s*✖\s+(.+)$/.exec(line))) add(match[1]);
    else if ((match = /^\s*FAIL[:\s]+(.+)$/.exec(line))) add(match[1]);
  }
  if (!names.length) add(fallback);
  return names;
}

function validateEntry(entry) {
  if (!object(entry)) return "запись должна быть JSON-объектом";
  if (!TREE_PATTERN.test(entry.tree ?? "")) return "неверное поле tree";
  if (!COMMIT_PATTERN.test(entry.commit ?? "")) return "неверное поле commit";
  if (typeof entry.command !== "string" || !entry.command.trim()) return "неверное поле command";
  if (!Array.isArray(entry.args) || entry.args.some(arg => typeof arg !== "string")) return "неверное поле args";
  if (!["green", "red"].includes(entry.result)) return "поле result должно быть green или red";
  if (!Array.isArray(entry.failed) || entry.failed.some(item => typeof item !== "string" || !item.trim())) return "неверное поле failed";
  if (entry.result === "green" && entry.failed.length > 0) return "у зелёной записи список failed должен быть пустым";
  if (entry.result === "red" && entry.failed.length === 0) return "у красной записи должен быть список упавших проверок";
  if (typeof entry.startedAt !== "string" || !Number.isFinite(Date.parse(entry.startedAt))) return "неверное поле startedAt";
  if (typeof entry.finishedAt !== "string" || !Number.isFinite(Date.parse(entry.finishedAt))) return "неверное поле finishedAt";
  if (entry.ci !== undefined) {
    const ci = entry.ci;
    if (!object(ci)) return "неверное поле ci";
    if (!TREE_PATTERN.test(ci.tree ?? "") || ci.tree !== entry.tree) return "дерево ci не совпадает с tree записи";
    if (!COMMIT_PATTERN.test(ci.commit ?? "")) return "неверное поле ci.commit";
    if (typeof ci.check !== "string" || !ci.check.trim()) return "неверное поле ci.check";
    if (ci.scope !== "full") return "ci.scope должен быть full (сокращённый прогон не принимается)";
    if (!Number.isSafeInteger(ci.runId) || ci.runId < 1) return "неверное поле ci.runId";
    if (typeof ci.conclusion !== "string" || !ci.conclusion.trim()) return "неверное поле ci.conclusion";
    if (entry.result === "green" && ci.conclusion !== "success") return `зелёная запись требует ci.conclusion=success (получено ${ci.conclusion})`;
  }
  if (entry.host !== undefined) {
    const host = entry.host;
    if (!object(host)) return "неверное поле host";
    if (typeof host.platform !== "string" || !host.platform.trim()) return "неверное поле host.platform";
    if (!["green", "red"].includes(host.result)) return "поле host.result должно быть green или red";
    if (typeof host.exitCode !== "number") return "неверное поле host.exitCode";
    if (entry.result === "green" && (host.result !== "green" || host.exitCode !== 0)) {
      return "зелёная запись требует успешную локальную часть host";
    }
  }
  if (entry.ownerOverride !== undefined) {
    const ov = entry.ownerOverride;
    if (!object(ov) || typeof ov.by !== "string" || !ov.by.trim() || typeof ov.reason !== "string" || !ov.reason.trim()) {
      return "неверное поле ownerOverride";
    }
    if (ov.recordedAt !== undefined && (typeof ov.recordedAt !== "string" || !Number.isFinite(Date.parse(ov.recordedAt)))) {
      return "неверное поле ownerOverride.recordedAt";
    }
  }
  return null;
}

export function validateReleaseVerificationRecord(record, { tree, command, args }) {
  const err = validateEntry(record);
  if (err) return { ok: false, reason: err };
  if (!Array.isArray(record.history)) return { ok: false, reason: "поле history должно быть списком" };
  for (const item of record.history) {
    if (Object.hasOwn(item ?? {}, "history")) return { ok: false, reason: "элемент history не должен содержать history" };
    const itemErr = validateEntry(item);
    if (itemErr) return { ok: false, reason: `неверная запись в history: ${itemErr}` };
  }
  if (record.tree !== tree) return { ok: false, reason: `дерево записи ${record.tree} не совпадает с ${tree}` };
  if (record.command !== command || canonical(record.args) !== canonical(args)) {
    return { ok: false, reason: `команда записи (${record.command} ${record.args.join(" ")}) не совпадает с настройками коммита (${command} ${args.join(" ")})` };
  }
  if (record.result !== "green") {
    return { ok: false, reason: `проверка выпуска красная (${record.failed.join(", ")})` };
  }
  return { ok: true };
}

export function readAndValidateReleaseRecord({ root, repo, commit, env = process.env }) {
  if (!path.isAbsolute(root ?? "")) throw new Error("absolute --root required");
  const sha = resolveCommit(repo, commit, env);
  const tree = resolveTree(repo, sha, env);
  const config = readBaseConfig(repo, sha);
  const expected = dispatchVerification(config);
  if (!expected) throw new Error(`на коммите ${sha} не задана команда проверки orchestration.dispatch.verification`);
  const file = releaseVerificationFile(root, tree);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error(`нет записи проверки выпуска для дерева ${tree} (${file})`);
    throw error;
  }
  if (!stat.isFile()) throw new Error(`запись проверки выпуска не является обычным файлом: ${file}`);
  let record;
  try { record = readJson(file); }
  catch (error) { throw new Error(`запись проверки выпуска повреждена (${file}): ${error.message}`); }
  const check = validateReleaseVerificationRecord(record, { tree, command: expected.command, args: expected.args });
  if (!check.ok) throw new Error(`проверка выпуска для дерева ${tree} не принята: ${check.reason}`);
  return { file, tree, commit: sha, command: expected.command, args: expected.args, record };
}

// QA runs no tests of its own, so the record must prove both parts: the full suite (CI, or --full here) and every macOS test.
export function readReleaseRecordForQa({ root, repo, commit, env = process.env }) {
  const found = readAndValidateReleaseRecord({ root, repo, commit, env });
  const { ci, host } = found.record, tests = Array.isArray(host?.tests) ? host.tests.filter(name => typeof name === "string") : [];
  const refuse = reason => { throw new Error(`проверка выпуска для дерева ${found.tree} неполная: ${reason}`); };
  const missing = missingMacTest(tests, file => git(repo, ["show", `${found.commit}:${file}`], env), true);
  if (missing !== null) refuse(`в host.tests нет Mac-теста «${missing}»`);
  if (!ci && canonical(host.args) !== canonical(found.args)) refuse("нет ни CI, ни полного прогона --full");
  return found;
}

function defaultGh(args, env = process.env) {
  return execFileSync("gh", args, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024, timeout: 120_000, stdio: ["ignore", "pipe", "pipe"] });
}

export function readGithubReleases(githubRepo, { gh = defaultGh, env = process.env } = {}) {
  let raw;
  try { raw = gh(["api", "--paginate", "--slurp", `repos/${githubRepo}/releases?per_page=100`], env); }
  catch (error) { throw new Error(`не удалось прочитать список выпусков ${githubRepo}: ${error.stderr?.trim() || error.message}`); }
  let parsed;
  try { parsed = JSON.parse(String(raw ?? "").trim() || "null"); }
  catch (error) { throw new Error(`неверный ответ списка выпусков ${githubRepo}: ${error.message}`); }
  if (!Array.isArray(parsed)) throw new Error(`список выпусков ${githubRepo} не является массивом`);
  const list = parsed.every(Array.isArray) ? parsed.flat() : parsed;
  for (const item of list) {
    if (!object(item) || typeof item.tag_name !== "string" || typeof item.draft !== "boolean") {
      throw new Error(`неверная запись выпуска в ${githubRepo}`);
    }
  }
  return list;
}

export function previousRelease(repo, tag, githubRepo, { gh = defaultGh, env = process.env } = {}) {
  if (!TAG_PATTERN.test(tag ?? "")) throw new Error(`release tag v<VERSION> required: ${tag}`);
  const releases = readGithubReleases(githubRepo, { gh, env });
  let best = null;
  for (const rel of releases) {
    if (rel.draft !== false) continue;
    const cmp = compareSemver(rel.tag_name, tag);
    if (cmp === null || cmp >= 0) continue;
    if (!best || compareSemver(rel.tag_name, best.tag_name) > 0) best = rel;
  }
  if (!best) return null;
  let commit;
  try { commit = resolveCommit(repo, `refs/tags/${best.tag_name}`, env); }
  catch { throw new Error(`коммит предыдущего выпуска ${best.tag_name} не найден в локальном git; выполните git fetch --tags`); }
  return { tag: best.tag_name, commit };
}

function readReleaseFlag(repo, commit, label) {
  const config = readBaseConfig(repo, commit);
  const value = config?.orchestration?.delivery?.releaseVerification;
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`неверное значение orchestration.delivery.releaseVerification на ${label}`);
  }
  const ci = config?.orchestration?.delivery?.ciVerification;
  return { enabled: value === true, ciEnabled: ci !== undefined && ci !== null, config };
}

export function releaseVerificationRequired({ repo, tag, commit, root = null, githubRepo, gh = defaultGh, env = process.env, allowLocalWithoutGithub = false }) {
  if (!TAG_PATTERN.test(tag ?? "")) throw new Error(`release tag v<VERSION> required: ${tag}`);
  const sha = resolveCommit(repo, commit ?? `refs/tags/${tag}`, env);
  const { enabled: tagEnabled, ciEnabled: tagCiEnabled, config: tagConfig } = readReleaseFlag(repo, sha, tag);
  if (tagEnabled) {
    return { required: true, reason: `releaseVerification включена на ${tag}`, tagConfig, previous: null };
  }
  if (tagCiEnabled) {
    return { required: true, reason: `ciVerification включена на ${tag}: проверка выпуска остаётся обязательной`, tagConfig, previous: null };
  }
  if (root) {
    const activeCi = unfinishedCiPinnedAttempts(root);
    if (activeCi.length) {
      const names = activeCi.map(item => `${item.issue}${item.attempt ? ` a${item.attempt}` : ""}`).join(", ");
      return { required: true, reason: `есть незавершённые попытки с пином CI (${names}): проверка выпуска остаётся обязательной`, tagConfig, previous: null };
    }
  }
  const ghRepo = parseGithubRepo(repo, { env, githubRepo });
  if (!ghRepo) {
    if (allowLocalWithoutGithub) {
      const remotes = git(repo, ["remote"], env).split(/\r?\n/).filter(Boolean);
      if (remotes.length > 0) {
        throw new Error(`не удалось определить GitHub-репозиторий из remote (${remotes.join(", ")}) для проверки предыдущего выпуска; укажите GH_REPO или --github-repo`);
      }
      const tags = git(repo, ["tag", "-l", "v*"], env).split(/\r?\n/).filter(Boolean);
      for (const candidate of tags) {
        if (compareSemver(candidate, tag) >= 0 || compareSemver(candidate, tag) === null) continue;
        const candidateSha = resolveCommit(repo, `refs/tags/${candidate}`, env);
        const flag = readReleaseFlag(repo, candidateSha, candidate);
        if (flag.enabled || flag.ciEnabled) {
          throw new Error(`проверка выпуска была включена на теге ${candidate}, но GitHub-репозиторий для чтения списка выпусков не определён`);
        }
      }
      return { required: false, reason: `releaseVerification выключена на ${tag}`, tagConfig, previous: null };
    }
    throw new Error("не удалось определить GitHub-репозиторий для чтения списка выпусков");
  }
  const prev = previousRelease(repo, tag, ghRepo, { gh, env });
  if (prev) {
    const prevFlag = readReleaseFlag(repo, prev.commit, prev.tag);
    if (prevFlag.enabled || prevFlag.ciEnabled) {
      return { required: true, reason: `releaseVerification была включена на предыдущем выпуске ${prev.tag}`, tagConfig, previous: prev };
    }
  }
  return { required: false, reason: `releaseVerification выключена на ${tag}${prev ? ` и предыдущем выпуске ${prev.tag}` : ""}`, tagConfig, previous: prev };
}

export function readCommitVerificationStatus(githubRepo, commit, { context = RELEASE_VERIFICATION_CONTEXT, gh = defaultGh, env = process.env } = {}) {
  if (!COMMIT_PATTERN.test(commit ?? "")) throw new Error(`invalid commit SHA: ${commit}`);
  let raw;
  try { raw = gh(["api", `repos/${githubRepo}/commits/${commit}/status`], env); }
  catch (error) { throw new Error(`не удалось прочитать статус ${context} для ${commit}: ${error.stderr?.trim() || error.message}`); }
  let data;
  try { data = JSON.parse(String(raw ?? "").trim() || "null"); }
  catch (error) { throw new Error(`неверный ответ статуса GitHub для ${commit}: ${error.message}`); }
  if (!object(data) || !Array.isArray(data.statuses)) {
    throw new Error(`ответ статуса GitHub для ${commit} не содержит список statuses`);
  }
  const matches = data.statuses.filter(entry => object(entry) && entry.context === context);
  if (!matches.length) return { ok: false, state: null, entry: null };
  matches.sort((a, b) => (Date.parse(b.updated_at ?? b.created_at ?? "") || 0) - (Date.parse(a.updated_at ?? a.created_at ?? "") || 0) || (Number(b.id) || 0) - (Number(a.id) || 0));
  const entry = matches[0];
  return { ok: entry.state === "success", state: typeof entry.state === "string" ? entry.state : null, entry };
}

export function writeCommitVerificationStatus(githubRepo, commit, { state = "success", context = RELEASE_VERIFICATION_CONTEXT, description, gh = defaultGh, env = process.env } = {}) {
  if (!COMMIT_PATTERN.test(commit ?? "")) throw new Error(`invalid commit SHA: ${commit}`);
  let raw;
  try {
    raw = gh(["api", "--method", "POST", `repos/${githubRepo}/statuses/${commit}`,
      "-f", `state=${state}`, "-f", `context=${context}`, "-f", `description=${description}`], env);
  } catch (error) {
    throw new Error(`не удалось записать статус ${context} для ${commit}: ${error.stderr?.trim() || error.message}`);
  }
  let entry;
  try { entry = JSON.parse(String(raw ?? "").trim() || "null"); }
  catch (error) { throw new Error(`неверный ответ при записи статуса ${context}: ${error.message}`); }
  if (!object(entry) || entry.context !== context || entry.state !== state) {
    throw new Error(`записанный статус ${context} не подтверждён ответом GitHub`);
  }
  return entry;
}

async function recoverReleaseHostRuns(evidenceRoot, tree = null) {
  const dir = path.join(evidenceRoot, "verification");
  const prefix = tree ? `release-verify:${tree}:` : null;
  for (const name of directoryEntries(dir).filter(entry => entry.endsWith(".running")).sort()) {
    const file = path.join(dir, name);
    let state;
    try { state = readJson(file); } catch {
      if (!prefix || name.includes(tree)) throw new Error(`повреждённая метка проверки выпуска: ${file}`);
      continue;
    }
    if (!state?.collectionId || !state?.pinsFile) {
      if (!prefix || name.includes(tree)) throw new Error(`повреждённая метка проверки выпуска: ${file}`);
      continue;
    }
    if (prefix && !state.collectionId.startsWith(prefix)) continue;
    await recoverHostRun(evidenceRoot, state.collectionId, state.pinsFile);
  }
}

function isStandardMonoVerification(expected) {
  return expected?.command === "node" && canonical(expected?.args ?? []) === canonical(["scripts/verify.mjs"]);
}

function configuredReleaseCiCheck(config) {
  const fromDelivery = config?.orchestration?.delivery?.ciVerification?.check;
  if (typeof fromDelivery === "string" && fromDelivery.trim()) return fromDelivery.trim();
  const fromLanding = config?.landing?.validation?.check;
  if (typeof fromLanding === "string" && fromLanding.trim()) return fromLanding.trim();
  return null;
}

function configuredReleaseCiWaitSec(config) {
  return Math.max(
    Number(config?.orchestration?.delivery?.ciVerification?.waitSec) || 0,
    Number(config?.landing?.validation?.timeoutSec) || 0,
    DEFAULT_RELEASE_CI_WAIT_SEC,
  );
}

function defaultReleaseSleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted || ms <= 0) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function readCheckRunsWithGh(ghRepo, targetSha, { gh, env }) {
  return readCommitCheckRuns(ghRepo, targetSha, {
    readPage: endpoint => JSON.parse(String(gh(["api", endpoint], env) ?? "").trim() || "null"),
  });
}

function resolveVerifiedTree(repo, ghRepo, sha, { gh, env }) {
  if (!COMMIT_PATTERN.test(sha ?? "")) return null;
  try {
    const localTree = resolveTree(repo, sha, env);
    if (TREE_PATTERN.test(localTree ?? "")) return localTree;
  } catch { /* commit not fetched locally (e.g. GitHub synthetic PR merge commit) */ }
  try {
    const commitData = JSON.parse(String(gh(["api", `repos/${ghRepo}/git/commits/${sha}`], env) ?? "").trim() || "null");
    if (TREE_PATTERN.test(commitData?.tree?.sha ?? "")) return commitData.tree.sha;
  } catch { /* unavailable */ }
  return null;
}

// Proves that a green check-run actually verified the exact requested Git tree with full scope
// (never docs-only and never a pull_request synthetic merge commit whose tree differs from `tree`).
function inspectWorkflowRun(ghRepo, repo, targetSha, expectedTree, checkName, selected, { gh, env }) {
  if (selected?.app?.slug && checkName === "validate" && selected.app.slug !== "github-actions") {
    return { ok: false, reason: `untrusted check app ${selected.app.slug}` };
  }
  const url = String(selected?.details_url ?? selected?.html_url ?? "");
  const runMatch = /\/actions\/runs\/(\d+)/.exec(url);
  if (!runMatch) {
    return { ok: false, reason: "check-run lacks GitHub Actions workflow run URL" };
  }
  const jobMatch = /\/job\/(\d+)/.exec(url);
  const jobId = jobMatch ? jobMatch[1] : String(selected.id);
  let run;
  try {
    run = JSON.parse(String(gh(["api", `repos/${ghRepo}/actions/runs/${runMatch[1]}`], env) ?? "").trim() || "null");
  } catch (error) {
    return { ok: false, transient: true, reason: `workflow run read failed: ${error.message}` };
  }
  if (!object(run)) return { ok: false, reason: "invalid workflow run payload" };
  if (run.head_repository?.full_name && run.head_repository.full_name.toLowerCase() !== ghRepo.toLowerCase()) {
    return { ok: false, reason: `foreign workflow repository ${run.head_repository.full_name}` };
  }
  if (run.head_sha && run.head_sha !== targetSha) {
    return { ok: false, reason: `workflow head_sha ${run.head_sha} != ${targetSha}` };
  }
  if (run.status && run.status !== "completed") {
    return { ok: false, reason: `workflow status ${run.status}` };
  }
  if (run.conclusion && run.conclusion !== "success") {
    return { ok: false, reason: `workflow conclusion ${run.conclusion}` };
  }
  if (checkName === "validate" && run.path && run.path !== VALIDATE_WORKFLOW_PATH) {
    return { ok: false, reason: `untrusted workflow path ${run.path}` };
  }
  if (run.event === "push") {
    const pushTree = TREE_PATTERN.test(run.head_commit?.tree_id ?? "")
      ? run.head_commit.tree_id
      : resolveVerifiedTree(repo, ghRepo, targetSha, { gh, env });
    if (pushTree !== expectedTree) {
      return { ok: false, reason: `push workflow tree ${pushTree} != ${expectedTree}` };
    }
    return {
      ok: true,
      workflow: typeof run.path === "string" ? run.path : null,
      event: "push",
      headBranch: typeof run.head_branch === "string" ? run.head_branch : null,
      runAttempt: Number.isSafeInteger(run.run_attempt) ? run.run_attempt : null,
      url: typeof run.html_url === "string" ? run.html_url : (selected?.html_url ?? selected?.details_url ?? null),
      verifiedCommit: targetSha,
      verifiedTree: pushTree,
    };
  }
  // pull_request (and any non-push event) runs on a synthetic merge commit and may run docs-only
  // scope based on the full PR diff. Prove both full scope and exact tree from the validate job log.
  let logs;
  try {
    logs = String(gh(["api", `repos/${ghRepo}/actions/jobs/${jobId}/logs`], env) ?? "");
  } catch (error) {
    return { ok: false, transient: true, reason: `validate job log read failed: ${error.message}` };
  }
  const match = VERIFIED_COMMIT_LOG_RE.exec(logs);
  if (!match) {
    return { ok: false, reason: "validate job log missing verified commit proof" };
  }
  if (match[1]) {
    return { ok: false, reason: "validate job ran docs-only scope" };
  }
  const verifiedCommit = match[2];
  const verifiedTree = resolveVerifiedTree(repo, ghRepo, verifiedCommit, { gh, env });
  if (verifiedTree !== expectedTree) {
    return { ok: false, reason: `verified tree ${verifiedTree} (commit ${verifiedCommit}) != ${expectedTree}` };
  }
  return {
    ok: true,
    workflow: typeof run.path === "string" ? run.path : null,
    event: typeof run.event === "string" ? run.event : null,
    headBranch: typeof run.head_branch === "string" ? run.head_branch : null,
    runAttempt: Number.isSafeInteger(run.run_attempt) ? run.run_attempt : null,
    url: typeof run.html_url === "string" ? run.html_url : (selected?.html_url ?? selected?.details_url ?? null),
    verifiedCommit,
    verifiedTree,
  };
}

function buildCiProof({ ghRepo, checkName, targetSha, tree, selected, workflowMeta }) {
  return {
    repo: ghRepo,
    check: checkName,
    workflow: workflowMeta?.workflow ?? (checkName === "validate" ? VALIDATE_WORKFLOW_PATH : null),
    event: workflowMeta?.event ?? null,
    headBranch: workflowMeta?.headBranch ?? null,
    commit: targetSha,
    tree,
    scope: "full",
    runId: selected.id,
    runAttempt: workflowMeta?.runAttempt ?? null,
    url: workflowMeta?.url ?? selected.html_url ?? selected.details_url ?? null,
    conclusion: "success",
  };
}

function findCandidateCiCommits(repo, sha, tree, ghRepo, { gh, env }) {
  const candidates = [];
  const seen = new Set([sha]);
  const add = candidate => {
    if (!COMMIT_PATTERN.test(candidate ?? "") || seen.has(candidate)) return;
    seen.add(candidate);
    candidates.push(candidate);
  };
  try {
    const raw = git(repo, ["log", "--all", "--format=%H %T", "-n", "200"], env);
    for (const line of raw.split(/\r?\n/)) {
      const [candSha, candTree] = line.trim().split(/\s+/);
      if (candTree === tree) add(candSha);
    }
  } catch { /* ignore local log error */ }
  try {
    const raw = gh(["api", `repos/${ghRepo}/commits/${sha}/pulls`], env);
    const pulls = JSON.parse(String(raw ?? "").trim() || "null");
    if (Array.isArray(pulls)) {
      for (const pr of pulls) add(pr?.head?.sha);
    }
  } catch { /* pulls lookup optional */ }
  return candidates;
}

export function probeReleaseCi({ repo, sha, tree, ghRepo, checkName, gh = defaultGh, env = process.env }) {
  let evaluated;
  try {
    const runs = readCheckRunsWithGh(ghRepo, sha, { gh, env });
    evaluated = evaluateNamedCheckRuns(runs, checkName);
  } catch (error) {
    return { status: "unavailable", commit: sha, tree, check: checkName, reason: error.message };
  }
  if (evaluated.state === "completed") {
    if (evaluated.conclusion !== "success") {
      return {
        status: "red",
        commit: sha,
        tree,
        check: checkName,
        conclusion: evaluated.conclusion,
        runId: evaluated.selected?.id ?? null,
        url: evaluated.selected?.html_url ?? evaluated.selected?.details_url ?? null,
      };
    }
    const wf = inspectWorkflowRun(ghRepo, repo, sha, tree, checkName, evaluated.selected, { gh, env });
    if (wf.ok) {
      return {
        status: "green",
        proof: buildCiProof({ ghRepo, checkName, targetSha: sha, tree, selected: evaluated.selected, workflowMeta: wf }),
      };
    }
  }
  for (const candSha of findCandidateCiCommits(repo, sha, tree, ghRepo, { gh, env })) {
    try {
      const candRuns = readCheckRunsWithGh(ghRepo, candSha, { gh, env });
      const candEval = evaluateNamedCheckRuns(candRuns, checkName);
      if (candEval.state === "completed" && candEval.conclusion === "success") {
        const wf = inspectWorkflowRun(ghRepo, repo, candSha, tree, checkName, candEval.selected, { gh, env });
        if (wf.ok) {
          return {
            status: "green",
            proof: buildCiProof({ ghRepo, checkName, targetSha: candSha, tree, selected: candEval.selected, workflowMeta: wf }),
          };
        }
      }
    } catch { /* ignore unavailable candidate */ }
  }
  if (evaluated.state === "pending") {
    return { status: "pending", commit: sha, tree, check: checkName };
  }
  return { status: "absent", commit: sha, tree, check: checkName };
}

function writeReleaseVerificationRecord(realRoot, {
  tree, commit, command, args, result, failed, startedAt, finishedAt,
  ci = null, host = null, hostArgs = null, phases = null,
}) {
  const recordFile = releaseVerificationFile(realRoot, tree);
  let history = [];
  if (fs.existsSync(recordFile)) {
    if (!fs.lstatSync(recordFile).isFile()) throw new Error(`запись проверки выпуска не является обычным файлом: ${recordFile}`);
    const prev = readJson(recordFile);
    const { history: prevHistory, ...prevEntry } = prev;
    if (Array.isArray(prevHistory)) history = [...prevHistory];
    if (!validateEntry(prevEntry)) history.push(prevEntry);
  }
  const record = {
    tree, commit, command, args, result, failed, startedAt, finishedAt, history,
    ...(phases ? { phases } : {}),
    ...(ci ? { ci } : {}),
    ...(host ? { host } : {}),
    ...(hostArgs ? { hostArgs } : {}),
  };
  atomicJson(recordFile, record);
  if (canonical(readJson(recordFile)) !== canonical(record)) throw new Error("ошибка сверки записи проверки выпуска");
  return { file: recordFile, record };
}

export async function verifyPackRelease({
  root,
  repo,
  commit,
  githubRepo,
  full = false,
  runHost = runHostVerification,
  gh = defaultGh,
  sleep = defaultReleaseSleep,
  ciPollMs = RELEASE_CI_POLL_MS,
  ciAppearMs = DEFAULT_RELEASE_CI_APPEAR_MS,
  env = process.env,
}) {
  if (!path.isAbsolute(root ?? "")) throw new Error("absolute --root required");
  if (!path.isAbsolute(repo ?? "")) throw new Error("absolute --repo required");
  const sha = resolveCommit(repo, commit, env);
  const tree = resolveTree(repo, sha, env);
  const config = readBaseConfig(repo, sha);
  const expected = dispatchVerification(config);
  if (!expected) throw new Error(`на коммите ${sha} не задана команда проверки orchestration.dispatch.verification`);
  const delivery = deliveryConfig(config);
  const hostSpec = delivery.hostVerificationDarwinUserTemp ? { ...expected, darwinUserTemp: true } : expected;
  const ciCheck = configuredReleaseCiCheck(config);
  const ghRepo = parseGithubRepo(repo, { env, githubRepo });
  // The full suite writes fixtures outside the sandbox grants, so an explicit --full of Mono runs like a plain verify.mjs.
  // Its output names no tests, so the macOS part runs after it and proves them in the record.
  const fullSpec = full && isStandardMonoVerification(expected) ? { ...hostSpec, unsandboxed: true, releaseMac: true } : hostSpec;
  const canUseCi = !full && Boolean(ciCheck) && Boolean(ghRepo) && isStandardMonoVerification(expected);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const home = typeof env?.HOME === "string" && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  if (!fs.lstatSync(productCatalogsFile(home, env), { throwIfNoEntry: false })) {
    recordProductCatalog(path.dirname(realRoot), { home, env });
  }
  const evidenceRoot = path.join(realRoot, RELEASE_VERIFICATION_DIR);
  const pinsFile = path.join(evidenceRoot, "pins.json");
  fs.mkdirSync(evidenceRoot, { recursive: true });
  return withLock(path.join(evidenceRoot, `verify-${tree}.lock`), async () => {
    await recoverReleaseHostRuns(evidenceRoot, tree);
    const collectionId = `release-verify:${tree}:${Date.now()}-${process.pid}`;
    const totalStart = Date.now();
    const startedAt = new Date(totalStart).toISOString();

    let ciMs = 0;
    let hostMs = 0;
    let hostStartedAt = null;
    let hostFinishedAt = null;
    let ciState = null;

    if (canUseCi) {
      const ciStart = Date.now();
      ciState = probeReleaseCi({ repo, sha, tree, ghRepo, checkName: ciCheck, gh, env });
      ciMs = Date.now() - ciStart;

      if (ciState.status === "red") {
        const finishedAt = new Date().toISOString();
        const failed = [`CI ${ciCheck}: ${ciState.conclusion}`];
        const { file, record } = writeReleaseVerificationRecord(realRoot, {
          tree, commit: sha, command: expected.command, args: expected.args, result: "red", failed, startedAt, finishedAt,
          phases: { ciMs, hostMs: 0, totalMs: Date.now() - totalStart },
          ci: {
            repo: ghRepo, check: ciCheck, commit: ciState.commit, tree, scope: "full",
            runId: ciState.runId || 1, url: ciState.url ?? null, conclusion: ciState.conclusion,
          },
        });
        return { ok: false, file, record, log: null };
      }

      if (ciState.status === "unavailable") {
        // Reuse an already-verified green record for this exact commit/tree/command if GitHub is temporarily unreachable.
        try {
          const existing = readAndValidateReleaseRecord({ root: realRoot, repo, commit: sha, env });
          if (existing.record.commit === sha) {
            console.error(`pack-release: GitHub CI ${ciCheck} unavailable (${ciState.reason}); reusing existing verified green record for tree ${tree.slice(0, 12)}`);
            return { ok: true, reused: true, file: existing.file, record: existing.record, log: null };
          }
        } catch { /* no valid existing green record */ }
        throw new Error(`CI ${ciCheck} недоступен на GitHub для ${sha} (${ciState.reason}); дождитесь ответа GitHub или запустите явно с --full`);
      }

      if (ciState.status === "absent" && ciAppearMs <= 0) {
        throw new Error(`CI ${ciCheck} не найден на GitHub для коммита ${sha} (дерево ${tree}); дождитесь CI на GitHub или запустите явно с --full`);
      }
    }

    let markerState = null;
    let verification;
    let ciProof = null;
    let hostOnly = false;
    let ciFailureReason = null;
    let ciAbsentError = null;

    if (ciState?.status === "green") {
      hostOnly = true;
      ciProof = ciState.proof;
      console.error(`pack-release: using green GitHub CI (${ciCheck} #${ciProof.runId} on ${ciProof.commit.slice(0, 8)}, tree ${tree.slice(0, 12)}); running host-only checks`);
      const hStart = Date.now();
      hostStartedAt = new Date(hStart).toISOString();
      verification = await runHost(
        { ...hostSpec, macOnly: true, releaseMac: true, mono: true, noSlot: true, ci: ciProof },
        repo, sha, evidenceRoot, collectionId, pinsFile, state => { markerState = state; },
      );
      hostMs = Date.now() - hStart;
      hostFinishedAt = new Date().toISOString();
    } else if (ciState?.status === "pending" || ciState?.status === "absent") {
      hostOnly = true;
      console.error(`pack-release: waiting for GitHub CI (${ciCheck} on ${sha.slice(0, 8)}) in parallel with host-only checks`);
      const ciAbort = new AbortController();
      const waitMs = configuredReleaseCiWaitSec(config) * 1000;
      const waitCi = async () => {
        const waitStart = Date.now();
        const deadline = waitStart + waitMs;
        const appearDeadline = waitStart + ciAppearMs;
        let latest = ciState;
        while ((latest.status === "pending" || latest.status === "absent") && Date.now() < deadline && !ciAbort.signal.aborted) {
          if (latest.status === "absent" && Date.now() >= appearDeadline) break;
          const cap = latest.status === "absent" ? Math.min(appearDeadline, deadline) : deadline;
          await sleep(Math.min(ciPollMs, Math.max(0, cap - Date.now())), ciAbort.signal);
          if (ciAbort.signal.aborted) break;
          latest = probeReleaseCi({ repo, sha, tree, ghRepo, checkName: ciCheck, gh, env });
          if (latest.status === "unavailable") {
            latest = { status: "pending", commit: sha, tree, check: ciCheck, lastError: latest.reason };
          }
        }
        ciMs += Date.now() - waitStart;
        return latest;
      };
      const hStart = Date.now();
      hostStartedAt = new Date(hStart).toISOString();
      const hostPromise = runHost(
        { ...hostSpec, macOnly: true, releaseMac: true, mono: true, noSlot: true, ci: { check: ciCheck, commit: sha, tree } },
        repo, sha, evidenceRoot, collectionId, pinsFile, state => { markerState = state; },
      ).then(res => {
        hostMs = Date.now() - hStart;
        hostFinishedAt = new Date().toISOString();
        if (res.busy !== undefined || res.exitCode !== 0) ciAbort.abort();
        return res;
      }, err => {
        hostMs = Date.now() - hStart;
        hostFinishedAt = new Date().toISOString();
        ciAbort.abort();
        throw err;
      });
      const [hostRes, finalCi] = await Promise.all([hostPromise, waitCi()]);
      ciAbort.abort();
      verification = hostRes;
      if (finalCi.status === "green") {
        ciProof = finalCi.proof;
      } else if (finalCi.status === "red") {
        ciFailureReason = `CI ${ciCheck}: ${finalCi.conclusion}`;
      } else if (finalCi.status === "absent") {
        ciAbsentError = `CI ${ciCheck} не найден на GitHub для коммита ${sha} (дерево ${tree}); дождитесь CI на GitHub или запустите явно с --full`;
      } else if (verification.exitCode === 0 && verification.busy === undefined) {
        ciFailureReason = `CI ${ciCheck}: timed out`;
      }
    } else {
      const hStart = Date.now();
      hostStartedAt = new Date(hStart).toISOString();
      verification = await runHost(fullSpec, repo, sha, evidenceRoot, collectionId, pinsFile, state => { markerState = state; });
      hostMs = Date.now() - hStart;
      hostFinishedAt = new Date().toISOString();
    }

    if (verification.busy !== undefined) throw new Error(`проверка выпуска не запущена: ${verification.busy}`);
    const settled = settleHostRun(evidenceRoot, collectionId, pinsFile, { markerState, keepMarker: !!verification.descendants });
    if (!settled || settled.gone || settled.pending || settled.touched || verification.descendants) {
      const reason = settled?.gone ? "метка проверки снята восстановлением до завершения"
        : settled?.touched ?? verification.descendants ?? "прогон проверки выпуска не завершился чисто";
      throw new Error(`запись проверки выпуска не создана: ${reason}`);
    }
    if (ciAbsentError && verification.exitCode === 0) {
      throw new Error(ciAbsentError);
    }
    const finishedAt = new Date().toISOString();
    const hostOk = verification.exitCode === 0;
    const result = hostOk && !ciFailureReason ? "green" : "red";
    let failed = [];
    if (result === "red") {
      if (!hostOk) {
        let logText = verification.tail ?? "";
        if (typeof verification.log === "string") {
          try { logText = fs.readFileSync(verification.log, "utf8"); } catch { /* use tail */ }
        }
        failed = parseFailedChecks(logText, verification.error ?? `exit ${verification.exitCode}`);
      }
      if (ciFailureReason && !failed.includes(ciFailureReason)) failed.push(ciFailureReason);
    }
    const hostRecord = hostOnly || fullSpec.releaseMac ? {
      platform: process.platform,
      command: expected.command,
      args: hostOnly ? MAC_TESTS : expected.args,
      startedAt: hostStartedAt,
      finishedAt: hostFinishedAt,
      durationMs: hostMs,
      exitCode: verification.exitCode ?? 1,
      result: hostOk ? "green" : "red",
      log: verification.log ?? null,
      ...(verification.tests ? { tests: verification.tests } : {}),
    } : null;
    const { file: recordFile, record } = writeReleaseVerificationRecord(realRoot, {
      tree, commit: sha, command: expected.command, args: expected.args, result, failed, startedAt, finishedAt,
      phases: { ciMs, hostMs, totalMs: Date.now() - totalStart },
      ci: ciProof,
      host: hostRecord,
      hostArgs: hostOnly ? MAC_TESTS : null,
    });
    return { ok: result === "green", file: recordFile, record, log: verification.log ?? null };
  }, { reclaim: true });
}

function checkReleaseVersionAtCommit(repo, sha, tag, env) {
  const version = tag.slice(1);
  let fileVersion;
  try { fileVersion = git(repo, ["show", `${sha}:VERSION`], env); }
  catch { throw new Error(`на коммите ${sha} отсутствует файл VERSION`); }
  if (fileVersion !== version) throw new Error(`VERSION (${fileVersion}) на коммите ${sha} не совпадает с тегом ${tag}`);
  for (const manifest of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
    if (!git(repo, ["ls-tree", sha, "--", manifest], env)) continue;
    const parsed = JSON.parse(git(repo, ["show", `${sha}:${manifest}`], env));
    if (typeof parsed?.version !== "string" || !TAG_PATTERN.test(`v${parsed.version}`)) {
      throw new Error(`${manifest}: неверная версия входного плагина (${parsed?.version})`);
    }
  }
}

export function collectReleaseIssues(repo, commit, tag, env = process.env) {
  const version = String(tag ?? "").trim().replace(/^v/i, "");
  const found = [];
  const add = raw => {
    const key = extractIssueKey(raw);
    if (key && !found.includes(key)) found.push(key);
  };
  try {
    const changelog = git(repo, ["show", `${commit}:CHANGELOG.md`], env);
    if (version) {
      const lines = changelog.split(/\r?\n/);
      const heading = `## [${version}]`;
      const start = lines.findIndex(line => line.replace(/ - \d{4}-\d{2}-\d{2}$/, "") === heading);
      if (start >= 0) {
        const end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
        const section = lines.slice(start + 1, end < 0 ? lines.length : end).join("\n");
        for (const m of section.matchAll(/^<!-- fragment: ([A-Z][A-Z0-9]*-\d+) sha256:[a-f0-9]{64} -->\r?$/gm)) add(m[1]);
        for (const m of section.matchAll(/\(([A-Z][A-Z0-9]{0,9}-[1-9][0-9]*)\)/g)) add(m[1]);
      }
    }
  } catch { /* CHANGELOG.md optional for arbitrary products */ }
  if (found.length === 0) {
    try {
      const tags = git(repo, ["tag", "-l", "v*"], env).split(/\r?\n/).filter(Boolean);
      let prevTag = null;
      for (const cand of tags) {
        const cmp = compareSemver(cand, tag);
        if (cmp === null || cmp >= 0) continue;
        if (!prevTag || compareSemver(cand, prevTag) > 0) prevTag = cand;
      }
      const range = prevTag ? [`${prevTag}..${commit}`] : ["-n", "50", commit];
      const subjects = git(repo, ["log", "--format=%s", ...range], env);
      for (const line of subjects.split(/\r?\n/)) add(line);
    } catch { /* git history fallback best-effort */ }
  }
  return found;
}

export function hasOpenReleaseDeploy({ root, repo, commit = "HEAD", githubRepo = null, env = process.env } = {}) {
  if (!root) return false;
  const deployDir = path.join(path.resolve(root), "landing", "deploy");
  let names;
  try { names = fs.readdirSync(deployDir).filter((n) => n.endsWith(".json")); }
  catch { return false; }
  if (!names.length) return false;
  let sha = commit;
  try { sha = resolveCommit(repo, commit, env); } catch {}
  let lastVersionChange = null;
  try { lastVersionChange = git(repo, ["log", "--first-parent", "-1", "--format=%H", sha, "--", "VERSION"], env) || null; } catch {}
  const resolvedRepo = parseGithubRepo(repo, { env, githubRepo });
  for (const name of names) {
    let run;
    try { run = readJson(path.join(deployDir, name)); } catch { continue; }
    if (!run || typeof run !== "object" || run.closedAt || run.supersededBy || !run.merge) continue;
    if (resolvedRepo && run.repo && run.repo !== resolvedRepo) continue;
    const isPack = run.release === true || (Array.isArray(run.targets) && run.targets.some((t) => t?.recipe?.kind === "pack"));
    if (!isPack) continue;
    if (run.merge === sha || (lastVersionChange && run.merge === lastVersionChange)) return true;
  }
  return false;
}

export async function syncPackReleaseToLinear({ root, repo, tag, commit = "HEAD", githubRepo = null, projectId = null, projects = [], pushed = true, env = process.env, releaseUpdateFn = null } = {}) {
  if (pushed === false) return { ok: true, skipped: true, reason: "not-pushed" };
  const version = String(tag ?? "").trim().replace(/^v/i, "");
  if (!version) return { ok: true, skipped: true, reason: "no-version" };
  let sha = commit;
  try { sha = resolveCommit(repo, commit, env); } catch {}
  if (hasOpenReleaseDeploy({ root, repo, commit: sha, githubRepo, env })) {
    return { ok: true, skipped: true, reason: "deploy-in-progress" };
  }
  const issues = collectReleaseIssues(repo, sha, tag, env);
  const resolvedRepo = parseGithubRepo(repo, { env, githubRepo });
  return (releaseUpdateFn ?? enqueueReleaseUpdate)({
    version,
    issues,
    projectId,
    projects,
    root,
    repo: resolvedRepo,
    env,
  });
}

export function publishPackRelease({ root, repo, tag, commit = "HEAD", githubRepo, context = RELEASE_VERIFICATION_CONTEXT, push = true, gh = defaultGh, env = process.env }) {
  if (!path.isAbsolute(root ?? "")) throw new Error("absolute --root required");
  if (!path.isAbsolute(repo ?? "")) throw new Error("absolute --repo required");
  if (!TAG_PATTERN.test(tag ?? "")) throw new Error(`release tag v<VERSION> required: ${tag}`);
  const sha = resolveCommit(repo, commit, env);
  const tree = resolveTree(repo, sha, env);
  checkReleaseVersionAtCommit(repo, sha, tag, env);
  let existingTagCommit = null;
  try { existingTagCommit = resolveCommit(repo, `refs/tags/${tag}`, env); } catch { /* absent */ }
  if (existingTagCommit && existingTagCommit !== sha) {
    throw new Error(`тег ${tag} уже указывает на другой коммит ${existingTagCommit} (ожидался ${sha})`);
  }
  const ghRepo = parseGithubRepo(repo, { env, githubRepo });
  if (!ghRepo) throw new Error("не удалось определить GitHub-репозиторий для публикации выпуска");
  const req = releaseVerificationRequired({ repo, tag, commit: sha, root: root ?? null, githubRepo: ghRepo, gh, env });
  let status = null;
  if (req.required) {
    let verifiedRecord;
    try { verifiedRecord = readAndValidateReleaseRecord({ root, repo, commit: sha, env }); }
    catch (error) { throw new Error(`${error.message} (${req.reason})`); }
    const rec = verifiedRecord.record;
    const desc = rec?.ownerOverride
      ? `Owner override (${rec.ownerOverride.by}) release verification for tree ${tree.slice(0, 12)}`
      : rec?.ci?.check
        ? `CI (${rec.ci.check} #${rec.ci.runId}) + ${rec.host?.platform ?? process.platform} release verification passed for tree ${tree.slice(0, 12)}`
        : `Host release verification passed for tree ${tree.slice(0, 12)}`;
    status = writeCommitVerificationStatus(ghRepo, sha, {
      state: "success", context, description: desc, gh, env,
    });
    const verified = readCommitVerificationStatus(ghRepo, sha, { context, gh, env });
    if (!verified.ok) throw new Error(`статус ${context} на ${sha} не подтверждён при чтении обратно`);
  }
  if (!existingTagCommit) git(repo, ["tag", tag, sha], env);
  if (push) gitPush(repo, ["push", "--no-follow-tags", "origin", `refs/tags/${tag}`], env);
  return { ok: true, tag, commit: sha, tree, required: req.required, reason: req.reason, statusPosted: req.required, status, pushed: push };
}

export function checkReleaseStatus({ repo, tag, root = null, githubRepo, context = RELEASE_VERIFICATION_CONTEXT, gh = defaultGh, env = process.env }) {
  if (!TAG_PATTERN.test(tag ?? "")) throw new Error(`release tag v<VERSION> required: ${tag}`);
  const sha = resolveCommit(repo, `refs/tags/${tag}`, env);
  const req = releaseVerificationRequired({ repo, tag, commit: sha, root, githubRepo, gh, env });
  if (!req.required) {
    return { ok: true, skipped: true, required: false, tag, commit: sha, reason: req.reason };
  }
  const ghRepo = parseGithubRepo(repo, { env, githubRepo });
  if (!ghRepo) throw new Error("не удалось определить GitHub-репозиторий для проверки статуса выпуска");
  const status = readCommitVerificationStatus(ghRepo, sha, { context, gh, env });
  if (!status.ok) {
    throw new Error(`отсутствует зелёный статус ${context} у коммита ${sha} (${tag}): ${status.state ?? "нет статуса"} (${req.reason})`);
  }
  return { ok: true, skipped: false, required: true, tag, commit: sha, reason: req.reason, status: status.entry };
}

function usage() {
  return [
    "Usage:",
    "  pack-release.mjs verify --root STATE --repo DIR --commit SHA [--github-repo OWNER/REPO] [--full]",
    "  pack-release.mjs check-record --root STATE [--repo DIR] [--commit SHA]",
    "  pack-release.mjs publish --root STATE --repo DIR --tag v<VERSION> [--commit SHA] [--github-repo OWNER/REPO] [--context NAME] [--no-push]",
    "  pack-release.mjs check-status [--repo DIR] --tag v<VERSION> [--github-repo OWNER/REPO] [--context NAME]",
  ].join("\n");
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    process.exit(argv.length ? 0 : 2);
  }
  const command = argv.shift();
  const options = { repo: process.cwd(), push: true, full: false };
  try {
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i];
      if (flag === "--no-push") { options.push = false; continue; }
      if (flag === "--full") { options.full = true; continue; }
      if (!["--root", "--repo", "--commit", "--tag", "--github-repo", "--context"].includes(flag) || !argv[i + 1] || argv[i + 1].startsWith("--")) {
        throw new Error(`invalid argument: ${flag}`);
      }
      const key = flag === "--github-repo" ? "githubRepo" : flag.slice(2);
      options[key] = argv[++i];
    }
    options.repo = path.resolve(options.repo);
    if (options.root) options.root = path.resolve(options.root);
    if (command === "verify") {
      if (!options.root || !options.commit) throw new Error("verify requires --root DIR and --commit SHA");
      const result = await verifyPackRelease(options);
      console.log(JSON.stringify(result));
      process.exitCode = result.ok ? 0 : 1;
    } else if (command === "check-record") {
      const { file, tree, commit, record } = readReleaseRecordForQa({ ...options, commit: options.commit ?? "HEAD" });
      console.log(JSON.stringify({ ok: true, file, tree, commit, finishedAt: record.finishedAt, ci: record.ci ?? null, host: record.host ?? null }, null, 2));
    } else if (command === "publish") {
      if (!options.tag) throw new Error("publish requires --tag v<VERSION>");
      const result = publishPackRelease(options);
      if (result.ok && result.pushed === true) {
        try {
          await syncPackReleaseToLinear({
            root: options.root,
            repo: options.repo,
            tag: options.tag,
            commit: result.commit,
            githubRepo: options.githubRepo,
            pushed: result.pushed,
          });
        } catch (error) {
          console.error(`linear-sync: warning: releaseUpdate(${options.tag}) failed: ${error?.message ?? error}`);
        }
      }
      console.log(JSON.stringify(result));
    } else if (command === "check-status") {
      if (!options.tag) throw new Error("check-status requires --tag v<VERSION>");
      const result = checkReleaseStatus(options);
      if (result.skipped) console.error(`release-verification: skipped (${result.reason})`);
      console.log(JSON.stringify(result));
    } else {
      throw new Error(`unknown command: ${command}`);
    }
  } catch (error) {
    console.error(`pack-release: ${error.message}`);
    process.exitCode = 1;
  }
}

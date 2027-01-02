// Read-only helpers for inspecting legacy worker registry entries, retired attempts, and death records left on disk.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { canonical, currentBootUuid, identity, IDENTITY_FIELDS, processStart, processStartEpoch, readJson, resolveWorkingGit, sha256File } from "./runtime.mjs";
export { sha256File };
import { currentName } from "./mono-home.mjs";
import { choicesBeside, configRepo, readConfigFile, validateCiVerification, withQaChoices } from "./settings.mjs";
import { normalizeShipBinding, shipBinding } from "./ship-certificate.mjs";
import { qaDeliveryState, requireQaPassed } from "./qa-gate.mjs";

const BOOT_UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function readRegistrySafe(root) {
  const file = path.join(root, "workers.json");
  return fs.existsSync(file) ? readJson(file) : {};
}

export function sameStart(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}

export function isStopRequested(entry) {
  const mark = entry?.stopRequested;
  if (
    !mark ||
    typeof mark !== "object" ||
    Array.isArray(mark) ||
    typeof mark.at !== "string" ||
    !mark.at.trim()
  ) {
    return false;
  }
  if (mark.pid != null && entry?.pid != null && mark.pid !== entry.pid) return false;
  if (mark.bootUuid != null && entry?.bootUuid != null && mark.bootUuid !== entry.bootUuid) return false;
  if (
    Number.isFinite(mark.procStartEpoch) &&
    Number.isFinite(entry?.procStartEpoch) &&
    Math.abs(mark.procStartEpoch - entry.procStartEpoch) > 1
  ) {
    return false;
  }
  if (mark.procStart != null && entry?.procStart != null && !sameStart(mark.procStart, entry.procStart)) {
    return false;
  }
  return true;
}

export function visibleState(entry) {
  if (entry?.visible !== true) return null;
  return isStopRequested(entry) ? "stopped" : "live";
}

export function isLiveRegisteredWorker(entry, {
  kill = process.kill,
  readEpoch = processStartEpoch,
  readStart = processStart,
  readBootUuid = currentBootUuid,
} = {}) {
  const visible = visibleState(entry);
  if (visible) return visible === "live";
  if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 0) return false;
  if (typeof entry.bootUuid === "string" && BOOT_UUID_RE.test(entry.bootUuid)) {
    const currentBoot = readBootUuid();
    if (typeof currentBoot === "string" && BOOT_UUID_RE.test(currentBoot) && entry.bootUuid !== currentBoot) return false;
  }
  try { kill(entry.pid, 0); }
  catch (error) { if (error.code !== "EPERM") return false; }
  if (Number.isFinite(entry.procStartEpoch)) {
    const currentEpoch = readEpoch(entry.pid);
    if (Number.isFinite(currentEpoch)) return currentEpoch === entry.procStartEpoch;
    try { kill(entry.pid, 0); return true; }
    catch (error) { return error.code === "EPERM"; }
  }
  if (entry.procStart) {
    const currentStart = readStart(entry.pid);
    if (currentStart && currentStart !== entry.procStart) return false;
  }
  return true;
}

export function readLegacyWorkerDeaths(root, issue, attempt) {
  const file = path.join(root, "dispatch", `${issue}-a${attempt}`, "worker-deaths.json");
  return fs.existsSync(file) ? readJson(file) : [];
}

// Legacy Codex config.toml parse failure before thread.started (read-only).
export function configParseDeath(log) {
  try {
    const stderr = fs.readFileSync(log.replace(/\.jsonl$/, ".stderr.log"), "utf8");
    if (!/Error loading config\.toml/.test(stderr)) return false;
    return !fs.readFileSync(log, "utf8").split("\n").some(line => {
      try { return JSON.parse(line).type === "thread.started"; } catch { return false; }
    });
  } catch { return false; }
}

export const attemptLockFile = (root, issue) => path.join(root, "locks", `${issue}.lock`);

export function retireFiles(root, issue, attempt) {
  const directory = path.join(root, "consumed", `${issue}-a${attempt}`);
  return {
    directory,
    plan: path.join(directory, "retire-plan.json"),
    archive: path.join(directory, "retired"),
    receipt: path.join(directory, "retired.json"),
  };
}

export function retireState(root, issue, attempt) {
  const files = retireFiles(root, issue, attempt);
  const plan = fs.existsSync(files.plan) ? readJson(files.plan) : null;
  return { unfinished: Boolean(plan && !plan.completedAt), retired: fs.existsSync(files.receipt) };
}

export function registryEntry(root, issue, attempt) {
  if (!path.isAbsolute(root ?? "") || !/^[A-Z][A-Z0-9]*-\d+$/.test(issue) || !Number.isInteger(attempt) || attempt < 1)
    throw new Error("absolute root, issue and positive attempt required");
  const entry = readJson(path.join(root, "workers.json"))[issue];
  if (!entry || entry.issue !== issue || entry.attempt !== attempt || entry.stage !== "mono-deliver" || !identity(entry))
    throw new Error("request not registry-correlated");
  return entry;
}

export function legacyEffectivePins(entry) {
  if (!entry.pins || sha256File(entry.pins.file) !== entry.pins.digest) throw new Error("launch pins digest mismatch");
  if ((entry.pinsVersion ?? 0) !== 0) throw new Error("amended attempt from an older pack: pins versions no longer exist; start a new attempt on the same branch");
  const base = readJson(entry.pins.file);
  if (base.release !== undefined && typeof base.release !== "boolean") throw new Error("release pin must be boolean");
  if (base.ciVerification !== undefined) validateCiVerification(base.ciVerification);
  const versionParts = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(base.packVersion ?? entry.packVersion ?? "");
  if (!base.idea && versionParts && (Number(versionParts[1]) > 0 || Number(versionParts[2]) >= 32))
    throw new Error("idea pin required for this pack version");
  return base;
}

function legacyReportFiles(dirs, issue, phase = null, attempt = null) {
  const list = [...new Set(dirs.filter(Boolean))];
  const unified = list.map(dir => path.join(dir, `${issue}-mono-deliver.json`)).filter(fs.existsSync);
  const legacy = phase ? list.map(dir => path.join(dir, `${issue}-phase-${phase}.json`)).filter(fs.existsSync) : [];
  if (phase === "ship") {
    const classify = (file, isLegacy) => {
      try {
        const r = readJson(file);
        if (r && typeof r === "object" && !Array.isArray(r)) {
          if (attempt !== null && Number.isInteger(r.attempt) && r.attempt >= 1 && r.attempt !== attempt) return false;
          if (!isLegacy && r.kind === "phase" && ["code", "preflight"].includes(r.phase)) return false;
          if (!isLegacy && r.kind === undefined && r.phase === undefined && r.sequence === undefined
              && r.issue === issue && r.stage === "mono-deliver" && r.status === "green" && identity(r)) return false;
          if (r.kind === "phase" && r.issue === issue && (isLegacy || r.phase === "ship")
              && (attempt === null || r.attempt === attempt) && Number.isInteger(r.sequence) && r.sequence >= 1)
            return r.sequence;
        }
      } catch {}
      return null;
    };
    const pick = (files, isLegacy) => files.map(file => [file, classify(file, isLegacy)]).filter(([, seq]) => seq !== false);
    const ownUnified = pick(unified, false), ownLegacy = pick(legacy, true);
    if (ownUnified.length && ownLegacy.length) {
      const top = rows => rows.some(([, seq]) => seq === null) ? null : Math.max(...rows.map(([, seq]) => seq));
      const uTop = top(ownUnified), lTop = top(ownLegacy);
      if (uTop !== null && lTop !== null && uTop !== lTop)
        return (uTop > lTop ? ownUnified : ownLegacy).map(([file]) => file);
      return [...ownUnified, ...ownLegacy].map(([file]) => file);
    }
    return [...ownUnified, ...ownLegacy].map(([file]) => file);
  }
  const own = file => { try { const r = readJson(file); return r.kind === "phase" && (attempt === null || r.attempt === attempt); } catch { return false; } };
  return (unified.length && (!legacy.length || (attempt !== null && unified.some(own) && !legacy.some(own)))) ? unified : (legacy.length ? legacy : unified);
}

function readUniquePhaseReport(files, label) {
  if (!files.length) throw new Error(`${label} absent`);
  const reports = files.map(readJson);
  if (reports.some(report => canonical(report) !== canonical(reports[0]))) throw new Error(`conflicting ${label} copies`);
  return reports[0];
}

function findShipReportFile(root, entry) {
  return legacyReportFiles([path.join(root, "reports"), entry?.worktree && path.join(entry.worktree, ".orchestrator")], entry.issue, "ship", entry.attempt)
    .find(file => file.endsWith("-phase-ship.json") || (() => { try { return readJson(file).phase === "ship"; } catch { return false; } })()) ?? null;
}

function legacyConfirmedShip(root, entry) {
  const files = legacyReportFiles([path.join(root, "reports"), path.join(entry.worktree, ".orchestrator")], entry.issue, "ship", entry.attempt);
  const report = readUniquePhaseReport(files, "ship report");
  const registered = registryEntry(root, report.issue, report.attempt);
  if (IDENTITY_FIELDS.some(key => registered[key] !== report[key])) throw new Error("phase pack identity mismatch");
  const published = Date.parse(report.publishedAt);
  if (!Number.isFinite(published) || published > Date.now() || published < Date.parse(registered.spawned_at)) throw new Error("phase publication time invalid");
  if (report.issue !== entry.issue || report.attempt !== entry.attempt || report.phase !== "ship" || report.status !== "green")
    throw new Error("ship report is not green for this attempt");
  if (report.linear_mutations_pending?.length || report.capsule?.open_queue?.length)
    throw new Error("queued writes remain in ship report");
  shipBinding(report);
  return { report };
}

function qaConfig(root, entry, provided) {
  let file = entry.config;
  if (file === undefined && entry.pins) {
    const launchFile = path.join(path.dirname(entry.pins.file), "spawn.json");
    if (fs.existsSync(launchFile)) {
      const launch = readJson(launchFile);
      if (currentName(launch.root) !== root || launch.issue !== entry.issue || launch.attempt !== entry.attempt ||
          launch.worktree !== entry.worktree || canonical(launch.pins) !== canonical(entry.pins))
        throw new Error("QA: host configuration launch identity mismatch");
      file = launch.config;
    }
  }
  if (file === undefined && provided !== undefined) return provided;
  if (!path.isAbsolute(file ?? "")) throw new Error("QA: trusted host configuration unavailable");
  const current = readConfigFile(file), gate = withQaChoices(current, choicesBeside(file));
  if (provided !== undefined && canonical(current) !== canonical(provided) && canonical(gate) !== canonical(provided))
    throw new Error("QA: host configuration mismatch");
  return gate;
}

export function landedShip(root, entry, repo, config) {
  const { report } = legacyConfirmedShip(root, entry);
  const ship = normalizeShipBinding(report, { issue: entry.issue, head: report.head, ...(repo !== undefined ? { repo } : {}) });
  if (!ship.repo) throw new Error("numeric ship certificate requires the record repository");
  const pins = legacyEffectivePins(entry);
  const branch = pins.baseRef?.replace(/^refs\/remotes\//, "").replace(/^origin\//, "").replace(/^refs\/heads\//, "");
  if (!branch || branch.startsWith("-") || /[\s~^:?*\[\\]/.test(branch)) throw new Error("landing branch unavailable in pins");
  requireQaPassed({ root, config: qaConfig(root, entry, config), issue: entry.issue, head: report.head, ship, allowLegacy: true });
  return { repo: ship.repo, pr: ship.pr, head: ship.head, branch };
}

export function retiredShip(root, issue, attempt, repo) {
  const files = retireFiles(root, issue, attempt);
  if (!fs.existsSync(files.receipt)) throw new Error(`${issue} a${attempt} is neither registered nor retired`);
  const receipt = readJson(files.receipt), entry = readJson(path.join(files.archive, "entry.json"));
  if (receipt.issue !== issue || receipt.attempt !== attempt || entry.issue !== issue || entry.attempt !== attempt)
    throw new Error(`retire receipt or archived entry of ${issue} a${attempt} names another attempt`);
  const reports = legacyReportFiles(["reports", "fallback"].map(place => path.join(files.archive, place)), issue, "ship", attempt);
  const report = readUniquePhaseReport(reports, `archived ship report of ${issue} a${attempt}`);
  if (report.issue !== issue || report.attempt !== attempt || report.phase !== "ship" || report.status !== "green")
    throw new Error(`archived ship report of ${issue} a${attempt} is not green for this attempt`);
  const receiptShipHead = receipt.deployRun?.shipHead ?? receipt.deployHead;
  if (receiptShipHead && receiptShipHead !== report.head) throw new Error(`retire receipt head differs from the archived Ship of ${issue} a${attempt}`);
  const { repo: certificateRepo, pr } = shipBinding(report, repo);
  if (!certificateRepo) throw new Error("numeric ship certificate requires the record repository");
  const branch = legacyEffectivePins(entry).baseRef?.replace(/^refs\/remotes\//, "").replace(/^origin\//, "").replace(/^refs\/heads\//, "");
  if (!branch || branch.startsWith("-") || /[\s~^:?*\[\\]/.test(branch)) throw new Error("landing branch unavailable in pins");
  return { repo: certificateRepo, pr, head: report.head, branch };
}

export function landingRecords(root) {
  const pending = path.join(root, "landing/pending-install.json"), installed = path.join(root, "landing/installed");
  const records = fs.existsSync(pending) ? readJson(pending) : [];
  if (!Array.isArray(records)) throw new Error("invalid pending installation records");
  for (const file of fs.existsSync(installed) ? fs.readdirSync(installed).filter(name => name.endsWith(".json")) : []) {
    const batch = readJson(path.join(installed, file));
    if (!Array.isArray(batch.records)) throw new Error("invalid installed batch records");
    records.push(...batch.records);
  }
  return records;
}

export function attemptState(root, entry, config) {
  let qa;
  const active = reason => ({ issue: entry?.issue, attempt: entry?.attempt, state: "active", reason, ...(qa ? { qa } : {}) });
  const stopped = reason => ({ issue: entry?.issue, attempt: entry?.attempt, state: "stopped", reason, ...(qa ? { qa } : {}) });
  try {
    const live = isLiveRegisteredWorker(entry);
    if (!live) {
      // Legacy stopped/dead attempts can never resume on this version; classify as landed if proven, else stopped.
      try {
        if (identity(entry) && entry.stage === "mono-deliver") {
          legacyEffectivePins(entry);
          const effectiveConfig = qaConfig(root, entry, config);
          if (findShipReportFile(root, entry)) {
            const { report } = legacyConfirmedShip(root, entry);
            const pinsRepo = legacyEffectivePins(entry)?.shipRepo;
            const ship = normalizeShipBinding(report, { issue: entry.issue, head: report.head, ...(pinsRepo ? { repo: pinsRepo } : {}) });
            qa = qaDeliveryState({ root, config: effectiveConfig, issue: entry.issue, head: report.head, ship, allowLegacy: true });
            if (!["passed", "not-connected"].includes(qa.state)) return stopped(qa.reason);
          }
          const landed = landingRecords(root).filter(record => record.issue === entry.issue && record.attempt === entry.attempt);
          if (landed.length === 1) {
            const ship = landedShip(root, entry, landed[0].repo, effectiveConfig);
            if (!["repo", "pr", "head"].some(key => landed[0][key] !== ship[key]) &&
                /^[a-f0-9]{40}$/.test(landed[0].mergeSha ?? "") && Number.isFinite(Date.parse(landed[0].mergedAt))) {
              return { issue: entry.issue, attempt: entry.attempt, state: "landed", reason: "matching landing recorded and worker stopped", ...(qa ? { qa } : {}) };
            }
          }
        }
      } catch (error) {
        return stopped(error.message);
      }
      return stopped("worker process is not running; legacy attempt cannot resume");
    }
    if (!identity(entry) || entry.stage !== "mono-deliver") return active("attempt identity unavailable");
    legacyEffectivePins(entry);
    config = qaConfig(root, entry, config);
    if (findShipReportFile(root, entry)) {
      const { report } = legacyConfirmedShip(root, entry);
      const pinsRepo = legacyEffectivePins(entry)?.shipRepo;
      const ship = normalizeShipBinding(report, { issue: entry.issue, head: report.head, ...(pinsRepo ? { repo: pinsRepo } : {}) });
      qa = qaDeliveryState({ root, config, issue: entry.issue, head: report.head, ship, allowLegacy: true });
      if (!["passed", "not-connected"].includes(qa.state)) return active(qa.reason);
    }
    const visible = visibleState(entry);
    if (visible === "live") return active("visible session is live");
    return active("worker process is live");
  } catch (error) { return active(error.message); }
}

const GIT_SAFE = ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const gitEnv = () => ({ PATH: process.env.PATH, DEVELOPER_DIR: process.env.DEVELOPER_DIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "" });
function gitRevParse(cwd, ...args) {
  const env = gitEnv();
  const gitBin = resolveWorkingGit(env);
  if (!gitBin) return null;
  const result = spawnSync(gitBin, [...GIT_SAFE, "-C", cwd, "rev-parse", "--path-format=absolute", ...args], {
    encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
  });
  return result.status === 0 ? result.stdout.trimEnd().split("\n") : null;
}
function readGitFileLine(file) {
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1) return null;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size <= 0 || stat.size > 65536) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    if (fs.readSync(fd, bytes) !== stat.size) return null;
    const value = bytes.subarray(0, stat.size).toString("utf8").replace(/\r?\n$/u, "");
    return value && !/[\0\r\n]/u.test(value) ? value : null;
  } finally { fs.closeSync(fd); }
}
const pathPresent = file => { try { fs.lstatSync(file); return true; } catch { return false; } };

export function isRepoWorktree(repo, worktree) {
  try {
    repo = path.resolve(repo);
    worktree = path.resolve(worktree);
    if (!fs.statSync(repo).isDirectory() || !fs.lstatSync(worktree).isDirectory()) return false;
    const realRepo = fs.realpathSync(repo), realWorktree = fs.realpathSync(worktree);
    const repoInfo = gitRevParse(realRepo, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    const wtInfo = gitRevParse(realWorktree, "--show-toplevel", "--absolute-git-dir", "--git-common-dir");
    if (!repoInfo || repoInfo.length !== 3 || !wtInfo || wtInfo.length !== 3) return false;
    const [repoTop, repoGitDir, repoCommon] = repoInfo.map(p => fs.realpathSync(p));
    const [wtTop, wtGitDir, wtCommon] = wtInfo.map(p => fs.realpathSync(p));
    if (repoTop !== realRepo || wtTop !== realWorktree || wtCommon !== repoCommon) return false;
    if (realWorktree === realRepo) return wtGitDir === repoGitDir;
    const dotGit = path.join(realWorktree, ".git");
    const link = readGitFileLine(dotGit);
    if (!link?.startsWith("gitdir: ") || link.length <= 8) return false;
    const adminDir = path.resolve(realWorktree, link.slice(8));
    if (!fs.lstatSync(adminDir).isDirectory()) return false;
    const realAdmin = fs.realpathSync(adminDir);
    const worktreesDir = path.join(repoCommon, "worktrees");
    if (realAdmin !== wtGitDir || !fs.lstatSync(worktreesDir).isDirectory() || path.dirname(realAdmin) !== worktreesDir) return false;
    const commonLine = readGitFileLine(path.join(realAdmin, "commondir"));
    const reverseLine = readGitFileLine(path.join(realAdmin, "gitdir"));
    if (!commonLine || !reverseLine) return false;
    const linkedCommon = fs.realpathSync(path.resolve(realAdmin, commonLine));
    const reverseTarget = path.resolve(realAdmin, reverseLine);
    return linkedCommon === repoCommon &&
      path.basename(reverseTarget) === ".git" &&
      fs.realpathSync(path.dirname(reverseTarget)) === realWorktree &&
      fs.realpathSync(reverseTarget) === dotGit;
  } catch { return false; }
}

function expectedRepo(entry) {
  if (typeof entry?.config === "string" && path.isAbsolute(entry.config)) {
    const repo = configRepo(path.resolve(entry.config));
    if (repo) return repo;
  }
  if (typeof entry?.worktree === "string" && path.isAbsolute(entry.worktree)) {
    const wt = path.resolve(entry.worktree);
    if (path.basename(path.dirname(wt)) === ".worktrees") return path.dirname(path.dirname(wt));
  }
  return null;
}

export function checkStandaloneWorktree(entry) {
  const repo = expectedRepo(entry);
  if (!repo || !path.isAbsolute(entry?.worktree ?? "")) return;
  const worktree = path.resolve(entry.worktree);
  if (!pathPresent(worktree)) return;
  if (!isRepoWorktree(repo, worktree)) throw new Error(`${worktree} exists but is not a worktree of ${repo}`);
  const fallback = path.join(worktree, ".orchestrator");
  if (pathPresent(fallback) && !fs.lstatSync(fallback).isDirectory()) throw new Error(`${fallback} is not a directory`);
}

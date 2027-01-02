// Direct host release verification runner (clean checkout, temporary HOME, timeout, and process-group cleanup).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  processStart,
  processStartEpoch,
  processTable,
  readJson,
  readProcessTempRootMarker,
  requireWorkingGit,
  verificationEnvironment,
} from "./runtime.mjs";

const requireThat = (truth, reason) => { if (!truth) throw new Error(reason); };

const GIT_ROUTING = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
];
const ISOLATED_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "ANTIGRAVITY_CLI_HOME", "XDG_CONFIG_HOME",
  "MONO_TEST_SHARD", "MONO_TEST_SHARD_REPORT", "NODE_TEST_CONTEXT",
];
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
    "repository Git filters are not permitted during release verification");
}

function git(cwd, ...args) {
  const env = safeGitEnv();
  rejectExecutableFilters(cwd, env);
  return execFileSync(requireWorkingGit(env, { cwd }), [...safeGitArgs, ...args], { cwd, env, encoding: "utf8" }).trim();
}

export function directoryEntries(directory) {
  try { return fs.readdirSync(directory); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

// Compatibility helper retained for pack-install.mjs until MONO-1520 lands.
export function hostRunsInProgress(root) {
  const markers = [];
  const roots = new Set();
  const dispatch = path.join(root, "dispatch");
  for (const name of directoryEntries(dispatch)) {
    const pinsFile = path.join(dispatch, name, "pins.json");
    try {
      if (!fs.lstatSync(pinsFile, { throwIfNoEntry: false })?.isFile()) continue;
      const record = readJson(pinsFile);
      if (typeof record?.evidenceRoot === "string" && path.isAbsolute(record.evidenceRoot)) roots.add(record.evidenceRoot);
    } catch {}
  }
  const releaseVerification = path.join(root, "landing", "release-verification");
  if (fs.existsSync(path.join(releaseVerification, "verification"))) roots.add(releaseVerification);
  for (const evidenceRoot of roots) {
    const directory = path.join(evidenceRoot, "verification");
    for (const name of directoryEntries(directory).filter(entry => entry.endsWith(".running")).sort()) {
      markers.push(path.join(directory, name));
    }
  }
  return markers;
}

const sameStart = (a, b) => typeof a === "string" && typeof b === "string" && a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
const sameLeader = (leader, procStart, procStartEpoch) => Number.isFinite(procStartEpoch) && Number.isFinite(leader.procStartEpoch)
  ? leader.procStartEpoch === procStartEpoch : sameStart(leader.procStart, procStart);

export function hostGroupState(rows, group, { procStart = null, procStartEpoch = null, leaderExited = false, leaderConfirmed = false, stoppedEpoch = null } = {}) {
  if (!Number.isSafeInteger(group) || group <= 1) return "unconfirmed";
  const live = rows.filter(row => !row.state.startsWith("Z"));
  const members = live.filter(row => row.group === group);
  if (!members.length) return "stopped";
  const leader = live.find(row => row.pid === group);
  if (leader) {
    if (leaderExited) return "stopped";
    if (!procStart && !Number.isFinite(procStartEpoch)) return "unconfirmed";
    if (!sameLeader(leader, procStart, procStartEpoch)) return "stopped";
    return leader.group === group ? "live" : "unconfirmed";
  }
  if (!procStart && !Number.isFinite(procStartEpoch) && !leaderExited && !leaderConfirmed) return "unconfirmed";
  const startSecond = Number.isFinite(procStartEpoch) ? Math.floor(procStartEpoch / 1000) * 1000 : null;
  const stoppedSecond = Number.isFinite(stoppedEpoch) ? Math.floor(stoppedEpoch / 1000) * 1000 : null;
  const confirmed = [];
  let hasUnknownEpoch = false;
  for (const row of members) {
    if (!Number.isFinite(row.procStartEpoch)) { hasUnknownEpoch = true; continue; }
    if ((startSecond !== null && row.procStartEpoch < startSecond) || (stoppedSecond !== null && row.procStartEpoch > stoppedSecond)) continue;
    confirmed.push(row);
  }
  if (!confirmed.length && !hasUnknownEpoch) return "stopped";
  return confirmed.length && (leaderExited || leaderConfirmed) ? "live" : "unconfirmed";
}

export async function stopHostGroup(group, procStart = null, {
  procStartEpoch = null,
  leaderExited = false,
  leaderConfirmed: initialConfirmed = false,
  stoppedEpoch = null,
  readProcessTable = processTable,
  signal = (target, sig) => process.kill(target, sig),
  waitMs = 100,
} = {}) {
  const effectiveReadTable = readProcessTable === processTable
    ? () => processTable({ commands: false })
    : readProcessTable;
  let leaderConfirmed = initialConfirmed;
  let unconfirmedRetries = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    let rows;
    try { rows = effectiveReadTable(); }
    catch (error) { return `verification descendants unverified: ${error.message}`; }
    const disposition = hostGroupState(rows, group, { procStart, procStartEpoch, leaderExited, leaderConfirmed, stoppedEpoch });
    if (disposition === "stopped") return null;
    if (disposition !== "live") {
      const transientUnknown = (leaderExited || leaderConfirmed) && unconfirmedRetries < 5 &&
        rows.some(row => row.group === group && !row.state.startsWith("Z") && !Number.isFinite(row.procStartEpoch));
      if (transientUnknown) {
        unconfirmedRetries++;
        await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
      }
      return "verification group identity not confirmed";
    }
    unconfirmedRetries = 0;
    if (!leaderExited && rows.some(row => row.group === group && row.pid === group && !row.state.startsWith("Z"))) leaderConfirmed = true;
    try { signal(-group, "SIGKILL"); } catch (error) { if (!["ESRCH", "EPERM"].includes(error?.code)) return `verification group not stopped: ${error.message}`; }
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return "verification descendants still live after SIGKILL";
}

export async function reapHostTempProcesses(tempRoot, {
  startedAt = null,
  readProcessTable = processTable,
  checkTempRoot = readProcessTempRootMarker,
  signal = (target, sig) => process.kill(target, sig),
  ownPid = process.pid,
  ownUid = process.getuid?.() ?? null,
  waitMs = 50,
  maxWaitMs = 1000,
} = {}) {
  if (typeof tempRoot !== "string" || !path.isAbsolute(tempRoot) || path.basename(tempRoot).length < 7) return [];
  const baseNames = new Set([path.resolve(tempRoot)]);
  try { baseNames.add(fs.realpathSync(tempRoot)); } catch {}
  for (const name of [...baseNames]) {
    if (name.startsWith("/private/")) baseNames.add(name.slice("/private".length));
    else if (name.startsWith("/var/") || name.startsWith("/tmp/")) baseNames.add("/private" + name);
    if (name.startsWith("/System/Volumes/Data/")) baseNames.add(name.slice("/System/Volumes/Data".length));
  }
  const references = [...baseNames].map(name => name.replace(/\/+$/u, "")).filter(Boolean);
  let effectiveStart = Number.isFinite(startedAt) ? startedAt : null;
  if (effectiveStart === null && readProcessTable === processTable) {
    try {
      const stat = fs.statSync(tempRoot);
      const created = Math.min(stat.birthtimeMs || Infinity, stat.ctimeMs || Infinity, stat.mtimeMs || Infinity);
      if (Number.isFinite(created)) effectiveStart = created;
    } catch {}
  }
  const startSecond = effectiveStart !== null ? Math.floor(effectiveStart / 1000) * 1000 - 1000 : null;
  const find = () => {
    let rows;
    try { rows = readProcessTable(); } catch { return null; }
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const ancestors = new Set([ownPid]);
    for (let cursor = byPid.get(ownPid); cursor && cursor.ppid > 1 && !ancestors.has(cursor.ppid); cursor = byPid.get(cursor.ppid)) {
      ancestors.add(cursor.ppid);
    }
    const ancestorGroups = new Set([...ancestors].map(pid => byPid.get(pid)?.group).filter(Boolean));
    const matches = rows.filter(row => {
      if (row.state.startsWith("Z") || !Number.isSafeInteger(row.pid) || row.pid <= 1 || ancestors.has(row.pid)) return false;
      if (ownUid !== null && Number.isInteger(row.uid) && row.uid !== ownUid) return false;
      if (startSecond !== null && Number.isFinite(row.procStartEpoch) && row.procStartEpoch < startSecond) return false;
      return checkTempRoot(row, references) === "matched";
    });
    return { matches, ancestorGroups };
  };
  const found = find();
  if (!found || !found.matches.length) return [];
  for (const row of found.matches) {
    const target = row.group === row.pid && !found.ancestorGroups.has(row.group) ? -row.pid : row.pid;
    try { signal(target, "SIGKILL"); } catch (error) { if (!["ESRCH", "EPERM"].includes(error?.code)) throw error; }
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const remaining = find();
    if (!remaining || !remaining.matches.length) break;
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  return found.matches;
}

export const DEFAULT_HOST_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_MAC_TIMEOUT_MS = 10 * 60_000;

const MAC_PATTERNS = ["cleanup after parent exit"];
export const MAC_TESTS = [
  "--test", "--test-reporter=tap", "--test-concurrency=2",
  `--test-name-pattern=^(${MAC_PATTERNS.join("|")})`,
  "scripts/skills-process.test.mjs",
];
export const RELEASE_MAC_PATTERNS = [
  "a real node --test file process stops once the shell",
];
export const RELEASE_MAC_RUNS = [
  ["--test", "--test-reporter=tap", "--test-concurrency=2",
    "scripts/orphan-guard.test.mjs", "scripts/os-tools.test.mjs"],
  ["--test", "--test-reporter=tap", "--test-name-pattern=^MONO-1518:", "scripts/pack-machines.test.mjs"],
];
export const LINUX_ONLY_TESTS = [];

export const declaredTests = source => source.split(/^(?=(?:[^\n]*\))?[ \t]*test\()/m).flatMap(block => {
  const match = /^(?:[^\n]*?\))?[ \t]*test\((?:(["'`])((?:\\.|(?!\1).)*)\1( \+)?)?/.exec(block);
  if (!match) return [];
  const [title, ...rest] = match[2]?.split("${") ?? [null];
  return [{ title: title?.replace(/\\(.)/g, "$1") ?? null, dynamic: Boolean(match[3] || rest.length), block }];
});

export function missingMacTest(passed, readSource, release) {
  const has = ({ title, dynamic }) => passed.some(name => dynamic ? name.startsWith(title) : name === title);
  for (const title of release ? [...MAC_PATTERNS, ...RELEASE_MAC_PATTERNS] : MAC_PATTERNS) if (!has({ title, dynamic: true })) return title;
  for (const run of release ? [MAC_TESTS, ...RELEASE_MAC_RUNS] : [MAC_TESTS]) {
    const selected = new RegExp(run.find(arg => arg.startsWith("--test-name-pattern="))?.split("=")[1] ?? "");
    for (const file of run.filter(arg => arg.endsWith(".test.mjs"))) for (const item of declaredTests(readSource(file)))
      if (item.title && selected.test(item.title) && !LINUX_ONLY_TESTS.includes(item.title) && !has(item)) return item.title;
  }
  return null;
}

const tapTests = tap => [...tap.matchAll(/^( *)(not ok|ok) \d+ - (.+?)( # (?:SKIP|TODO)\b.*)?$/gmi)].map(([, indent, status, name, directive]) =>
  ({ name: name.replace(/\\([\\#])/g, "$1"), nested: indent !== "", ok: status === "ok" && !directive, skipped: /SKIP/i.test(directive ?? "") }));
const passedTests = tap => tapTests(tap).filter(item => item.ok && !item.nested).map(item => item.name);

export function requireMacTests(tap, readSource, release) {
  const bad = tapTests(tap).find(item => !item.ok && !(item.skipped && LINUX_ONLY_TESTS.includes(item.name)));
  requireThat(!bad, `macOS test ${bad?.skipped ? "skipped" : "failed"}: ${bad?.name}`);
  const missing = missingMacTest(passedTests(tap), readSource, release);
  requireThat(missing === null, `no passing macOS test for ${missing}`);
}

const failureLines = text => text.split("\n").filter(line => /^\s*(FAIL\b|not ok\b|✖)|AssertionError|Error:/.test(line)).join("\n");

function openVerificationLog(evidenceRoot, collectionId) {
  const dir = path.join(evidenceRoot, "verification");
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, collectionId.replace(/[^A-Za-z0-9.-]+/g, "-"));
  for (let n = 1; ; n++) {
    const log = n === 1 ? `${base}.log` : `${base}-${n}.log`;
    try { return { log, fd: fs.openSync(log, "wx", 0o644) }; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}

export async function runHostVerification(verification, repo, head, evidenceRoot, collectionId) {
  const { command, args = [], ci, macOnly = !!ci, releaseMac = false, timeoutMs } = verification;
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : (macOnly ? DEFAULT_MAC_TIMEOUT_MS : DEFAULT_HOST_TIMEOUT_MS);
  const { log, fd } = openVerificationLog(evidenceRoot, collectionId);
  const startedAt = Date.now();
  let runTmp = null;
  const wrapper = `const { spawn } = require("node:child_process");
const launches = JSON.parse(process.argv[1]);
let buf = "", started = false, done = false;
const abortGroup = () => {
  if (done) return;
  done = true;
  try { process.kill(-process.pid, "SIGKILL"); } catch {}
  process.exit(1);
};
process.stdin.setEncoding("utf8");
process.stdin.on("error", abortGroup);
process.stdin.on("end", abortGroup);
process.stdin.on("close", abortGroup);
const runOne = ({ launch: [command, ...args], env }) => new Promise(resolve => {
  const c = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...env } });
  c.once("error", err => { console.error(err.message); resolve(1); });
  c.once("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
});
async function run() {
  let status = 0;
  for (const item of launches) status ||= await runOne(item);
  done = true;
  process.exit(status);
}
process.stdin.on("data", chunk => {
  if (started) return;
  buf += chunk;
  const nl = buf.indexOf("\\n");
  if (nl === -1) return;
  if (buf.slice(0, nl) !== "go") return abortGroup();
  started = true;
  run().catch(err => { console.error(err?.message ?? err); done = true; process.exit(1); });
});`;
  try {
    let checkout, env;
    try {
      const commonDir = path.resolve(repo, git(repo, "rev-parse", "--git-common-dir"));
      const tempParent = process.platform === "darwin" ? "/tmp" : os.tmpdir();
      runTmp = fs.realpathSync(fs.mkdtempSync(path.join(tempParent, "mono-verify-")));
      checkout = path.join(runTmp, "checkout");
      const tempHome = path.join(runTmp, "home");
      const tempDir = path.join(runTmp, "tmp");
      fs.mkdirSync(tempHome, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      const gitEnv = safeGitEnv();
      const gitBin = requireWorkingGit(gitEnv, { cwd: repo });
      execFileSync(gitBin, [...safeGitArgs, "init", "-q", checkout], { cwd: runTmp, env: gitEnv, stdio: "ignore" });
      fs.writeFileSync(path.join(checkout, ".git", "objects", "info", "alternates"), path.join(commonDir, "objects") + "\n");
      execFileSync(gitBin, [...safeGitArgs, "checkout", "-q", "--detach", head], { cwd: checkout, env: gitEnv, stdio: "ignore" });

      env = verificationEnvironment();
      for (const key of GIT_ROUTING) delete env[key];
      for (const key of ISOLATED_ENV_KEYS) delete env[key];
      Object.assign(env, { HOME: tempHome, TMPDIR: tempDir, TMP: tempDir, TEMP: tempDir });
    } catch (cause) {
      const error = `clean checkout of the head failed: ${cause.message}`;
      fs.writeSync(fd, error + "\n");
      return { command, args, host: true, head, exitCode: 1, error, durationMs: Date.now() - startedAt, log, tail: error };
    }

    let group = null, procStart = null, procStartEpoch = null, exited = false, timedOut = false, registered = null;
    const { exitCode, error } = await new Promise(resolve => {
      let done = false;
      let timer = null;
      const finish = value => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        try { child.stdin.destroy(); } catch {}
        resolve(value);
      };
      const launches = macOnly ? [] : [{ launch: [command, ...args], env: {} }];
      if (macOnly || releaseMac) launches.push({ launch: [command, ...MAC_TESTS], env: {} });
      if (releaseMac) {
        for (const run of RELEASE_MAC_RUNS) {
          launches.push({ launch: [command, ...run], env: { MONO_CLAUDE_LOGIN_CHECK: "off" } });
        }
      }
      const child = spawn(process.execPath, ["--input-type=commonjs", "-e", wrapper, JSON.stringify(launches)],
        { cwd: checkout, detached: true, stdio: ["pipe", fd, fd], env });
      child.stdin.on("error", () => {});
      child.once("error", cause => finish({ exitCode: null, error: cause.message }));
      child.once("exit", (code, signal) => {
        exited = true;
        finish({ exitCode: code ?? (signal ? 128 : null), error: signal ? `signal ${signal}` : null });
      });
      try {
        group = child.pid;
        procStart = processStart(group);
        procStartEpoch = processStartEpoch(group);
        if (!procStart) throw new Error("verification group incarnation unavailable");
        registered = true;
        child.stdin.write("go\n");
        timer = setTimeout(() => {
          timedOut = true;
          if (group) {
            try { process.kill(-group, "SIGKILL"); } catch {}
          }
          finish({ exitCode: 1, error: `host verification timed out after ${effectiveTimeoutMs}ms` });
        }, effectiveTimeoutMs);
      } catch (cause) {
        child.stdin.destroy();
        registered = cause.message;
      }
    });
    fs.closeSync(fd);
    const descendants = group ? await stopHostGroup(group, procStart, { procStartEpoch, leaderExited: exited }) : null;
    let text, logError;
    try { text = fs.readFileSync(log, "utf8"); }
    catch (cause) { text = logError = `host verification log unavailable: ${cause.message}`; }
    if ((macOnly || releaseMac) && exitCode === 0 && !timedOut && !logError) {
      try { requireMacTests(text, file => git(repo, "show", `${head}:${file}`), releaseMac); }
      catch (cause) { logError = cause.message; text += "\n" + logError; }
    }
    const finalError = logError ?? error;
    return {
      command, args, host: true, head,
      ...(macOnly ? { hostArgs: MAC_TESTS } : {}),
      ...(releaseMac ? { tests: passedTests(text) } : {}),
      ...(ci ? { ci } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      exitCode: registered === true && !logError && !timedOut ? exitCode ?? 1 : 1,
      ...(finalError ? { error: finalError } : {}),
      ...(registered !== true ? { error: `verification group registration failed: ${registered}` } : {}),
      ...(descendants ? { descendants } : {}),
      durationMs: Date.now() - startedAt,
      log,
      tail: (failureLines(text) || text).slice(-4000),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
    if (runTmp) {
      await reapHostTempProcesses(runTmp, { startedAt }).catch(() => {});
      fs.rmSync(runTmp, { recursive: true, force: true });
    }
  }
}

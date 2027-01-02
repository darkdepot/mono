import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { monoHome } from "./mono-home.mjs";
import { test } from "./test-fixtures/shard.mjs";
import { runHostVerification, hostRunCheckout, removeHostCheckout, settleHostRun } from "./host-verification.mjs";
import {
  MIN_VOLUME_FREE_BYTES,
  createVerificationMount,
  mountVerificationVolume,
  releaseVerificationVolume,
  releaseWarmVerificationVolumes,
  createHostVerificationTemp,
  darwinUserTemp,
  detectWarmCacheKeepPatterns,
  hostVerificationSandbox,
  probeHostVerificationSandboxOnce,
  resetSandboxBootIdCache,
} from "./host-verification-sandbox.mjs";
import { verificationMount, verificationTemp } from "./decision-storage.mjs";
import { guardVerificationRoot, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import { tryDescriptorLock } from "./runtime.mjs";
import { checkVolumeProbe, usableHostVerificationSandbox, verifyFixture } from "./test-fixtures/host-verification-sandbox.mjs";

function layout(t, ownVolume = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-sandbox-"));
  const cleanup = guardVerificationRoot(root);
  let mount;
  t.after(() => {
    if (ownVolume) {
      releaseVerificationVolume(checkout);
      for (const file of [mount, checkout + ".sparseimage", checkout + ".mount"].filter(Boolean))
        assert.equal(fs.lstatSync(file, { throwIfNoEntry: false }), undefined, "volume cleanup incomplete: " + file);
    }
    cleanup();
  });
  const verification = path.join(root, "evidence", "verification");
  const checkout = path.join(verification, 'test"\\.checkout');
  const tempRoot = path.join(root, "mono-host-verify-test");
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(tempRoot);
  return {
    root, verification, checkout, tempRoot,
    mountPoint: (live = false) => (mount = live ? createVerificationMount([]) : fs.mkdtempSync(path.join(os.userInfo().homedir, ".mv"))),
  };
}

function mockTemp(t, real, uid = process.getuid()) {
  const stat = fs.statSync, resolve = fs.realpathSync, exec = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/getconf") return exec(bin, args, options);
    assert.deepEqual(args, ["DARWIN_USER_TEMP_DIR"]);
    if (real instanceof Error) throw real;
    return "/var/alias/T/\n";
  });
  syncBuiltinESMExports();
  t.mock.method(fs, "realpathSync", file => file === "/var/alias/T/" ? real : resolve(file));
  t.mock.method(fs, "statSync", (file, ...args) => file === real ? { isDirectory: () => true, uid } : stat(file, ...args));
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

const userTemp = "/private/var/folders/aa/b123/T";
for (const [label, value, uid, roots, error] of [
  ["getconf error", new Error("getconf failed"), undefined, [], /getconf failed/],
  ["unexpected shape", "/private/var/folders/aa/b123/C", undefined, [], /DARWIN_USER_TEMP_DIR/],
  ["wrong uid", userTemp, process.getuid() + 1, [], /owner/],
  ["nested registry", userTemp, undefined, [userTemp + "/registry"], /overlapping grants/],
  ["protected ancestor", userTemp, undefined, ["/private/var/folders"], /overlapping grants/],
]) test("macOS refuses before probing or launching: " + label, t => {
  const { checkout, tempRoot } = layout(t);
  mockTemp(t, value, uid);
  assert.throws(() => hostVerificationSandbox(checkout, tempRoot, "darwin", roots, { darwinUserTemp: true }), error);
});

test("macOS rejects a protected alias to the system temp before creating a profile", { skip: process.platform !== "darwin" }, t => {
  const { root, checkout, tempRoot } = layout(t);
  const shared = darwinUserTemp([root]);
  const alias = path.join(root, "registry");
  fs.symlinkSync(shared, alias);
  assert.throws(() => hostVerificationSandbox(checkout, tempRoot, "darwin", [alias], { darwinUserTemp: true }), /overlapping grants/);
});

test("macOS default profile stays tight without DARWIN_USER_TEMP_DIR (C11=A) and opt-in adds only validated user temp", t => {
  const { root, checkout, tempRoot } = layout(t);
  const alias = path.join(root, "temp-alias");
  fs.symlinkSync(tempRoot, alias);
  const realCheckout = JSON.stringify(fs.realpathSync(checkout));
  const realTemp = JSON.stringify(fs.realpathSync(tempRoot));

  const tight = hostVerificationSandbox(checkout, alias, "darwin");
  assert.equal(tight.command, "/usr/bin/sandbox-exec");
  assert.deepEqual(tight.args, ["-p", [
    "(version 1)",
    "(allow default)",
    "(deny file-write* file-link)",
    `(allow file-write* (subpath ${realCheckout}) (subpath ${realTemp}) (literal "/dev/null") (literal "/dev/tty") (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[^/]+)?$"))`,
    '(allow file-write* (literal "/dev/ptmx") (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    `(allow file-link (subpath ${realCheckout}) (subpath ${realTemp}))`,
    '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
  ].join("\n")]);

  mockTemp(t, userTemp);
  const optIn = hostVerificationSandbox(checkout, alias, "darwin", [], { darwinUserTemp: true });
  assert.equal(optIn.command, "/usr/bin/sandbox-exec");
  assert.deepEqual(optIn.args, ["-p", [
    "(version 1)",
    "(allow default)",
    "(deny file-write* file-link)",
    `(allow file-write* (subpath ${realCheckout}) (subpath ${realTemp}) (literal "/dev/null") (literal "/dev/tty") (subpath "${userTemp}"))`,
    '(allow file-write* (literal "/dev/ptmx") (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    `(deny file-write-unlink (require-all (subpath "${userTemp}") (vnode-type DIRECTORY)))`,
    `(allow file-link (subpath ${realCheckout}) (subpath ${realTemp}))`,
    '(deny file-write* file-link (regex #"^/private/var/folders/[^/]+/[^/]+/T/(.*/)?(mono-review-|mono-owner-|mono-second-voice-|owner-comments|source-comments|approval-comment|mono-qa-|mono-record-gates-|mono-shown-idea-|mono-claude-mcp-|mono-codex-mcp-|mono-deploy-|mono-pr-|ship-pr-body-)"))',
    '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
  ].join("\n")]);
});

test("Linux has four writable mounts and a read-only process filesystem", t => {
  const { root, checkout, tempRoot } = layout(t);
  const alias = path.join(root, "checkout-alias");
  fs.symlinkSync(checkout, alias);
  const { command, args } = hostVerificationSandbox(alias, tempRoot, "linux");
  const realCheckout = fs.realpathSync(checkout), realTemp = fs.realpathSync(tempRoot);
  assert.equal(path.basename(command), "bwrap");
  assert.deepEqual(args, [
    "--unshare-user", "--disable-userns", "--unshare-pid",
    "--ro-bind", "/", "/",
    "--proc", "/proc", "--remount-ro", "/proc",
    "--bind", realCheckout, realCheckout, "--bind", realTemp, realTemp,
    "--dev-bind", "/dev/null", "/dev/null", "--dev-bind", "/dev/tty", "/dev/tty",
    "--",
  ]);
});

test("fixture skips namespace ENOSPC while surfacing an unrelated disk error", t => {
  const { checkout, tempRoot } = layout(t);
  let stderr = "bwrap: Creating new namespace failed: No space left on device";
  const mock = t.mock.method(childProcess, "spawnSync", () => ({ status: 1, stderr }));
  syncBuiltinESMExports();
  try {
    const skips = [], fixture = { skip: reason => skips.push(reason) };
    assert.throws(() => usableHostVerificationSandbox(fixture, checkout, tempRoot, true), /Creating new namespace failed/);
    assert.equal(usableHostVerificationSandbox(fixture, checkout, tempRoot, false), null);
    assert.match(skips[0], /Creating new namespace failed: No space left on device/);
    stderr = "bwrap: Can't create directory: No space left on device";
    assert.throws(() => usableHostVerificationSandbox(fixture, checkout, tempRoot, false), /Can't create directory/);
    assert.equal(skips.length, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("host verification fails before running its command when the sandbox tool is missing", async t => {
  const { root, checkout, tempRoot } = layout(t);
  const sandbox = hostVerificationSandbox(checkout, tempRoot);
  const repo = path.join(root, "repo"), evidence = path.join(root, "evidence");
  const pins = path.join(root, "dispatch", "MONO-663-a1", "pins.json");
  fs.mkdirSync(repo);
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const head = git("rev-parse", "HEAD"), id = `preflight-collect:${head}:1`;
  const originalSpawn = childProcess.spawnSync;
  let probed = false, probeTemp;
  const mock = t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (command !== sandbox.command) return originalSpawn(command, args, options);
    assert.deepEqual(args.slice(-3), ["/bin/sh", "-c", ":"]);
    probed = true;
    probeTemp = options.env.TMPDIR;
    assert.equal(options.env.TMP, probeTemp);
    assert.equal(options.env.TEMP, probeTemp);
    return { error: Object.assign(new Error("fixture: executable absent"), { code: "ENOENT" }) };
  });
  syncBuiltinESMExports();
  try {
    const result = await runHostVerification({ command: process.execPath, args: ["-e", "console.log('verification command ran')"] }, repo, head, evidence, id, pins);
    assert.equal(probed, true);
    assert.equal(result.exitCode, 1);
    assert.ok(result.error.includes(path.basename(sandbox.command)));
    assert.match(result.error, /executable absent/);
    assert.equal(fs.readFileSync(result.log, "utf8"), result.error + "\n");
    assert.equal(fs.existsSync(hostRunCheckout(evidence, id)), false);
    assert.equal(fs.existsSync(probeTemp), false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    settleHostRun(evidence, id, pins);
  }
});

test("macOS default host verification stays outside APFS volumes (C11=A)", { skip: process.platform !== "darwin" }, async t => {
  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot)) return;
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const originalExec = childProcess.execFileSync;
  let hdiutilCalled = false;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin === "/usr/bin/hdiutil") hdiutilCalled = true;
    return originalExec(bin, args, options);
  });
  syncBuiltinESMExports();
  try {
    const log = await verifyFixture(root, repo, {
      command: process.execPath,
      args: ["-e", "console.log(JSON.stringify({ cwd: process.cwd(), tmp: process.env.TMPDIR }))"],
    }, { darwinUserTemp: false });
    assert.equal(hdiutilCalled, false, "default C11=A verification must not invoke hdiutil");
    const info = JSON.parse(log.trim());
    assert.ok(!info.cwd.startsWith("/Users/Shared/.mv"), info.cwd);
    assert.ok(!info.tmp.startsWith("/Users/Shared/.mv"), info.tmp);
    assert.ok(verificationTemp(info.tmp), info.tmp);
    assert.ok(info.tmp.length <= 28, info.tmp);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("macOS default host verification keeps nested decision-home and createHostVerificationTemp short and writable under Seatbelt", { skip: process.platform !== "darwin" }, async t => {
  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp: false })) return;
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "fixture");
  const deepParent = path.join(root, "mono-agent-workflow", "landing", "release-verification", "long-host-checkout-prefix-012345678901234567890123456789");
  fs.mkdirSync(deepParent, { recursive: true });
  const decisionHomeUrl = new URL("./test-fixtures/decision-home.mjs", import.meta.url).href;
  const sandboxUrl = new URL("./host-verification-sandbox.mjs", import.meta.url).href;
  const log = await verifyFixture(deepParent, repo, {
    command: process.execPath,
    args: [
      "--input-type=module",
      "-e",
      `import fs from "node:fs";
       import os from "node:os";
       import path from "node:path";
       import ${JSON.stringify(decisionHomeUrl)};
       import { createHostVerificationTemp } from ${JSON.stringify(sandboxUrl)};
       const nested = createHostVerificationTemp();
       const slugDir = path.join(os.tmpdir(), "mono809-check", ".linear/local-coding-worker/worktrees/mono");
       const slug = slugDir.replace(/[^a-zA-Z0-9]/gu, "-");
       fs.mkdirSync(path.join(os.tmpdir(), slug), { recursive: true });
       console.log(JSON.stringify({ cwdLen: process.cwd().length, tmp: process.env.TMPDIR, home: process.env.HOME, nested, slugLen: slug.length }));
       fs.rmSync(nested, { recursive: true, force: true });`,
    ],
  }, { darwinUserTemp: false });
  const info = JSON.parse(log.trim());
  assert.ok(info.cwdLen > 140, `expected long checkout path, got ${info.cwdLen}`);
  assert.ok(verificationTemp(info.tmp), info.tmp);
  assert.ok(verificationTemp(info.home), info.home);
  assert.ok(verificationTemp(info.nested), info.nested);
  assert.ok(info.slugLen < 120, `expected short Claude project slug, got ${info.slugLen}`);
});

test("Linux bwrap allows the checkout and private temp, and denies a neighboring write", { skip: process.platform !== "linux" && "Linux required for real bwrap" }, t => {
  const { verification, checkout, tempRoot } = layout(t);
  const sandbox = usableHostVerificationSandbox(t, checkout, tempRoot);
  if (!sandbox) return;
  const adjacent = path.join(verification, "another.log");
  const result = spawnSync(sandbox.command, [...sandbox.args, "/bin/sh", "-c",
    'set -e; printf checkout > allowed; printf temp > "$TMPDIR/allowed"; printf refused > "$1"', "sh", adjacent],
  { cwd: checkout, env: { ...process.env, TMPDIR: tempRoot }, encoding: "utf8" });
  assert.ok(result.status > 0, result.stderr);
  assert.ok(result.stderr.includes(adjacent), result.stderr);
  assert.match(result.stderr, /Read-only file system|Permission denied|Operation not permitted/);
  assert.equal(fs.readFileSync(path.join(checkout, "allowed"), "utf8"), "checkout");
  assert.equal(fs.readFileSync(path.join(tempRoot, "allowed"), "utf8"), "temp");
  assert.equal(fs.existsSync(adjacent), false);
});

test("host verification creates a fresh private temp subtree and grants only that subtree", t => {
  layout(t);
  const tempRoot = createHostVerificationTemp();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const systemTemp = fs.realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
  if (process.platform === "darwin" && !tempRoot.startsWith(systemTemp + "/"))
    assert.match(tempRoot, /^\/Users\/Shared\/(?:\.mv[A-Za-z0-9]{6}\/t\/[a-z0-9]{1,2}|\.mt[A-Za-z0-9]{6}(?:\/[a-z0-9]{1,2})?)$/);
  else assert.match(path.relative(systemTemp, tempRoot), /^v[A-Za-z0-9]{6}(?:\/v[A-Za-z0-9]{6})*$/);
  assert.equal(tempRoot, fs.realpathSync(tempRoot));
  assert.equal(fs.statSync(tempRoot).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(tempRoot), []);
  const longTmp = path.join(tempRoot, "long", "nested", "temporary-directory");
  fs.mkdirSync(longTmp, { recursive: true });
  const module = new URL("./host-verification-sandbox.mjs", import.meta.url).href;
  const nested = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { createHostVerificationTemp } from ${JSON.stringify(module)}; console.log(createHostVerificationTemp());`],
  { env: { ...process.env, TMPDIR: longTmp }, encoding: "utf8" }).trim();
  t.after(() => fs.rmSync(nested, { recursive: true, force: true }));
  assert.notEqual(nested, tempRoot);
  const expectedParent = verificationTemp(tempRoot) ?? (verificationMount(tempRoot) ? path.dirname(tempRoot) : tempRoot);
  assert.equal(path.dirname(nested), expectedParent,
    "a long nested TMPDIR keeps the new directory in the private run");
});

test("macOS sandbox permits checkout, temp and system ps but denies other writes by the command and its child", { skip: process.platform !== "darwin" && "macOS required for real sandbox-exec" }, t => {
  const { root, verification, checkout: staging, tempRoot: probe, mountPoint } = layout(t, true);
  const tight = usableHostVerificationSandbox(t, staging, probe, undefined, { darwinUserTemp: false });
  if (!tight) return;
  const localOptIn = usableHostVerificationSandbox(t, staging, probe, undefined, { darwinUserTemp: true });
  if (!localOptIn) return;
  const mount = mountPoint(true);
  const { checkout, tempRoot } = mountVerificationVolume(staging, mount);
  const siblingTemp = fs.mkdtempSync(path.join(root, "sibling-"));

  const sandbox = usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp: true });
  if (!sandbox) return;
  const shared = darwinUserTemp([root, siblingTemp]);
  const temporary = prefix => {
    const dir = fs.mkdtempSync(path.join(shared, prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const writable = temporary("swift-probe-");
  const legacy = ["mono-review-tree-", "mono-review-role-", "mono-review-diff-", "mono-review-undone-",
    "mono-owner-", "mono-second-voice-", "owner-comments", "source-comments", "approval-comment"].map(prefix => path.join(temporary(prefix), "verdict"));
  const nested = path.join(writable, "mono-owner-legacy");
  fs.mkdirSync(nested);
  legacy.push(path.join(nested, "verdict"));
  const cache = fs.realpathSync(execFileSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).trimEnd());
  assert.equal(path.dirname(cache), path.dirname(shared));
  assert.notEqual(cache, shared);
  const neighbor = path.join(cache, path.basename(writable));
  const parent = path.join(shared, "..", path.basename(writable));
  for (const file of [parent, neighbor]) assert.equal(fs.existsSync(file), false);
  const sibling = path.join(verification, "another.log");
  const workers = path.join(root, "workers.json"), pkg = path.join(root, "pinned-package.json");
  const otherEvidence = path.join(root, "attempt-b-evidence");
  fs.writeFileSync(workers, "registry bytes");
  fs.writeFileSync(pkg, "package bytes");
  fs.symlinkSync(path.dirname(verification), otherEvidence);
  const protectedFiles = [...legacy, path.join(otherEvidence, "other.json")];
  for (const file of protectedFiles) fs.writeFileSync(file, "block");
  const sentinel = path.join(siblingTemp, "sentinel");
  fs.writeFileSync(sentinel, "original sentinel");

  // Default tight profile (C11=A) must deny writing into DARWIN_USER_TEMP_DIR while permitting checkout/temp/ps.
  const tightDeny = spawnSync(tight.command, [...tight.args, process.execPath, "-e", `
    const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
    const [writable] = process.argv.slice(1);
    assert.throws(() => fs.writeFileSync(path.join(writable, "tight-denied"), "no"), { code: /^(EPERM|EACCES)$/ });
  `, writable], { cwd: staging, env: { ...process.env, TMPDIR: probe }, encoding: "utf8" });
  assert.equal(tightDeny.status, 0, tightDeny.stderr);
  assert.equal(fs.existsSync(path.join(writable, "tight-denied")), false);

  // Prepare an outside host directory to verify .TemporaryItems symlink redirection cannot escape the volume.
  const outsideTarget = path.join(root, "outside-ti-target");
  fs.mkdirSync(outsideTarget);
  const outsideFile = path.join(outsideTarget, "sentinel.txt");
  fs.writeFileSync(outsideFile, "host-untouched");

  const code = `
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const [sibling, workers, pkg, otherEvidence, siblingTemp, writable, parent, neighbor, mount, outsideTarget, ...protectedFiles] = process.argv.slice(1);
fs.writeFileSync("allowed", "checkout");
fs.writeFileSync(path.join(process.env.TMPDIR, "allowed"), "temp");
const isolated = fs.statSync(".").dev !== fs.statSync(writable).dev;
if (isolated) {
  fs.linkSync("allowed", "allowed-link");
  assert.equal(fs.readFileSync("allowed-link", "utf8"), "checkout");
}
assert.ok(execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).trim());
const child = spawnSync("/bin/sh", ["-c", 'printf refused > "$1"', "sh", sibling], { encoding: "utf8" });
assert.notEqual(child.status, 0);
assert.ok(child.stderr.includes(sibling), child.stderr);
assert.match(child.stderr, /Operation not permitted|Permission denied/);
fs.symlinkSync(process.cwd(), "replacement");
const denied = action => assert.throws(action, { code: /^(EPERM|EACCES)$/ });
const crossDevice = isolated ? action => assert.throws(action, { code: /^(EPERM|EACCES|EXDEV)$/ }) : denied;
denied(() => fs.renameSync(writable, writable + "-moved"));
if (isolated) {
  // Volume root and /Users/Shared stay closed; .TemporaryItems symlink cannot be modified, replaced, renamed or unlinked.
  denied(() => fs.writeFileSync(path.join(mount, "root-escape"), "no"));
  denied(() => fs.writeFileSync(path.join(path.dirname(mount), "shared-escape"), "no"));
  denied(() => fs.unlinkSync(path.join(mount, ".TemporaryItems")));
  denied(() => fs.renameSync(path.join(mount, ".TemporaryItems"), path.join(mount, ".TemporaryItems.bak")));
  denied(() => fs.renameSync("replacement", path.join(mount, ".TemporaryItems")));
  // Writing inside t/.ti through .TemporaryItems works normally, while redirecting t/.ti outside the volume is blocked by Seatbelt.
  fs.writeFileSync(path.join(mount, ".TemporaryItems", "ok"), "inside-volume");
  fs.unlinkSync(path.join(mount, ".TemporaryItems", "ok"));
  fs.rmSync(path.join(process.env.TMPDIR, ".ti"), { recursive: true });
  fs.symlinkSync(outsideTarget, path.join(process.env.TMPDIR, ".ti"));
  denied(() => fs.writeFileSync(path.join(mount, ".TemporaryItems", "escaped"), "no"));
  for (const dir of [process.cwd(), process.env.TMPDIR]) {
    const source = path.join(dir, "allowed"), alias = path.join(dir, "second-name");
    fs.linkSync(source, alias);
    const count = fs.statSync(source).nlink;
    crossDevice(() => fs.linkSync(source, path.join(writable, "new-link")));
    crossDevice(() => fs.renameSync(alias, path.join(writable, "moved-link")));
    assert.equal(fs.statSync(source).nlink, count);
    fs.unlinkSync(alias);
  }
}
const userFile = path.join(writable, "system");
fs.writeFileSync(userFile, "swift");
crossDevice(() => fs.linkSync(userFile, "user-temp-link"));
denied(() => fs.linkSync(userFile, path.join(writable, "linked-in-system-temp")));
for (const file of [parent, neighbor]) denied(() => fs.writeFileSync(file, "escape", { flag: "wx" }));
for (const file of protectedFiles) {
  denied(() => fs.writeFileSync(file, "approve"));
  crossDevice(() => fs.linkSync(file, "legacy-link"));
  crossDevice(() => fs.linkSync("allowed", file + ".link"));
}
crossDevice(() => fs.renameSync("replacement", otherEvidence));
denied(() => fs.writeFileSync(workers, "replacement registry"));
denied(() => fs.writeFileSync(pkg, "replacement package"));
denied(() => fs.writeFileSync(path.join(siblingTemp, "denied"), "sibling write"));
crossDevice(() => fs.linkSync(workers, "protected-link"));
crossDevice(() => fs.linkSync(path.join(siblingTemp, "sentinel"), path.join(process.env.TMPDIR, "protected-link")));
`;
  // Still require EPERM/EACCES on the same device for every old denial.
  // Repeat on the isolated volume, where the kernel may return EXDEV first.
  for (const [profile, cwd, tmp] of [[localOptIn, staging, probe], [sandbox, checkout, tempRoot]]) {
    const result = spawnSync(profile.command, [...profile.args, process.execPath, "-e", code, sibling, workers, pkg, otherEvidence, siblingTemp,
      writable, parent, neighbor, mount, outsideTarget, ...protectedFiles], { cwd, env: { ...process.env, TMPDIR: tmp }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.readFileSync(path.join(checkout, "allowed"), "utf8"), "checkout");
  assert.equal(fs.readFileSync(path.join(tempRoot, "allowed"), "utf8"), "temp");
  assert.equal(fs.readFileSync(path.join(writable, "system"), "utf8"), "swift");
  assert.equal(fs.statSync(path.join(writable, "system")).nlink, 1);
  assert.equal(fs.existsSync(path.join(writable, "linked-in-system-temp")), false);
  for (const name of ["new-link", "moved-link"]) assert.equal(fs.existsSync(path.join(writable, name)), false);
  assert.equal(fs.statSync(path.join(checkout, "allowed")).nlink, 2);
  assert.equal(fs.statSync(path.join(tempRoot, "allowed")).nlink, 1);
  for (const file of [parent, neighbor]) assert.equal(fs.existsSync(file), false);
  for (const file of protectedFiles) {
    assert.equal(fs.readFileSync(file, "utf8"), "block");
    assert.equal(fs.statSync(file).nlink, 1);
    assert.equal(fs.existsSync(file + ".link"), false);
  }
  assert.equal(fs.statSync(pkg).nlink, 1);
  assert.equal(fs.existsSync(sibling), false);
  assert.deepEqual(fs.readdirSync(siblingTemp), ["sentinel"]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "original sentinel");
  assert.equal(fs.statSync(sentinel).nlink, 1);
  assert.equal(fs.statSync(workers).nlink, 1);
  assert.equal(fs.readlinkSync(otherEvidence), path.dirname(verification));
  assert.equal(fs.readFileSync(workers, "utf8"), "registry bytes");
  assert.equal(fs.readFileSync(pkg, "utf8"), "package bytes");
  assert.equal(fs.readlinkSync(path.join(mount, ".TemporaryItems")), "t/.ti");
  assert.equal(fs.existsSync(path.join(outsideTarget, "escaped")), false);
  // Release the volume while t/.ti is a symlink to outsideTarget and verify cleanup does not follow symlinks.
  releaseVerificationVolume(staging);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "host-untouched");
  assert.equal(fs.statSync(outsideFile).nlink, 1);
});

test("SwiftPM builds and runs XCTest through the macOS host gate", { skip: process.platform !== "darwin" }, async t => {
  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp: true })) return;
  const repo = path.join(root, "swift");
  for (const folder of ["Sources/Example", "Tests/ExampleTests"]) fs.mkdirSync(path.join(repo, folder), { recursive: true });
  fs.writeFileSync(path.join(repo, "Package.swift"), `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "Example", targets: [
  .target(name: "Example"), .testTarget(name: "ExampleTests", dependencies: ["Example"])
])
`);
  fs.writeFileSync(path.join(repo, "Sources/Example/Value.swift"), "public let value = 42\n");
  fs.writeFileSync(path.join(repo, "Tests/ExampleTests/ValueTests.swift"), `import Foundation
import XCTest
import Example
final class ValueTests: XCTestCase {
  func testValue() { XCTAssertEqual(Example.value, 42) }

  func testPrivateTempLink() throws {
    let manager = FileManager.default
    let tmp = try XCTUnwrap(ProcessInfo.processInfo.environment["TMPDIR"])
    print("Swift TMPDIR", tmp, "Foundation", manager.temporaryDirectory.path)
    let root = URL(fileURLWithPath: tmp).appendingPathComponent(UUID().uuidString)
    try manager.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? manager.removeItem(at: root) }
    let source = root.appendingPathComponent("clip")
    let link = root.appendingPathComponent("weight.bin.part")
    let bytes = Data([2, 7, 9])
    try bytes.write(to: source)
    try manager.linkItem(at: source, to: link)
    XCTAssertEqual(try Data(contentsOf: link), bytes)
    let attributes = try manager.attributesOfItem(atPath: source.path)
    XCTAssertEqual(attributes[.referenceCount] as? Int, 2)
  }
}
`);
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Swift package");
  const log = await verifyFixture(root, repo, {
    command: "/bin/sh",
    args: [
      "-ec",
      'unset NODE_TEST_CONTEXT; "$0" --input-type=module -e "$1"; ' +
      'export HOME="$TMPDIR" CLANG_MODULE_CACHE_PATH="$TMPDIR/modules"; ' +
      '/usr/bin/swift package --disable-sandbox dump-package >/dev/null; /usr/bin/swift test --disable-sandbox',
      process.execPath,
      `import { checkVolumeProbe } from ${JSON.stringify(new URL("./test-fixtures/host-verification-sandbox.mjs", import.meta.url))};
        console.log('checked private Claude paths', await checkVolumeProbe());`,
    ],
  }, { darwinUserTemp: true });
  assert.match(log, /checked private Claude paths .*\/t\/[a-z0-9]{1,2}\b/, log);
  assert.match(log, /testValue.*passed/);
  assert.match(log, /testPrivateTempLink.*passed/);
  const paths = log.match(/Swift TMPDIR (.+\/\.mv[A-Za-z0-9]{6}\/t)\/? Foundation .+/);
  assert.equal(path.dirname(path.dirname(paths?.[1] ?? "")), "/Users/Shared", log);
  assert.ok(paths, log);
  t.diagnostic(paths[0]);
});

test("macOS opt-in verification runs in parallel outside the verification disk queue", { skip: process.platform !== "darwin" }, async t => {
  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp: true })) return;
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "queue check");
  const queue = path.join(monoHome(fs.realpathSync(os.userInfo().homedir)), "verification-disk-queue");
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const log = await verifyFixture(root, repo, {
    command: process.execPath,
    args: [
      "--input-type=module",
      "-e",
      `import fs from "node:fs"; import { tryDescriptorLock } from ${JSON.stringify(runtime)};
       const fd = fs.openSync(${JSON.stringify(queue)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
       try { if (!tryDescriptorLock(fd, { exclusive: true })) throw new Error("queue held during verification"); console.log("queue-free-during-verification"); }
       finally { fs.closeSync(fd); }`,
    ],
  }, { darwinUserTemp: true });
  assert.match(log, /queue-free-during-verification/);
});

test("protected files reject snapshot links, peer grants and macOS case aliases", async t => {
  const { protectedInput, protectedLocation, decisionRoots, workerGrants } = await import("./decision-storage.mjs");
  const { root, checkout, tempRoot } = layout(t);
  const grant = path.join(root, "Grant");
  fs.mkdirSync(grant);
  assert.throws(() => protectedLocation(tempRoot, "private host verification volume", [root]), /overlapping grants/);
  for (const name of ["history", "dispatch"]) fs.symlinkSync(checkout, path.join(root, name));
  assert.throws(() => protectedLocation(path.join(root, "history"), "evidenceRoot/history", []), /history.*without symlinks/);
  assert.throws(() => protectedLocation(path.join(root, "dispatch", "next"), "snapshot", []), /without symlinks/);
  const approval = path.join(checkout, "approval.md");
  fs.writeFileSync(approval, "fixture");
  assert.equal(protectedInput(checkout, "snapshot", [grant], true), checkout);
  fs.linkSync(approval, path.join(grant, "other"));
  assert.throws(() => protectedInput(checkout, "snapshot", [grant], true), /single-link/);
  fs.unlinkSync(approval);
  fs.symlinkSync(path.join(grant, "other"), approval);
  assert.throws(() => protectedInput(checkout, "snapshot", [grant], true), /overlapping grants|single-link|without symlinks/);
  const { service, trees } = decisionRoots();
  const products = path.join(root, "products"), own = path.join(products, "own");
  fs.mkdirSync(products, { recursive: true });
  registerFixtureCatalog(products, { t });
  for (const product of [path.join(monoHome(), "orchestrator/peer"), path.join(products, "legacy")]) {
    fs.mkdirSync(product, { recursive: true });
    try {
      const otherEvidence = path.join(root, "other-evidence");
      fs.writeFileSync(path.join(product, "workers.json"), JSON.stringify({
        peer: { workerWritableRoots: [trees, tempRoot, path.join(otherEvidence, "remark-checks")] },
      }), { flag: "wx" });
      const grants = workerGrants(own);
      assert.throws(() => decisionRoots(grants), /overlapping grants/);
      assert.throws(() => protectedLocation(tempRoot, "private host verification volume", grants), /overlapping grants/);
      assert.throws(() => protectedLocation(path.join(otherEvidence, "remark-checks"), "evidenceRoot/remark-checks", grants), /overlapping grants/);
    } finally { fs.rmSync(product, { recursive: true }); }
  }
  const registry = path.join(own, "workers.json");
  fs.mkdirSync(own);
  const otherFile = path.join(root, "other-file");
  fs.writeFileSync(otherFile, "unrelated");
  fs.symlinkSync(otherFile, path.join(products, "non-product"));
  assert.doesNotThrow(() => workerGrants(own));
  fs.symlinkSync(approval, registry);
  assert.throws(() => workerGrants(own), /symlink/);
  fs.unlinkSync(registry);
  const evidence = path.join(root, "peer-evidence");
  fs.writeFileSync(registry, JSON.stringify({ active: { evidenceRoot: evidence } }));
  assert.throws(() => workerGrants(path.join(products, "new"), { proposed: [path.join(evidence, "remark-checks")] }), /evidenceRoot.*overlapping grants/);
  fs.writeFileSync(registry, JSON.stringify({ "MONO-99": { issue: "MONO-99", attempt: 1 } }));
  const archive = path.join(own, "dispatch", "MONO-99-a1");
  fs.mkdirSync(archive, { recursive: true });
  fs.writeFileSync(path.join(archive, "pins.json"), JSON.stringify({ evidenceRoot: evidence }));
  const admit = g => workerGrants(path.join(products, "new"), { proposed: [g] });
  assert.throws(() => admit(path.join(evidence, "history")), /evidenceRoot.*overlapping grants/);
  assert.doesNotThrow(() => admit(otherFile));
  fs.writeFileSync(registry, "[]");
  assert.throws(() => workerGrants(own), /invalid registry/);
  fs.writeFileSync(registry, JSON.stringify({ "MONO-99": { issue: "MONO-99", attempt: 1 } }));
  fs.symlinkSync(own, path.join(products, "alias"));
  assert.throws(() => workerGrants(own), /worker registry.*without symlinks/);
  fs.unlinkSync(path.join(products, "alias"));
  const savedRegistry = fs.readFileSync(registry, "utf8");
  fs.unlinkSync(registry);
  assert.throws(() => workerGrants(own, { productsRoot: root }), /under absolute --products-root/);
  registerFixtureCatalog(path.dirname(tempRoot), { t });
  fs.writeFileSync(path.join(tempRoot, "workers.json"), JSON.stringify({ fixture: { workerWritableRoots: [service] } }));
  assert.throws(() => decisionRoots(workerGrants(tempRoot)), /overlapping grants/);
  if (process.platform !== "darwin") return;
  for (const dir of ["/private/tmp", "/tmp"]) assert.throws(() =>
    protectedLocation(path.join(dir, "mono-evidence"), "evidenceRoot", ["/private/tmp"]), /overlapping grants/);
  fs.writeFileSync(registry, savedRegistry);
  fs.writeFileSync(path.join(archive, "pins.json"), JSON.stringify({ evidenceRoot: "/private/tmp/retired" }));
  assert.throws(() => admit(otherFile), /evidenceRoot.*overlapping grants/);
  fs.unlinkSync(registry);
  const file = path.join(grant, "judgment.json");
  fs.writeFileSync(file, "{}");
  assert.throws(() => protectedInput(file, "judgmentFile", [path.join(root, "gRANT")]), /overlapping grants/);
  // The pinned 0.75.0 outer sandbox cannot write here. The real directory
  // and a prospective child must both be rejected before any creation.
  const shared = darwinUserTemp();
  for (const label of ["--snapshot", "judgmentFile", "evidenceRoot", "orchestrator root"])
    for (const target of [shared, path.join(shared, "mono-storage-test")])
      assert.throws(() => protectedInput(target, label, [], true), /DARWIN_USER_TEMP_DIR/);
});

test("nested Claude probes fit the private mount regardless of account length", { skip: process.platform !== "darwin" }, async t => {
  const home = "/Users/" + "long-account-name".repeat(5);
  t.mock.method(os, "userInfo", () => ({ homedir: home }));
  const temp = "/Users/Shared/.mvABC123/t";
  const resolve = fs.realpathSync;
  t.mock.method(fs, "realpathSync", file => file === os.tmpdir() ? temp + "/long/nested" : resolve(file));
  let collisions = 36;
  t.mock.method(fs, "mkdirSync", (dir, options) => {
    assert.equal(path.dirname(dir), temp);
    assert.equal(options.mode, 0o700);
    if (collisions-- > 0) throw Object.assign(new Error("busy"), { code: "EEXIST" });
  });
  const root = createHostVerificationTemp();
  t.mock.restoreAll();
  await checkVolumeProbe(root);
});

test("macOS sandbox opens its own pseudo-terminal in both profiles but cannot write to a foreign one", {
  skip: process.platform !== "darwin" && "macOS only",
}, async t => {
  const { checkout, tempRoot } = layout(t);
  // script(1) ships with macOS and runs a command on a new terminal. This one, outside the sandbox, stays open.
  const holder = childProcess.spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/sh", "-c", "tty; exec sleep 120"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => holder.kill());
  let foreign = "";
  for await (const chunk of holder.stdout) if (/\n/.test(foreign += chunk)) break;
  foreign = foreign.match(/\/dev\/ttys\d+/)[0];
  fs.writeFileSync(foreign, "");
  for (const darwinUserTemp of [false, true]) {
    const sandbox = usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp });
    if (!sandbox) return;
    const run = spawnSync(sandbox.command, [...sandbox.args, "/usr/bin/script", "-q", "/dev/null", "/bin/sh", "-c",
      'printf own-terminal > "$(tty)"; printf "" > "$1" && printf leaked', "sh", foreign],
    { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const output = run.stdout + run.stderr;
    assert.match(output, /own-terminal/, `own terminal, darwinUserTemp ${darwinUserTemp}: ${output}`);
    assert.ok(output.includes(`${foreign}: Operation not permitted`), `foreign terminal, darwinUserTemp ${darwinUserTemp}: ${output}`);
    assert.doesNotMatch(output, /leaked/);
  }
});

test("macOS shared filesystem never allows file-link before the private volume has been isolated", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout, tempRoot } = layout(t);
  const shared = darwinUserTemp();
  if (fs.statSync(shared).dev === fs.statSync(checkout).dev)
    assert.doesNotMatch(hostVerificationSandbox(checkout, tempRoot, "darwin", [], { darwinUserTemp: true }).args[1], /\(allow file-link /);
  const parent = path.dirname(checkout);
  assert.throws(() => createVerificationMount(["/Users/Shared"]), /overlapping grants/);
  // workspace-write includes /tmp even when no explicit grant names it.
  const resolve = fs.realpathSync;
  const alias = t.mock.method(fs, "realpathSync", file => file === "/Users/Shared" ? "/private/tmp" : resolve(file));
  const mkdir = t.mock.method(fs, "mkdtempSync", () => assert.fail("attempted to create a mount under /tmp"));
  assert.throws(() => createVerificationMount([]), /private host verification volume.*overlapping grants/);
  mkdir.mock.restore();
  alias.mock.restore();
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  assert.throws(() => createVerificationMount(["/private/tmp", "/Users"]), /overlapping grants/);
  const mount = fs.mkdtempSync(path.join(parent, ".mv"));
  const original = childProcess.execFileSync, image = checkout + ".sparseimage", seen = [];
  // As on GitHub macOS: the first create fails busy and leaves its image attached.
  let listed = false;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
    seen.push(args[0] === "detach" ? args.at(-1) : args[0]);
    if (args[0] === "create") {
      fs.writeFileSync(args.at(-1), "empty fixture");
      if (seen.filter(step => step === "create").length === 1) { listed = true; throw new Error("hdiutil: create failed - Resource busy"); }
    } else if (args[0] === "info") return '<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>' + (listed ?
      `<dict><key>image-path</key><string>${image}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk96</string></dict></array></dict>` : "") +
      "</array></dict></plist>";
    else if (args[0] === "detach") { assert.equal(args.at(-1), "/dev/disk96"); listed = false; }
    else assert.equal(args[0], "attach");
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => mountVerificationVolume(checkout, mount), /not isolated/);
    // The busy create's image is detached by its listed device, then created again.
    assert.deepEqual(seen.filter(step => step !== "info"), ["create", "/dev/disk96", "create", "attach"]);
    for (const file of [mount, image, checkout + ".mount"]) assert.equal(fs.existsSync(file), false);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("mountVerificationVolume refuses low disk space before touching disk queue or hdiutil", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage", record = checkout + ".mount";
  t.mock.method(fs, "statfsSync", () => ({ bavail: 100, bsize: 4096 }));
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    assert.notEqual(bin, "/usr/bin/hdiutil", "hdiutil must not run when disk space is insufficient");
    return original(bin, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => mountVerificationVolume(checkout, mount), /insufficient disk space for host verification volume/);
    assert.ok(MIN_VOLUME_FREE_BYTES >= 1024 * 1024 * 1024);
    for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), false, file);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("a second busy create keeps both causes and waits for the disk queue holder", {
  skip: process.platform !== "darwin" && "macOS only",
}, async t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage";
  const queue = path.join(monoHome(fs.realpathSync(parent)), "verification-disk-queue");
  fs.mkdirSync(queue, { recursive: true });
  const released = path.join(parent, "holder-released");
  // Another Mono process holds the queue and exits without closing it.
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const holder = childProcess.spawn(process.execPath, ["--input-type=module", "-e",
    `import fs from 'node:fs'; import { tryDescriptorLock } from ${JSON.stringify(runtime)};
     const fd = fs.openSync(${JSON.stringify(queue)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
     if (!tryDescriptorLock(fd, { exclusive: true })) process.exit(3);
     process.stdout.write('held');
     setTimeout(() => { fs.writeFileSync(${JSON.stringify(released)}, ''); process.exit(0); }, 700);`], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise(resolve => holder.on("exit", resolve));
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", reject); });
  const original = childProcess.execFileSync, seen = [];
  let listed = false, waited = false;
  const held = () => {
    const fd = fs.openSync(queue, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { return !tryDescriptorLock(fd, { exclusive: true }); } finally { fs.closeSync(fd); }
  };
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
    // The holder only marks its release right before it exits.
    if (!waited) { assert.ok(fs.existsSync(released), "a disk step ran while another process held the queue"); waited = true; }
    // The queue stays held by this process for the whole disk step.
    assert.equal(held(), true, "disk step ran outside the queue");
    // hdiutil inherits the queue descriptor while it runs.
    assert.equal(options.stdio.length, 4);
    seen.push(args[0] === "detach" ? args.at(-1) : args[0]);
    if (args[0] === "create") {
      fs.writeFileSync(args.at(-1), "empty fixture");
      if (seen.filter(step => step === "create").length === 1) { listed = true; throw new Error("hdiutil: create failed - Resource busy"); }
      throw new Error("second failure");
    }
    if (args[0] === "info") return '<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>' + (listed ?
      `<dict><key>image-path</key><string>${image}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk96</string></dict></array></dict>` : "") +
      "</array></dict></plist>";
    assert.equal(args[0], "detach");
    listed = false;
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => mountVerificationVolume(checkout, mount), /create failed - Resource busy[^]*second failure/);
    assert.equal(await exited, 0);
    assert.equal(waited, true);
    assert.deepEqual(seen.filter(step => step !== "info"), ["create", "/dev/disk96", "create"]);
    for (const file of [mount, image, checkout + ".mount"]) assert.equal(fs.existsSync(file), false, file);
    // The queue folder stays and is free again.
    const fd = fs.openSync(queue, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { assert.equal(tryDescriptorLock(fd, { exclusive: true }), true); } finally { fs.closeSync(fd); }
  } finally { holder.kill(); t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("a busy create whose stuck image cannot detach keeps image and recovery record intact", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage", record = checkout + ".mount";
  t.mock.method(Atomics, "wait", () => "timed-out");
  const original = childProcess.execFileSync;
  let detaches = 0;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
    if (args[0] === "create") {
      fs.writeFileSync(args.at(-1), "stuck fixture");
      throw new Error("hdiutil: create failed - Resource busy");
    }
    if (args[0] === "info") return '<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>' +
      `<dict><key>image-path</key><string>${image}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk96</string></dict></array></dict>` +
      "</array></dict></plist>";
    assert.equal(args[0], "detach");
    detaches++;
    throw new Error("detach permanently busy");
  });
  syncBuiltinESMExports();
  try {
    let failure;
    try { mountVerificationVolume(checkout, mount); } catch (error) { failure = error; }
    assert.equal(detaches, 30, "detach must not run a second 30-retry loop in cleanup");
    assert.match(failure?.message ?? "", /create failed - Resource busy[^]*detach permanently busy[^]*still attached as \/dev\/disk96/);
    assert.equal(failure?.volumeCleanupFailed, true);
    for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), true, file);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  fs.rmSync(image); fs.unlinkSync(record); fs.rmdirSync(mount);
});

test("disk queue is freed immediately after holder process crashes with SIGKILL", {
  skip: process.platform !== "darwin" && "macOS only",
}, async t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  const queue = path.join(monoHome(fs.realpathSync(parent)), "verification-disk-queue");
  fs.mkdirSync(queue, { recursive: true });
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const holder = childProcess.spawn(process.execPath, ["--input-type=module", "-e",
    `import fs from 'node:fs'; import { tryDescriptorLock } from ${JSON.stringify(runtime)};
     const fd = fs.openSync(${JSON.stringify(queue)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
     if (!tryDescriptorLock(fd, { exclusive: true })) process.exit(3);
     process.stdout.write('held'); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", reject); });
  const exited = new Promise(resolve => holder.once("exit", resolve));
  holder.kill("SIGKILL");
  await exited;
  const fd = fs.openSync(queue, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { assert.equal(tryDescriptorLock(fd, { exclusive: true }), true); }
  finally { fs.closeSync(fd); }
});

test("a disk queue timeout before create waits once and leaves no recovery record", {
  skip: process.platform !== "darwin" && "macOS only",
}, async t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage";
  const queue = path.join(monoHome(fs.realpathSync(parent)), "verification-disk-queue");
  fs.mkdirSync(queue, { recursive: true });
  // Another Mono process holds the queue for the whole test.
  const runtime = new URL("./runtime.mjs", import.meta.url).href;
  const holder = childProcess.spawn(process.execPath, ["--input-type=module", "-e",
    `import fs from 'node:fs'; import { tryDescriptorLock } from ${JSON.stringify(runtime)};
     const fd = fs.openSync(${JSON.stringify(queue)}, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
     if (!tryDescriptorLock(fd, { exclusive: true })) process.exit(3);
     process.stdout.write('held'); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { holder.stdout.once("data", resolve); holder.once("exit", reject); });
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    assert.notEqual(bin, "/usr/bin/hdiutil", "a disk step ran outside the queue");
    return original(bin, args, options);
  });
  syncBuiltinESMExports();
  // Each clock read is 16 minutes after the previous one: every queue entry times out at once.
  let clock = 0, failure;
  const now = t.mock.method(Date, "now", () => (clock++) * 16 * 60 * 1000);
  try {
    try { mountVerificationVolume(checkout, mount); } catch (error) { failure = error; }
    now.mock.restore();
    assert.match(failure?.message ?? "", /still held after 15 minutes/);
    // Cleanup does not wait for the queue a second time: no image was created.
    assert.equal(failure.message.match(/still held/g).length, 1, failure.message);
    for (const file of [mount, image, checkout + ".mount"]) assert.equal(fs.existsSync(file), false, file);
  } finally { holder.kill(); t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("release frees a device that stays busy for nine retries and is free on the tenth", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage", record = checkout + ".mount";
  fs.writeFileSync(image, "empty fixture");
  fs.writeFileSync(record, mount, { mode: 0o600 });
  // As in MONO-908 on GitHub macOS: the volume is already unmounted, the device stays busy and frees
  // 17.6 s later after nine refusals. The pauses themselves are skipped here.
  t.mock.method(Atomics, "wait", () => "timed-out");
  let attached = true, detaches = 0;
  const original = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
    if (args[0] === "info") return '<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>' +
      (attached ? `<dict><key>image-path</key><string>${image}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk96</string></dict></array></dict>` : "") +
      "</array></dict></plist>";
    assert.deepEqual(args, ["detach", "-force", "/dev/disk96"]);
    if (++detaches < 10) throw new Error('hdiutil: couldn\'t eject "disk96" - Resource busy');
    attached = false;
  });
  syncBuiltinESMExports();
  try {
    releaseVerificationVolume(checkout);
    assert.equal(detaches, 10);
    for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), false, file);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("release recognizes /var vs /private/var and /System/Volumes/Data image spellings and preserves files on detach failure", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { root, checkout } = layout(t);
  const parent = path.dirname(checkout);
  const realDir = fs.realpathSync(parent);
  const baseImage = path.basename(checkout) + ".sparseimage";
  const realImage = path.join(realDir, baseImage);
  const aliasDir = path.join(root, "var-alias");
  fs.symlinkSync(parent, aliasDir);
  const cases = [
    { listed: path.join(aliasDir, baseImage), mockVarDir: null },
    { listed: path.join("/var/mono-spell", baseImage), mockVarDir: "/var/mono-spell" },
  ];
  if (realImage.startsWith("/Users/")) cases.push({ listed: "/System/Volumes/Data" + realImage, mockVarDir: null });
  if (/^\/private\/(?:var|tmp)\//.test(realImage)) cases.push({ listed: realImage.slice("/private".length), mockVarDir: null });
  for (const item of cases) {
    t.mock.method(os, "userInfo", () => ({ homedir: parent }));
    const mount = fs.mkdtempSync(path.join(parent, ".mv"));
    const image = checkout + ".sparseimage", record = checkout + ".mount";
    fs.writeFileSync(image, "fixture");
    fs.writeFileSync(record, mount, { mode: 0o600 });
    t.mock.method(Atomics, "wait", () => "timed-out");
    if (item.mockVarDir) {
      const originalRealpath = fs.realpathSync;
      t.mock.method(fs, "realpathSync", (file, ...args) => file === item.mockVarDir ? realDir : originalRealpath(file, ...args));
    }
    const original = childProcess.execFileSync;
    let detaches = 0;
    t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
      if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
      if (args[0] === "info") return '<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>' +
        `<dict><key>image-path</key><string>${item.listed}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk95</string></dict></array></dict>` +
        "</array></dict></plist>";
      detaches++;
      throw new Error("still busy");
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => releaseVerificationVolume(checkout), /still attached as \/dev\/disk95, volume unmounted at its mount point/);
      assert.equal(detaches, 30);
      for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), true, file);
    } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
    fs.rmSync(image); fs.unlinkSync(record); fs.rmdirSync(mount);
  }
});

// Real images: hdiutil keeps the path an image was attached with, even after its folder is renamed or deleted.
test("release ignores an attached image from a deleted folder and still finds its own image after its folder is renamed", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout } = layout(t);
  // A unique name: other checkouts on this Mac compare their images by file name first.
  const parent = fs.realpathSync(path.dirname(checkout)), volume = "stale-" + process.pid;
  const name = volume + ".sparseimage";
  const hdiutil = (...args) => childProcess.execFileSync("/usr/bin/hdiutil", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const attach = folder => {
    fs.mkdirSync(folder);
    hdiutil("create", "-type", "SPARSE", "-layout", "NONE", "-size", "10m", path.join(folder, name));
    const device = hdiutil("attach", "-nomount", path.join(folder, name)).trim().split(/\s+/)[0];
    t.after(() => { if (listed(device)) hdiutil("detach", "-force", device); });
    return device;
  };
  const listed = device => new RegExp(`^${device}\\s`, "m").test(hdiutil("info"));
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));

  const foreign = attach(path.join(parent, "deleted"));
  fs.rmSync(path.join(parent, "deleted"), { recursive: true });
  const own = attach(path.join(parent, "before"));
  fs.renameSync(path.join(parent, "before"), path.join(parent, "after"));
  const base = path.join(parent, "after", volume);
  const mount = fs.mkdtempSync(path.join(parent, ".mv"));
  fs.writeFileSync(base + ".mount", mount, { mode: 0o600 });

  releaseVerificationVolume(base);
  assert.equal(listed(own), false, "the own image is detached under its old folder name");
  assert.equal(listed(foreign), true, "the image of another checkout stays attached");
  for (const file of [mount, base + ".sparseimage", base + ".mount"]) assert.equal(fs.existsSync(file), false, file);
});

test("release keeps the image and its record when hdiutil lists an unresolvable spelling or invalid device", {
  skip: process.platform !== "darwin" && "macOS only",
}, t => {
  const { checkout } = layout(t);
  const parent = path.dirname(checkout);
  t.mock.method(os, "userInfo", () => ({ homedir: parent }));
  const mount = fs.mkdtempSync(path.join(parent, ".mv")), image = checkout + ".sparseimage", record = checkout + ".mount";
  fs.writeFileSync(image, "empty fixture");
  fs.writeFileSync(record, mount, { mode: 0o600 });
  // hdiutil names a file of this name through a folder that no longer resolves.
  const listed = path.join(parent, "gone", path.basename(image));
  const original = childProcess.execFileSync, seen = [];
  let mode = "unresolvable";
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin !== "/usr/bin/hdiutil") return original(bin, args, options);
    seen.push(args[0]);
    assert.equal(args[0], "info", "a disk step ran for an image of unknown identity or invalid device");
    const entry = mode === "unresolvable"
      ? `<dict><key>image-path</key><string>${listed}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk96</string></dict></array></dict>`
      : `<dict><key>image-path</key><string>${image}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/rdisk-bad</string></dict></array></dict>`;
    return `<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>${entry}</array></dict></plist>`;
  });
  t.mock.method(Atomics, "wait", () => "timed-out");
  syncBuiltinESMExports();
  try {
    assert.throws(() => releaseVerificationVolume(checkout), /identity unknown/);
    assert.deepEqual(seen, ["info"]);
    for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), true, file);
    mode = "bad-device";
    assert.throws(() => releaseVerificationVolume(checkout), /still attached as \/dev\/rdisk-bad, volume unmounted at its mount point/);
    for (const file of [mount, image, record]) assert.equal(fs.existsSync(file), true, file);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  fs.rmSync(image); fs.unlinkSync(record); fs.rmdirSync(mount);
});

// Exercise node:test teardown and the independent decision-home exit hook
// in a child. Only disk commands and the device number are simulated.
for (const ownVolume of [true, false]) for (const outcome of ["success", "early exit", "foreign volume", "detach error", "stuck image", "freed in pause", "two listings", "other spelling"]) {
  const name = "AE8 teardown " + (ownVolume ? "owned" : "gate") + " volume " + outcome;
  test(name, { skip: process.platform !== "darwin" && "Darwin volume lifecycle" }, t => {
    if (!process.env.MONO_VOLUME_WITNESS) {
      const witness = path.join(os.tmpdir(), name + ".json");
      const env = { ...process.env, MONO_VOLUME_WITNESS: witness };
      delete env.NODE_TEST_CONTEXT;
      const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=^" + name + "$",
        import.meta.filename], { env, encoding: "utf8" });
      const output = run.stdout + run.stderr;
      assert.equal(run.status, ["success", "stuck image", "freed in pause", "other spelling"].includes(outcome) ? 0 : 1, output);
      // The refusal says whether the volume is still mounted on its mount point.
      if (outcome === "detach error") assert.match(output, /volume still mounted at its mount point/);
      if (outcome === "two listings") assert.match(output, /volume unmounted at its mount point/);
      if (!["success", "stuck image", "freed in pause", "other spelling"].includes(outcome)) assert.match(output,
        outcome === "early exit" ? /early failure/ : outcome === "foreign volume" ? /identity changed/
          : outcome === "two listings" ? /Resource busy[^]*still attached as \/dev\/disk97, \/dev\/disk98/ : /mock busy/);
      const { paths, rootInode, calls } = JSON.parse(fs.readFileSync(witness, "utf8"));
      // A busy eject is retried only on the device listed for this image after the pause: 30 times, then it is kept.
      // A device freed during the pause is not touched.
      // hdiutil may list the image through another spelling of its folder: it is still this image.
      assert.equal(calls, { "foreign volume": 0, "detach error": 31, "stuck image": 2, "other spelling": 2 }[outcome] ?? 1);
      // An image listed twice is ambiguous: nothing is detached and the image and record are kept.
      const retained = ["foreign volume", "detach error", "two listings"].includes(outcome);
      // Inside an outer verification a neighbouring test can take the freed short name of the child's root at once:
      // a folder with another inode is not the child's.
      const left = file => {
        const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
        return !!stat && (file !== paths[0] || String(stat.ino) === rootInode);
      };
      for (const file of paths) assert.equal(left(file), retained && !(outcome === "two listings" && file === paths.at(-1)), file);
      if (retained) {
        if (outcome !== "two listings") assert.equal(fs.readFileSync(paths.at(-1), "utf8"), "untouched");
        // No real mount was made. Clean only this child's private fixture.
        const parent = path.dirname(os.tmpdir());
        if (parent.startsWith("/Users/Shared/.mv") || parent.startsWith("/Users/Shared/.mt"))
          assert.match(path.relative(path.dirname(parent), paths[0]), /^[a-z0-9]{1,2}$/);
        else assert.match(path.relative(path.dirname(parent), paths[0]), /^v[A-Za-z0-9]{6}(?:\.noindex)?$/);
        assert.notEqual(paths[0], parent);
        fs.rmSync(paths[0], { recursive: true });
      }
      return;
    }
    const { root, checkout: staging, mountPoint } = layout(t, ownVolume);
    const evidence = path.join(root, "evidence"), id = "preflight-collect:" + "f".repeat(40) + ":1";
    const checkout = ownVolume ? staging : hostRunCheckout(evidence, id);
    fs.mkdirSync(checkout, { recursive: true });
    t.mock.method(os, "userInfo", () => ({ homedir: path.dirname(os.tmpdir()) }));
    const mount = mountPoint(), image = checkout + ".sparseimage", marker = checkout + ".mount";
    const sample = path.join(mount, "sample");
    fs.writeFileSync(sample, "untouched");
    fs.writeFileSync(marker, mount);
    fs.writeFileSync(image, "fixture");
    let attached = true, listed = true, calls = 0;
    const paths = [path.dirname(os.tmpdir()), root, checkout, image, marker, mount, sample];
    const rootInode = String(fs.statSync(paths[0], { bigint: true }).ino);
    const alias = path.join(root, "alias");
    fs.symlinkSync(path.dirname(image), alias);
    const listedImage = outcome === "other spelling" ? path.join(alias, path.basename(image)) : image;
    process.once("exit", () => fs.writeFileSync(process.env.MONO_VOLUME_WITNESS, JSON.stringify({ paths, rootInode, calls })));
    // 30 pauses of 2 s would only slow the test: the count of detach calls is what is checked.
    if (outcome === "detach error") t.mock.method(Atomics, "wait", () => "timed-out");
    const stat = fs.statSync;
    t.mock.method(fs, "statSync", (file, ...args) => {
      const result = stat(file, ...args);
      if (file === mount && attached) result.dev += 1;
      return result;
    });
    t.mock.method(childProcess, "execFileSync", (bin, args) => {
      if (bin === "/usr/bin/plutil") {
        const images = listed ? [{
          "image-path": outcome === "foreign volume" ? image + "-other" : listedImage,
          "system-entities": [{ "dev-entry": "/dev/disk97", "mount-point": attached ? mount : undefined }],
        }, ...outcome === "two listings" ? [{ "image-path": image, "system-entities": [{ "dev-entry": "/dev/disk98" }] }] : []] : [];
        // The system frees the stuck device during the pause, after this read.
        if (outcome === "freed in pause" && !attached) listed = false;
        return JSON.stringify({ images });
      }
      assert.equal(bin, "/usr/bin/hdiutil");
      if (args[0] === "info") return "";
      calls++;
      if (outcome === "detach error") throw new Error("mock busy");
      if (args.at(-1) === "/dev/disk97") { assert.equal(attached, false); listed = false; return; }
      assert.deepEqual(args, ["detach", "-force", mount]);
      fs.unlinkSync(sample);
      attached = false;
      // As on GitHub macOS: unmounted, but the image keeps its device.
      if (["stuck image", "freed in pause", "two listings", "other spelling"].includes(outcome)) throw new Error('couldn\'t eject "disk97" - Resource busy');
      listed = false;
    });
    syncBuiltinESMExports();
    try { if (outcome === "early exit") throw new Error("early failure"); }
    finally { if (!ownVolume) removeHostCheckout(evidence, id); }
  });
}

test("MONO-1102: warm host verification reuses git checkout without fresh git init, wipes stale ignored artifacts, keeps detected toolchain caches, and hardens .git", async t => {
  // Verify toolchain keep-list detection keeps only self-invalidating build caches and never output dirs.
  assert.deepEqual(detectWarmCacheKeepPatterns(["Package.swift", "Sources/App.swift"]), [".build/"]);
  assert.deepEqual(detectWarmCacheKeepPatterns(["apps/web/package.json"]), ["node_modules/", ".pnpm-store/", "**/.yarn/cache/"]);
  assert.deepEqual(detectWarmCacheKeepPatterns(["build.gradle.kts"]), [".gradle/"]);
  assert.deepEqual(detectWarmCacheKeepPatterns(["Cargo.toml"]), ["target/"]);
  assert.deepEqual(detectWarmCacheKeepPatterns(["README.md", "src/main.txt"]), []);

  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot)) return;
  const repo = path.join(root, "repo"), evidence = path.join(root, "evidence");
  const pins = path.join(root, "dispatch", "MONO-1102-a1", "pins.json");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(pins, JSON.stringify({ root, evidenceRoot: evidence }));
  const catalog = registerFixtureCatalog(path.dirname(root), { t });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git("init", "-q");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".build/\ndist/\n*.log\n");
  fs.writeFileSync(path.join(repo, "Package.swift"), "// swift-tools-version: 5.9\n");
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/module.js"), "export const v = 1;\n");
  git("add", "."); git(...author, "commit", "-qm", "v1");
  const head1 = git("rev-parse", "HEAD");
  // PR B updates app.txt and deletes src/module.js; any stale ignored dist/module.js from PR A must be wiped.
  fs.writeFileSync(path.join(repo, "app.txt"), "v2\n");
  fs.rmSync(path.join(repo, "src/module.js"));
  git("add", "-A"); git(...author, "commit", "-qm", "v2");
  const head2 = git("rev-parse", "HEAD");

  let gitInits = 0;
  const originalExec = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (path.basename(bin) === "git" && Array.isArray(args) && args.includes("init")) gitInits += 1;
    return originalExec(bin, args, options);
  });
  syncBuiltinESMExports();
  try {
    const id1 = `preflight-collect:${head1}:1`;
    const r1 = await runHostVerification({
      command: process.execPath,
      args: ["-e", `
        const fs = require("node:fs");
        fs.mkdirSync(".build", { recursive: true });
        fs.writeFileSync(".build/cached.o", "warm-artifact");
        fs.mkdirSync("dist", { recursive: true });
        fs.writeFileSync("dist/module.js", "stale-compiled-from-pr-a");
        fs.writeFileSync("stale.log", "ignored-log");
        fs.writeFileSync("junk.tmp", "untracked");
        fs.writeFileSync("app.txt", "dirty-tracked");
        fs.mkdirSync(".git/hooks", { recursive: true });
        fs.writeFileSync(".git/hooks/post-checkout", "#!/bin/sh\\nexit 99\\n", { mode: 0o700 });
        fs.appendFileSync(".git/config", "\\n[filter \\"evil\\"]\\n\\tsmudge = exit 99\\n");
        console.log(JSON.stringify({ cwd: process.cwd(), app: "v1" }));
      `],
    }, repo, head1, evidence, id1, pins);
    settleHostRun(evidence, id1, pins);
    assert.equal(r1.exitCode, 0, fs.readFileSync(r1.log, "utf8"));
    const info1 = JSON.parse(fs.readFileSync(r1.log, "utf8").trim());
    assert.equal(gitInits, 1, "first cold run initializes checkout once");

    const id2 = `preflight-collect:${head2}:1`;
    const r2 = await runHostVerification({
      command: process.execPath,
      args: ["-e", `
        const fs = require("node:fs");
        console.log(JSON.stringify({
          cwd: process.cwd(),
          app: fs.readFileSync("app.txt", "utf8").trim(),
          srcModule: fs.existsSync("src/module.js"),
          cached: fs.existsSync(".build/cached.o") ? fs.readFileSync(".build/cached.o", "utf8") : null,
          staleDist: fs.existsSync("dist/module.js"),
          staleDistDir: fs.existsSync("dist"),
          staleLog: fs.existsSync("stale.log"),
          junk: fs.existsSync("junk.tmp"),
          hook: fs.existsSync(".git/hooks/post-checkout"),
          configHasEvil: fs.readFileSync(".git/config", "utf8").includes("evil"),
        }));
      `],
    }, repo, head2, evidence, id2, pins);
    settleHostRun(evidence, id2, pins);
    assert.equal(r2.exitCode, 0, fs.readFileSync(r2.log, "utf8"));
    const info2 = JSON.parse(fs.readFileSync(r2.log, "utf8").trim());
    assert.equal(gitInits, 1, "second warm run must not call git init again");
    assert.equal(info2.cwd, info1.cwd, "second run reuses exact warm checkout path");
    assert.equal(info2.app, "v2", "tracked file updated cleanly to head2");
    assert.equal(info2.srcModule, false, "deleted source file removed on head2");
    assert.equal(info2.cached, "warm-artifact", "SwiftPM .build cache preserved across runs");
    assert.equal(info2.staleDist, false, "stale ignored dist/module.js from prior PR must be removed");
    assert.equal(info2.staleDistDir, false, "stale ignored dist/ directory must be removed");
    assert.equal(info2.staleLog, false, "stale ignored log file must be removed");
    assert.equal(info2.junk, false, "untracked non-ignored file removed");
    assert.equal(info2.hook, false, "tampered .git/hooks removed before checkout");
    assert.equal(info2.configHasEvil, false, "tampered .git/config reset before checkout");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    catalog.unregister();
  }
});

test("MONO-1102: sandbox probe runs once per boot (never twice per run), caches per bootId, and never caches failures", async t => {
  const { root, checkout, tempRoot } = layout(t);
  const sandbox = hostVerificationSandbox(checkout, tempRoot);
  const cacheFile = path.join(root, "boot-probe-cache.json");
  let probeCalls = 0;
  let shouldFail = true;
  const originalSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, "spawnSync", (command, args, options) => {
    if (command === sandbox.command && Array.isArray(args) && args.slice(-3).join(" ") === "/bin/sh -c :") {
      probeCalls += 1;
      if (shouldFail) return { status: 1, stderr: "sandbox_apply: mock failure" };
      return { status: 0, stdout: "", stderr: "" };
    }
    return originalSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    resetSandboxBootIdCache();
    assert.throws(
      () => probeHostVerificationSandboxOnce(sandbox, { cwd: checkout, env: process.env, checkout, tempRoot, profileKind: "test-profile", cacheFile, bootId: "boot-A" }),
      /mock failure/,
    );
    assert.equal(probeCalls, 1);
    assert.equal(fs.existsSync(cacheFile), false, "failed probe must never be cached");

    shouldFail = false;
    const first = probeHostVerificationSandboxOnce(sandbox, { cwd: checkout, env: process.env, checkout, tempRoot, profileKind: "test-profile", cacheFile, bootId: "boot-A" });
    assert.deepEqual(first, { probed: true, cached: false, bootId: "boot-A" });
    assert.equal(probeCalls, 2);

    // Same boot, different checkout/tempRoot paths -> cache hit (0 probes).
    const otherCheckout = path.join(root, "other-co"), otherTemp = path.join(root, "other-tmp");
    fs.mkdirSync(otherCheckout); fs.mkdirSync(otherTemp);
    const otherSandbox = hostVerificationSandbox(otherCheckout, otherTemp);
    const second = probeHostVerificationSandboxOnce(otherSandbox, { cwd: otherCheckout, env: process.env, checkout: otherCheckout, tempRoot: otherTemp, profileKind: "test-profile", cacheFile, bootId: "boot-A" });
    assert.deepEqual(second, { probed: false, cached: true, bootId: "boot-A" });
    assert.equal(probeCalls, 2, "second run on same boot must not re-probe");

    // New bootId -> re-probes once.
    const rebooted = probeHostVerificationSandboxOnce(otherSandbox, { cwd: otherCheckout, env: process.env, checkout: otherCheckout, tempRoot: otherTemp, profileKind: "test-profile", cacheFile, bootId: "boot-B" });
    assert.deepEqual(rebooted, { probed: true, cached: false, bootId: "boot-B" });
    assert.equal(probeCalls, 3);
  } finally {
    resetSandboxBootIdCache();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("MONO-1102: warm macOS APFS volume reuses mounted sparseimage with zero hdiutil calls, single per-boot probe, and full Seatbelt isolation", { skip: process.platform !== "darwin" }, async t => {
  const { root, checkout, tempRoot } = layout(t);
  if (!usableHostVerificationSandbox(t, checkout, tempRoot, undefined, { darwinUserTemp: true })) return;
  const repo = path.join(root, "repo"), evidence = path.join(root, "evidence");
  const pins = path.join(root, "dispatch", "MONO-1102-apfs-a1", "pins.json");
  const hostSentinel = path.join(root, "host-sentinel.txt");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.dirname(pins), { recursive: true });
  fs.writeFileSync(hostSentinel, "untouched");
  fs.writeFileSync(pins, JSON.stringify({ root, evidenceRoot: evidence, hostVerificationDarwinUserTemp: true }));
  const catalog = registerFixtureCatalog(path.dirname(root), { t });
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
  git("init", "-q");
  fs.writeFileSync(path.join(repo, ".gitignore"), ".build/\ndist/\n");
  fs.writeFileSync(path.join(repo, "Package.swift"), "// swift-tools-version: 5.9\n");
  fs.writeFileSync(path.join(repo, "Sources.swift"), "let v = 1\n");
  git("add", "."); git(...author, "commit", "-qm", "v1");
  const head1 = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "Sources.swift"), "let v = 2\n");
  git("add", "."); git(...author, "commit", "-qm", "v2");
  const head2 = git("rev-parse", "HEAD");

  const probeCache = path.join(root, "probe-cache.json");
  const savedProbeCache = process.env.MONO_SANDBOX_PROBE_CACHE;
  process.env.MONO_SANDBOX_PROBE_CACHE = probeCache;
  let hdiutilOps = [];
  let gitInits = 0;
  let probeCalls = 0;
  const originalExec = childProcess.execFileSync;
  const originalSpawn = childProcess.spawnSync;
  t.mock.method(childProcess, "execFileSync", (bin, args, options) => {
    if (bin === "/usr/bin/hdiutil") hdiutilOps.push(args[0]);
    if (path.basename(bin) === "git" && Array.isArray(args) && args.includes("init")) gitInits += 1;
    return originalExec(bin, args, options);
  });
  t.mock.method(childProcess, "spawnSync", (bin, args, options) => {
    if (bin === "/usr/bin/sandbox-exec" && Array.isArray(args) && args.slice(-3).join(" ") === "/bin/sh -c :") probeCalls += 1;
    return originalSpawn(bin, args, options);
  });
  syncBuiltinESMExports();
  try {
    const id1 = `preflight-collect:${head1}:1`;
    const r1 = await runHostVerification({
      command: process.execPath,
      args: ["-e", `
        const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
        const [sentinel] = process.argv.slice(1);
        assert.throws(() => fs.writeFileSync(sentinel, "escaped"), { code: /^(EPERM|EACCES)$/ });
        assert.throws(() => fs.writeFileSync(path.join(path.dirname(process.cwd()), "root-escape"), "no"), { code: /^(EPERM|EACCES)$/ });
        fs.mkdirSync(".build", { recursive: true });
        fs.writeFileSync(".build/swift-warm.o", "compiled-v1");
        fs.mkdirSync("dist", { recursive: true });
        fs.writeFileSync("dist/stale.js", "stale-v1");
        fs.writeFileSync(path.join(process.env.TMPDIR, "stale-temp"), "run1");
        console.log(JSON.stringify({ cwd: process.cwd(), tmp: process.env.TMPDIR, src: fs.readFileSync("Sources.swift", "utf8").trim() }));
      `, hostSentinel],
    }, repo, head1, evidence, id1, pins);
    settleHostRun(evidence, id1, pins);
    assert.equal(r1.exitCode, 0, fs.readFileSync(r1.log, "utf8"));
    const info1 = JSON.parse(fs.readFileSync(r1.log, "utf8").trim());
    assert.ok(info1.cwd.startsWith("/Users/Shared/.mv"), info1.cwd);
    assert.equal(probeCalls, 1, "first run must probe Seatbelt once, not twice");
    assert.equal(gitInits, 1, "first run initializes git checkout once");
    assert.deepEqual(hdiutilOps, ["create", "attach"], "first run creates and attaches warm APFS volume once without detaching");

    hdiutilOps = [];
    const id2 = `preflight-collect:${head2}:1`;
    const r2 = await runHostVerification({
      command: process.execPath,
      args: ["-e", `
        const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
        const [sentinel] = process.argv.slice(1);
        assert.throws(() => fs.writeFileSync(sentinel, "escaped"), { code: /^(EPERM|EACCES)$/ });
        assert.throws(() => fs.writeFileSync(path.join(path.dirname(process.cwd()), "root-escape"), "no"), { code: /^(EPERM|EACCES)$/ });
        console.log(JSON.stringify({
          cwd: process.cwd(),
          tmp: process.env.TMPDIR,
          src: fs.readFileSync("Sources.swift", "utf8").trim(),
          warmCache: fs.existsSync(".build/swift-warm.o") ? fs.readFileSync(".build/swift-warm.o", "utf8") : null,
          staleDist: fs.existsSync("dist/stale.js"),
          staleTemp: fs.existsSync(path.join(process.env.TMPDIR, "stale-temp")),
        }));
      `, hostSentinel],
    }, repo, head2, evidence, id2, pins);
    settleHostRun(evidence, id2, pins);
    assert.equal(r2.exitCode, 0, fs.readFileSync(r2.log, "utf8"));
    const info2 = JSON.parse(fs.readFileSync(r2.log, "utf8").trim());
    assert.deepEqual(hdiutilOps, [], "warm run 2 must execute zero hdiutil create/attach/detach calls");
    assert.equal(gitInits, 1, "warm run 2 must execute zero git init calls");
    assert.equal(probeCalls, 1, "warm run 2 must execute zero Seatbelt probes on the same boot");
    assert.equal(info2.cwd, info1.cwd, "warm run 2 reuses the exact mounted APFS checkout");
    assert.equal(info2.tmp, info1.tmp, "warm run 2 reuses the exact mounted APFS temp dir");
    assert.equal(info2.src, "let v = 2", "warm run 2 checked out head2");
    assert.equal(info2.warmCache, "compiled-v1", "Swift .build cache survives across warm APFS runs");
    assert.equal(info2.staleDist, false, "ignored dist/stale.js is wiped across warm APFS runs");
    assert.equal(info2.staleTemp, false, "temp dir cleaned between runs");
    assert.equal(fs.readFileSync(hostSentinel, "utf8"), "untouched");

    releaseWarmVerificationVolumes(evidence);
    assert.equal(fs.existsSync(path.dirname(info1.cwd)), false, "releaseWarmVerificationVolumes detaches and removes the mount point");
  } finally {
    if (savedProbeCache === undefined) delete process.env.MONO_SANDBOX_PROBE_CACHE;
    else process.env.MONO_SANDBOX_PROBE_CACHE = savedProbeCache;
    releaseWarmVerificationVolumes(evidence);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    catalog.unregister();
  }
});

test("MONO-1485 R1: P1 #8 dead group:null marker is safely cleaned while live group:null marker is never touched", async t => {
  const { openHostRun, recoverHostRun, settleHostRun, hostRunMarker, hostRunCheckout } = await import("./host-verification.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-dead-null-marker-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const releaseEvidence = path.join(root, "landing", "release-verification");
  const pinsA = path.join(root, "dispatch", "MONO-1-a1", "pins.json");
  const pinsB = path.join(root, "dispatch", "MONO-2-a1", "pins.json");
  for (const pins of [pinsA, pinsB]) {
    fs.mkdirSync(path.dirname(pins), { recursive: true });
    fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: releaseEvidence }));
  }

  // 1. Expired legacy dead marker with group: null (same tree) does not permanently block a new run.
  const deadId = `release-verify:${"b".repeat(40)}:old`;
  const deadMarker = hostRunMarker(releaseEvidence, deadId);
  const deadCheckout = hostRunCheckout(releaseEvidence, deadId);
  fs.mkdirSync(path.dirname(deadMarker), { recursive: true });
  fs.mkdirSync(deadCheckout, { recursive: true });
  fs.writeFileSync(deadMarker, JSON.stringify({ collectionId: deadId, pinsFile: pinsA, group: null, startedAt: new Date(0).toISOString() }));

  const liveId = `release-verify:${"b".repeat(40)}:live`;
  const liveMarker = openHostRun(releaseEvidence, liveId, pinsB);
  assert.equal(fs.existsSync(deadMarker), false, "expired same-tree dead group:null marker must be settled by openHostRun");
  assert.equal(fs.existsSync(deadCheckout), false, "expired same-tree dead group:null checkout must be removed");
  assert.equal(fs.existsSync(liveMarker), true);

  // 2. A live process's group: null marker is NOT touched by openHostRun (same or other process) or recoverHostRun (other live process).
  const nextId = `release-verify:${"b".repeat(40)}:next`;
  assert.throws(() => openHostRun(releaseEvidence, nextId, pinsA), err => err.code === "EHOSTRUN", "live group:null run must stay busy");
  const { processStart, processStartEpoch } = await import("./runtime.mjs");
  const otherOwner = childProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-otherOwner.pid, "SIGKILL"); } catch {} });
  await new Promise(resolve => otherOwner.once("spawn", resolve));
  let otherStart = null;
  for (let i = 0; i < 100 && !otherStart; i++) {
    otherStart = processStart(otherOwner.pid);
    if (!otherStart) await new Promise(resolve => setTimeout(resolve, 20));
  }
  const otherEpoch = processStartEpoch(otherOwner.pid);
  const savedLive = JSON.parse(fs.readFileSync(liveMarker, "utf8"));
  const { ownerProcStartEpoch: _oldEpoch, ...savedBase } = savedLive;
  fs.writeFileSync(liveMarker, JSON.stringify({
    ...savedBase,
    ownerPid: otherOwner.pid,
    ownerProcStart: otherStart,
    ...(Number.isFinite(otherEpoch) ? { ownerProcStartEpoch: otherEpoch } : {}),
  }));
  assert.throws(() => openHostRun(releaseEvidence, nextId, pinsA), err => err.code === "EHOSTRUN", "another live process group:null run must stay busy");
  await assert.rejects(() => recoverHostRun(releaseEvidence, liveId, pinsB), err => err.code === "EHOSTRUN", "recoverHostRun must not clobber another live process group:null run");
  assert.equal(fs.existsSync(liveMarker), true);

  // 3. A marker whose ownerPid belongs to a dead child process IS safely settled.
  const deadOwner = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" });
  const deadPid = deadOwner.pid;
  fs.writeFileSync(liveMarker, JSON.stringify({ ...savedLive, ownerPid: deadPid }));
  const openedAfterDeadOwner = openHostRun(releaseEvidence, nextId, pinsA);
  assert.equal(fs.existsSync(liveMarker), false, "dead ownerPid group:null marker must be settled");
  assert.equal(fs.existsSync(openedAfterDeadOwner), true);
  settleHostRun(releaseEvidence, nextId, pinsA);
});

test("MONO-1485 P3: stale marker with reused PID does not block new run and recoverHostRun spares foreign group", async t => {
  const { openHostRun, recoverHostRun, settleHostRun, hostRunMarker } = await import("./host-verification.mjs");
  const { processStart } = await import("./runtime.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-reuse-")));
  const evidence = path.join(root, "landing", "release-verification");
  const child = childProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => child.once("spawn", resolve));
  let start = null;
  for (let n = 0; n < 200 && !start; n++) {
    start = processStart(child.pid);
    if (!start) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(start, "child start identity must be readable");
  const pinsA = path.join(root, "dispatch", "MONO-1-a1", "pins.json");
  const pinsB = path.join(root, "dispatch", "MONO-2-a1", "pins.json");
  for (const pins of [pinsA, pinsB]) {
    fs.mkdirSync(path.dirname(pins), { recursive: true });
    fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));
  }
  const idA = `release-verify:${"a".repeat(40)}:1`;
  const idB = `release-verify:${"a".repeat(40)}:2`;
  const marker = hostRunMarker(evidence, idA);
  openHostRun(evidence, idA, pinsA);
  const deadOwner = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" }).pid;
  const mark = procStart => fs.writeFileSync(marker, JSON.stringify({
    ...JSON.parse(fs.readFileSync(marker, "utf8")),
    ownerPid: deadOwner,
    group: child.pid,
    procStart,
  }));

  // 1. Live run with matching group start identity keeps root busy.
  mark(start);
  assert.throws(() => openHostRun(evidence, idB, pinsB), err => err.code === "EHOSTRUN", "own live group keeps root busy");

  // 2. Reused PID (another start identity) is settled cleanly and foreign process survives untouched.
  mark("Mon Jan  1 00:00:00 2001");
  const opened = openHostRun(evidence, idB, pinsB);
  assert.equal(fs.existsSync(marker), false, "reused PID marker counts as ended");
  assert.equal(fs.existsSync(opened), true);
  assert.equal(child.exitCode === null && child.signalCode === null, true, "foreign process survives");
  settleHostRun(evidence, idB, pinsB);

  // 3. recoverHostRun with reused PID settles marker without signaling foreign process; missing procStart refuses.
  fs.writeFileSync(marker, JSON.stringify({ collectionId: idA, pinsFile: pinsA, group: child.pid, procStart: "Mon Jan  1 00:00:00 2001" }));
  assert.equal(await recoverHostRun(evidence, idA, pinsA), "host run interrupted");
  assert.equal(child.exitCode === null && child.signalCode === null, true, "foreign process survives recoverHostRun");
  fs.writeFileSync(marker, JSON.stringify({ collectionId: idA, pinsFile: pinsA, group: child.pid }));
  await assert.rejects(recoverHostRun(evidence, idA, pinsA), /without a start identity/);
  assert.equal(fs.existsSync(marker), true);
  assert.equal(child.exitCode === null && child.signalCode === null, true);
});

test("MONO-1485 P3: stopHostGroup handles leaderless descendants and reapHostTempProcesses cleans leaked detached children", async t => {
  const { stopHostGroup, reapHostTempProcesses } = await import("./host-verification.mjs");
  const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);
  const START = "Sat Dec 12 10:00:00 2026";
  const GROUP = 4958;
  const runCase = async (rows, procStart, options = {}) => {
    const signals = [];
    const error = await stopHostGroup(GROUP, procStart, {
      waitMs: 1,
      readProcessTable: () => (typeof rows === "function" ? rows(signals) : rows),
      signal: (target, sig) => { signals.push([target, sig]); },
      ...options,
    });
    return { error, signals };
  };

  // 1. Reused/foreign leaders or foreign-leaderless processes never get signaled.
  assert.deepEqual(await runCase([], START, { procStartEpoch: T0 }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: "Sat Dec 12 11:00:00 2026", procStartEpoch: T0 + 3_600_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }],
    START, { procStartEpoch: T0, leaderExited: true }), { error: null, signals: [] });
  assert.deepEqual(await runCase(
    [{ pid: 6387, group: GROUP, state: "S", procStart: "Mon Dec  7 09:00:00 2026", procStartEpoch: T0 - 5 * 86_400_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });
  const unconfirmed = await runCase(
    [{ pid: 6389, group: GROUP, state: "S", procStart: "Sat Dec 12 10:05:00 2026", procStartEpoch: T0 + 300_000 }],
    START, { procStartEpoch: T0 });
  assert.match(unconfirmed.error ?? "", /identity not confirmed/u);
  assert.deepEqual(unconfirmed.signals, []);

  // 2. Confirmed live leader and lingering descendant after leader exit are both signaled by negative PGID.
  const confirmed = await runCase(signals => {
    if (signals.length === 0) return [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }];
    if (signals.length === 1) return [{ pid: GROUP + 1, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 1000 }];
    return [];
  }, START, { procStartEpoch: T0 });
  assert.equal(confirmed.error, null);
  assert.deepEqual(confirmed.signals, [[-GROUP, "SIGKILL"], [-GROUP, "SIGKILL"]]);

  const ownDesc = await runCase(signals => (
    signals.length === 0 ? [{ pid: GROUP + 2, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 10_000 }] : []
  ), START, { procStartEpoch: T0, leaderExited: true });
  assert.equal(ownDesc.error, null);
  assert.deepEqual(ownDesc.signals, [[-GROUP, "SIGKILL"]]);

  // 3. reapHostTempProcesses targets detached group leaders by -pid and shared-ancestor children by pid, sparing ancestors/other uid/argv-only matches.
  const signals = [];
  const envMatched = new Set([100, 200, 300, 301, 401, 402]);
  let aliveRows = [
    { pid: 100, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/ancestor" },
    { pid: 200, ppid: 100, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/self" },
    { pid: 300, ppid: 1, group: 300, state: "S", uid: 502, procStartEpoch: T0, command: "node /tmp/v716unit/other-user" },
    { pid: 301, ppid: 1, group: 301, state: "S", uid: 501, procStartEpoch: T0 - 60_000, command: "node /tmp/v716unit/too-old" },
    { pid: 302, ppid: 1, group: 302, state: "S", uid: 501, procStartEpoch: T0, command: "tail -f /tmp/v716unit/verify.log" },
    { pid: 401, ppid: 1, group: 401, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/leaked-leader" },
    { pid: 402, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/shared-ancestor-pgid" },
  ];
  const reaped = await reapHostTempProcesses("/tmp/v716unit", {
    startedAt: T0, ownPid: 200, ownUid: 501, waitMs: 1, maxWaitMs: 20,
    readProcessTable: () => aliveRows,
    checkTempRoot: row => (envMatched.has(row.pid) ? "matched" : "absent"),
    signal: (target, sig) => { signals.push([target, sig]); aliveRows = aliveRows.filter(row => row.pid !== Math.abs(target)); },
  });
  assert.deepEqual(reaped.map(row => row.pid), [401, 402]);
  assert.deepEqual(signals, [[-401, "SIGKILL"], [402, "SIGKILL"]]);

  // 4. Real detached descendant test: leader spawns detached child in its own group and exits; stopHostGroup stops the surviving descendant.
  const readyFile = path.join(os.tmpdir(), `mono-p3-desc-${process.pid}-${Date.now()}.pid`);
  t.after(() => fs.rmSync(readyFile, { force: true }));
  const leader = childProcess.spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const d = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(readyFile)}, String(d.pid));
    d.unref();
    process.exit(0);
  `], { detached: true, stdio: "ignore" });
  const { processStart, processStartEpoch } = await import("./runtime.mjs");
  await new Promise(resolve => leader.once("spawn", resolve));
  const leaderStart = processStart(leader.pid);
  const leaderEpoch = processStartEpoch(leader.pid) ?? Date.now();
  await new Promise(resolve => leader.once("exit", resolve));
  let descPid = 0;
  for (let i = 0; i < 100 && !descPid; i++) {
    if (fs.existsSync(readyFile)) descPid = Number(fs.readFileSync(readyFile, "utf8").trim()) || 0;
    if (!descPid) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(descPid > 0, "descendant process must start");
  t.after(() => { try { process.kill(descPid, "SIGKILL"); } catch {} try { process.kill(-leader.pid, "SIGKILL"); } catch {} });
  const stopErr = await stopHostGroup(leader.pid, leaderStart, { procStartEpoch: leaderEpoch, leaderExited: true });
  assert.equal(stopErr, null, `surviving descendant must be stopped: ${stopErr}`);
  assert.throws(() => process.kill(descPid, 0), { code: "ESRCH" });
});

test("MONO-1485 R2: P1 #4/#5 foreign-tree markers and live owners are never touched, and fresh legacy markers stay live until max age", async t => {
  const { openHostRun, recoverHostRun, settleHostRun, hostRunMarker, hostRunCheckout } = await import("./host-verification.mjs");
  const { processStart, processStartEpoch } = await import("./runtime.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-r2-host-")));
  const evidence = path.join(root, "landing", "release-verification");
  const pinsA = path.join(root, "dispatch", "MONO-1-a1", "pins.json");
  const pinsB = path.join(root, "dispatch", "MONO-2-a1", "pins.json");
  for (const pins of [pinsA, pinsB]) {
    fs.mkdirSync(path.dirname(pins), { recursive: true });
    fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence }));
  }
  const child = childProcess.spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => child.once("spawn", resolve));
  let childStart = null;
  for (let i = 0; i < 100 && !childStart; i++) {
    childStart = processStart(child.pid);
    if (!childStart) await new Promise(resolve => setTimeout(resolve, 20));
  }
  const childEpoch = processStartEpoch(child.pid);

  // P1 #4a: recoverHostRun with a live ownerPid and live group NEVER signals the group and refuses with EHOSTRUN.
  const idA = `release-verify:${"a".repeat(40)}:live`;
  const markerA = hostRunMarker(evidence, idA);
  fs.mkdirSync(path.dirname(markerA), { recursive: true });
  fs.writeFileSync(markerA, JSON.stringify({
    collectionId: idA, pinsFile: pinsA,
    ownerPid: child.pid, ownerProcStart: childStart, ...(Number.isFinite(childEpoch) ? { ownerProcStartEpoch: childEpoch } : {}),
    group: child.pid, procStart: childStart, ...(Number.isFinite(childEpoch) ? { procStartEpoch: childEpoch } : {}),
    startedAt: new Date().toISOString(),
  }));
  await assert.rejects(() => recoverHostRun(evidence, idA, pinsA), err => err.code === "EHOSTRUN", "live owner with group must not be stopped");
  assert.equal(child.exitCode === null && child.signalCode === null, true, "live owner process must stay alive");
  fs.rmSync(markerA, { force: true });

  // P1 #4b: openHostRun for treeB never deletes or reconciles a foreign treeA marker/checkout.
  const deadTreeAId = `release-verify:${"a".repeat(40)}:dead`;
  const deadTreeAMarker = hostRunMarker(evidence, deadTreeAId);
  const deadTreeACheckout = hostRunCheckout(evidence, deadTreeAId);
  fs.mkdirSync(deadTreeACheckout, { recursive: true });
  fs.writeFileSync(deadTreeAMarker, JSON.stringify({
    collectionId: deadTreeAId, pinsFile: pinsA, group: null, startedAt: new Date(0).toISOString(),
  }));
  const idB = `release-verify:${"b".repeat(40)}:run`;
  openHostRun(evidence, idB, pinsB);
  assert.equal(fs.existsSync(deadTreeAMarker), true, "foreign tree marker must NOT be deleted by treeB");
  assert.equal(fs.existsSync(deadTreeACheckout), true, "foreign tree checkout must NOT be deleted by treeB");
  settleHostRun(evidence, idB, pinsB);
  fs.rmSync(deadTreeAMarker, { force: true });
  fs.rmSync(deadTreeACheckout, { recursive: true, force: true });

  // P1 #5: legacy marker without ownerPid stays live while younger than max run age, and is removed once expired.
  const freshLegacyId = `release-verify:${"b".repeat(40)}:legacy-fresh`;
  const freshLegacyMarker = hostRunMarker(evidence, freshLegacyId);
  fs.writeFileSync(freshLegacyMarker, JSON.stringify({
    collectionId: freshLegacyId, pinsFile: pinsA, group: null, startedAt: new Date(Date.now() - 60_000).toISOString(),
  }));
  assert.throws(() => openHostRun(evidence, idB, pinsB), err => err.code === "EHOSTRUN", "fresh legacy marker without ownerPid must stay live");
  assert.equal(fs.existsSync(freshLegacyMarker), true);
  // Once expired (> 1h), same-tree openHostRun cleans it cleanly.
  fs.writeFileSync(freshLegacyMarker, JSON.stringify({
    collectionId: freshLegacyId, pinsFile: pinsA, group: null, startedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  }));
  const openedAfterExpiry = openHostRun(evidence, idB, pinsB);
  assert.equal(fs.existsSync(freshLegacyMarker), false, "expired legacy marker must be cleaned");
  assert.equal(fs.existsSync(openedAfterExpiry), true);
  settleHostRun(evidence, idB, pinsB);
});

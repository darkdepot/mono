import "./test-fixtures/host-slots-isolation.mjs";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "./test-fixtures/shard.mjs";
import { runHostVerification } from "./gate.mjs";
import { createHostVerificationTemp, hostVerificationSandbox } from "./host-verification-sandbox.mjs";
import { hostRunCheckout, settleHostRun } from "./review-rounds.mjs";
import { usableHostVerificationSandbox } from "./test-fixtures/host-verification-sandbox.mjs";

function layout(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-sandbox-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const verification = path.join(root, "evidence", "verification");
  const checkout = path.join(verification, 'test"\\.checkout');
  const tempRoot = path.join(root, "mono-host-verify-test");
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(tempRoot);
  return { root, verification, checkout, tempRoot };
}

test("macOS writes are limited to the five U10 locations, with real paths and escaped profile strings", t => {
  const { root, checkout, tempRoot } = layout(t);
  const alias = path.join(root, "temp-alias");
  fs.symlinkSync(tempRoot, alias);
  const { command, args } = hostVerificationSandbox(checkout, alias, "darwin");
  assert.equal(command, "/usr/bin/sandbox-exec");
  const realCheckout = JSON.stringify(fs.realpathSync(checkout));
  const realTemp = JSON.stringify(fs.realpathSync(tempRoot));
  assert.deepEqual(args, ["-p", [
    "(version 1)",
    "(allow default)",
    "(deny file-write* file-link)",
    `(allow file-write* (subpath ${realCheckout}) (subpath ${realTemp}) (literal "/dev/null") (literal "/dev/tty") (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db(-[^/]+)?$"))`,
    `(allow file-link (subpath ${realCheckout}) (subpath ${realTemp}))`,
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
  const { checkout } = layout(t);
  const tempRoot = createHostVerificationTemp();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const systemTemp = fs.realpathSync(process.platform === "darwin" ? "/private/tmp" : "/tmp");
  assert.match(path.relative(systemTemp, tempRoot), /^v[A-Za-z0-9]{6}(?:\/v[A-Za-z0-9]{6})*$/);
  assert.equal(tempRoot, fs.realpathSync(tempRoot));
  assert.equal(fs.statSync(tempRoot).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(tempRoot), []);
  const longTmp = path.join(tempRoot, "long", "nested", "temporary-directory");
  fs.mkdirSync(longTmp, { recursive: true });
  const module = new URL("./host-verification-sandbox.mjs", import.meta.url).href;
  const nested = execFileSync(process.execPath, ["--input-type=module", "-e",
    `import { createHostVerificationTemp } from ${JSON.stringify(module)}; console.log(createHostVerificationTemp());`],
  { env: { ...process.env, TMPDIR: longTmp }, encoding: "utf8" }).trim();
  assert.equal(path.dirname(nested), tempRoot, "a long nested TMPDIR keeps the new directory in the private run");
});

test("macOS sandbox permits checkout, temp and system ps but denies other writes by the command and its child", { skip: process.platform !== "darwin" && "macOS required for real sandbox-exec" }, t => {
  const { root, verification, checkout } = layout(t);
  const tempRoot = createHostVerificationTemp();
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const siblingTemp = fs.mkdtempSync(tempRoot + "-sibling-");
  t.after(() => fs.rmSync(siblingTemp, { recursive: true, force: true }));
  const sandbox = usableHostVerificationSandbox(t, checkout, tempRoot);
  if (!sandbox) return;
  const sibling = path.join(verification, "another.log");
  const workers = path.join(root, "workers.json"), pkg = path.join(root, "pinned-package.json");
  const otherEvidence = path.join(root, "attempt-b-evidence");
  fs.writeFileSync(workers, "registry bytes");
  fs.writeFileSync(pkg, "package bytes");
  fs.symlinkSync(path.dirname(verification), otherEvidence);
  const code = `
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const [sibling, workers, pkg, otherEvidence, siblingTemp] = process.argv.slice(1);
fs.writeFileSync("allowed", "checkout");
fs.writeFileSync(path.join(process.env.TMPDIR, "allowed"), "temp");
fs.linkSync("allowed", "allowed-link");
assert.equal(fs.readFileSync("allowed-link", "utf8"), "checkout");
assert.ok(execFileSync("/bin/ps", ["-p", String(process.pid), "-o", "lstart="], { encoding: "utf8" }).trim());
const child = spawnSync("/bin/sh", ["-c", 'printf refused > "$1"', "sh", sibling], { encoding: "utf8" });
assert.notEqual(child.status, 0);
assert.ok(child.stderr.includes(sibling), child.stderr);
assert.match(child.stderr, /Operation not permitted|Permission denied/);
fs.symlinkSync(process.cwd(), "replacement");
const denied = action => assert.throws(action, { code: /^(EPERM|EACCES)$/ });
denied(() => fs.renameSync("replacement", otherEvidence));
denied(() => fs.writeFileSync(workers, "replacement registry"));
denied(() => fs.writeFileSync(pkg, "replacement package"));
denied(() => fs.writeFileSync(path.join(siblingTemp, "denied"), "sibling write"));
denied(() => fs.linkSync(workers, "protected-link"));
denied(() => fs.linkSync(path.join(siblingTemp, "sentinel"), path.join(process.env.TMPDIR, "protected-link")));
`;
  const sentinel = path.join(siblingTemp, "sentinel");
  fs.writeFileSync(sentinel, "original sentinel");
  const result = spawnSync(sandbox.command, [...sandbox.args, process.execPath, "-e", code, sibling, workers, pkg, otherEvidence, siblingTemp],
    { cwd: checkout, env: { ...process.env, TMPDIR: tempRoot }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(checkout, "allowed"), "utf8"), "checkout");
  assert.equal(fs.readFileSync(path.join(tempRoot, "allowed"), "utf8"), "temp");
  assert.equal(fs.existsSync(sibling), false);
  assert.deepEqual(fs.readdirSync(siblingTemp), ["sentinel"]);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "original sentinel");
  assert.equal(fs.statSync(sentinel).nlink, 1);
  assert.equal(fs.statSync(workers).nlink, 1);
  assert.equal(fs.readlinkSync(otherEvidence), path.dirname(verification));
  assert.equal(fs.readFileSync(workers, "utf8"), "registry bytes");
  assert.equal(fs.readFileSync(pkg, "utf8"), "package bytes");
});

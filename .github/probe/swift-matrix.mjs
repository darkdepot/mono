// One-off diagnostics for MONO-908, not an acceptance check.
// Compares ways to keep the system's .TemporaryItems inside the writable t.
// The sandbox profile is the real one and stays unchanged in every variant.
// Usage: node swift-matrix.mjs <code checkout> <output dir> <repeat>
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Two variants run without the Mono sandbox. Only a disposable machine may do that.
if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  throw new Error("only for a disposable GitHub-hosted macOS machine");

const [code, out, repeatText] = process.argv.slice(2);
const repeat = Number(repeatText);
const load = name => import(pathToFileURL(path.join(code, "scripts", name)).href);
const sandboxing = await load("host-verification-sandbox.mjs");
const { verificationEnvironment } = await load("runtime.mjs");
fs.mkdirSync(out, { recursive: true });

// The package and the commands come from the real test, so they cannot drift.
const source = fs.readFileSync(path.join(code, "scripts/host-verification-sandbox.test.mjs"), "utf8");
const body = source.slice(source.indexOf('test("SwiftPM builds and runs XCTest'));
const literal = (file, quote) => {
  const start = body.indexOf(file); assert.ok(start > 0, file);
  const from = body.indexOf(quote, start + file.length + 1) + 1, text = body.slice(from, body.indexOf(quote, from));
  return quote === '"' ? JSON.parse('"' + text + '"') : text;
};
const files = {
  "Package.swift": literal('"Package.swift"', "`"),
  "Sources/Example/Value.swift": literal('"Sources/Example/Value.swift"', '"'),
  "Tests/ExampleTests/ValueTests.swift": literal('"Tests/ExampleTests/ValueTests.swift"', "`"),
};
assert.match(files["Package.swift"], /^\/\/ swift-tools-version: 5\.9\n/);
assert.equal(files["Sources/Example/Value.swift"], "public let value = 42\n");
assert.match(files["Tests/ExampleTests/ValueTests.swift"], /testPrivateTempLink/);
const script = 'export HOME="$TMPDIR" CLANG_MODULE_CACHE_PATH="$TMPDIR/modules"; ' +
  '/usr/bin/swift package --disable-sandbox dump-package >/dev/null; /usr/bin/swift test --disable-sandbox';
assert.ok(body.includes(script.split("; ")[0]) && body.includes(script.slice(script.indexOf("/usr/bin/swift"))), "commands differ from the test");

const run = (command, args, options = {}) => spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20, ...options });
const show = (command, ...args) => { const r = run(command, args); return `$ ${[command, ...args].join(" ")}\n${r.stdout ?? ""}${r.stderr ?? ""}[exit ${r.status}]\n`; };
const stamp = date => { const p = n => String(n).padStart(2, "0"); return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`; };
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The host prepares the volume before the sandbox starts. "none" is today's behavior.
const folders = `folders.${process.getuid()}`;
const prepare = {
  none() {},
  root(root) { fs.symlinkSync("t/.ti", path.join(root, ".TemporaryItems")); },
  user(root) {
    const top = path.join(root, ".TemporaryItems"); fs.mkdirSync(top); fs.symlinkSync("../t/.ti", path.join(top, folders)); fs.chmodSync(top, 0o1311);
  },
  leaf(root) {
    const top = path.join(root, ".TemporaryItems"), user = path.join(top, folders);
    fs.mkdirSync(user, { recursive: true, mode: 0o700 }); fs.symlinkSync("../../t/.ti", path.join(user, "TemporaryItems")); fs.chmodSync(top, 0o1311);
  },
};
const variants = Object.keys(prepare).map(way => ["volume", true, way]);
const order = variants.map((_, index) => variants[(index + repeat - 1) % variants.length]);
const results = [];
for (const [place, sandboxed, way] of order) {
  const name = `${way}-${repeat}`;
  const staging = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "swift-matrix-"));
  const image = path.join(staging, "volume");
  const result = { name, place, sandboxed, way, repeat };
  let root, mounted = false;
  try {
    let checkout, tempRoot;
    if (place === "volume") {
      root = sandboxing.createVerificationMount([]);
      ({ checkout, tempRoot } = sandboxing.mountVerificationVolume(image, root));
      mounted = true;
    } else {
      // Same parent and the same layout, but on the system disk.
      root = fs.mkdtempSync("/Users/Shared/.pf");
      [checkout, tempRoot] = ["checkout", "t"].map(child => { const dir = path.join(root, child); fs.mkdirSync(dir, { mode: 0o700 }); return dir; });
    }
    if (way !== "none") fs.mkdirSync(path.join(tempRoot, ".ti"), { mode: 0o700 });
    prepare[way](root);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
      fs.writeFileSync(path.join(checkout, file), text);
    }
    const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: checkout });
    git("init", "-q", "--template="); git("add", "."); git("commit", "-qm", "Swift package");
    const env = { ...verificationEnvironment(), TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot };
    const prefix = [];
    if (sandboxed) { const s = sandboxing.hostVerificationSandbox(checkout, tempRoot); prefix.push(s.command, ...s.args); fs.writeFileSync(path.join(out, name + ".profile.txt"), s.args[1]); }
    const inside = (...args) => run([...prefix, ...args][0], [...prefix, ...args].slice(1), { cwd: checkout, env });
    const started = new Date();
    // A known forbidden write proves that the denial journal below works.
    const control = path.join("/Users/Shared", "denied-" + name);
    if (sandboxed) { result.controlDenied = inside("/usr/bin/touch", control).status !== 0; assert.equal(fs.existsSync(control), false); }
    // Outside checkout and t the volume must stay read-only for the command.
    result.rootDenied = inside("/usr/bin/touch", path.join(root, "outside")).status !== 0 && !fs.existsSync(path.join(root, "outside"));
    if (way !== "none") result.linkKept = inside("/bin/mv", path.join(root, ".TemporaryItems"), path.join(tempRoot, "moved")).status !== 0;
    const before = show("/bin/ls", "-laOe@", root) + show("/sbin/mount") + show("/bin/df", "-k", checkout) + show("/bin/df", "-i", checkout);
    const child = inside("/bin/sh", "-ec", script);
    const ended = new Date();
    const log = `${child.stdout}${child.stderr}`;
    Object.assign(result, { exit: child.status, signal: child.signal, error: child.error?.message ?? null, ms: ended - started,
      ioError: log.match(/.*I\/O error.*/)?.[0] ?? null, built: /Build complete!/.test(log),
      testValue: /testValue.*passed/.test(log), testPrivateTempLink: /testPrivateTempLink.*passed/.test(log) });
    fs.writeFileSync(path.join(out, name + ".log"), log);
    const build = path.join(checkout, ".build");
    const maps = fs.existsSync(build) ? fs.readdirSync(build, { recursive: true }).filter(f => f.endsWith("output-file-map.json")).map(f => path.join(build, f)) : [];
    const after = show("/bin/ls", "-laOe@", root, checkout, tempRoot) + maps.map(f => show("/bin/ls", "-laOe@", path.dirname(f)) + show("/usr/bin/stat", "-x", f)).join("") + show("/bin/df", "-k", checkout);
    fs.writeFileSync(path.join(out, name + ".state.txt"), `== before\n${before}\n== after\n${after}`);
    pause(3000);
    const journal = run("/usr/bin/log", ["show", "--style", "compact", "--info", "--start", stamp(started), "--end", stamp(new Date(Date.now() + 1000)),
      "--predicate", 'eventMessage CONTAINS " deny(" OR (process == "kernel" AND eventMessage CONTAINS "Sandbox")']);
    fs.writeFileSync(path.join(out, name + ".denials.txt"), `${journal.stdout}${journal.stderr}[exit ${journal.status}]\n`);
    result.journalSeesControl = sandboxed ? journal.stdout.includes("denied-" + name) : null;
  } catch (error) { result.harness = error.stack; }
  finally {
    try {
      if (mounted) sandboxing.releaseVerificationVolume(image);
      else if (place === "folder" && root) fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(staging, { recursive: true, force: true });
    } catch (error) { result.cleanup = error.message; }
  }
  results.push(result);
  console.log(JSON.stringify(result));
}
fs.writeFileSync(path.join(out, `results-${repeat}.json`), JSON.stringify(results, null, 2) + "\n");
// A failed Swift build is a finding. Only a broken harness fails the job.
if (results.some(r => r.harness || r.cleanup)) process.exitCode = 1;

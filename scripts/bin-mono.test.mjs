import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER_SRC = path.join(REPO_ROOT, "bin", "mono");
const REAL_VERSION = fs.readFileSync(path.join(REPO_ROOT, "VERSION"), "utf8").trim();
const REAL_TMP = fs.realpathSync(os.tmpdir());
const HOST_PLATFORM = `${process.platform === "darwin" ? "macos" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

function safeRmTmp(dir) {
  const resolved = path.resolve(dir);
  assert.ok(resolved.startsWith(REAL_TMP + path.sep) && path.basename(resolved).startsWith("mono-bin-test-"));
  fs.rmSync(resolved, { recursive: true, force: true });
}

function findTool(name) {
  for (const dir of ["/usr/bin", "/bin", "/sbin", "/usr/sbin", ...(process.env.PATH || "").split(path.delimiter)]) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

function createMinimalPath(baseDir, overrides = {}) {
  const binDir = path.join(baseDir, "min-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const tools = ["sh", "uname", "tr", "awk", "curl", "shasum", "sha256sum", "date", "cp", "mv", "chmod", "mkdir", "rmdir", "rm", "dirname", "readlink", "find", "sort", "cat", "sleep", "printf"];
  for (const tool of tools) {
    if (Object.hasOwn(overrides, tool)) continue;
    const resolved = findTool(tool);
    if (resolved) fs.symlinkSync(resolved, path.join(binDir, tool));
  }
  for (const [tool, content] of Object.entries(overrides)) {
    if (content !== null) fs.writeFileSync(path.join(binDir, tool), content, { mode: 0o755 });
  }
  assert.equal(fs.existsSync(path.join(binDir, "node")), false);
  return binDir;
}

function createEnv(t, { version = REAL_VERSION, withSpaces = false, overrides = {}, withNative = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(REAL_TMP, withSpaces ? "mono-bin-test-with space-" : "mono-bin-test-"));
  const restoreModes = [];
  t.after(() => {
    for (const [p, m] of restoreModes) { try { fs.chmodSync(p, m); } catch { /* ignore */ } }
    safeRmTmp(tmp);
  });
  const packDir = path.join(tmp, withSpaces ? "pack dir" : "pack");
  const homeDir = path.join(tmp, withSpaces ? "home dir" : "home");
  const monoHome = path.join(tmp, withSpaces ? "mono home" : "mono-home");
  const xdgCache = path.join(tmp, withSpaces ? "xdg cache" : "xdg-cache");
  fs.mkdirSync(path.join(packDir, "bin"), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  const launcher = path.join(packDir, "bin", "mono");
  fs.copyFileSync(LAUNCHER_SRC, launcher);
  fs.chmodSync(launcher, 0o755);
  fs.writeFileSync(path.join(packDir, "VERSION"), `${version}\n`);
  if (withNative) {
    fs.mkdirSync(path.join(packDir, "native", "mono_cli"), { recursive: true });
    fs.writeFileSync(path.join(packDir, "native", "workspace.blood"), 'workspace { toolchain: "0.0.30" }\n');
    fs.writeFileSync(path.join(packDir, "native", "mono_cli", "main.blood"), "fn main() {}\n");
  }
  const minPath = createMinimalPath(tmp, overrides);
  return {
    tmp, packDir, launcher, homeDir, monoHome, xdgCache, minPath, version,
    trackChmod(p, mode) { restoreModes.push([p, mode]); },
    env(extra = {}) {
      const base = { PATH: minPath, HOME: homeDir, MONO_HOME: monoHome, XDG_CACHE_HOME: xdgCache };
      for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete base[k]; else base[k] = v; }
      return base;
    },
  };
}

function fakeBinary(tag, exitCode = 0, { markerFile = null, echoStdin = false } = {}) {
  const touch = markerFile ? `printf 'RAN\\n' >> "${markerFile}"\n` : "";
  const stdinBlock = echoStdin ? `printf 'stdin=<<'; cat; printf '>>\\n'\n` : "";
  return `#!/bin/sh\n${touch}printf 'tag=%s\\nargc=%s\\n' "${tag}" "$#"\nfor a in "$@"; do printf 'arg=<<%s>>\\n' "$a"; done\n${stdinBlock}exit ${exitCode}\n`;
}

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sockets = new Set();
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  const close = () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); });
  t.after(close);
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

function runAsync(cmd, args, { timeoutMs = 15000, input = null, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: [input !== null ? "pipe" : "ignore", "pipe", "pipe"], ...options });
    let stdout = ""; let stderr = ""; let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { process.kill(child.pid, "SIGKILL"); } catch { /* exited */ }
      reject(new Error(`child timed out after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    child.on("close", (status, signal) => {
      if (!settled) { settled = true; clearTimeout(timer); resolve({ status, signal, stdout, stderr, pid: child.pid }); }
    });
    if (input !== null) { child.stdin.end(input); }
  });
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

async function killAndWait(child, signal = "SIGTERM", timeoutMs = 5000) {
  const exitP = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { process.kill(child.pid, "SIGKILL"); } catch { /* exited */ }
      reject(new Error(`child ${child.pid} did not exit after ${signal} within ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("close", (status, sig) => { clearTimeout(timer); resolve({ status, signal: sig }); });
  });
  process.kill(child.pid, signal);
  return exitP;
}

test("bin/mono syntax, permissions, no node/bash/python/locks, default HTTPS flags", async (t) => {
  assert.equal(fs.statSync(LAUNCHER_SRC).mode & 0o111, 0o111);
  const src = fs.readFileSync(LAUNCHER_SRC, "utf8");
  assert.ok(src.startsWith("#!/bin/sh\nset -eu\n"));
  for (const forbidden of ["node", "bash", "python", "--insecure", "--no-check-certificate", "acquire_lock", "release_lock", "pid_is_dead"]) {
    assert.equal(new RegExp(`\\b${forbidden}\\b`, "i").test(src), false, `must not contain ${forbidden}`);
  }
  assert.equal(spawnSync("/bin/sh", ["-n", LAUNCHER_SRC], { timeout: 5000 }).status, 0);
  if (fs.existsSync("/bin/dash")) assert.equal(spawnSync("/bin/dash", ["-n", LAUNCHER_SRC], { timeout: 5000 }).status, 0);

  const fx = createEnv(t, { overrides: { curl: `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/curl.log"\nexit 22\n` } });
  const res = await runAsync(fx.launcher, ["check"], { env: fx.env() });
  assert.notEqual(res.status, 0);
  const args = fs.readFileSync(path.join(fx.homeDir, "curl.log"), "utf8");
  assert.match(args, /--proto\n=https/);
  assert.match(args, /--proto-redir\n=https/);
  assert.match(args, /--speed-limit\n1\n--speed-time\n30/);
  assert.doesNotMatch(args, /--max-time/);
  assert.match(args, new RegExp(`https://github\\.com/darkdepot/mono/releases/download/v${fx.version.replaceAll(".", "\\.")}/SHA256SUMS\\.txt`));

  // Explicit MONO_RELEASE_BASE_URL also passes stall speed-limit without --max-time
  const resCustom = await runAsync(fx.launcher, ["check"], { env: fx.env({ MONO_RELEASE_BASE_URL: "http://127.0.0.1:9" }) });
  assert.notEqual(resCustom.status, 0);
  const customArgs = fs.readFileSync(path.join(fx.homeDir, "curl.log"), "utf8");
  assert.match(customArgs, /--speed-limit\n1\n--speed-time\n30/);
  assert.doesNotMatch(customArgs, /--max-time/);
});

test("MONO_BIN priority (even with native/ + blood), exact args, stdin, exit code, and fail-fast", async (t) => {
  const fx = createEnv(t, {
    withSpaces: true,
    withNative: true,
    overrides: { blood: `#!/bin/sh\nprintf 'ran\\n' >> "$HOME/blood.log"\nexit 1\n` },
  });
  const binPath = path.join(fx.tmp, "custom mono");
  fs.writeFileSync(binPath, fakeBinary("explicit", 42, { echoStdin: true }), { mode: 0o755 });
  const ok = await runAsync(fx.launcher, ["", "a  b", "*"], {
    cwd: fx.packDir,
    env: fx.env({ MONO_BIN: binPath }),
    input: "hello stdin\n",
  });
  assert.equal(ok.status, 42);
  assert.equal(ok.stdout, "tag=explicit\nargc=3\narg=<<>>\narg=<<a  b>>\narg=<<*>>\nstdin=<<hello stdin\n>>\n");
  assert.equal(fs.existsSync(path.join(fx.homeDir, "blood.log")), false, "MONO_BIN must win over native/ build");

  const nonExec = path.join(fx.tmp, "noexec");
  fs.writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  for (const bad of [path.join(fx.tmp, "missing-bin"), nonExec, fx.tmp]) {
    const res = await runAsync(fx.launcher, [], { env: fx.env({ MONO_BIN: bad }) });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /MONO_BIN/);
  }
});

test("release download, SHA-256, offline cache, spaces, symlink, file://, dash, legacy home", async (t) => {
  const fx = createEnv(t, { withSpaces: true });
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const body = Buffer.from(fakeBinary("rel-ok", 7, { echoStdin: true }));
  const sum = sha256(body);
  let hits = 0;
  const srv = await startServer(t, (req, res) => {
    hits++;
    if (req.url === `/v${fx.version}/SHA256SUMS.txt`) { res.writeHead(200); res.end(`${sum.toUpperCase()}  ${asset}\n`); }
    else if (req.url === `/v${fx.version}/${asset}`) { res.writeHead(200); res.end(body); }
    else { res.writeHead(404); res.end(); }
  });
  const linkDir = path.join(fx.tmp, "link dir");
  fs.mkdirSync(linkDir, { recursive: true });
  const symLauncher = path.join(linkDir, "mono-link");
  fs.symlinkSync(fx.launcher, symLauncher);

  const first = await runAsync(symLauncher, ["", "hi  there", "*"], {
    cwd: fx.packDir,
    env: fx.env({ MONO_RELEASE_BASE_URL: `${srv.url}/` }),
    input: "pipe-in\n",
  });
  assert.equal(first.status, 7, first.stderr);
  assert.equal(first.stdout, "tag=rel-ok\nargc=3\narg=<<>>\narg=<<hi  there>>\narg=<<*>>\nstdin=<<pipe-in\n>>\n");
  assert.equal(hits, 2);
  assert.deepEqual(fs.readdirSync(path.join(fx.monoHome, "bin", fx.version)), [`mono-${HOST_PLATFORM}`]);

  await srv.close();
  const offline = await runAsync(symLauncher, ["offline"], {
    env: fx.env({ MONO_RELEASE_BASE_URL: "http://127.0.0.1:1" }),
    input: "",
  });
  assert.equal(offline.status, 7, offline.stderr);
  assert.equal(offline.stdout, "tag=rel-ok\nargc=1\narg=<<offline>>\nstdin=<<>>\n");

  // dash + file:// + legacy ~/.mono-agent-workflow
  const fx2 = createEnv(t);
  const legacyHome = path.join(fx2.homeDir, ".mono-agent-workflow");
  fs.mkdirSync(legacyHome, { recursive: true });
  const fileRepo = path.join(fx2.tmp, "releases", `v${fx2.version}`);
  fs.mkdirSync(fileRepo, { recursive: true });
  fs.writeFileSync(path.join(fileRepo, asset), body);
  fs.writeFileSync(path.join(fileRepo, "SHA256SUMS.txt"), `${sum}  ${asset}\n`);
  const shellBin = fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh";
  const dashRes = await runAsync(shellBin, [fx2.launcher, "via-file"], {
    env: fx2.env({ MONO_HOME: undefined, MONO_RELEASE_BASE_URL: pathToFileURL(path.join(fx2.tmp, "releases")).href }),
    input: "",
  });
  assert.equal(dashRes.status, 7, dashRes.stderr);
  assert.equal(dashRes.stdout, "tag=rel-ok\nargc=1\narg=<<via-file>>\nstdin=<<>>\n");
  assert.ok(fs.existsSync(path.join(legacyHome, "bin", fx2.version, `mono-${HOST_PLATFORM}`)));
});

test("CDPATH=. does not break pack root or VERSION resolution", async (t) => {
  const fx = createEnv(t);
  const cached = path.join(fx.monoHome, "bin", fx.version, `mono-${HOST_PLATFORM}`);
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(cached, fakeBinary("cdpath-ok", 0), { mode: 0o755 });
  for (const shellBin of fs.existsSync("/bin/dash") ? ["/bin/sh", "/bin/dash"] : ["/bin/sh"]) {
    const res = await runAsync(shellBin, ["bin/mono", "arg 1"], {
      cwd: fx.packDir,
      env: fx.env({ CDPATH: ".", MONO_RELEASE_BASE_URL: "http://127.0.0.1:1" }),
    });
    assert.equal(res.status, 0, `${shellBin}: ${res.stderr}`);
    assert.equal(res.stdout, "tag=cdpath-ok\nargc=1\narg=<<arg 1>>\n");
  }
});

test("rejects unverified, mismatched, conflicting, truncated, empty, and unwritable downloads", async (t) => {
  const fx = createEnv(t);
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const sentinel = path.join(fx.tmp, "never-run");
  const payload = Buffer.from(fakeBinary("evil", 0, { markerFile: sentinel }));
  const goodSum = sha256(payload);
  const cases = [
    { name: "hash-mismatch", sums: `${"a".repeat(64)}  ${asset}\n`, bin: payload, errRe: /SHA-256 mismatch/i },
    { name: "missing-entry", sums: `${goodSum}  other-asset\n`, bin: payload, errRe: /not found in SHA256SUMS\.txt/i },
    { name: "regex-dot-spoof", sums: `${goodSum}  ${asset.replace(".", "x")}\n`, bin: payload, errRe: /not found in SHA256SUMS\.txt/i },
    { name: "suffix-spoof", sums: `${goodSum}  ${asset}.sig\n`, bin: payload, errRe: /not found in SHA256SUMS\.txt/i },
    { name: "conflicting-sums", sums: `${goodSum}  ${asset}\n${"b".repeat(64)}  ${asset}\n`, bin: payload, errRe: /conflicting SHA-256/i },
    { name: "short-hash", sums: `${goodSum.slice(0, 63)}  ${asset}\n`, bin: payload, errRe: /malformed SHA-256/i },
    { name: "long-hash", sums: `${goodSum}0  ${asset}\n`, bin: payload, errRe: /malformed SHA-256/i },
    { name: "non-hex-hash", sums: `${"g".repeat(64)}  ${asset}\n`, bin: payload, errRe: /malformed SHA-256/i },
    { name: "empty-sums", sums: "", bin: payload, errRe: /SHA256SUMS\.txt is empty/i },
    { name: "empty-binary", sums: `${sha256(Buffer.alloc(0))}  ${asset}\n`, bin: Buffer.alloc(0), errRe: /downloaded binary is empty/i },
    { name: "truncated-download", sums: `${goodSum}  ${asset}\n`, truncate: true },
  ];
  let active = cases[0];
  const srv = await startServer(t, (req, res) => {
    if (req.url === `/v${fx.version}/SHA256SUMS.txt`) { res.writeHead(200); res.end(active.sums); }
    else if (req.url === `/v${fx.version}/${asset}`) {
      if (active.truncate) { res.writeHead(200, { "Content-Length": String(payload.length + 500) }); res.write(payload.subarray(0, 10)); res.destroy(); }
      else { res.writeHead(200); res.end(active.bin); }
    } else { res.writeHead(404); res.end(); }
  });
  for (const c of cases) {
    active = c;
    const caseHome = path.join(fx.tmp, `case-${c.name}`);
    const res = await runAsync(fx.launcher, [], { env: fx.env({ MONO_HOME: caseHome, MONO_RELEASE_BASE_URL: srv.url }) });
    assert.notEqual(res.status, 0, `${c.name} must fail`);
    if (c.errRe) assert.match(res.stderr, c.errRe, `${c.name} stderr: ${res.stderr}`);
    assert.equal(fs.existsSync(sentinel), false, `${c.name} must never execute`);
    const dir = path.join(caseHome, "bin", fx.version);
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], `${c.name} must leave cache clean`);
  }
  const roHome = path.join(fx.tmp, "ro-home");
  const roDir = path.join(roHome, "bin", fx.version);
  fs.mkdirSync(roDir, { recursive: true });
  fs.chmodSync(roDir, 0o555);
  fx.trackChmod(roDir, 0o755);
  active = { name: "valid", sums: `${goodSum}  ${asset}\n`, bin: payload };
  const roRes = await runAsync(fx.launcher, [], { env: fx.env({ MONO_HOME: roHome, MONO_RELEASE_BASE_URL: srv.url }) });
  assert.notEqual(roRes.status, 0);
  assert.equal(fs.existsSync(sentinel), false);
});

test("validates VERSION and platform before path/URL use", async (t) => {
  let reqs = 0;
  const srv = await startServer(t, (_req, res) => { reqs++; res.writeHead(404); res.end(); });
  for (const badVer of ["../1.0.0", "1.0.0;id", "v1.0.0", "", "1.0.0\n2.0.0"]) {
    const fx = createEnv(t, { version: badVer });
    const res = await runAsync(fx.launcher, [], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) });
    assert.notEqual(res.status, 0, `VERSION=${JSON.stringify(badVer)} must fail`);
  }
  assert.equal(reqs, 0, "invalid VERSION must fail before any network call");

  for (const [s, m] of [["MINGW64_NT-10.0", "x86_64"], ["Darwin", "ppc64"], ["FreeBSD", "x86_64"]]) {
    const fx = createEnv(t, { overrides: { uname: `#!/bin/sh\n[ "$1" = "-s" ] && printf '%s\\n' "${s}" || printf '%s\\n' "${m}"\n` } });
    const res = await runAsync(fx.launcher, [], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /unsupported platform/i);
  }
});

test("parallel release downloads and SIGTERM during download leave no temp dirs", async (t) => {
  const fx = createEnv(t);
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const body = Buffer.from(fakeBinary("conc", 0));
  const sum = sha256(body);
  let stallMode = false; let releaseStall = null;
  const srv = await startServer(t, (req, res) => {
    if (req.url === `/v${fx.version}/SHA256SUMS.txt`) { res.writeHead(200); res.end(`${sum}  ${asset}\n`); }
    else if (req.url === `/v${fx.version}/${asset}`) {
      if (stallMode) { res.writeHead(200, { "Content-Length": String(body.length + 100) }); res.write(body.subarray(0, 5)); releaseStall = () => res.destroy(); }
      else { setTimeout(() => { res.writeHead(200); res.end(body); }, 120); }
    } else { res.writeHead(404); res.end(); }
  });

  const [r1, r2] = await Promise.all([
    runAsync(fx.launcher, ["a b"], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) }),
    runAsync(fx.launcher, ["c d"], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) }),
  ]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r1.stdout, "tag=conc\nargc=1\narg=<<a b>>\n");
  assert.equal(r2.stdout, "tag=conc\nargc=1\narg=<<c d>>\n");
  assert.deepEqual(fs.readdirSync(path.join(fx.monoHome, "bin", fx.version)), [`mono-${HOST_PLATFORM}`]);

  stallMode = true;
  const sigHome = path.join(fx.tmp, "sig-home");
  const sigDir = path.join(sigHome, "bin", fx.version);
  const sigChild = spawn(fx.launcher, [], { stdio: "ignore", env: fx.env({ MONO_HOME: sigHome, MONO_RELEASE_BASE_URL: srv.url }) });
  t.after(() => { try { process.kill(sigChild.pid, "SIGKILL"); } catch { /* exited */ } if (releaseStall) releaseStall(); });
  const sawTmp = await waitFor(() => fs.existsSync(sigDir) && fs.readdirSync(sigDir).some((n) => n.startsWith(".tmp.")));
  assert.ok(sawTmp, "expected per-process .tmp.* directory during download");
  const sigExit = await killAndWait(sigChild, "SIGTERM");
  assert.ok(sigExit.signal === "SIGTERM" || sigExit.status !== 0);
  assert.deepEqual(fs.readdirSync(sigDir), [], "SIGTERM must remove work dir and leave cache empty");
});

test("local dev build: parallel runs, cache hit, rebuild on edit, SIGTERM cleanup, MONO_RELEASE_ONLY", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf 'build\\n' >> "$HOME/builds.log"
printf 'noisy compiler stdout\\n'
if [ -f "$HOME/hang-marker" ]; then
  printf 'ready\\n' > "$(cat "$HOME/hang-marker")"
  exec sleep 30
fi
sleep 0.12
ver="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "tag=dev\\\\nsrc=%%s\\\\nargc=%%s\\\\n" "%s" "$#"\\nfor a in "$@"; do printf "arg=<<%%s>>\\\\n" "$a"; done\\n' "$ver" > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const devRoot = path.join(fx.xdgCache, "mono", "dev");

  // Two parallel first local builds both succeed and leave no .tmp.* dirs
  const [b1, b2] = await Promise.all([
    runAsync(fx.launcher, ["", "one  two", "*"], { cwd: fx.packDir, env: fx.env() }),
    runAsync(fx.launcher, ["three"], { cwd: fx.packDir, env: fx.env() }),
  ]);
  assert.equal(b1.status, 0, b1.stderr);
  assert.equal(b2.status, 0, b2.stderr);
  assert.equal(b1.stdout, "tag=dev\nsrc=fn main() {}\nargc=3\narg=<<>>\narg=<<one  two>>\narg=<<*>>\n");
  assert.equal(b2.stdout, "tag=dev\nsrc=fn main() {}\nargc=1\narg=<<three>>\n");
  const hashDirs = fs.readdirSync(devRoot);
  assert.equal(hashDirs.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(devRoot, hashDirs[0])), ["mono"]);

  // Cache hit does not invoke blood again
  const buildLog = path.join(fx.homeDir, "builds.log");
  const countBeforeHit = fs.readFileSync(buildLog, "utf8").trim().split("\n").length;
  const hit = await runAsync(fx.launcher, ["cached"], { env: fx.env() });
  assert.equal(hit.status, 0, hit.stderr);
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, countBeforeHit);

  // Editing source between two successful builds rebuilds and runs the new binary
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* v2 */ }\n");
  const rebuilt = await runAsync(fx.launcher, ["v2"], { env: fx.env() });
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  assert.equal(rebuilt.stdout, "tag=dev\nsrc=fn main() { /* v2 */ }\nargc=1\narg=<<v2>>\n");
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, countBeforeHit + 1);
  assert.equal(fs.readdirSync(devRoot).length, 2);

  // MONO_RELEASE_ONLY=1 bypasses local build and uses release cache
  const relBin = path.join(fx.monoHome, "bin", fx.version, `mono-${HOST_PLATFORM}`);
  fs.mkdirSync(path.dirname(relBin), { recursive: true });
  fs.writeFileSync(relBin, fakeBinary("release-only", 0), { mode: 0o755 });
  const relOnly = await runAsync(fx.launcher, ["skip-dev"], { env: fx.env({ MONO_RELEASE_ONLY: "1" }) });
  assert.equal(relOnly.status, 0, relOnly.stderr);
  assert.equal(relOnly.stdout, "tag=release-only\nargc=1\narg=<<skip-dev>>\n");
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, countBeforeHit + 1);

  // SIGTERM during local build leaves no temp dirs or binary in dev cache
  const fxSig = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const readyFile = path.join(fxSig.tmp, "build-ready");
  fs.writeFileSync(path.join(fxSig.homeDir, "hang-marker"), readyFile);
  const buildChild = spawn(fxSig.launcher, [], { stdio: "ignore", env: fxSig.env() });
  t.after(() => { try { process.kill(buildChild.pid, "SIGKILL"); } catch { /* exited */ } });
  assert.ok(await waitFor(() => fs.existsSync(readyFile)), "expected blood stub to start");
  const buildExit = await killAndWait(buildChild, "SIGTERM");
  assert.ok(buildExit.signal === "SIGTERM" || buildExit.status !== 0);
  const sigDev = path.join(fxSig.xdgCache, "mono", "dev");
  for (const h of fs.existsSync(sigDev) ? fs.readdirSync(sigDev) : []) {
    assert.deepEqual(fs.readdirSync(path.join(sigDev, h)), [], "SIGTERM during build must leave dev cache clean");
  }
});

test("unreadable native/ file or directory (find error) aborts local build before invoking blood", async (t) => {
  const bloodStub = `#!/bin/sh\nprintf 'ran\\n' >> "$HOME/builds.log"\nexit 0\n`;
  // Unreadable source file
  const fx = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const srcFile = path.join(fx.packDir, "native", "mono_cli", "main.blood");
  fs.chmodSync(srcFile, 0o000);
  fx.trackChmod(srcFile, 0o644);
  const res = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.notEqual(res.status, 0, "unreadable native/ source must fail");
  assert.equal(fs.existsSync(path.join(fx.homeDir, "builds.log")), false, "blood must not run on hash error");
  assert.equal(fs.existsSync(path.join(fx.xdgCache, "mono", "dev")), false);

  // Unreadable subdirectory causes find error
  const fxDir = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const badSub = path.join(fxDir.packDir, "native", "locked");
  fs.mkdirSync(badSub, { recursive: true });
  fs.chmodSync(badSub, 0o000);
  fxDir.trackChmod(badSub, 0o755);
  const dirRes = await runAsync(fxDir.launcher, [], { env: fxDir.env() });
  assert.notEqual(dirRes.status, 0, "find error in native/ must abort build");
  assert.equal(fs.existsSync(path.join(fxDir.homeDir, "builds.log")), false, "blood must not run on find error");
  assert.equal(fs.existsSync(path.join(fxDir.xdgCache, "mono", "dev")), false);
});

test("snapshot build isolates live edits (cp -p revert and permanent edit) and supports spaces/leading dash", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf 'build\\n' >> "$HOME/builds.log"
if [ -f "$HOME/mutate-file" ]; then
  target="$(cat "$HOME/mutate-file")"
  if [ -f "$HOME/revert-bak" ]; then
    printf 'fn main() { /* poisoned */ }\\n' > "$target"
    cp -p "$(cat "$HOME/revert-bak")" "$target"
  else
    printf 'fn main() { /* v2 */ }\\n' > "$target"
  fi
  rm -f "$HOME/mutate-file"
fi
ver="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "src=%%s\\\\n" "%s"\\n' "$ver" > "$out"
chmod 0755 "$out"
`;
  // Case A: live source mutated and restored with original mtime (cp -p) during build; also include space and leading '-' paths
  const fxRev = createEnv(t, { withSpaces: true, withNative: true, overrides: { blood: bloodStub } });
  const dashDir = path.join(fxRev.packDir, "native", "-sub dir");
  fs.mkdirSync(dashDir, { recursive: true });
  fs.writeFileSync(path.join(dashDir, "-extra.blood"), "// ok\n");
  const liveSrcA = path.join(fxRev.packDir, "native", "mono_cli", "main.blood");
  const bakFile = path.join(fxRev.tmp, "main.blood.bak");
  spawnSync("/bin/cp", ["-p", liveSrcA, bakFile], { timeout: 5000 });
  fs.writeFileSync(path.join(fxRev.homeDir, "mutate-file"), liveSrcA);
  fs.writeFileSync(path.join(fxRev.homeDir, "revert-bak"), bakFile);
  const a1 = await runAsync(fxRev.launcher, [], { env: fxRev.env() });
  assert.equal(a1.status, 0, a1.stderr);
  assert.equal(a1.stdout, "src=fn main() {}\n");
  const a2 = await runAsync(fxRev.launcher, [], { env: fxRev.env() });
  assert.equal(a2.status, 0, a2.stderr);
  assert.equal(a2.stdout, "src=fn main() {}\n");
  const devRootA = path.join(fxRev.xdgCache, "mono", "dev");
  const entriesA = fs.readdirSync(devRootA);
  assert.equal(entriesA.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(devRootA, entriesA[0])), ["mono"]);
  assert.equal(fs.readFileSync(path.join(fxRev.homeDir, "builds.log"), "utf8").trim().split("\n").length, 1);

  // Case B: live source edited permanently during build -> run 1 builds start version, run 2 rebuilds new version
  const fxPerm = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const liveSrcB = path.join(fxPerm.packDir, "native", "mono_cli", "main.blood");
  fs.writeFileSync(path.join(fxPerm.homeDir, "mutate-file"), liveSrcB);
  const b1 = await runAsync(fxPerm.launcher, [], { env: fxPerm.env() });
  assert.equal(b1.status, 0, b1.stderr);
  assert.equal(b1.stdout, "src=fn main() {}\n");
  const b2 = await runAsync(fxPerm.launcher, [], { env: fxPerm.env() });
  assert.equal(b2.status, 0, b2.stderr);
  assert.equal(b2.stdout, "src=fn main() { /* v2 */ }\n");
  const devRootB = path.join(fxPerm.xdgCache, "mono", "dev");
  const entriesB = fs.readdirSync(devRootB);
  assert.equal(entriesB.length, 2);
  for (const h of entriesB) assert.deepEqual(fs.readdirSync(path.join(devRootB, h)), ["mono"]);
  assert.equal(fs.readFileSync(path.join(fxPerm.homeDir, "builds.log"), "utf8").trim().split("\n").length, 2);
});

test("relative PATH entry for blood works after cd native", async (t) => {
  const fx = createEnv(t, { withNative: true });
  const toolsDir = path.join(fx.tmp, "tools");
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.writeFileSync(path.join(toolsDir, "blood"), `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf '#!/bin/sh\\nprintf "rel-blood:%%s\\\\n" "$*"\\n' > "$out"
chmod 0755 "$out"
`, { mode: 0o755 });
  const shellBin = fs.existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh";
  const res = await runAsync(shellBin, [path.relative(fx.tmp, fx.launcher), "ok"], {
    cwd: fx.tmp,
    env: fx.env({ PATH: `./tools:${fx.minPath}` }),
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "rel-blood:ok\n");
});

test("reusable dev-work/src preserves inodes, resets on deleted source or type conflict, and exports MONO_VERSION", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
extra_present=0
[ -f mono_cli/extra.blood ] && extra_present=1
printf '#!/bin/sh\\nprintf "extra=%s version=%%s\\\\n" "$MONO_VERSION"\\n' "$extra_present" > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, { version: "1.9.3", withNative: true, overrides: { blood: bloodStub } });
  const extraFile = path.join(fx.packDir, "native", "mono_cli", "extra.blood");
  fs.writeFileSync(extraFile, "// temp\n");

  const r1 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, "extra=1 version=1.9.3\n");

  const devWork = path.join(fx.xdgCache, "mono", "dev-work");
  const wsIno1 = fs.statSync(path.join(devWork, "src", "workspace.blood")).ino;

  // Normal edit keeps dev-work/src in place and preserves untouched file inode.
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* v2 */ }\n");
  const r2 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout, "extra=1 version=1.9.3\n");
  assert.equal(fs.statSync(path.join(devWork, "src", "workspace.blood")).ino, wsIno1, "normal edit must preserve unchanged file inode");

  // Deleting a source file resets dev-work/src cleanly so stale file disappears.
  fs.unlinkSync(extraFile);
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* v3 */ }\n");
  const r3 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(r3.stdout, "extra=0 version=1.9.3\n");

  // Type conflict (directory where a source file belongs) resets dev-work/src cleanly.
  const mainInDst = path.join(devWork, "src", "mono_cli", "main.blood");
  fs.unlinkSync(mainInDst);
  fs.mkdirSync(mainInDst);
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* v4 */ }\n");
  const r4 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r4.status, 0, r4.stderr);
  assert.equal(r4.stdout, "extra=0 version=1.9.3\n");

  const pwds = fs.readFileSync(path.join(fx.homeDir, "pwds.log"), "utf8").trim().split("\n");
  assert.equal(pwds.length, 4);
  for (const p of pwds) assert.match(p, /dev-work\/src$/);
  assert.equal(fs.existsSync(path.join(devWork, "busy")), false, "busy lock must be released after build");
});

test("interrupted losing contender never deletes winner busy lock and concurrent build uses temp dir", async (t) => {
  const realMkdir = findTool("mkdir");
  assert.ok(realMkdir);
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
src_txt="$(cat mono_cli/main.blood)"
case "$src_txt" in
  *marker=A*)
    printf 'started\\n' > "$HOME/a.started"
    while [ ! -f "$HOME/a.release" ]; do sleep 0.02; done
    ;;
esac
final_txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "built=%%s\\\\n" %s\\n' "'$final_txt'" > "$out"
chmod 0755 "$out"
`;
  const fxA = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const sharedXdg = fxA.xdgCache;
  fs.writeFileSync(path.join(fxA.packDir, "native", "mono_cli", "main.blood"), "marker=A\n");

  // Contender B wraps mkdir: when dev-work/busy fails, sends SIGTERM to its own launcher.
  const fxB = createEnv(t, {
    withNative: true,
    overrides: {
      blood: bloodStub,
      mkdir: `#!/bin/sh\n${realMkdir} "$@"\nrc=$?\nif [ "$rc" -ne 0 ]; then\n  case "$*" in */dev-work/busy*) kill -TERM "$PPID" 2>/dev/null || : ;; esac\nfi\nexit "$rc"\n`,
    },
  });
  fs.writeFileSync(path.join(fxB.packDir, "native", "mono_cli", "main.blood"), "marker=B\n");

  const fxC = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  fs.writeFileSync(path.join(fxC.packDir, "native", "mono_cli", "main.blood"), "marker=C\n");

  const aChild = spawn(fxA.launcher, [], { stdio: ["ignore", "pipe", "pipe"], env: fxA.env({ XDG_CACHE_HOME: sharedXdg }) });
  t.after(() => { try { process.kill(aChild.pid, "SIGKILL"); } catch {} });
  let aOut = "", aErr = "";
  aChild.stdout.on("data", (d) => { aOut += d; });
  aChild.stderr.on("data", (d) => { aErr += d; });
  const aExitP = new Promise((resolve) => aChild.on("close", (status, signal) => resolve({ status, signal })));

  assert.ok(await waitFor(() => fs.existsSync(path.join(fxA.homeDir, "a.started"))), "expected A to enter blood build");
  const busyDir = path.join(sharedXdg, "mono", "dev-work", "busy");
  assert.ok(fs.existsSync(busyDir), "A must hold dev-work/busy");

  // B loses dev-work/busy and receives SIGTERM immediately.
  const bRes = await runAsync(fxB.launcher, [], { env: fxB.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.ok(bRes.signal === "SIGTERM" || bRes.status !== 0, "B must terminate on SIGTERM");
  assert.ok(fs.existsSync(busyDir), "interrupted loser B must NOT remove winner A's dev-work/busy");

  // C runs while A is paused -> immediately falls back to ephemeral temp dir.
  const cRes = await runAsync(fxC.launcher, [], { env: fxC.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(cRes.status, 0, cRes.stderr);
  assert.equal(cRes.stdout, "built=marker=C\n");
  const cPwd = fs.readFileSync(path.join(fxC.homeDir, "pwds.log"), "utf8").trim();
  assert.match(cPwd, /\/\.tmp\.[^/]+\/src$/, "contender while busy must build in temp dir");

  // Release A -> A must output marker=A both now and on subsequent cache hit.
  fs.writeFileSync(path.join(fxA.homeDir, "a.release"), "go\n");
  const aExit = await aExitP;
  assert.equal(aExit.status, 0, aErr);
  assert.equal(aOut, "built=marker=A\n");

  const aHit = await runAsync(fxA.launcher, [], { env: fxA.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(aHit.status, 0, aHit.stderr);
  assert.equal(aHit.stdout, "built=marker=A\n");
});

test("SIGKILL leaves busy lock: fresh builds use temp dir, and >10m stale lock is reclaimed back to dev-work/src", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
if [ -f "$HOME/hang-file" ]; then
  printf 'ready\\n' > "$(cat "$HOME/hang-file")"
  exec sleep 30
fi
txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "ok=%%s\\\\n" %s\\n' "'$txt'" > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const ready = path.join(fx.tmp, "kill-ready");
  fs.writeFileSync(path.join(fx.homeDir, "hang-file"), ready);

  const doomed = spawn(fx.launcher, [], { stdio: "ignore", env: fx.env() });
  t.after(() => { try { process.kill(doomed.pid, "SIGKILL"); } catch {} });
  assert.ok(await waitFor(() => fs.existsSync(ready)), "expected launcher to reach blood stub");
  await killAndWait(doomed, "SIGKILL");
  fs.unlinkSync(path.join(fx.homeDir, "hang-file"));

  const devWork = path.join(fx.xdgCache, "mono", "dev-work");
  const busyDir = path.join(devWork, "busy");
  assert.ok(fs.existsSync(busyDir), "SIGKILL leaves dev-work/busy behind");

  // While lock is fresh (<10 min), next build succeeds in temp dir without removing busy.
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* temp */ }\n");
  const rTemp = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(rTemp.status, 0, rTemp.stderr);
  assert.equal(rTemp.stdout, "ok=fn main() { /* temp */ }\n");
  assert.ok(fs.existsSync(busyDir), "fresh lock must not be removed before 10 min");

  // Age lock past 10 minutes -> next build reclaims dev-work/busy and uses dev-work/src again.
  const staleTime = new Date(Date.now() - 15 * 60 * 1000);
  fs.utimesSync(busyDir, staleTime, staleTime);
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* reclaimed */ }\n");
  const rReclaim = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(rReclaim.status, 0, rReclaim.stderr);
  assert.equal(rReclaim.stdout, "ok=fn main() { /* reclaimed */ }\n");
  assert.equal(fs.existsSync(busyDir), false, "reclaimed busy lock must be removed on exit");

  const pwds = fs.readFileSync(path.join(fx.homeDir, "pwds.log"), "utf8").trim().split("\n");
  assert.equal(pwds.length, 3);
  assert.match(pwds[0], /dev-work\/src$/);
  assert.match(pwds[1], /\/\.tmp\.[^/]+\/src$/);
  assert.match(pwds[2], /dev-work\/src$/);
});

test("snapshot mutated mid-build (exit 0 or build error) falls back once to temp dir; unchanged build error fails immediately", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
if [ -f "$HOME/corrupt-ok" ]; then
  rm -f "$HOME/corrupt-ok"
  printf 'POISONED\\n' > mono_cli/main.blood
fi
if [ -f "$HOME/corrupt-fail" ]; then
  rm -f "$HOME/corrupt-fail"
  printf 'POISONED\\n' > mono_cli/main.blood
  exit 1
fi
if [ -f "$HOME/clean-fail" ]; then
  exit 1
fi
txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "src=%%s\\\\n" %s\\n' "'$txt'" > "$out"
chmod 0755 "$out"
`;
  // Case A: mutated mid-build + exit 0 -> rejected by post-build fingerprint, rebuilt once in temp dir.
  const fxA = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  fs.writeFileSync(path.join(fxA.homeDir, "corrupt-ok"), "1");
  const resA = await runAsync(fxA.launcher, [], { env: fxA.env() });
  assert.equal(resA.status, 0, resA.stderr);
  assert.equal(resA.stdout, "src=fn main() {}\n");
  const pwdsA = fs.readFileSync(path.join(fxA.homeDir, "pwds.log"), "utf8").trim().split("\n");
  assert.equal(pwdsA.length, 2);
  assert.match(pwdsA[0], /dev-work\/src$/);
  assert.match(pwdsA[1], /\/\.tmp\.[^/]+\/src$/);
  const hitA = await runAsync(fxA.launcher, [], { env: fxA.env() });
  assert.equal(hitA.status, 0, hitA.stderr);
  assert.equal(hitA.stdout, "src=fn main() {}\n");

  // Case B: mutated mid-build + build error -> retried once in temp dir and succeeds.
  const fxB = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  fs.writeFileSync(path.join(fxB.homeDir, "corrupt-fail"), "1");
  const resB = await runAsync(fxB.launcher, [], { env: fxB.env() });
  assert.equal(resB.status, 0, resB.stderr);
  assert.equal(resB.stdout, "src=fn main() {}\n");
  const pwdsB = fs.readFileSync(path.join(fxB.homeDir, "pwds.log"), "utf8").trim().split("\n");
  assert.equal(pwdsB.length, 2);
  assert.match(pwdsB[0], /dev-work\/src$/);
  assert.match(pwdsB[1], /\/\.tmp\.[^/]+\/src$/);

  // Case C: build error with unchanged snapshot -> immediate failure without retry.
  const fxC = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  fs.writeFileSync(path.join(fxC.homeDir, "clean-fail"), "1");
  const resC = await runAsync(fxC.launcher, [], { env: fxC.env() });
  assert.notEqual(resC.status, 0);
  assert.match(resC.stderr, /local blood build failed/);
  const pwdsC = fs.readFileSync(path.join(fxC.homeDir, "pwds.log"), "utf8").trim().split("\n");
  assert.equal(pwdsC.length, 1, "build failure on unchanged snapshot must not retry");
});

test("mixed snapshot during copy is detected and retried to build consistent sources", async (t) => {
  const realCp = findTool("cp");
  assert.ok(realCp);
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
a="$(cat mono_cli/a.blood)"
b="$(cat mono_cli/b.blood)"
printf '#!/bin/sh\\nprintf "pair=%%s %%s\\\\n" %s %s\\n' "'$a'" "'$b'" > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, {
    withNative: true,
    overrides: {
      blood: bloodStub,
      cp: `#!/bin/sh
${realCp} "$@"
rc=$?
if [ "$rc" -eq 0 ] && [ -f "$HOME/flip-after-a" ]; then
  case "$*" in
    *a.blood*)
      target_dir="$(cat "$HOME/flip-after-a")"
      rm -f "$HOME/flip-after-a"
      printf 'newA\\n' > "$target_dir/a.blood"
      printf 'newB\\n' > "$target_dir/b.blood"
      ;;
  esac
fi
exit "$rc"
`,
    },
  });
  const cliDir = path.join(fx.packDir, "native", "mono_cli");
  fs.writeFileSync(path.join(cliDir, "a.blood"), "oldA\n");
  fs.writeFileSync(path.join(cliDir, "b.blood"), "oldB\n");
  fs.writeFileSync(path.join(fx.homeDir, "flip-after-a"), cliDir);

  const res = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "pair=newA newB\n", "must never execute mixed oldA newB snapshot");
});

test("symlink at dev-work/src, inside dev-work/src, or at dev-work never touches target", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
printf '#!/bin/sh\\nprintf "safe-ok\\\\n"\\n' > "$out"
chmod 0755 "$out"
`;
  // Case A: dev-work/src is a symlink -> symlink is removed without touching target, replaced with real dir.
  const fxA = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const probeA = path.join(fxA.tmp, "probe-src");
  fs.mkdirSync(probeA, { recursive: true });
  fs.writeFileSync(path.join(probeA, "previous"), "keep-me\n");
  const devWorkA = path.join(fxA.xdgCache, "mono", "dev-work");
  fs.mkdirSync(devWorkA, { recursive: true });
  fs.symlinkSync(probeA, path.join(devWorkA, "src"));
  const resA = await runAsync(fxA.launcher, [], { env: fxA.env() });
  assert.equal(resA.status, 0, resA.stderr);
  assert.equal(resA.stdout, "safe-ok\n");
  assert.deepEqual(fs.readdirSync(probeA), ["previous"]);
  assert.equal(fs.readFileSync(path.join(probeA, "previous"), "utf8"), "keep-me\n");
  assert.equal(fs.lstatSync(path.join(devWorkA, "src")).isSymbolicLink(), false);

  // Case B: nested symlink inside dev-work/src -> dev-work/src is reset cleanly without touching target.
  const fxB = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const probeB = path.join(fxB.tmp, "probe-nested");
  fs.mkdirSync(probeB, { recursive: true });
  fs.writeFileSync(path.join(probeB, "previous"), "keep-me\n");
  const nestedDir = path.join(fxB.xdgCache, "mono", "dev-work", "src", "mono_cli");
  fs.mkdirSync(nestedDir, { recursive: true });
  fs.symlinkSync(path.join(probeB, "previous"), path.join(nestedDir, "main.blood"));
  const resB = await runAsync(fxB.launcher, [], { env: fxB.env() });
  assert.equal(resB.status, 0, resB.stderr);
  assert.equal(resB.stdout, "safe-ok\n");
  assert.equal(fs.readFileSync(path.join(probeB, "previous"), "utf8"), "keep-me\n");

  // Case C: dev-work itself is a symlink -> never traversed or removed, builds in temp dir.
  const fxC = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const probeC = path.join(fxC.tmp, "probe-dev-work");
  fs.mkdirSync(probeC, { recursive: true });
  fs.writeFileSync(path.join(probeC, "previous"), "keep-me\n");
  fs.mkdirSync(path.join(fxC.xdgCache, "mono"), { recursive: true });
  fs.symlinkSync(probeC, path.join(fxC.xdgCache, "mono", "dev-work"));
  const resC = await runAsync(fxC.launcher, [], { env: fxC.env() });
  assert.equal(resC.status, 0, resC.stderr);
  assert.equal(resC.stdout, "safe-ok\n");
  assert.deepEqual(fs.readdirSync(probeC), ["previous"]);
  assert.equal(fs.lstatSync(path.join(fxC.xdgCache, "mono", "dev-work")).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(fxC.homeDir, "pwds.log"), "utf8").trim(), /\/\.tmp\.[^/]+\/src$/);
});

test("hard link inside dev-work/src triggers clean reset so external file is never overwritten", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "src=%%s\\\\n" %s\\n' "'$txt'" > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "version=ONE\n");
  const r1 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r1.stdout, "src=version=ONE\n");

  const srcInCache = path.join(fx.xdgCache, "mono", "dev-work", "src", "mono_cli", "main.blood");
  const backup = path.join(fx.tmp, "external-backup");
  fs.linkSync(srcInCache, backup);
  assert.equal(fs.statSync(srcInCache).nlink, 2);

  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "version=TWO\n");
  const r2 = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(r2.stdout, "src=version=TWO\n");
  assert.equal(fs.readFileSync(backup, "utf8"), "version=ONE\n", "hard-linked external file must remain untouched");
  assert.equal(fs.statSync(backup).nlink, 1);
  assert.equal(fs.statSync(srcInCache).nlink, 1);
});

test("ABA stale-lock takeover (A -> B -> A) discards stale owner artifact and keeps cache A clean", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
if [ -n "\${A1_BEFORE_READY:-}" ] && [ ! -f "$A1_BEFORE_READY" ]; then
  printf 'ready\\n' > "$A1_BEFORE_READY"
  while [ ! -f "$A1_BEFORE_GO" ]; do sleep 0.02; done
fi
txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "built=%%s\\\\n" %s\\n' "'$txt'" > "$out"
chmod 0755 "$out"
if [ -n "\${A1_AFTER_READY:-}" ] && [ ! -f "$A1_AFTER_READY" ]; then
  printf 'ready\\n' > "$A1_AFTER_READY"
  while [ ! -f "$A1_AFTER_GO" ]; do sleep 0.02; done
fi
`;
  const fxA = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const fxB = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const sharedXdg = fxA.xdgCache;
  fs.writeFileSync(path.join(fxA.packDir, "native", "mono_cli", "main.blood"), "code=A\n");
  fs.writeFileSync(path.join(fxB.packDir, "native", "mono_cli", "main.blood"), "code=B\n");

  const beforeReady = path.join(fxA.tmp, "a1-before.ready");
  const beforeGo = path.join(fxA.tmp, "a1-before.go");
  const afterReady = path.join(fxA.tmp, "a1-after.ready");
  const afterGo = path.join(fxA.tmp, "a1-after.go");

  // 1. Start A1; pause right before reading sources inside blood (snap_hash = H(A) already computed).
  const a1 = spawn(fxA.launcher, [], {
    stdio: ["ignore", "pipe", "pipe"],
    env: fxA.env({
      XDG_CACHE_HOME: sharedXdg,
      A1_BEFORE_READY: beforeReady,
      A1_BEFORE_GO: beforeGo,
      A1_AFTER_READY: afterReady,
      A1_AFTER_GO: afterGo,
    }),
  });
  t.after(() => { try { process.kill(a1.pid, "SIGKILL"); } catch {} });
  let a1Out = "", a1Err = "";
  a1.stdout.on("data", (d) => { a1Out += d; });
  a1.stderr.on("data", (d) => { a1Err += d; });
  const a1ExitP = new Promise((resolve) => a1.on("close", (status, signal) => resolve({ status, signal })));

  assert.ok(await waitFor(() => fs.existsSync(beforeReady)), "expected A1 to reach blood wrapper");

  // 2. Simulate dead stale owner (>10m, non-existent PID) while A1 is paused -> B takes over dev-work/busy.
  const busyDir = path.join(sharedXdg, "mono", "dev-work", "busy");
  for (const f of fs.readdirSync(busyDir)) fs.unlinkSync(path.join(busyDir, f));
  fs.writeFileSync(path.join(busyDir, "pid.999999.dead"), "");
  const staleTime = new Date(Date.now() - 12 * 60 * 1000);
  fs.utimesSync(busyDir, staleTime, staleTime);

  // 3. B steals stale lock, overwrites dev-work/src with B, builds B, releases lock.
  const bRes = await runAsync(fxB.launcher, [], { env: fxB.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(bRes.status, 0, bRes.stderr);
  assert.equal(bRes.stdout, "built=code=B\n");

  // 4. Resume A1's blood: it reads B from dev-work/src and writes binary B to A1's tmp_bin, then pauses before returning.
  fs.writeFileSync(beforeGo, "go\n");
  assert.ok(await waitFor(() => fs.existsSync(afterReady)), "expected A1 blood to finish writing binary B");

  // 5. Fresh A2 restores A in dev-work/src, builds A, populates cache A, releases lock.
  const a2Res = await runAsync(fxA.launcher, [], { env: fxA.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(a2Res.status, 0, a2Res.stderr);
  assert.equal(a2Res.stdout, "built=code=A\n");

  // 6. Resume A1: post_hash == H(A), but busy_mark is gone -> A1 must discard binary B and NOT poison cache A.
  fs.writeFileSync(afterGo, "go\n");
  const a1Exit = await a1ExitP;
  assert.equal(a1Exit.status, 0, a1Err);
  assert.equal(a1Out, "built=code=A\n", "A1 must discard tainted artifact and run A");

  // 7. Subsequent cache hit in A must return A (never B).
  const aCache = await runAsync(fxA.launcher, [], { env: fxA.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(aCache.status, 0, aCache.stderr);
  assert.equal(aCache.stdout, "built=code=A\n", "cache for A must contain A, never B");
});

test("stale busy lock (>10m) with a live owner PID is never taken over during copy; contender uses temp dir", async (t) => {
  const realCp = findTool("cp");
  assert.ok(realCp);
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
pwd -P >> "$HOME/pwds.log"
txt="$(cat mono_cli/main.blood)"
printf '#!/bin/sh\\nprintf "built=%%s\\\\n" %s\\n' "'$txt'" > "$out"
chmod 0755 "$out"
`;
  const fxA = createEnv(t, {
    withNative: true,
    overrides: {
      blood: bloodStub,
      cp: `#!/bin/sh
if [ -n "\${HOLD_CP_READY:-}" ] && [ ! -f "$HOLD_CP_READY" ]; then
  case "$*" in
    *main.blood*)
      printf 'ready\\n' > "$HOLD_CP_READY"
      while [ ! -f "$HOLD_CP_GO" ]; do sleep 0.02; done
      ;;
  esac
fi
exec ${realCp} "$@"
`,
    },
  });
  const fxB = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const sharedXdg = fxA.xdgCache;
  fs.writeFileSync(path.join(fxA.packDir, "native", "mono_cli", "main.blood"), "code=A\n");
  fs.writeFileSync(path.join(fxB.packDir, "native", "mono_cli", "main.blood"), "code=B\n");

  const cpReady = path.join(fxA.tmp, "cp.ready");
  const cpGo = path.join(fxA.tmp, "cp.go");
  const aChild = spawn(fxA.launcher, [], {
    stdio: ["ignore", "pipe", "pipe"],
    env: fxA.env({ XDG_CACHE_HOME: sharedXdg, HOLD_CP_READY: cpReady, HOLD_CP_GO: cpGo }),
  });
  t.after(() => { try { process.kill(aChild.pid, "SIGKILL"); } catch {} });
  let aOut = "", aErr = "";
  aChild.stdout.on("data", (d) => { aOut += d; });
  aChild.stderr.on("data", (d) => { aErr += d; });
  const aExitP = new Promise((resolve) => aChild.on("close", (status, signal) => resolve({ status, signal })));

  assert.ok(await waitFor(() => fs.existsSync(cpReady)), "expected A to pause right before cp -p");
  const busyDir = path.join(sharedXdg, "mono", "dev-work", "busy");
  const staleTime = new Date(Date.now() - 12 * 60 * 1000);
  fs.utimesSync(busyDir, staleTime, staleTime);
  const aMarkers = fs.readdirSync(busyDir);
  assert.equal(aMarkers.length, 1);

  // B sees >10m busy dir, but A's PID is still alive -> B must NOT steal busy and must build in temp dir.
  const bRes = await runAsync(fxB.launcher, [], { env: fxB.env({ XDG_CACHE_HOME: sharedXdg }) });
  assert.equal(bRes.status, 0, bRes.stderr);
  assert.equal(bRes.stdout, "built=code=B\n");
  assert.match(fs.readFileSync(path.join(fxB.homeDir, "pwds.log"), "utf8").trim(), /\/\.tmp\.[^/]+\/src$/);
  assert.deepEqual(fs.readdirSync(busyDir), aMarkers, "live owner's busy lock and marker must remain untouched");

  // Release A -> A finishes cleanly in dev-work/src and caches A.
  fs.writeFileSync(cpGo, "go\n");
  const aExit = await aExitP;
  assert.equal(aExit.status, 0, aErr);
  assert.equal(aOut, "built=code=A\n");
  assert.match(fs.readFileSync(path.join(fxA.homeDir, "pwds.log"), "utf8").trim(), /dev-work\/src$/);
  assert.equal(fs.existsSync(busyDir), false);
});

test("release_busy removes only its own marker and uses rmdir so a new owner's busy lock is never deleted", async (t) => {
  const realRm = findTool("rm");
  assert.ok(realRm);
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf '#!/bin/sh\\nprintf "done-ok\\\\n"\\n' > "$out"
chmod 0755 "$out"
`;
  // Wrap rm: when release_busy deletes A's marker inside dev-work/busy, simulate a new owner's marker arriving before rmdir.
  const fx = createEnv(t, {
    withNative: true,
    overrides: {
      blood: bloodStub,
      rm: `#!/bin/sh
${realRm} "$@"
rc=$?
for arg in "$@"; do
  case "$arg" in
    */dev-work/busy/pid.*)
      printf '' > "$(dirname -- "$arg")/pid.999999.other"
      ;;
  esac
done
exit "$rc"
`,
    },
  });
  const res = await runAsync(fx.launcher, [], { env: fx.env() });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "done-ok\n");
  const busyDir = path.join(fx.xdgCache, "mono", "dev-work", "busy");
  assert.ok(fs.existsSync(busyDir), "rmdir must refuse to remove busy dir when another owner's marker is present");
  assert.deepEqual(fs.readdirSync(busyDir), ["pid.999999.other"], "other owner's marker must remain intact");
});

test("bin/mono overrides inherited MONO_VERSION with its own pack VERSION even inside a foreign repo", async (t) => {
  const fx = createEnv(t, { version: "1.9.3" });
  const foreign = path.join(fx.tmp, "foreign-repo");
  fs.mkdirSync(path.join(foreign, "skills"), { recursive: true });
  fs.writeFileSync(path.join(foreign, "VERSION"), "8.7.6\n");
  const binPath = path.join(fx.tmp, "echo-ver");
  fs.writeFileSync(binPath, "#!/bin/sh\nprintf 'MONO_VERSION=%s\\n' \"${MONO_VERSION:-<unset>}\"\n", { mode: 0o755 });

  const res = await runAsync(fx.launcher, ["--version"], {
    cwd: foreign,
    env: fx.env({ MONO_BIN: binPath, MONO_VERSION: "oops" }),
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, "MONO_VERSION=1.9.3\n", "launcher must always export its own pack VERSION, ignoring inherited MONO_VERSION and foreign cwd VERSION");
});

test("bin/mono falls back to MONO_VERSION when no VERSION file is next to the launcher (including piped sh -s)", async (t) => {
  const fx = createEnv(t);
  const standaloneDir = path.join(fx.tmp, "standalone");
  fs.mkdirSync(standaloneDir, { recursive: true });
  const standaloneLauncher = path.join(standaloneDir, "mono");
  fs.copyFileSync(LAUNCHER_SRC, standaloneLauncher);
  fs.chmodSync(standaloneLauncher, 0o755);

  const ver = "0.115.0";
  const asset = `mono-${ver}-${HOST_PLATFORM}`;
  const body = Buffer.from("#!/bin/sh\nprintf 'ver=%s arg=%s\\n' \"$MONO_VERSION\" \"$1\"\n");
  const sum = sha256(body);
  const fileRepo = path.join(fx.tmp, "rel-env", `v${ver}`);
  fs.mkdirSync(fileRepo, { recursive: true });
  fs.writeFileSync(path.join(fileRepo, asset), body);
  fs.writeFileSync(path.join(fileRepo, "SHA256SUMS.txt"), `${sum}  ${asset}\n`);
  const baseUrl = pathToFileURL(path.join(fx.tmp, "rel-env")).href;

  // Standalone launcher without VERSION uses MONO_VERSION
  const ok = await runAsync(standaloneLauncher, ["install"], {
    env: fx.env({ MONO_VERSION: ver, MONO_RELEASE_BASE_URL: baseUrl }),
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, `ver=${ver} arg=install\n`);

  // Piped `sh -s -- install` without pack checkout uses MONO_VERSION and cached binary offline
  const piped = await runAsync("/bin/sh", ["-s", "--", "piped"], {
    env: fx.env({ MONO_VERSION: ver, MONO_RELEASE_BASE_URL: "http://127.0.0.1:1" }),
    input: fs.readFileSync(LAUNCHER_SRC, "utf8"),
  });
  assert.equal(piped.status, 0, piped.stderr);
  assert.equal(piped.stdout, `ver=${ver} arg=piped\n`);

  // Invalid MONO_VERSION is rejected before any download
  for (const bad of ["../1.0.0", "v0.115.0", "0.115.0;id"]) {
    const res = await runAsync(standaloneLauncher, ["install"], {
      env: fx.env({ MONO_VERSION: bad, MONO_RELEASE_BASE_URL: baseUrl }),
    });
    assert.notEqual(res.status, 0, `MONO_VERSION=${bad} must fail`);
  }
});

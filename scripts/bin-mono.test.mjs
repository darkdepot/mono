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
  const tools = ["sh", "uname", "tr", "awk", "curl", "shasum", "sha256sum", "mktemp", "mv", "chmod", "mkdir", "rm", "rmdir", "dirname", "readlink", "find", "sort", "cat", "sleep", "ps", "printf"];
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
  t.after(() => {
    for (const sub of ["mono home", "mono-home", "ro-home"]) {
      try { fs.chmodSync(path.join(tmp, sub, "bin", version), 0o755); } catch { /* ignore */ }
    }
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
    env(extra = {}) {
      const base = { PATH: minPath, HOME: homeDir, MONO_HOME: monoHome, XDG_CACHE_HOME: xdgCache };
      for (const [k, v] of Object.entries(extra)) { if (v === undefined) delete base[k]; else base[k] = v; }
      return base;
    },
  };
}

const fakeBinary = (tag, exitCode = 0, markerFile = null) =>
  `#!/bin/sh\n${markerFile ? `printf 'RAN\\n' >> "${markerFile}"\n` : ""}printf '%s:%s\\n' "${tag}" "$*"\nexit ${exitCode}\n`;

async function startServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sockets = new Set();
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  const close = () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); });
  t.after(close);
  return { url: `http://127.0.0.1:${server.address().port}`, close };
}

function runAsync(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr, pid: child.pid }));
  });
}

test("bin/mono syntax, permissions, no node/bash/python, default HTTPS flags", async (t) => {
  assert.equal(fs.statSync(LAUNCHER_SRC).mode & 0o111, 0o111);
  const src = fs.readFileSync(LAUNCHER_SRC, "utf8");
  assert.ok(src.startsWith("#!/bin/sh\nset -eu\n"));
  for (const forbidden of ["node", "bash", "python", "--insecure", "--no-check-certificate"]) {
    assert.equal(new RegExp(`\\b${forbidden}\\b`, "i").test(src), false, `must not contain ${forbidden}`);
  }
  assert.equal(spawnSync("/bin/sh", ["-n", LAUNCHER_SRC]).status, 0);
  if (fs.existsSync("/bin/dash")) assert.equal(spawnSync("/bin/dash", ["-n", LAUNCHER_SRC]).status, 0);

  const fx = createEnv(t, { overrides: { curl: `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/curl.log"\nexit 22\n` } });
  const res = await runAsync(fx.launcher, ["check"], { env: fx.env() });
  assert.notEqual(res.status, 0);
  const args = fs.readFileSync(path.join(fx.homeDir, "curl.log"), "utf8");
  assert.match(args, /--proto\n=https/);
  assert.match(args, /--proto-redir\n=https/);
  assert.match(args, new RegExp(`https://github\\.com/darkdepot/mono/releases/download/v${fx.version.replaceAll(".", "\\.")}/SHA256SUMS\\.txt`));
});

test("MONO_BIN priority, exit code passthrough, and fail-fast on bad MONO_BIN", async (t) => {
  const fx = createEnv(t, { withSpaces: true });
  const binPath = path.join(fx.tmp, "custom mono");
  fs.writeFileSync(binPath, fakeBinary("explicit", 42), { mode: 0o755 });
  const ok = await runAsync(fx.launcher, ["--flag", "a b"], { env: fx.env({ MONO_BIN: binPath }) });
  assert.equal(ok.status, 42);
  assert.equal(ok.stdout, "explicit:--flag a b\n");

  const nonExec = path.join(fx.tmp, "noexec");
  fs.writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  for (const bad of [path.join(fx.tmp, "missing-bin"), nonExec, fx.tmp]) {
    const res = await runAsync(fx.launcher, [], { env: fx.env({ MONO_BIN: bad }) });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /MONO_BIN/);
  }
});

test("release download, SHA-256 verification, offline cache, spaces, symlink, file://, dash, legacy home", async (t) => {
  const fx = createEnv(t, { withSpaces: true });
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const body = Buffer.from(fakeBinary("rel-ok", 7));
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

  const first = await runAsync(symLauncher, ["docs-check", "hi there"], { env: fx.env({ MONO_RELEASE_BASE_URL: `${srv.url}/` }) });
  assert.equal(first.status, 7, first.stderr);
  assert.equal(first.stdout, "rel-ok:docs-check hi there\n");
  assert.equal(hits, 2);
  assert.deepEqual(fs.readdirSync(path.join(fx.monoHome, "bin", fx.version)), [`mono-${HOST_PLATFORM}`]);

  await srv.close();
  const offline = await runAsync(symLauncher, ["offline"], { env: fx.env({ MONO_RELEASE_BASE_URL: "http://127.0.0.1:1" }) });
  assert.equal(offline.status, 7, offline.stderr);
  assert.equal(offline.stdout, "rel-ok:offline\n");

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
  });
  assert.equal(dashRes.status, 7, dashRes.stderr);
  assert.equal(dashRes.stdout, "rel-ok:via-file\n");
  assert.ok(fs.existsSync(path.join(legacyHome, "bin", fx2.version, `mono-${HOST_PLATFORM}`)));
});

test("rejects unverified, mismatched, conflicting, truncated, empty, and unwritable downloads", async (t) => {
  const fx = createEnv(t);
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const sentinel = path.join(fx.tmp, "never-run");
  const payload = Buffer.from(fakeBinary("evil", 0, sentinel));
  const goodSum = sha256(payload);
  const cases = [
    { name: "hash-mismatch", sums: `${"a".repeat(64)}  ${asset}\n`, bin: payload },
    { name: "missing-entry", sums: `${goodSum}  other-asset\n`, bin: payload },
    { name: "regex-dot-spoof", sums: `${goodSum}  ${asset.replace(".", "x")}\n`, bin: payload },
    { name: "suffix-spoof", sums: `${goodSum}  ${asset}.sig\n`, bin: payload },
    { name: "conflicting-sums", sums: `${goodSum}  ${asset}\n${"b".repeat(64)}  ${asset}\n`, bin: payload },
    { name: "short-hash", sums: `${goodSum.slice(0, 63)}  ${asset}\n`, bin: payload },
    { name: "long-hash", sums: `${goodSum}0  ${asset}\n`, bin: payload },
    { name: "empty-sums", sums: "", bin: payload },
    { name: "empty-binary", sums: `${sha256(Buffer.alloc(0))}  ${asset}\n`, bin: Buffer.alloc(0) },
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
    assert.equal(fs.existsSync(sentinel), false, `${c.name} must never execute`);
    const dir = path.join(caseHome, "bin", fx.version);
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], [], `${c.name} must leave cache clean`);
  }
  const roHome = path.join(fx.tmp, "ro-home");
  const roDir = path.join(roHome, "bin", fx.version);
  fs.mkdirSync(roDir, { recursive: true });
  fs.chmodSync(roDir, 0o555);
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

test("concurrent downloads, SIGTERM cleanup, dead lock reclaim, and live lock preservation", async (t) => {
  const fx = createEnv(t);
  const asset = `mono-${fx.version}-${HOST_PLATFORM}`;
  const body = Buffer.from(fakeBinary("conc", 0));
  const sum = sha256(body);
  let binFetches = 0; let stallMode = false; let releaseStall = null;
  const reqLog = []; const t0 = Date.now();
  const srv = await startServer(t, (req, res) => {
    reqLog.push(`${Date.now() - t0}ms ${req.method} ${req.url}`);
    if (req.url === `/v${fx.version}/SHA256SUMS.txt`) { res.writeHead(200); res.end(`${sum}  ${asset}\n`); }
    else if (req.url === `/v${fx.version}/${asset}`) {
      binFetches++;
      if (stallMode) { res.writeHead(200, { "Content-Length": String(body.length + 100) }); res.write(body.subarray(0, 5)); releaseStall = () => res.destroy(); }
      else { setTimeout(() => { res.writeHead(200); res.end(body); }, 150); }
    } else { res.writeHead(404); res.end(); }
  });

  const [r1, r2] = await Promise.all([
    runAsync(fx.launcher, ["a"], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) }),
    runAsync(fx.launcher, ["b"], { env: fx.env({ MONO_RELEASE_BASE_URL: srv.url }) }),
  ]);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(binFetches, 1, `reqs=${JSON.stringify(reqLog)} r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`);
  assert.deepEqual(fs.readdirSync(path.join(fx.monoHome, "bin", fx.version)), [`mono-${HOST_PLATFORM}`]);

  stallMode = true;
  const sigHome = path.join(fx.tmp, "sig-home");
  const sigDir = path.join(sigHome, "bin", fx.version);
  const sigLock = path.join(sigDir, `.mono-${HOST_PLATFORM}.lock`);
  const sigChild = spawn(fx.launcher, [], { stdio: "ignore", env: fx.env({ MONO_HOME: sigHome, MONO_RELEASE_BASE_URL: srv.url }) });
  t.after(() => { try { process.kill(sigChild.pid, "SIGKILL"); } catch { /* exited */ } if (releaseStall) releaseStall(); });
  for (let i = 0; i < 100 && !fs.existsSync(path.join(sigLock, "pid")); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(fs.existsSync(path.join(sigLock, "pid")));
  process.kill(sigChild.pid, "SIGTERM");
  const sigExit = await new Promise((resolve) => sigChild.on("close", (status, signal) => resolve({ status, signal })));
  assert.ok(sigExit.signal === "SIGTERM" || sigExit.status !== 0);
  assert.deepEqual(fs.readdirSync(sigDir), []);
  stallMode = false;

  const deadPid = spawnSync("/bin/sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();
  const staleHome = path.join(fx.tmp, "stale-home");
  const staleLock = path.join(staleHome, "bin", fx.version, `.mono-${HOST_PLATFORM}.lock`);
  fs.mkdirSync(staleLock, { recursive: true });
  fs.writeFileSync(path.join(staleLock, "pid"), `${deadPid}\n`);
  const staleRes = await runAsync(fx.launcher, ["reclaimed"], { env: fx.env({ MONO_HOME: staleHome, MONO_RELEASE_BASE_URL: srv.url }) });
  assert.equal(staleRes.status, 0, staleRes.stderr);
  assert.equal(staleRes.stdout, "conc:reclaimed\n");

  const liveHome = path.join(fx.tmp, "live-home");
  const liveLock = path.join(liveHome, "bin", fx.version, `.mono-${HOST_PLATFORM}.lock`);
  fs.mkdirSync(liveLock, { recursive: true });
  const holder = spawn("/bin/sh", ["-c", "exec sleep 10"], { stdio: "ignore" });
  t.after(() => { try { process.kill(holder.pid, "SIGKILL"); } catch { /* exited */ } });
  fs.writeFileSync(path.join(liveLock, "pid"), `${holder.pid}\n`);
  const waiterP = runAsync(fx.launcher, ["waited"], { env: fx.env({ MONO_HOME: liveHome, MONO_RELEASE_BASE_URL: srv.url }) });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.readFileSync(path.join(liveLock, "pid"), "utf8").trim(), String(holder.pid));
  process.kill(holder.pid, "SIGTERM");
  await new Promise((r) => holder.on("close", r));
  fs.rmSync(liveLock, { recursive: true, force: true });
  const waited = await waiterP;
  assert.equal(waited.status, 0, waited.stderr);
  assert.equal(waited.stdout, "conc:waited\n");
});

test("local dev build cache with stub blood, locking, source invalidation, and MONO_RELEASE_ONLY", async (t) => {
  const bloodStub = `#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done
printf 'build\\n' >> "$HOME/builds.log"
printf 'noisy compiler stdout\\n'
sleep 0.15
printf '#!/bin/sh\\nprintf "dev:%%s\\\\n" "$*"\\n' > "$out"
chmod 0755 "$out"
`;
  const fx = createEnv(t, { withNative: true, overrides: { blood: bloodStub } });
  const [b1, b2] = await Promise.all([
    runAsync(fx.launcher, ["one"], { env: fx.env() }),
    runAsync(fx.launcher, ["two"], { env: fx.env() }),
  ]);
  assert.equal(b1.status, 0, b1.stderr);
  assert.equal(b2.status, 0, b2.stderr);
  assert.equal(b1.stdout, "dev:one\n");
  assert.equal(b2.stdout, "dev:two\n");
  const buildLog = path.join(fx.homeDir, "builds.log");
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, 1);

  fs.writeFileSync(path.join(fx.packDir, "native", "mono_cli", "main.blood"), "fn main() { /* v2 */ }\n");
  const b3 = await runAsync(fx.launcher, ["three"], { env: fx.env() });
  assert.equal(b3.status, 0, b3.stderr);
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, 2);

  const relBin = path.join(fx.monoHome, "bin", fx.version, `mono-${HOST_PLATFORM}`);
  fs.mkdirSync(path.dirname(relBin), { recursive: true });
  fs.writeFileSync(relBin, fakeBinary("release-only", 0), { mode: 0o755 });
  const relOnly = await runAsync(fx.launcher, ["skip-dev"], { env: fx.env({ MONO_RELEASE_ONLY: "1" }) });
  assert.equal(relOnly.status, 0, relOnly.stderr);
  assert.equal(relOnly.stdout, "release-only:skip-dev\n");
  assert.equal(fs.readFileSync(buildLog, "utf8").trim().split("\n").length, 2);
});

import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DARWIN_PERL,
  MISSING_GIT_MESSAGE,
  MissingGitError,
  atomicSwapFilesDarwin,
  parseDarwinArgvOutput,
  parseDarwinCommandsOutput,
  requireWorkingGit,
  resolveDarwinDeveloperGit,
  resolveDarwinDeveloperTool,
  resolveWorkingGit,
  tryDarwinDescriptorLock,
} from "./os-tools.mjs";
import {
  processTable,
  readProcessAttemptReference,
  readProcessTempRootMarker,
  tryDescriptorLock,
} from "./runtime.mjs";
import { readSystemArgv } from "./verify-pack-state.mjs";
import { atomicSwapFiles } from "./workbench-operation.mjs";
import { directToolPath } from "./verify.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_URL = pathToFileURL(path.join(REPO_ROOT, "scripts/runtime.mjs")).href;

function withEnv(overrides, fn) {
  const prev = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, Object.prototype.hasOwnProperty.call(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const withNoDevDir = (fn) => withEnv({ DEVELOPER_DIR: "/nonexistent" }, fn);

const HOSTILE_PERL_ENV = {
  DEVELOPER_DIR: "/nonexistent",
  PERL5OPT: "-MO=Deparse",
  PERL5LIB: "/nonexistent-perl-lib",
  PERL_UNICODE: "SAD",
};

function canRunPs() {
  const res = spawnSync("ps", ["-p", String(process.pid), "-o", "pid="], { encoding: "utf8" });
  return res.status === 0;
}

function findRealGitBinary(env = process.env) {
  const dirs = String(env?.PATH ?? "/usr/bin:/bin").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, "git");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isFile()) continue;
      const real = fs.realpathSync(candidate);
      if (process.platform === "darwin" && (candidate === "/usr/bin/git" || real === "/usr/bin/git")) {
        const devGit = resolveDarwinDeveloperGit(env);
        if (devGit) return devGit;
        continue;
      }
      return real;
    } catch {}
  }
  return null;
}

function waitForLine(child, expected = "ready") {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        cleanup();
        if (expected && line !== expected) reject(new Error(`unexpected line: ${line}`));
        else resolve(line);
      }
    };
    const onExit = (code, sig) => {
      cleanup();
      reject(new Error(`child exited before ready (code=${code}, sig=${sig})`));
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("close", onExit);
    };
    child.stdout.on("data", onData);
    child.once("close", onExit);
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
  });
}

test("tryDescriptorLock handles exclusive/shared contention across processes, hostile Perl env, and releases on last fd close", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-os-tools-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockFile = path.join(dir, "test.lock");
  fs.writeFileSync(lockFile, "");

  // Child acquires LOCK_EX or LOCK_SH and holds until stdin closes.
  const holdChild = (mode) => spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import fs from "node:fs";
     import { tryDescriptorLock } from ${JSON.stringify(RUNTIME_URL)};
     const fd = fs.openSync(${JSON.stringify(lockFile)}, "r+");
     if (!tryDescriptorLock(fd, { exclusive: ${mode === "EX"} })) process.exit(75);
     process.stdout.write("ready\\n");
     process.stdin.resume();
     process.stdin.on("end", () => { fs.closeSync(fd); process.exit(0); });`,
  ], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...HOSTILE_PERL_ENV },
  });

  // 1. Exclusive lock held by child blocks both exclusive and shared attempts even under PERL5OPT/PERL5LIB/PERL_UNICODE.
  const exHolder = holdChild("EX");
  t.after(() => { try { exHolder.kill("SIGKILL"); } catch {} });
  await waitForLine(exHolder, "ready");

  withEnv(HOSTILE_PERL_ENV, () => {
    const fdEx = fs.openSync(lockFile, "r+");
    try {
      assert.equal(tryDescriptorLock(fdEx, { exclusive: true }), false);
      assert.equal(tryDescriptorLock(fdEx, { exclusive: false }), false);
    } finally {
      fs.closeSync(fdEx);
    }
  });

  exHolder.stdin.end();
  await waitForExit(exHolder);

  // After child exits and closes last descriptor, lock becomes available even under hostile Perl env.
  withEnv(HOSTILE_PERL_ENV, () => {
    const fdAfter = fs.openSync(lockFile, "r+");
    try {
      assert.equal(tryDescriptorLock(fdAfter, { exclusive: true }), true);
    } finally {
      fs.closeSync(fdAfter);
    }
  });

  // 2. Shared lock allows another shared lock, blocks exclusive lock, and releases on exit.
  const shHolder = holdChild("SH");
  t.after(() => { try { shHolder.kill("SIGKILL"); } catch {} });
  await waitForLine(shHolder, "ready");

  withEnv(HOSTILE_PERL_ENV, () => {
    const fdProbe = fs.openSync(lockFile, "r+");
    try {
      assert.equal(tryDescriptorLock(fdProbe, { exclusive: false }), true);
      assert.equal(tryDescriptorLock(fdProbe, { exclusive: true }), false);
    } finally {
      fs.closeSync(fdProbe);
    }
  });

  shHolder.stdin.end();
  await waitForExit(shHolder);

  withNoDevDir(() => {
    const fdAfterSh = fs.openSync(lockFile, "r+");
    try {
      assert.equal(tryDescriptorLock(fdAfterSh, { exclusive: true }), true);
    } finally {
      fs.closeSync(fdAfterSh);
    }
  });

  // 3. Directory descriptor lock (used by verification disk queue).
  const lockDir = path.join(dir, "queue-dir");
  fs.mkdirSync(lockDir);
  withNoDevDir(() => {
    const fd1 = fs.openSync(lockDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const fd2 = fs.openSync(lockDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      assert.equal(tryDescriptorLock(fd1, { exclusive: true }), true);
      assert.equal(tryDescriptorLock(fd2, { exclusive: true }), false);
      fs.closeSync(fd1);
      assert.equal(tryDescriptorLock(fd2, { exclusive: true }), true);
    } finally {
      try { fs.closeSync(fd1); } catch {}
      try { fs.closeSync(fd2); } catch {}
    }
  });

  // 4. Inherited copy keeps the lock held until the last copy closes.
  const inheritedChild = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import fs from "node:fs";
     import { spawn } from "node:child_process";
     import { tryDescriptorLock } from ${JSON.stringify(RUNTIME_URL)};
     const fd = fs.openSync(${JSON.stringify(lockFile)}, "r+");
     if (!tryDescriptorLock(fd, { exclusive: true })) process.exit(75);
     const grandchild = spawn(process.execPath, ["-e", "console.log('gc'); setInterval(() => {}, 1000);"], {
       stdio: ["ignore", "pipe", "ignore", fd],
       detached: true,
     });
     grandchild.stdout.once("data", () => {
       fs.closeSync(fd);
       process.stdout.write(String(grandchild.pid) + "\\n", () => process.exit(0));
     });`,
  ], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...HOSTILE_PERL_ENV },
  });
  const gcPidLine = await waitForLine(inheritedChild, null);
  const gcPid = Number(gcPidLine);
  t.after(() => { try { process.kill(gcPid, "SIGKILL"); } catch {} });
  await waitForExit(inheritedChild);
  assert.ok(Number.isInteger(gcPid) && gcPid > 0);

  withNoDevDir(() => {
    const fdCheck = fs.openSync(lockFile, "r+");
    try {
      assert.equal(tryDescriptorLock(fdCheck, { exclusive: true }), false);
    } finally {
      fs.closeSync(fdCheck);
    }
  });

  process.kill(gcPid, "SIGKILL");
  const deadline = Date.now() + 5000;
  let released = false;
  while (Date.now() < deadline) {
    withNoDevDir(() => {
      const fdCheck = fs.openSync(lockFile, "r+");
      try { released = tryDescriptorLock(fdCheck, { exclusive: true }); }
      finally { fs.closeSync(fdCheck); }
    });
    if (released) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(released, true);

  // 5. Upgrade interop with legacy python3 fcntl.flock: safely check developer dir without
  // executing /usr/bin/python3 stub; omit subtest completely when unavailable (never emits SKIP).
  const devPython = resolveDarwinDeveloperTool("python3", process.env);
  if (devPython) {
    await t.test("mutual compatibility with legacy python3 fcntl.flock during upgrades", async () => {
      const interopLock = path.join(dir, "upgrade.lock");
      fs.writeFileSync(interopLock, "");

      // Old Mono (python3 fcntl.flock) holds lock -> New Mono (/usr/bin/perl) sees busy (false).
      const pyHolder = spawn(devPython, [
        "-I", "-S", "-c",
        `import fcntl, sys
f = open(sys.argv[1], "r+")
fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
print("ready", flush=True)
sys.stdin.read()`,
        interopLock,
      ], { stdio: ["pipe", "pipe", "pipe"] });
      t.after(() => { try { pyHolder.kill("SIGKILL"); } catch {} });
      await waitForLine(pyHolder, "ready");

      withEnv(HOSTILE_PERL_ENV, () => {
        const fd = fs.openSync(interopLock, "r+");
        try {
          assert.equal(tryDescriptorLock(fd, { exclusive: true }), false);
          assert.equal(tryDescriptorLock(fd, { exclusive: false }), false);
        } finally {
          fs.closeSync(fd);
        }
      });

      pyHolder.stdin.end();
      await waitForExit(pyHolder);

      // New Mono (/usr/bin/perl) holds lock -> Old Mono (python3 fcntl.flock) sees busy (exit 75).
      const fd = fs.openSync(interopLock, "r+");
      try {
        withEnv(HOSTILE_PERL_ENV, () => {
          assert.equal(tryDescriptorLock(fd, { exclusive: true }), true);
        });
        const probeFd = fs.openSync(interopLock, "r+");
        try {
          const pyProbe = spawnSync(devPython, [
            "-I", "-S", "-c",
            "import fcntl, sys\ntry:\n fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(75)",
          ], { stdio: ["ignore", "ignore", "pipe", probeFd], encoding: "utf8" });
          assert.equal(pyProbe.status, 75, `expected old python3 lock probe to exit 75, got ${pyProbe.status}: ${pyProbe.stderr}`);
        } finally {
          fs.closeSync(probeFd);
        }
      } finally {
        fs.closeSync(fd);
      }

      // After closing new lock, old python3 acquires cleanly (exit 0).
      const probeFd2 = fs.openSync(interopLock, "r+");
      try {
        const pyProbe2 = spawnSync(devPython, [
          "-I", "-S", "-c",
          "import fcntl, sys\ntry:\n fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError:\n sys.exit(75)",
        ], { stdio: ["ignore", "ignore", "pipe", probeFd2], encoding: "utf8" });
        assert.equal(pyProbe2.status, 0, pyProbe2.stderr);
      } finally {
        fs.closeSync(probeFd2);
      }
    });
  }
});

test("tryDarwinDescriptorLock and atomicSwapFilesDarwin reject status 0 without OK completion marker", () => {
  const originalSpawn = childProcess.spawnSync;
  childProcess.spawnSync = () => ({ status: 0, stdout: "sub deparsed { ... }\n", stderr: "", error: null });
  syncBuiltinESMExports();
  try {
    assert.throws(() => tryDarwinDescriptorLock(3, { exclusive: true }), /missing completion confirmation/);
    assert.throws(() => atomicSwapFilesDarwin("/tmp/a", "/tmp/b"), /missing completion confirmation/);
  } finally {
    childProcess.spawnSync = originalSpawn;
    syncBuiltinESMExports();
  }
});

test("process probes preserve spaces, empty args, non-ASCII args, custom argv[0], foreign/exited PIDs without Xcode", {
  skip: !canRunPs() && "ps unavailable in sandbox",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-proc-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const refPath = path.join(dir, "путь с пробелом", "attempt-1");
  const siblingRefPath = path.join(dir, "путь с пробелом", "attempt-10");
  const tempRoot = path.join(dir, "temp root");
  const childTmp = path.join(tempRoot, "nested", "..", "work");
  fs.mkdirSync(path.join(tempRoot, "work"), { recursive: true });

  const canaryEnv = "MONO_ENV_CANARY_MUST_NOT_LEAK=1";
  const child = spawn(process.execPath, [
    "-e",
    "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);",
    "",
    "arg with spaces",
    "two  spaces",
    "привет мир",
    "café 🚀 日本語",
    refPath,
    "",
  ], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...HOSTILE_PERL_ENV,
      TMPDIR: childTmp,
      MONO_ENV_CANARY_MUST_NOT_LEAK: "1",
    },
  });
  t.after(() => { try { child.kill("SIGKILL"); } catch {} });
  await waitForLine(child, "ready");

  const runWithEnv = () => {
    const rows = processTable();
    const row = rows.find((r) => r.pid === child.pid);
    assert.ok(row, "child process present in processTable");
    assert.ok(row.command.length > 0, "processTable returns executable path");
    if (process.platform === "darwin") {
      assert.equal(fs.realpathSync(row.command), fs.realpathSync(process.execPath));
    }

    const argvMap = readSystemArgv([row]);
    const argv = argvMap.get(child.pid);
    assert.ok(Array.isArray(argv), "readSystemArgv returned argv array");
    assert.equal(argv[3], "");
    assert.equal(argv[4], "arg with spaces");
    assert.equal(argv[5], "two  spaces");
    assert.equal(argv[6], "привет мир");
    assert.equal(argv[7], "café 🚀 日本語");
    assert.equal(argv[8], refPath);
    assert.equal(argv[9], "");
    assert.ok(!argv.some((entry) => entry.includes(canaryEnv)), "envp must never leak into argv");

    assert.equal(readProcessAttemptReference(row, [refPath]), "matched");
    assert.equal(readProcessAttemptReference(row, [siblingRefPath]), "absent");
    assert.equal(readProcessTempRootMarker(row, [tempRoot]), "matched");
    assert.equal(readProcessTempRootMarker(row, [path.join(dir, "other-temp")]), "absent");
    assert.equal(readProcessTempRootMarker(row, [refPath]), "absent");

    // Foreign process (PID 1, root): fails closed without throwing.
    const pid1 = rows.find((r) => r.pid === 1);
    if (pid1 && process.getuid() !== 0) {
      assert.equal(readSystemArgv([pid1]).has(1), false);
      if (process.platform === "darwin") {
        assert.equal(pid1.command, "");
        assert.equal(readProcessAttemptReference(pid1, ["/"]), "unavailable");
        assert.equal(readProcessTempRootMarker(pid1, ["/tmp"]), "unavailable");
      }
    }
    return row;
  };

  const liveRow = withEnv(HOSTILE_PERL_ENV, runWithEnv);

  // Exited process: returns absent/unavailable cleanly without throwing.
  child.kill("SIGKILL");
  await waitForExit(child);
  withEnv(HOSTILE_PERL_ENV, () => {
    assert.equal(readSystemArgv([liveRow]).has(child.pid), false);
    assert.equal(readProcessAttemptReference(liveRow, [refPath]), "unavailable");
    assert.equal(readProcessTempRootMarker(liveRow, [tempRoot]), "unavailable");
  });

  // Darwin-specific KERN_PROCARGS2 check: empty argv[0] preserves real executable path and does NOT leak envp.
  if (process.platform === "darwin") {
    const emptyArgv0Child = spawn(DARWIN_PERL, [
      "-e",
      'my $exe = shift @ARGV; exec { $exe } "", "-e", "console.log(1); setInterval(() => {}, 1000);", "after-empty-argv0", "привет 🚀", "";',
      process.execPath,
    ], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DEVELOPER_DIR: "/nonexistent", MONO_ENV_CANARY_EMPTY: "SECRET_VAL" },
    });
    t.after(() => { try { emptyArgv0Child.kill("SIGKILL"); } catch {} });
    await waitForLine(emptyArgv0Child, "1");
    const targetRow = withEnv(HOSTILE_PERL_ENV, () => processTable().find((r) => r.pid === emptyArgv0Child.pid));
    assert.ok(targetRow, "expected KERN_PROCARGS2 to report process with empty argv[0]");
    assert.equal(fs.realpathSync(targetRow.command), fs.realpathSync(process.execPath));
    const argv = withEnv(HOSTILE_PERL_ENV, () => readSystemArgv([targetRow]).get(emptyArgv0Child.pid));
    assert.deepEqual(argv, [
      "",
      "-e",
      "console.log(1); setInterval(() => {}, 1000);",
      "after-empty-argv0",
      "привет 🚀",
      "",
    ]);
    emptyArgv0Child.kill("SIGKILL");
    await waitForExit(emptyArgv0Child);
  }
});

test("atomicSwapFiles exchanges files without gap, preserves inodes/mtimes, resists hostile Perl env, and works with spaces/non-ASCII without Xcode", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-swap-проверка "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fileA = path.join(dir, "live файл.json");
  const fileB = path.join(dir, "reserve файл.json");
  fs.writeFileSync(fileA, "payload-A");
  fs.writeFileSync(fileB, "payload-B");
  const tOld = new Date("2025-01-02T03:04:05.000Z");
  fs.utimesSync(fileA, tOld, tOld);

  const beforeA = fs.statSync(fileA);
  const beforeB = fs.statSync(fileB);

  // Must actually swap even under PERL5OPT=-MO=Deparse, PERL5LIB, PERL_UNICODE.
  withEnv(HOSTILE_PERL_ENV, () => atomicSwapFiles(fileA, fileB));

  const afterA = fs.statSync(fileA);
  const afterB = fs.statSync(fileB);
  assert.equal(fs.readFileSync(fileA, "utf8"), "payload-B");
  assert.equal(fs.readFileSync(fileB, "utf8"), "payload-A");
  assert.equal(afterA.ino, beforeB.ino);
  assert.equal(afterB.ino, beforeA.ino);
  assert.equal(Math.abs(afterB.mtimeMs - beforeA.mtimeMs) < 1, true);

  // Concurrent reader proves zero gap where fileA disappears during repeated swaps.
  const reader = spawn(process.execPath, [
    "-e",
    `const fs = require("node:fs");
     const target = process.argv[1];
     const seen = new Set();
     let reads = 0;
     let stopping = false;
     process.stdin.resume();
     process.stdin.once("end", () => {
       stopping = true;
       process.stdout.write(JSON.stringify({ reads, seen: [...seen].sort() }) + "\\n", () => process.exit(0));
     });
     process.stdout.write("ready\\n");
     const tick = () => {
       if (stopping) return;
       for (let i = 0; i < 50; i++) {
         const content = fs.readFileSync(target, "utf8");
         if (content !== "payload-A" && content !== "payload-B") {
           console.error("unexpected content:", content);
           process.exit(2);
         }
         seen.add(content);
         reads++;
       }
       setImmediate(tick);
     };
     setImmediate(tick);`,
    fileA,
  ], { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { try { reader.kill("SIGKILL"); } catch {} });
  await waitForLine(reader, "ready");

  let stdout = "";
  let stderr = "";
  reader.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
  reader.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

  withEnv(HOSTILE_PERL_ENV, () => {
    for (let i = 0; i < 16; i++) atomicSwapFiles(fileA, fileB);
  });
  reader.stdin.end();
  await waitForExit(reader);
  assert.equal(reader.exitCode, 0, `concurrent reader failed: ${stderr}`);
  const summary = JSON.parse(stdout.trim());
  assert.ok(summary.reads > 0);
  assert.deepEqual(summary.seen, ["payload-A", "payload-B"]);

  // Error cases: different directories and missing file.
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-swap-other-"));
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }));
  const fileC = path.join(otherDir, "c.json");
  fs.writeFileSync(fileC, "C");
  assert.throws(() => atomicSwapFiles(fileA, fileC), /в одном каталоге/);
  assert.throws(() => withNoDevDir(() => atomicSwapFiles(fileA, path.join(dir, "missing.json"))), /RENAME_SWAP/);
});

test("safe git resolution narrows to bypassing unbacked /usr/bin/git, supports Contents/Developer and relative PATH", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-git-resolve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const customBin = path.join(dir, "custom-bin");
  const relWork = path.join(dir, "work");
  const relBin = path.join(relWork, "bin");
  const fakeDev = path.join(dir, "dev");
  const fakeXcodeApp = path.join(dir, "Xcode.app");
  for (const d of [customBin, relBin, path.join(fakeDev, "usr/bin"), path.join(fakeXcodeApp, "Contents/Developer/usr/bin")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const customGit = path.join(customBin, "git");
  const relGit = path.join(relBin, "git");
  const devGit = path.join(fakeDev, "usr/bin/git");
  const appGit = path.join(fakeXcodeApp, "Contents/Developer/usr/bin/git");
  for (const f of [customGit, relGit, devGit, appGit]) {
    fs.writeFileSync(f, "#!/bin/sh\necho git\n", { mode: 0o755 });
  }

  // Non-macOS always returns "git" unchanged.
  assert.equal(resolveWorkingGit({ PATH: "" }, { platform: "linux" }), "git");

  // 1. DEVELOPER_DIR=/nonexistent -> null without calling xcode-select.
  let xcodeSelectCalls = 0;
  assert.equal(resolveDarwinDeveloperGit({ DEVELOPER_DIR: "/nonexistent" }, {
    platform: "darwin",
    runXcodeSelect: () => { xcodeSelectCalls++; return fakeDev; },
  }), null);
  assert.equal(xcodeSelectCalls, 0);

  // 2. DEVELOPER_DIR pointing at .app bundle resolves Contents/Developer/usr/bin/git.
  assert.equal(resolveDarwinDeveloperGit({ DEVELOPER_DIR: fakeXcodeApp }, { platform: "darwin" }), appGit);
  assert.equal(
    directToolPath("/usr/bin:/bin", { platform: "darwin", env: { DEVELOPER_DIR: fakeXcodeApp } }),
    `${path.dirname(appGit)}:/usr/bin:/bin`,
  );

  // 3. No Xcode/CLT (xcode-select -p fails) -> null; valid dev dir -> usr/bin/git.
  assert.equal(resolveDarwinDeveloperGit({}, {
    platform: "darwin",
    runXcodeSelect: () => { throw new Error("exit 2"); },
  }), null);
  assert.equal(resolveDarwinDeveloperGit({}, {
    platform: "darwin",
    runXcodeSelect: () => `${fakeDev}\n`,
  }), devGit);

  // 4. First git in PATH is NOT /usr/bin/git -> returns "git" unchanged (0 xcode-select calls).
  let callsBefore = 0;
  assert.equal(resolveWorkingGit({ PATH: `${customBin}:/usr/bin:/bin`, DEVELOPER_DIR: "/nonexistent" }, {
    platform: "darwin",
    runXcodeSelect: () => { callsBefore++; return ""; },
  }), "git");
  assert.equal(callsBefore, 0);

  // 5. Relative PATH entry with cwd: first git is ./bin/git -> returns "git"; after unbacked /usr/bin -> returns absolute path.
  assert.equal(resolveWorkingGit({ PATH: "./bin:/usr/bin:/bin", DEVELOPER_DIR: "/nonexistent" }, {
    platform: "darwin",
    cwd: relWork,
  }), "git");
  assert.equal(resolveWorkingGit({ PATH: "/usr/bin:./bin:/bin", DEVELOPER_DIR: "/nonexistent" }, {
    platform: "darwin",
    cwd: relWork,
    isExecutable: (p) => p === "/usr/bin/git" || p === relGit,
    realpath: (p) => p,
  }), relGit);

  // 6. Missing PATH defaults to /usr/bin:/bin: returns "git" with developer tools, null without.
  assert.equal(resolveWorkingGit({}, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === devGit,
    realpath: (p) => p,
    runXcodeSelect: () => `${fakeDev}\n`,
  }), "git");
  assert.equal(resolveWorkingGit({}, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git",
    realpath: (p) => p,
    runXcodeSelect: () => { throw new Error("exit 2"); },
  }), null);
  assert.equal(resolveWorkingGit({ PATH: "" }, { platform: "darwin" }), null);

  // 7. /usr/bin BEFORE custom git without developer tools -> skips /usr/bin/git shim and returns absolute custom path.
  assert.equal(resolveWorkingGit({ PATH: `/usr/bin:${customBin}:/bin` }, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === customGit,
    realpath: (p) => p,
    runXcodeSelect: () => { throw new Error("exit 2"); },
  }), customGit);

  // 8. Only unbacked /usr/bin/git -> throws MissingGitError with single clear line (no Homebrew advice).
  assert.throws(
    () => requireWorkingGit({ PATH: "/usr/bin:/bin", DEVELOPER_DIR: "/nonexistent" }, {
      platform: "darwin",
      isExecutable: (p) => p === "/usr/bin/git",
      realpath: (p) => p,
    }),
    (err) => {
      assert.ok(err instanceof MissingGitError);
      assert.equal(err.message, MISSING_GIT_MESSAGE);
      assert.equal(err.message, "нужен рабочий git в PATH (полный Xcode не требуется)");
      assert.ok(!err.message.includes("\n"), "missing-git message must be a single line");
      assert.ok(!/homebrew/i.test(err.message), "missing-git message must not recommend Homebrew");
      return true;
    },
  );

  // 9. directToolPath silently skips when DEVELOPER_DIR=/nonexistent on macOS.
  assert.equal(
    directToolPath("/usr/bin:/bin", { platform: "darwin", env: { DEVELOPER_DIR: "/nonexistent" } }),
    "/usr/bin:/bin",
  );
  assert.equal(
    directToolPath("/usr/bin:/bin", { platform: "darwin", env: { DEVELOPER_DIR: fakeDev } }),
    `${path.dirname(devGit)}:/usr/bin:/bin`,
  );
});

test("parseDarwinCommandsOutput and parseDarwinArgvOutput reject malformed or truncated frames", () => {
  assert.throws(() => parseDarwinCommandsOutput(Buffer.from("123\0/bin/sh\0"), [123]), /incomplete/);
  assert.throws(() => parseDarwinCommandsOutput(Buffer.from("999\0/bin/sh\0OK\0"), [123]), /unexpected/);
  assert.throws(() => parseDarwinCommandsOutput(Buffer.from("OK\0"), [process.pid]), /invalid/);
  assert.deepEqual(
    [...parseDarwinCommandsOutput(Buffer.from(`${process.pid}\0/bin/node\0OK\0`), [process.pid])],
    [[process.pid, "/bin/node"]],
  );
  assert.throws(() => parseDarwinArgvOutput(Buffer.from("123\x002\x00only-one\x00OK\x00")), /incomplete|truncated/);
  assert.deepEqual(
    [...parseDarwinArgvOutput(Buffer.from("123\x003\x00\x00hello world\x00привет\x00OK\x00"))],
    [[123, ["", "hello world", "привет"]]],
  );
});

test("guard: executable code outside tests and QA recipes has no unlisted python3/xcrun/xcodebuild/xcode-select calls", () => {
  const ALLOWLIST = new Map([
    ["scripts/os-tools.mjs", {
      tokens: new Set(["xcode-select"]),
      reason: "read-only `/usr/bin/xcode-select -p` check to verify `/usr/bin/git` shim without triggering Apple's install UI",
    }],
    ["scripts/workbench-operation.mjs", {
      tokens: new Set(["python3"]),
      reason: "Linux-only renameat2(RENAME_EXCHANGE) branch intentionally preserved; macOS uses /usr/bin/perl SYS_renameatx_np",
    }],
    ["scripts/host-verification-sandbox.mjs", {
      tokens: new Set(["xcrun"]),
      reason: "Seatbelt write-allow regex for Apple's xcrun_db cache when Xcode's /usr/bin/git is active (not an invocation)",
    }],
  ]);

  const FORBIDDEN_RE = /\b(python3|xcrun|xcodebuild|xcode-select)\b/g;
  const files = [];
  const walk = (relDir) => {
    const absDir = path.join(REPO_ROOT, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (rel === "scripts/fixtures" || rel === "scripts/test-fixtures" || entry.name === "target" || entry.name === ".blood") continue;
        walk(rel);
      } else if (entry.isFile()) {
        if (rel.endsWith(".test.mjs") || rel.endsWith(".fixtures.mjs")) continue;
        if (relDir === "bin" || rel.endsWith(".mjs") || rel.endsWith(".js") || rel.endsWith(".sh") || rel.endsWith(".blood") || rel.endsWith(".c") || rel.endsWith(".h")) {
          files.push(rel);
        }
      }
    }
  };
  walk("scripts");
  walk("bin");
  walk("native");

  const violations = [];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    const allowed = ALLOWLIST.get(rel);
    const lines = content.split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || (trimmed.startsWith("#") && !trimmed.startsWith("#!"))) return;
      for (const match of line.matchAll(FORBIDDEN_RE)) {
        const token = match[1];
        if (!allowed || !allowed.tokens.has(token)) {
          violations.push(`${rel}:${idx + 1}: forbidden token "${token}" -> ${trimmed}`);
        }
      }
    });
  }
  assert.deepEqual(violations, [], `unexpected Xcode/python3 references:\n${violations.join("\n")}`);

  // Criterion 4: iPhone and Mac QA recipes still use Xcode tools.
  const macRecipe = fs.readFileSync(path.join(REPO_ROOT, "references/qa-recipes/macos.md"), "utf8");
  const mobileRecipe = fs.readFileSync(path.join(REPO_ROOT, "references/qa-recipes/mobile.md"), "utf8");
  assert.match(macRecipe, /\bxcodebuild\b/);
  assert.match(macRecipe, /\bxcrun\s+xcresulttool\b/);
  assert.match(mobileRecipe, /\bxcodebuild\b/);
  assert.match(mobileRecipe, /\bxcrun\s+simctl\b/);
});

test("temp-HOME end-to-end: install, update, and ordinary commands work under DEVELOPER_DIR=/nonexistent with non-/usr/bin git, and fail cleanly without git", (t) => {
  const realGit = findRealGitBinary(process.env);
  if (!realGit) return t.skip("no working git on host");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mono-no-xcode-e2e-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const customBin = path.join(tmp, "bin");
  const nodeOnlyBin = path.join(tmp, "node-only");
  const isolatedTmp = path.join(tmp, "isolated-tmp");
  const repo = path.join(tmp, "repo");
  const product = path.join(tmp, "product");
  for (const d of [home, customBin, nodeOnlyBin, isolatedTmp, repo, product]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Working git NOT from /usr/bin, and a separate dir containing ONLY node (even when node & git share a prefix).
  fs.symlinkSync(realGit, path.join(customBin, "git"));
  fs.symlinkSync(process.execPath, path.join(nodeOnlyBin, "node"));
  const envWithGit = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    DEVELOPER_DIR: "/nonexistent",
    PATH: `${customBin}:${nodeOnlyBin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };

  // Create a minimal two-version Mono release repo (v1.0.0 -> v1.1.0).
  const runGit = (...args) => execFileSync(path.join(customBin, "git"), ["-C", repo, ...args], { env: envWithGit, encoding: "utf8" });
  runGit("init", "-q");
  fs.mkdirSync(path.join(repo, "skills/idea"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills/idea/SKILL.md"), "# Idea\n");
  fs.writeFileSync(path.join(repo, "VERSION"), "1.0.0\n");
  runGit("add", ".");
  runGit("commit", "-qm", "v1.0.0");
  runGit("tag", "v1.0.0");
  fs.writeFileSync(path.join(repo, "VERSION"), "1.1.0\n");
  runGit("add", ".");
  runGit("commit", "-qm", "v1.1.0");
  runGit("tag", "v1.1.0");

  // 1. Install v1.0.0 into temp HOME release store & Codex entrypoint under DEVELOPER_DIR=/nonexistent.
  const pub1 = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/pack-releases.mjs"), "publish", "--repo", repo, "--tag", "v1.0.0",
  ], { env: envWithGit, encoding: "utf8" });
  assert.equal(pub1.status, 0, pub1.stderr);
  assert.equal(JSON.parse(pub1.stdout).current.version, "1.0.0");

  const codexInstall = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/codex-entry.mjs"), "install", "--home", home, "--codex-home", path.join(home, ".codex"),
  ], { env: envWithGit, encoding: "utf8" });
  assert.equal(codexInstall.status, 0, codexInstall.stderr);

  // 2. Update to v1.1.0 under DEVELOPER_DIR=/nonexistent (even when /usr/bin comes BEFORE customBin in PATH).
  const envShimFirst = { ...envWithGit, PATH: `/usr/bin:${customBin}:${nodeOnlyBin}:/bin:/usr/sbin:/sbin` };
  const pub2 = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/pack-releases.mjs"), "publish", "--repo", repo, "--tag", "v1.1.0",
  ], { env: envShimFirst, encoding: "utf8" });
  assert.equal(pub2.status, 0, pub2.stderr);
  assert.equal(JSON.parse(pub2.stdout).current.version, "1.1.0");

  // 3. Ordinary commands (project-config, settings-show, worktree-fingerprint) under DEVELOPER_DIR=/nonexistent.
  const projCfg = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/project-config.mjs"), "--repo", product, "--project-name", "Demo", "--write",
  ], { env: envWithGit, encoding: "utf8" });
  assert.equal(projCfg.status, 0, projCfg.stderr);

  const settingsShow = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/settings-show.mjs"), "--repo", product,
  ], { env: envWithGit, encoding: "utf8" });
  assert.equal(settingsShow.status, 0, settingsShow.stderr);

  const fp = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/worktree-fingerprint.mjs"), "--worktree", repo,
  ], { env: envShimFirst, encoding: "utf8" });
  assert.equal(fp.status, 0, fp.stderr);
  assert.match(fp.stdout.trim(), /^[a-f0-9]{64}$/);

  // 4. On macOS without working git (only isolated node dir + unbacked /usr/bin shim):
  // commands fail with ONE clear line, no stack trace, no xcrun:, and no leaked mono-pack-repo-* dir.
  if (process.platform === "darwin") {
    const envNoGit = {
      ...envWithGit,
      TMPDIR: isolatedTmp,
      PATH: `${nodeOnlyBin}:/usr/bin:/bin`,
    };
    const pubNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/pack-releases.mjs"), "publish", "--repo", repo, "--tag", "v1.1.0",
    ], { env: envNoGit, encoding: "utf8" });
    assert.notEqual(pubNoGit.status, 0);
    const pubOut = JSON.parse(pubNoGit.stdout.trim());
    assert.equal(pubOut.ok, false);
    assert.equal(pubOut.reason, MISSING_GIT_MESSAGE);
    assert.doesNotMatch(pubNoGit.stderr, /xcrun:/i);

    // pack-install.mjs without --repo creates temp mono-pack-repo-*; must clean it up when git is missing.
    const instNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/pack-install.mjs"), "--tag", "v1.1.0",
    ], { env: envNoGit, encoding: "utf8" });
    assert.notEqual(instNoGit.status, 0);
    const instOut = JSON.parse(instNoGit.stdout.trim());
    assert.equal(instOut.reason, MISSING_GIT_MESSAGE);
    assert.doesNotMatch(instNoGit.stderr, /xcrun:/i);
    assert.deepEqual(
      fs.readdirSync(isolatedTmp).filter((name) => name.startsWith("mono-pack-repo-")),
      [],
      "pack-install.mjs must remove mono-pack-repo-* when git is missing",
    );

    // worktree-fingerprint.mjs prints ONE clear line without stack trace.
    const fpNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/worktree-fingerprint.mjs"), "--worktree", repo,
    ], { env: envNoGit, encoding: "utf8" });
    assert.notEqual(fpNoGit.status, 0);
    const fpLines = fpNoGit.stderr.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(fpLines.length, 1, `expected single-line error, got:\n${fpNoGit.stderr}`);
    assert.equal(fpLines[0], `worktree-fingerprint: ${MISSING_GIT_MESSAGE}`);
    assert.doesNotMatch(fpNoGit.stderr, /xcrun:/i);

    // verify.mjs --report prints ONE clear line without stack trace.
    const verifyNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/verify.mjs"), "--report", path.join(isolatedTmp, "report.json"),
    ], { env: envNoGit, encoding: "utf8" });
    assert.notEqual(verifyNoGit.status, 0);
    const verifyLines = verifyNoGit.stderr.trim().split(/\r?\n/).filter(Boolean);
    assert.equal(verifyLines.length, 1, `expected single-line error, got:\n${verifyNoGit.stderr}`);
    assert.equal(verifyLines[0], MISSING_GIT_MESSAGE);
    assert.doesNotMatch(verifyNoGit.stderr, /xcrun:/i);
  }
});

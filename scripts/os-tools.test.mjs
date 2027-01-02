import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { MONO_LAUNCHER, monoLauncherEnv } from "./mono-parity.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DARWIN_PERL,
  FIND_WORKING_GIT_SHELL,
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
  withWorkingGitPath,
} from "./os-tools.mjs";
import { buildUpdateEnv } from "./pack-update.mjs";
import {
  processTable,
  readProcessTempRootMarker,
  tryDescriptorLock,
} from "./runtime.mjs";
import { readSystemArgv } from "./verify-pack-state.mjs";
import { atomicSwapFiles } from "./workbench-operation.mjs";
import { directToolPath } from "./verify.mjs";
import { writeGitWrapper } from "./test-fixtures/git-wrapper.mjs";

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

    assert.equal(readProcessTempRootMarker(row, [tempRoot]), "matched");
    assert.equal(readProcessTempRootMarker(row, [path.join(dir, "other-temp")]), "absent");
    assert.equal(readProcessTempRootMarker(row, [refPath]), "absent");

    // Foreign process (PID 1, root): fails closed without throwing.
    const pid1 = rows.find((r) => r.pid === 1);
    if (pid1 && process.getuid() !== 0) {
      assert.equal(readSystemArgv([pid1]).has(1), false);
      if (process.platform === "darwin") {
        assert.equal(pid1.command, "");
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
    isAppleShim: (p) => p === "/usr/bin/git",
  }), relGit);

  // 6. Missing PATH defaults to /usr/bin:/bin: returns "git" with developer tools, null without.
  assert.equal(resolveWorkingGit({}, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === devGit,
    isAppleShim: (p) => p === "/usr/bin/git",
    runXcodeSelect: () => `${fakeDev}\n`,
  }), "git");
  assert.equal(resolveWorkingGit({}, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git",
    isAppleShim: (p) => p === "/usr/bin/git",
    runXcodeSelect: () => { throw new Error("exit 2"); },
  }), null);
  assert.equal(resolveWorkingGit({ PATH: "" }, { platform: "darwin" }), null);

  // 7. /usr/bin BEFORE custom git without developer tools -> skips /usr/bin/git shim and returns absolute custom path.
  assert.equal(resolveWorkingGit({ PATH: `/usr/bin:${customBin}:/bin` }, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === customGit,
    isAppleShim: (p) => p === "/usr/bin/git",
    runXcodeSelect: () => { throw new Error("exit 2"); },
  }), customGit);

  // 8. Only unbacked /usr/bin/git -> throws MissingGitError with single clear line (no Homebrew advice).
  assert.throws(
    () => requireWorkingGit({ PATH: "/usr/bin:/bin", DEVELOPER_DIR: "/nonexistent" }, {
      platform: "darwin",
      isExecutable: (p) => p === "/usr/bin/git",
      isAppleShim: (p) => p === "/usr/bin/git",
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

  // 10. withWorkingGitPath: inserts working git dir immediately before first bypassed shim,
  // preserves order of earlier dirs, leaves env unchanged in all other cases, and never mutates input.
  const toolsDir = path.join(dir, "tools");
  const baseEnv = { PATH: `${toolsDir}:/usr/bin:/bin:/usr/sbin:/sbin:${customBin}`, DEVELOPER_DIR: "/nonexistent", KEEP: "1" };
  const origPath = baseEnv.PATH;
  const fixed = withWorkingGitPath(baseEnv, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === customGit,
    isAppleShim: (p) => p === "/usr/bin/git",
  });
  assert.notEqual(fixed, baseEnv);
  assert.equal(baseEnv.PATH, origPath, "input env must not be mutated");
  assert.equal(fixed.KEEP, "1");
  assert.equal(fixed.PATH, `${toolsDir}:${customBin}:/usr/bin:/bin:/usr/sbin:/sbin:${customBin}`);

  // Relative PATH with cwd: inserts absolute working git dir before /usr/bin.
  const relEnv = { PATH: `./tools:/usr/bin:./bin:/bin`, DEVELOPER_DIR: "/nonexistent" };
  const fixedRel = withWorkingGitPath(relEnv, {
    platform: "darwin",
    cwd: relWork,
    isExecutable: (p) => p === "/usr/bin/git" || p === relGit,
    isAppleShim: (p) => p === "/usr/bin/git",
  });
  assert.equal(fixedRel.PATH, `./tools:${relBin}:/usr/bin:./bin:/bin`);

  // Unchanged in all three no-op cases: non-macOS, shim not bypassed, no working git.
  assert.equal(withWorkingGitPath(baseEnv, { platform: "linux" }), baseEnv);
  const alreadyFirstEnv = { PATH: `${customBin}:/usr/bin:/bin`, DEVELOPER_DIR: "/nonexistent" };
  assert.equal(withWorkingGitPath(alreadyFirstEnv, {
    platform: "darwin",
    isExecutable: (p) => p === customGit || p === "/usr/bin/git",
    isAppleShim: (p) => p === "/usr/bin/git",
  }), alreadyFirstEnv);
  const backedShimEnv = { PATH: `/usr/bin:${customBin}:/bin` };
  assert.equal(withWorkingGitPath(backedShimEnv, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git" || p === devGit,
    isAppleShim: (p) => p === "/usr/bin/git",
    runXcodeSelect: () => `${fakeDev}\n`,
  }), backedShimEnv);
  const noGitEnv = { PATH: "/usr/bin:/bin", DEVELOPER_DIR: "/nonexistent" };
  assert.equal(withWorkingGitPath(noGitEnv, {
    platform: "darwin",
    isExecutable: (p) => p === "/usr/bin/git",
    isAppleShim: (p) => p === "/usr/bin/git",
  }), noGitEnv);
});

test("double symlink to /usr/bin/git is recognized by dev+ino (JS) and -ef (sh) without running /usr/bin/git", (t) => {
  if (process.platform !== "darwin") return;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-double-shim-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hopDir = path.join(dir, "hop");
  const shimDir = path.join(dir, "shim-bin");
  const altDir = path.join(dir, "alt-git");
  const toolsDir = path.join(dir, "tools");
  for (const d of [hopDir, shimDir, altDir, toolsDir]) fs.mkdirSync(d, { recursive: true });
  const hopLink = path.join(hopDir, "git-hop");
  const doubleLink = path.join(shimDir, "git");
  const altGit = path.join(altDir, "git");
  fs.symlinkSync("/usr/bin/git", hopLink);
  fs.symlinkSync(hopLink, doubleLink);
  fs.writeFileSync(altGit, "#!/bin/sh\necho alt\n", { mode: 0o755 });

  // JS: resolveWorkingGit and withWorkingGitPath bypass double symlink via dev+ino and insert altDir right before shimDir.
  const env = { PATH: `${toolsDir}:${shimDir}:/usr/bin:${altDir}:/bin`, DEVELOPER_DIR: "/nonexistent" };
  assert.equal(resolveWorkingGit(env), altGit);
  const fixed = withWorkingGitPath(env);
  assert.equal(fixed.PATH, `${toolsDir}:${altDir}:${shimDir}:/usr/bin:${altDir}:/bin`);

  // sh: FIND_WORKING_GIT_SHELL bypasses double symlink via `[ "$cand" -ef /usr/bin/git ]` and prints altGit.
  const shRes = spawnSync("/bin/sh", ["-c", `${FIND_WORKING_GIT_SHELL}\nfind_working_git`], {
    env,
    encoding: "utf8",
  });
  assert.equal(shRes.status, 0, shRes.stderr);
  assert.equal(shRes.stdout.trim(), altGit);
});

test("pack-install and buildUpdateEnv pass working git ahead of /usr/bin to claude when /usr/bin precedes working git", (t) => {
  if (process.platform !== "darwin") return;
  const realGit = findRealGitBinary(process.env);
  assert.ok(realGit, "need real git binary on host");

  // Use /tmp (outside DARWIN_USER_TEMP_DIR) so productCatalogs check admits the temporary HOME.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "mono-claude-git-path-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, "home");
  const toolBin = path.join(tmp, "tool-bin");
  const gitBinDir = path.join(tmp, "git-bin");
  const repo = path.join(tmp, "repo");
  const root = path.join(tmp, "root");
  const config = path.join(tmp, "product.json");
  const claudeProfile = path.join(home, ".claude");
  for (const d of [home, toolBin, gitBinDir, repo, root, path.join(claudeProfile, "plugins")]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.symlinkSync(process.execPath, path.join(toolBin, "node"));
  writeGitWrapper(path.join(gitBinDir, "git"), realGit);

  const gitEnv = {
    HOME: home,
    PATH: `${gitBinDir}:/usr/bin:/bin`,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args) => execFileSync(path.join(gitBinDir, "git"), ["-C", repo, ...args], { env: gitEnv, encoding: "utf8" }).trim();
  git("init", "-q");
  fs.mkdirSync(path.join(repo, "skills/idea"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills/idea/SKILL.md"), "# Idea\n");
  fs.writeFileSync(path.join(repo, "VERSION"), "1.0.0\n");
  git("add", ".");
  git("commit", "-qm", "1.0.0");
  git("tag", "v1.0.0");
  const sha = git("rev-parse", "HEAD");

  fs.writeFileSync(path.join(root, "control.json"), JSON.stringify({ state: "idle" }));
  fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({}));
  fs.writeFileSync(config, JSON.stringify({}));
  fs.writeFileSync(path.join(claudeProfile, "settings.json"), JSON.stringify({}));
  fs.writeFileSync(path.join(claudeProfile, "plugins/installed_plugins.json"), JSON.stringify({ version: 2, plugins: {} }));

  const claudeLog = path.join(tmp, "claude-git.log");
  fs.writeFileSync(path.join(toolBin, "claude"), `#!/bin/sh
set -eu
if ! git_ver="$(git --version 2>&1)"; then
  printf 'FAIL: %s\\n' "$git_ver" >> ${JSON.stringify(claudeLog)}
  printf '%s\\n' "$git_ver" >&2
  exit 1
fi
printf 'OK: %s\\n' "$git_ver" >> ${JSON.stringify(claudeLog)}
dir="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$1 $2 $3" in
  "plugin marketplace add")
    mkdir -p "$dir/plugins"
    printf '%s\\n' '{"mono-marketplace":{"source":{"source":"github","repo":"darkdepot/mono"}}}' > "$dir/plugins/known_marketplaces.json"
    ;;
  "plugin list --json")
    printf '%s\\n' '{"installed":[]}'
    ;;
  "plugin marketplace update")
    ;;
  "plugin install mono@mono-marketplace"|"plugin update mono@mono-marketplace")
    dest="$dir/plugins/cache/mono-marketplace/mono/1.0.0"
    rm -rf "$dest"
    mkdir -p "$dest/skills/idea"
    cp ${JSON.stringify(path.join(repo, "VERSION"))} "$dest/VERSION"
    cp ${JSON.stringify(path.join(repo, "skills/idea/SKILL.md"))} "$dest/skills/idea/SKILL.md"
    printf '%s\\n' '{"version":2,"plugins":{"mono@mono-marketplace":[{"scope":"user","installPath":"'"$dest"'","version":"1.0.0","gitCommitSha":"${sha}"}]}}' > "$dir/plugins/installed_plugins.json"
    ;;
  *)
    printf '%s\\n' '{"type":"result","result":"OK"}'
    ;;
esac
`, { mode: 0o755 });

  // Safe test env: DEVELOPER_DIR=/nonexistent, /usr/bin BEFORE gitBinDir.
  const env = {
    HOME: home,
    CODEX_HOME: path.join(home, ".codex"),
    DEVELOPER_DIR: "/nonexistent",
    MONO_CLAUDE_LOGIN_CHECK: "off",
    PATH: `${toolBin}:/usr/bin:/bin:/usr/sbin:/sbin:${gitBinDir}`,
  };

  // buildUpdateEnv (used by background launchd plist and remote second Mac) places gitBinDir before /usr/bin while keeping toolBin first.
  const updateEnv = buildUpdateEnv({ home, env, nodeBin: path.join(toolBin, "node") });
  const updateDirs = updateEnv.PATH.split(path.delimiter);
  assert.ok(updateDirs.indexOf(toolBin) >= 0 && updateDirs.indexOf(gitBinDir) >= 0 && updateDirs.indexOf("/usr/bin") >= 0, updateEnv.PATH);
  assert.ok(updateDirs.indexOf(toolBin) < updateDirs.indexOf(gitBinDir), updateEnv.PATH);
  assert.ok(updateDirs.indexOf(gitBinDir) < updateDirs.indexOf("/usr/bin"), updateEnv.PATH);

  // Real pack-install.mjs invokes fake claude which invokes `git --version` from its own PATH.
  const res = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/pack-install.mjs"),
    "--root", root,
    "--repo", repo,
    "--tag", "v1.0.0",
    "--config", config,
    "--skip-fresh",
  ], { env, encoding: "utf8" });

  const logText = fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8") : "<no claude calls>";
  assert.equal(res.status, 0, `expected install to succeed, got status=${res.status}\nclaudeLog: ${logText}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.outcome, "installed", JSON.stringify(out));
  assert.match(logText, /^OK: git version/m);
  assert.doesNotMatch(logText, /FAIL:|xcrun:/i);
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
    ["native/mono_cli/install_claude.blood", {
      tokens: new Set(["xcode-select"]),
      reason: "read-only `/usr/bin/xcode-select -p` check (and install hint) mirroring scripts/os-tools.mjs to bypass unbacked macOS `/usr/bin/git` shim without triggering Apple's install UI",
    }],
    ["native/mono_sim_seats/proc.blood", {
      tokens: new Set(["xcode-select"]),
      reason: "read-only `/usr/bin/xcode-select -p` check mirroring scripts/os-tools.mjs to bypass unbacked macOS `/usr/bin/git` shim without triggering Apple's install UI",
    }],
    ["scripts/workbench-operation.mjs", {
      tokens: new Set(["python3"]),
      reason: "Linux-only renameat2(RENAME_EXCHANGE) branch intentionally preserved; macOS uses /usr/bin/perl SYS_renameatx_np",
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
  const agentOnlyBin = path.join(tmp, "agent-only");
  const isolatedTmp = path.join(tmp, "isolated-tmp");
  const repo = path.join(tmp, "repo");
  const product = path.join(tmp, "product");
  for (const d of [home, customBin, nodeOnlyBin, agentOnlyBin, isolatedTmp, repo, product]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Working git NOT from /usr/bin, and a separate dir containing ONLY node (even when node & git share a prefix).
  writeGitWrapper(path.join(customBin, "git"), realGit);
  fs.symlinkSync(process.execPath, path.join(nodeOnlyBin, "node"));
  fs.writeFileSync(path.join(agentOnlyBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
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

  // 3. Ordinary commands (project-config, settings-show) under DEVELOPER_DIR=/nonexistent.
  const projCfg = spawnSync(process.execPath, [
    path.join(REPO_ROOT, "scripts/project-config.mjs"), "--repo", product, "--project-name", "Demo", "--write",
  ], { env: envWithGit, encoding: "utf8" });
  assert.equal(projCfg.status, 0, projCfg.stderr);

  const settingsShow = spawnSync(MONO_LAUNCHER, [
    "settings", "show", "--repo", product,
  ], { env: monoLauncherEnv(envWithGit), encoding: "utf8" });
  assert.equal(settingsShow.status, 0, settingsShow.stderr);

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

    // pack-install.mjs without agents and without git reports missing agent first.
    const instNoAgentNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/pack-install.mjs"), "--tag", "v1.1.0",
    ], { env: envNoGit, encoding: "utf8" });
    assert.notEqual(instNoAgentNoGit.status, 0);
    const instNoAgentOut = JSON.parse(instNoAgentNoGit.stdout.trim());
    assert.match(instNoAgentOut.reason, /не найден ни один агент/i);
    assert.doesNotMatch(instNoAgentNoGit.stderr, /xcrun:/i);

    // pack-install.mjs with an installed agent but without working git creates temp mono-pack-repo-*;
    // must report missing git and remove mono-pack-repo-*.
    const envAgentNoGit = {
      ...envNoGit,
      PATH: `${agentOnlyBin}:${nodeOnlyBin}:/usr/bin:/bin`,
    };
    const instNoGit = spawnSync(process.execPath, [
      path.join(REPO_ROOT, "scripts/pack-install.mjs"), "--tag", "v1.1.0",
    ], { env: envAgentNoGit, encoding: "utf8" });
    assert.notEqual(instNoGit.status, 0);
    const instOut = JSON.parse(instNoGit.stdout.trim());
    assert.equal(instOut.reason, MISSING_GIT_MESSAGE);
    assert.doesNotMatch(instNoGit.stderr, /xcrun:/i);
    assert.deepEqual(
      fs.readdirSync(isolatedTmp).filter((name) => name.startsWith("mono-pack-repo-")),
      [],
      "pack-install.mjs must remove mono-pack-repo-* when git is missing",
    );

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

function extractSymlinkCalls(content) {
  const calls = [];
  const lines = content.split(/\r?\n/);
  const lineStartOffsets = [];
  let offset = 0;
  for (const line of lines) {
    lineStartOffsets.push(offset);
    offset += line.length + 1;
  }
  const lineNumberAt = (index) => {
    let lo = 0;
    let hi = lineStartOffsets.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStartOffsets[mid] <= index) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const re = /\bsymlinkSync\s*\(/g;
  for (const match of content.matchAll(re)) {
    const start = match.index;
    const lineNo = lineNumberAt(start);
    const trimmedLine = lines[lineNo - 1].trim();
    if (trimmedLine.startsWith("//") || trimmedLine.startsWith("*")) continue;
    let i = start + match[0].length;
    let depth = 1;
    let quote = null;
    while (i < content.length && depth > 0) {
      const ch = content[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      i += 1;
    }
    const args = content.slice(start + match[0].length, Math.max(start + match[0].length, i - 1));
    calls.push({ lineNo, line: trimmedLine, args });
  }
  return calls;
}

test("MONO-1554: writeGitWrapper creates a safe sh exec wrapper (never a symlink) and tests never symlink Apple git", (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-git-wrapper-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Safe POSIX sh quoting for paths with spaces, quotes, and shell metacharacters, plus verbatim arg forwarding.
  const trickyDir = path.join(tmp, "dir with 'quote' $HOME `id`");
  fs.mkdirSync(trickyDir, { recursive: true });
  const target = path.join(trickyDir, "echo-args");
  fs.writeFileSync(target, "#!/bin/sh\nfor arg in \"$@\"; do printf '[%s]\\n' \"$arg\"; done\n", { mode: 0o755 });
  const trickyWrapper = writeGitWrapper(path.join(tmp, "extra-git-bin", "git"), target);
  const trickyStat = fs.lstatSync(trickyWrapper);
  assert.equal(trickyStat.isSymbolicLink(), false, "wrapper must be a regular file, not a symlink");
  assert.equal(trickyStat.isFile(), true);
  assert.match(fs.readFileSync(trickyWrapper, "utf8"), /^#!\/bin\/sh\nexec /);
  const forwarded = execFileSync(trickyWrapper, ["hello world", "it's", "", "$HOME"], { encoding: "utf8" });
  assert.equal(forwarded, "[hello world]\n[it's]\n[]\n[$HOME]\n");

  // 2. Real git exec-path & file:// clone under DEVELOPER_DIR=/nonexistent:
  // Even on a Mac with full Xcode, a symlink to Apple CLT git leaks --exec-path into /Applications/Xcode.app;
  // the sh exec wrapper preserves git's own prefix and libexec/git-core (including git-upload-pack).
  const cltGit = process.platform === "darwin"
    ? resolveDarwinDeveloperGit({ DEVELOPER_DIR: "/Library/Developer/CommandLineTools" })
    : null;
  const realGit = cltGit || resolveDarwinDeveloperGit(process.env) || findRealGitBinary(process.env);
  assert.ok(realGit, "need a real git binary on host");

  const altGitDir = path.join(tmp, "alt-git-bin");
  const gitWrapper = writeGitWrapper(path.join(altGitDir, "git"), realGit);
  assert.equal(fs.lstatSync(gitWrapper).isSymbolicLink(), false, "substitute git must not be a symlink");

  const isolatedHome = path.join(tmp, "home");
  fs.mkdirSync(isolatedHome, { recursive: true });
  const isolatedEnv = {
    HOME: isolatedHome,
    DEVELOPER_DIR: "/nonexistent",
    PATH: `${altGitDir}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };

  const directExecPath = execFileSync(realGit, ["--exec-path"], { env: isolatedEnv, encoding: "utf8" }).trim();
  const wrapperExecPath = execFileSync(gitWrapper, ["--exec-path"], { env: isolatedEnv, encoding: "utf8" }).trim();
  assert.equal(wrapperExecPath, directExecPath, "wrapper must preserve git --exec-path");
  if (cltGit) {
    assert.ok(
      wrapperExecPath.startsWith("/Library/Developer/CommandLineTools/"),
      `CLT git wrapper must not fall back to Xcode.app, got ${wrapperExecPath}`,
    );
  }

  const srcRepo = path.join(tmp, "src");
  const dstRepo = path.join(tmp, "dst");
  execFileSync(gitWrapper, ["init", "-q", srcRepo], { env: isolatedEnv });
  fs.writeFileSync(path.join(srcRepo, "a.txt"), "ok\n");
  execFileSync(gitWrapper, ["-C", srcRepo, "add", "a.txt"], { env: isolatedEnv });
  execFileSync(gitWrapper, ["-C", srcRepo, "commit", "-qm", "init"], { env: isolatedEnv });
  execFileSync(gitWrapper, ["clone", "-q", `file://${srcRepo}`, dstRepo], { env: isolatedEnv });
  assert.equal(fs.readFileSync(path.join(dstRepo, "a.txt"), "utf8"), "ok\n");

  // 3. Static guard across tests/fixtures: fails even on a Mac with full Xcode if substitute git becomes a symlink again.
  // Only the intentional `/usr/bin/git` Apple shim hopLink test is exempted.
  const GIT_SYMLINK_RE = /(?:(?:^|[\s(,/'"])git(?:$|[\s),'"`])|\b(?:real|dev|clt|xcode|apple|working)git\b)/i;
  const symlinkViolations = [];
  const walkTests = (relDir) => {
    const absDir = path.join(REPO_ROOT, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = path.posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".worktrees") continue;
        walkTests(rel);
      } else if (entry.isFile() && (rel.endsWith(".test.mjs") || rel.endsWith(".fixtures.mjs") || relDir.startsWith("scripts/test-fixtures"))) {
        const content = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
        for (const call of extractSymlinkCalls(content)) {
          const isAppleShimTest = /^\s*["']\/usr\/bin\/git["']\s*,/.test(call.args);
          if (!isAppleShimTest && GIT_SYMLINK_RE.test(call.args)) {
            symlinkViolations.push(`${rel}:${call.lineNo}: ${call.line}`);
          }
        }
      }
    }
  };
  walkTests("scripts");
  assert.deepEqual(
    symlinkViolations,
    [],
    `tests must use writeGitWrapper instead of symlinking git:\n${symlinkViolations.join("\n")}`,
  );
});

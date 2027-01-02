import "./test-fixtures/orphan-guard.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { currentBootUuid } from "./runtime.mjs";

const RUNTIME_URL = pathToFileURL(path.resolve("scripts/runtime.mjs")).href;

function runNode(code, { env = {}, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`timeout after ${timeoutMs}ms: ${stderr}`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

function spawnHolder(t, code, { env = {}, detached = true } = {}) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, ...env },
    detached,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    try { child.kill("SIGKILL"); } catch {}
  });
  let stdout = "", stderr = "";
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`holder ready timeout: ${stderr}`)), 15_000);
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.includes("READY\n")) { clearTimeout(timer); resolve(); }
    });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (!stdout.includes("READY\n")) reject(new Error(`holder exited early code=${code} sig=${signal} stderr=${stderr}`));
    });
  });
  return { child, ready };
}

function makeDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("MONO-1528: real processes enforce mutual exclusion on withLock and withLockSync", async t => {
  const dir = makeDir(t, "mono-locks-excl-");
  const asyncLock = path.join(dir, "async.lock");
  const active = path.join(dir, "active");
  const asyncRes = await Promise.all(Array.from({ length: 6 }, () => runNode(`
    import fs from "node:fs";
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    try {
      await withLock(${JSON.stringify(asyncLock)}, async () => {
        if (fs.existsSync(${JSON.stringify(active)})) process.exit(9);
        fs.writeFileSync(${JSON.stringify(active)}, String(process.pid));
        await new Promise(r => setTimeout(r, 250));
        fs.unlinkSync(${JSON.stringify(active)});
        console.log("WON");
      });
    } catch (e) {
      if (e.code === "ELOCKED") console.log("ELOCKED");
      else { console.error(e.stack); process.exit(2); }
    }
  `)));
  assert.equal(asyncRes.some(r => r.code === 9), false, "withLock overlap detected");
  assert.ok(asyncRes.some(r => r.stdout === "WON") && asyncRes.some(r => r.stdout === "ELOCKED"));
  assert.equal(fs.existsSync(asyncLock), false);

  const syncLock = path.join(dir, "sync.lock");
  const counter = path.join(dir, "counter");
  fs.writeFileSync(counter, "0");
  const syncRes = await Promise.all(Array.from({ length: 6 }, () => runNode(`
    import fs from "node:fs";
    import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
    withLockSync(${JSON.stringify(syncLock)}, () => {
      const n = Number(fs.readFileSync(${JSON.stringify(counter)}, "utf8"));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
      fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
    }, { reclaimDead: true, waitMs: 15000 });
    console.log("OK");
  `)));
  assert.ok(syncRes.every(r => r.code === 0 && r.stdout === "OK"));
  assert.equal(Number(fs.readFileSync(counter, "utf8")), 6);
  assert.equal(fs.existsSync(syncLock), false);
});

test("MONO-1528: dead holder after SIGKILL and reused PID are reclaimed while live holder is never stolen", async t => {
  const dir = makeDir(t, "mono-locks-dead-");
  const asyncLock = path.join(dir, "kill-async.lock");
  const holder = spawnHolder(t, `
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    await withLock(${JSON.stringify(asyncLock)}, async () => { console.log("READY"); await new Promise(() => setInterval(() => {}, 1000)); });
  `);
  await holder.ready;
  const refused = await runNode(`
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    try { await withLock(${JSON.stringify(asyncLock)}, () => console.log("STOLE"), { reclaim: true }); }
    catch { console.log("REFUSED"); }
  `);
  assert.equal(refused.stdout, "REFUSED");
  process.kill(holder.child.pid, "SIGKILL");
  await new Promise(r => holder.child.once("exit", r));
  const reclaimed = await runNode(`
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    await withLock(${JSON.stringify(asyncLock)}, () => console.log("RECLAIMED"), { reclaim: true });
  `);
  assert.equal(reclaimed.code, 0, reclaimed.stderr);
  assert.equal(reclaimed.stdout, "RECLAIMED");

  const bystander = spawnHolder(t, `console.log("READY"); setInterval(() => {}, 1000);`);
  await bystander.ready;
  const reusedLock = path.join(dir, "reused.lock");
  fs.writeFileSync(reusedLock, JSON.stringify({
    pid: bystander.child.pid,
    procStart: "Mon Jan  1 00:00:00 2024",
    procStartEpoch: Date.UTC(2024, 0, 1),
    processGroup: bystander.child.pid,
    lockId: "stale-reused",
    bootUuid: currentBootUuid(),
    createdAt: new Date().toISOString(),
  }));
  const reusedRes = await runNode(`
    import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
    withLockSync(${JSON.stringify(reusedLock)}, () => console.log("OK"), { reclaimDead: true, waitMs: 5000 });
  `);
  assert.equal(reusedRes.code, 0, reusedRes.stderr);
  assert.equal(reusedRes.stdout, "OK");
  process.kill(bystander.child.pid, 0);
});

test("MONO-1528: empty and truncated lock files are refused while open and reclaimed once closed", async t => {
  const dir = makeDir(t, "mono-locks-corrupt-");
  for (const [name, content] of [["empty.lock", ""], ["trunc.lock", '{"pid":999999,"lockId":']]) {
    const lock = path.join(dir, name);
    fs.writeFileSync(lock, content);
    const opener = spawnHolder(t, `
      import fs from "node:fs";
      fs.openSync(${JSON.stringify(lock)}, "r+");
      console.log("READY");
      setInterval(() => {}, 1000);
    `);
    await opener.ready;
    const syncOpen = await runNode(`
      import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
      try { withLockSync(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaimDead: true, waitMs: 250 }); }
      catch { console.log("REFUSED"); }
    `);
    assert.equal(syncOpen.stdout, "REFUSED", `${name}: open file must not be reclaimed by withLockSync`);
    const asyncOpen = await runNode(`
      import { withLock } from ${JSON.stringify(RUNTIME_URL)};
      try { await withLock(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaim: true }); }
      catch { console.log("REFUSED"); }
    `);
    assert.equal(asyncOpen.stdout, "REFUSED", `${name}: open file must not be reclaimed by withLock`);
    process.kill(opener.child.pid, "SIGKILL");
    await new Promise(r => opener.child.once("exit", r));

    const asyncClosed = await runNode(`
      import { withLock } from ${JSON.stringify(RUNTIME_URL)};
      await withLock(${JSON.stringify(lock)}, () => console.log("OK"), { reclaim: true });
    `);
    assert.equal(asyncClosed.code, 0, `${name} async closed: ${asyncClosed.stderr}`);
    assert.equal(asyncClosed.stdout, "OK");

    fs.writeFileSync(lock, content);
    const syncClosed = await runNode(`
      import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
      withLockSync(${JSON.stringify(lock)}, () => console.log("OK"), { reclaimDead: true, waitMs: 2000 });
    `);
    assert.equal(syncClosed.code, 0, `${name} sync closed: ${syncClosed.stderr}`);
    assert.equal(syncClosed.stdout, "OK");
  }
});

test("MONO-1528: live locks and reclaim markers survive across different process timezones", async t => {
  const dir = makeDir(t, "mono-locks-tz-");
  const lock = path.join(dir, "tz.lock");
  const holder = spawnHolder(t, `
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    await withLock(${JSON.stringify(lock)}, async () => { console.log("READY"); await new Promise(() => setInterval(() => {}, 1000)); });
  `, { env: { TZ: "UTC" } });
  await holder.ready;
  const rAsync = await runNode(`
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    try { await withLock(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaim: true }); }
    catch { console.log("REFUSED"); }
  `, { env: { TZ: "America/New_York" } });
  assert.equal(rAsync.stdout, "REFUSED");

  const rSync = await runNode(`
    import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
    try { withLockSync(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaimDead: true, waitMs: 300 }); }
    catch { console.log("REFUSED"); }
  `, { env: { TZ: "Asia/Tokyo" } });
  assert.equal(rSync.stdout, "REFUSED");

  // String-only procStart (no procStartEpoch) from TZ=UTC must also stay protected under TZ=Asia/Tokyo.
  const strLock = path.join(dir, "str-only.lock");
  const strHolder = spawnHolder(t, `
    import { createLockFileAtomically, processStart, processGroupOf, currentBootUuid } from ${JSON.stringify(RUNTIME_URL)};
    createLockFileAtomically(${JSON.stringify(strLock)}, {
      pid: process.pid, procStart: processStart(process.pid), processGroup: processGroupOf(process.pid),
      lockId: "str-only", bootUuid: currentBootUuid(), createdAt: new Date().toISOString(),
    });
    console.log("READY");
    setInterval(() => {}, 1000);
  `, { env: { TZ: "UTC" } });
  await strHolder.ready;
  const strContender = await runNode(`
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    try { await withLock(${JSON.stringify(strLock)}, () => console.log("STOLE"), { reclaim: true }); }
    catch { console.log("REFUSED"); }
  `, { env: { TZ: "Asia/Tokyo" } });
  assert.equal(strContender.stdout, "REFUSED");
});

test("MONO-1528: withLockSync reclaims immediately when holder dies while another process in its process group stays alive, and never steals a live lock", async t => {
  const dir = makeDir(t, "mono-locks-sync-pgid-");
  const lock = path.join(dir, "profiles.lock");
  // Spawn a detached group leader that spawns a holder child in the SAME process group.
  const leaderCode = `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
      import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
      withLockSync(${JSON.stringify(lock)}, () => {
        process.stdout.write("HELD:" + process.pid + "\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
      }, { reclaimDead: true });
    `)}], { stdio: ["ignore", "pipe", "inherit"] });
    child.stdout.on("data", chunk => process.stdout.write(chunk));
    setInterval(() => {}, 1000);
  `;
  const leader = spawn(process.execPath, ["--input-type=module", "-e", leaderCode], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { try { process.kill(-leader.pid, "SIGKILL"); } catch {} });
  const holderPid = await new Promise((resolve, reject) => {
    let out = "", err = "";
    leader.stdout.on("data", d => {
      out += d;
      const m = /HELD:(\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    leader.stderr.on("data", d => { err += d; });
    leader.on("exit", code => reject(new Error(`leader exited ${code}: ${err}`)));
  });

  // 1. While holder is alive, withLockSync must NOT steal the lock.
  const liveAttempt = await runNode(`
    import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
    try { withLockSync(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaimDead: true, waitMs: 300 }); }
    catch (e) { console.log(e.code || "ERR"); }
  `);
  assert.equal(liveAttempt.stdout, "ELOCKED", "live sync lock must never be stolen");

  // 2. Kill ONLY the holder child; the group leader in the same PGID stays alive.
  process.kill(holderPid, "SIGKILL");
  for (let i = 0; i < 40; i++) {
    try { process.kill(holderPid, 0); } catch { break; }
    await new Promise(r => setTimeout(r, 25));
  }
  assert.doesNotThrow(() => process.kill(leader.pid, 0), "group leader must still be alive");

  // 3. Async withLock (tree-scoped) still refuses because the process group is live.
  const asyncAttempt = await runNode(`
    import { withLock } from ${JSON.stringify(RUNTIME_URL)};
    try { await withLock(${JSON.stringify(lock)}, () => console.log("STOLE"), { reclaim: true }); }
    catch { console.log("REFUSED"); }
  `);
  assert.equal(asyncAttempt.stdout, "REFUSED", "tree-scoped withLock must still respect live group members");

  // 4. withLockSync({ reclaimDead: true }) reclaims immediately despite live process in same PGID.
  const startedAt = Date.now();
  const syncAttempt = await runNode(`
    import { withLockSync } from ${JSON.stringify(RUNTIME_URL)};
    withLockSync(${JSON.stringify(lock)}, () => console.log("RECLAIMED"), { reclaimDead: true, waitMs: 2000 });
  `);
  assert.equal(syncAttempt.code, 0, syncAttempt.stderr);
  assert.equal(syncAttempt.stdout, "RECLAIMED");
  assert.ok(Date.now() - startedAt < 2000, "reclaim must not stall until waitMs");
});

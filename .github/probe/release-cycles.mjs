// One-off diagnostics for MONO-908 on disposable GitHub macOS, not an acceptance check.
// Runs the product's own mount and release in parallel processes and, after every
// release, asks hdiutil whether this exact image is still attached. A missing mount
// point or an empty lsof is never taken as proof of a detach.
// With MONO908_QUEUE=1 the product's mount and release calls of all workers on this
// machine run one at a time; the work on the mounted volume stays outside the queue.
// Usage: node release-cycles.mjs <code checkout> <output dir> <workers> <cycles> [worker id]
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  throw new Error("only for a disposable GitHub-hosted macOS machine");
const [code, out, workersText, cyclesText, id] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const listed = image => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"],
  { input: execFileSync("/usr/bin/hdiutil", ["info", "-plist"]) })).images
  .filter(item => item["image-path"] === image).map(item => item["system-entities"][0]?.["dev-entry"] ?? null);
const queued = process.env.MONO908_QUEUE === "1";
const queueDir = path.join(process.env.RUNNER_TEMP, "mono908-disk-queue");
// mkdir is atomic across processes: whoever creates the folder holds the queue.
function inQueue(row, key, action) {
  if (!queued) return action();
  const waited = Date.now();
  for (;;) {
    try { fs.mkdirSync(queueDir); break; }
    catch (error) { if (error.code !== "EEXIST") throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
  row[key + "QueueMs"] = Date.now() - waited;
  try { return action(); } finally { fs.rmdirSync(queueDir); }
}
const show = (command, ...list) => { const r = spawnSync(command, list, { encoding: "utf8", timeout: 30_000, maxBuffer: 32 << 20 }); return `$ ${command} ${list.join(" ")}\n${r.stdout}${r.stderr}[exit ${r.status}]\n`; };

if (id) {
  const sandbox = await import(pathToFileURL(path.join(code, "scripts/host-verification-sandbox.mjs")));
  const rows = [];
  for (let cycle = 1; cycle <= Number(cyclesText); cycle++) {
    const staging = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "rel-")), checkout = path.join(staging, "c"), image = checkout + ".sparseimage";
    const row = { worker: Number(id), cycle, at: new Date().toISOString() };
    let volume = null, started = Date.now();
    try { volume = inQueue(row, "mount", () => sandbox.mountVerificationVolume(checkout, sandbox.createVerificationMount([]))); row.mount = "ok"; }
    catch (error) { row.mount = "refused"; row.mountError = error.message; }
    row.mountMs = Date.now() - started;
    if (volume) {
      fs.mkdirSync(path.join(volume.checkout, "w"));
      for (let n = 0; n < 400; n++) fs.writeFileSync(path.join(volume.checkout, "w", `f${n}`), "x".repeat(4096));
    }
    started = Date.now();
    try { inQueue(row, "release", () => sandbox.releaseVerificationVolume(checkout)); row.release = "ok"; }
    catch (error) { row.release = "refused"; row.releaseError = error.message; }
    row.releaseMs = Date.now() - started;
    row.imageListed = listed(image);
    row.recordKept = fs.existsSync(checkout + ".mount");
    row.imageKept = fs.existsSync(image);
    // A finished release leaves nothing attached and nothing behind; a refused one keeps its recovery data.
    row.consistent = row.release === "ok" ? row.imageListed.length === 0 && !row.recordKept && !row.imageKept : row.recordKept;
    rows.push(row);
    if (row.mount !== "ok" || row.release !== "ok" || !row.consistent) {
      // Read-only: which processes of this user still hold the devices of this exact image.
      const nodes = row.imageListed.filter(Boolean).flatMap(dev => [dev, dev.replace("/dev/disk", "/dev/rdisk")]);
      fs.writeFileSync(path.join(out, `case-${id}-${cycle}.txt`), JSON.stringify(row, null, 2) + "\n" + show("/usr/bin/hdiutil", "info") + show("/sbin/mount") +
        (nodes.length ? show("/usr/sbin/lsof", ...nodes) : ""));
    }
    if (row.release === "ok") fs.rmSync(staging, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(out, `worker-${id}.json`), JSON.stringify(rows, null, 2) + "\n");
} else {
  await Promise.all(Array.from({ length: Number(workersText) }, (_, index) => new Promise(resolve => {
    const child = spawn(process.execPath, [process.argv[1], code, out, workersText, cyclesText, String(index + 1)], { stdio: "inherit" });
    child.once("close", resolve);
  })));
  const rows = fs.readdirSync(out).filter(name => /^worker-\d+\.json$/.test(name)).flatMap(name => JSON.parse(fs.readFileSync(path.join(out, name), "utf8")));
  const count = test => rows.filter(test).length;
  console.log(`cycles ${rows.length} of ${Number(workersText) * Number(cyclesText)}`);
  console.log(`mount refused ${count(r => r.mount !== "ok")}, release refused ${count(r => r.release !== "ok")}, inconsistent ${count(r => !r.consistent)}`);
  if (queued) console.log(`queue wait max mount ${Math.max(...rows.map(r => r.mountQueueMs ?? 0))} ms, release ${Math.max(...rows.map(r => r.releaseQueueMs ?? 0))} ms`);
  console.log(`release with a device retry (2 s or longer) ${count(r => r.releaseMs >= 2000)}, max release ${Math.max(...rows.map(r => r.releaseMs))} ms`);
  for (const r of rows.filter(r => r.mount !== "ok" || r.release !== "ok" || !r.consistent)) console.log(JSON.stringify(r));
  if (rows.length !== Number(workersText) * Number(cyclesText) || count(r => r.release !== "ok" || !r.consistent)) process.exit(1);
}

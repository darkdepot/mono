// One-off diagnostics for MONO-908, not an acceptance check and not a retry.
// Every create, attach and detach is recorded; a failure is a finding.
// Usage: node disk-cycles.mjs <output dir> <workers> <cycles>
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

if (process.platform !== "darwin" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  throw new Error("only for a disposable GitHub-hosted macOS machine");
const [out, workersText, cyclesText] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const run = (command, args) => new Promise(resolve => {
  const started = Date.now(), child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let text = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { text += chunk; });
  child.once("error", error => resolve({ exit: null, signal: null, text: error.message, ms: Date.now() - started }));
  child.once("close", (exit, signal) => resolve({ exit, signal, text, ms: Date.now() - started }));
});
const results = [];
async function worker(id) {
  for (let cycle = 1; cycle <= Number(cyclesText); cycle++) {
    const staging = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP, "disk-")), image = path.join(staging, "v.sparseimage");
    const mount = fs.mkdtempSync("/Users/Shared/.pd");
    const record = async (step, args) => {
      const result = { at: new Date().toISOString(), worker: id, cycle, step, ...await run("/usr/bin/hdiutil", args) };
      results.push(result);
      if (result.exit !== 0) {
        const name = `failure-${id}-${cycle}-${step}.txt`;
        const show = (command, ...list) => { const r = spawnSync(command, list, { encoding: "utf8", timeout: 30_000, maxBuffer: 32 << 20 }); return `$ ${command} ${list.join(" ")}\n${r.stdout}${r.stderr}[exit ${r.status}]\n`; };
        fs.writeFileSync(path.join(out, name), JSON.stringify(result, null, 2) + "\n" + show("/usr/bin/hdiutil", "info") + show("/sbin/mount") +
          show("/usr/sbin/lsof", "-nP", "+f", "--", mount) + show("/bin/ps", "-axo", "pid,ppid,etime,state,comm"));
      }
      return result.exit === 0;
    };
    // The same commands as mountVerificationVolume and releaseVerificationVolume.
    let attached = false;
    if (await record("create", ["create", "-type", "SPARSE", "-fs", "APFS", "-size", "128g", "-volname", path.basename(mount), image]))
      attached = await record("attach", ["attach", "-nobrowse", "-noautoopen", "-mountpoint", mount, image]);
    if (attached) {
      fs.mkdirSync(path.join(mount, "checkout"));
      for (let n = 0; n < 400; n++) fs.writeFileSync(path.join(mount, "checkout", `f${n}`), "x".repeat(4096));
      if (!await record("detach", ["detach", "-force", mount])) continue; // Keep the evidence of a stuck device.
    }
    try { fs.rmdirSync(mount); fs.rmSync(staging, { recursive: true, force: true }); } catch (error) { results.push({ worker: id, cycle, step: "remove", exit: 1, text: error.message }); }
  }
}
await Promise.all(Array.from({ length: Number(workersText) }, (_, index) => worker(index + 1)));
fs.writeFileSync(path.join(out, "cycles.json"), JSON.stringify(results, null, 2) + "\n");
for (const step of ["create", "attach", "detach", "remove"]) {
  const rows = results.filter(r => r.step === step), bad = rows.filter(r => r.exit !== 0), times = rows.map(r => r.ms ?? 0).sort((a, b) => a - b);
  console.log(`${step}: ${rows.length} runs, ${bad.length} failed, median ${times[times.length >> 1]} ms, max ${times.at(-1)} ms`);
  for (const r of bad) console.log(JSON.stringify(r));
}

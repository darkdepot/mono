import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { admitRound, recordResult, readLedger, inFlight, waitForRound, requestDigest, roundRequestName, collectorLock, hostRunMarker, hostRunCheckout, evidenceSnapshot, evidenceTouched, recoverHostRun, writeScreenCheck, readScreenCheck, writeScreenItems, writeScreenFindings, readScreenItems, screenCheckHold } from "./review-rounds.mjs";
import { readRemarks } from "./qa-remarks.mjs";
import { processStart } from "./runtime.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const head = "c".repeat(40);
const request = (root, n = 1, extra = {}) => ({ collectionId: `preflight-collect:${head}:${n}`, head, root, collect: false, ...extra });

test("host verification needs a directory lock tool only when a pinned attempt can read Greptile decisions", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-lock-tool-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const evidenceRoot = path.join(root, "evidence"), pinsFile = path.join(root, "dispatch/MONO-1-a1/pins.json");
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  const collectionId = `preflight-collect:${head}:1`;
  const run = () => spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { openHostRun } from ${JSON.stringify(new URL("./review-rounds.mjs", import.meta.url).href)};
    openHostRun(...${JSON.stringify([evidenceRoot, collectionId, pinsFile])});
  `], {
    encoding: "utf8", env: { ...process.env, PATH: "" },
  });
  fs.writeFileSync(pinsFile, JSON.stringify({ evidenceRoot, shipBotMode: "none" }));
  const legacy = run();
  assert.equal(legacy.status, 0, legacy.stderr);
  const marker = hostRunMarker(evidenceRoot, collectionId);
  assert.ok(fs.existsSync(marker));
  fs.unlinkSync(marker);
  fs.writeFileSync(pinsFile, JSON.stringify({ evidenceRoot, shipBotMode: "on-demand" }));
  const onDemand = run();
  assert.equal(onDemand.status, 1);
  assert.match(onDemand.stderr, /on-demand Greptile requires (python3|util-linux flock)/);
  assert.equal(fs.existsSync(marker), false);
});

test("round-admission-monotonic: a new round waits for the previous result and an admitted collectionId never takes another request", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-rounds-"));
  try {
    const first = admitRound(root, "MONO-451", 1, request(root, 1));
    assert.equal(first.ordinal, 1);
    assert.equal(first.requestDigest, requestDigest(request(root, 1)));
    assert.deepEqual(admitRound(root, "MONO-451", 1, request(root, 1)), first, "the same request replays its admission");
    assert.throws(() => admitRound(root, "MONO-451", 1, request(root, 1, { risk: "tiny" })), /already admitted for another request/,
      "a replaced request under an admitted collectionId is refused");
    assert.throws(() => admitRound(root, "MONO-451", 1, request(root, 2)), /round 1 .* has no result yet/,
      "a new collectionId is not admitted while the earlier round is in flight");
    assert.equal(inFlight(readLedger(root, "MONO-451", 1)).length, 1);
    recordResult(root, "MONO-451", 1, first, { status: "refused", reason: "fixture" });
    fs.writeFileSync(path.join(root, "consumed", "MONO-451-a1", "rounds", "2.json.999.tmp"), "");
    const second = admitRound(root, "MONO-451", 1, request(root, 2));
    assert.equal(second.ordinal, 2, "ordinals are host-assigned and only grow");
    assert.equal(inFlight(readLedger(root, "MONO-451", 1)).length, 1);
    assert.throws(() => recordResult(root, "MONO-451", 1, second, { status: "confirmed" }), /done, refused or failed/);
    const done = recordResult(root, "MONO-451", 1, second, { status: "done", receipt: "/x" });
    assert.deepEqual(recordResult(root, "MONO-451", 1, second, { status: "failed" }), done, "a result is written once");
    const file = path.join(root, "consumed", "MONO-451-a1", "rounds", "2.result.json");
    fs.writeFileSync(file, JSON.stringify({ ...done, requestDigest: "0".repeat(64) }));
    assert.throws(() => readLedger(root, "MONO-451", 1), /result does not match its admission/, "a result counts only for its own request");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("wait-round: returns the result bound to this request, refuses a foreign one and stops on a dead collector", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-wait-round-"));
  const roundFile = path.join(root, "reports", roundRequestName("MONO-451", 1));
  fs.mkdirSync(path.dirname(roundFile), { recursive: true });
  const lock = collectorLock(root, "MONO-451", 1);
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: holder.pid, procStart: processStart(holder.pid), processGroup: holder.pid }));
    fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-451", attempt: 1, request: request(root, 1) }));
    const waiting = waitForRound(roundFile, 20);
    await new Promise(resolve => setTimeout(resolve, 100));
    const admission = admitRound(root, "MONO-451", 1, request(root, 1));
    recordResult(root, "MONO-451", 1, admission, { status: "done", receipt: "/r" });
    assert.equal((await waiting).status, "done");
    fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-451", attempt: 1, request: request(root, 1, { risk: "risky" }) }));
    await assert.rejects(waitForRound(roundFile, 20), /already admitted for another request; use a new collectionId/);
    fs.writeFileSync(roundFile, JSON.stringify({ issue: "MONO-451", attempt: 1, request: request(root, 2) }));
    process.kill(-holder.pid, "SIGKILL");
    await new Promise(resolve => setTimeout(resolve, 200));
    // Just after launch the collector may not hold its lock yet: a fresh request keeps waiting.
    const fresh = waitForRound(roundFile, 20); let settled = false; fresh.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(settled, false, "a fresh request waits through the collector start grace");
    const old = new Date(Date.now() - 61_000); fs.utimesSync(roundFile, old, old);
    await assert.rejects(fresh, /collector not running/);
    await assert.rejects(waitForRound(roundFile, 20), /collector not running/);
    const cli = spawnSync(process.execPath, [path.join(scripts, "delivery-state.mjs"), "wait-round", "--request", roundFile], { encoding: "utf8" });
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /collector not running/);
  } finally {
    try { process.kill(-holder.pid, "SIGKILL"); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// MONO-462: the host run executes in a clean checkout of the head beside the marker; recovery after a dead gate
// removes it once the group is confirmed stopped, and keeps it while the group may live.
test("host run recovery removes the head checkout only after the group is stopped", async () => {
  const evidence = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-checkout-")));
  const pinsFile = path.join(evidence, "orchestrator/dispatch/MONO-999-a1/pins.json"), id = `preflight-collect:${head}:1`;
  const marker = hostRunMarker(evidence, id), checkout = hostRunCheckout(evidence, id);
  try {
    assert.equal(checkout, marker.replace(/\.running$/, ".checkout"));
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true }); fs.writeFileSync(path.join(checkout, "a.txt"), "a\n");
    fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: 99999, snapshot: [] }));
    await assert.rejects(recoverHostRun(evidence, id, pinsFile), /without a start identity/);
    assert.equal(fs.existsSync(checkout), true, "kept while the group may live");
    fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: null, snapshot: [] }));
    assert.equal(await recoverHostRun(evidence, id, pinsFile), "host run interrupted");
    assert.deepEqual([fs.existsSync(checkout), fs.existsSync(marker)], [false, false]);
  } finally { fs.rmSync(evidence, { recursive: true, force: true }); }
});

test("host run recovery: a gate that died mid-run leaves no planted or edited receipt and no live group", async () => {
  const evidence = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-recovery-")));
  const pinsFile = path.join(evidence, "orchestrator/dispatch/MONO-999-a1/pins.json"), id = `preflight-collect:${head}:1`;
  const receipt = (collectionId, extra = {}) => JSON.stringify({ receipt: { producer: "gate-review-v3", pins: { file: pinsFile }, collectionId, ...extra } });
  let writer;
  try {
    fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
    const earlier = path.join(evidence, "history", "earlier.json"), kept = receipt(`preflight-collect:${"d".repeat(40)}:1`);
    fs.writeFileSync(earlier, kept);
    fs.writeFileSync(path.join(evidence, "history", "foreign.json"), JSON.stringify({ receipt: { pins: { file: "/orchestrator/dispatch/MONO-1-a1/pins.json" } } }));
    // The run: a detached group still alive, receipts planted for the next collection and this one, an earlier one edited.
    writer = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    const marker = hostRunMarker(evidence, id);
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: writer.pid, procStart: processStart(writer.pid), snapshot: evidenceSnapshot(evidence, pinsFile) }));
    fs.writeFileSync(path.join(evidence, "history", "next.json"), receipt(`preflight-collect:${head}:2`, { verification: { host: true, exitCode: 0 } }));
    fs.writeFileSync(path.join(evidence, `${head}.json`), receipt(id));
    fs.appendFileSync(earlier, " ");
    assert.match(await recoverHostRun(evidence, id, pinsFile), /evidence changed during host verification/);
    if (writer.exitCode === null && writer.signalCode === null) await new Promise(resolve => writer.once("exit", resolve));
    assert.equal(writer.signalCode, "SIGKILL", "the run's group is stopped");
    assert.deepEqual(fs.readdirSync(path.join(evidence, "history")).sort(), ["earlier.json", "foreign.json"]);
    assert.equal(fs.readFileSync(earlier, "utf8"), kept, "the edited receipt of this attempt is put back");
    assert.equal(fs.existsSync(path.join(evidence, `${head}.json`)), false);
    assert.equal(fs.readdirSync(path.join(evidence, "quarantine")).length, 2);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(await recoverHostRun(evidence, id, pinsFile), null, "nothing to settle without a marker");
    // A reused group id (live leader with another start identity) is never signalled: ours already ended.
    const stranger = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
    try {
      fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: stranger.pid, procStart: "Mon Jan  1 00:00:00 2001", snapshot: evidenceSnapshot(evidence, pinsFile) }));
      assert.equal(await recoverHostRun(evidence, id, pinsFile), "host run interrupted");
      assert.equal(stranger.exitCode === null && stranger.signalCode === null, true, "a foreign group survives");
      assert.notEqual(processStart(stranger.pid), null);
      // A group without a start identity is never signalled: the round stays in flight with the marker kept.
      fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: stranger.pid, snapshot: evidenceSnapshot(evidence, pinsFile) }));
      await assert.rejects(recoverHostRun(evidence, id, pinsFile), /without a start identity/);
      assert.equal(fs.existsSync(marker), true);
      assert.equal(stranger.exitCode === null && stranger.signalCode === null, true);
    } finally { try { process.kill(-stranger.pid, "SIGKILL"); } catch {} }
    // A marker written before the run was released names no group: nothing ran, nothing is signalled.
    fs.writeFileSync(marker, JSON.stringify({ collectionId: id, group: null, snapshot: evidenceSnapshot(evidence, pinsFile) }));
    assert.equal(await recoverHostRun(evidence, id, pinsFile), "host run interrupted");
  } finally {
    try { process.kill(-writer?.pid, "SIGKILL"); } catch {}
    fs.rmSync(evidence, { recursive: true, force: true });
  }
});

// Greptile P1 on MONO-481: the approved mockup lives in the dispatch snapshot, not the commit. A result binds the
// attempt (pins file, digest, number) and the snapshot's design digest; the same head in a new attempt or with
// changed approved images does not reuse it.
test("MONO-481 screen check result: same head, new attempt or changed design digest → refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-screen-binding-")), evidence = path.join(root, "evidence");
  try {
    const attempt = n => {
      const dir = path.join(root, "dispatch", `MONO-999-a${n}`), file = path.join(dir, "pins.json");
      fs.mkdirSync(path.join(dir, "snapshot/design"), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ screenCheck: true, evidenceRoot: evidence }));
      fs.writeFileSync(path.join(dir, "snapshot/design.json"), JSON.stringify({ images: "v1" }));
      fs.writeFileSync(path.join(dir, "snapshot/design/01-screen.png"), "png v1");
      return { file, digest: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), dir };
    };
    const a1 = attempt(1), a2 = attempt(2);
    const written = writeScreenCheck(head, "passed", "report", a1);
    assert.equal(written, path.join(fs.realpathSync(root), "consumed/MONO-999-a1/screen-check", `${head}.json`), "the host-owned ledger, not evidenceRoot");
    assert.equal(readScreenCheck(head, a1)?.outcome, "passed");
    assert.equal(readScreenCheck(head, a2), null, "a new attempt on the same head needs its own check");
    const copied = path.join(root, "consumed/MONO-999-a2/screen-check", `${head}.json`);
    fs.mkdirSync(path.dirname(copied), { recursive: true }); fs.copyFileSync(written, copied);
    assert.equal(readScreenCheck(head, a2), null, "the previous attempt's result copied over is still refused");
    // A concurrent host run's evidence snapshot never sees, restores or quarantines the result.
    const snapshot = evidenceSnapshot(evidence, a1.file);
    assert.equal(evidenceTouched(snapshot, evidence, a1.file), null);
    assert.equal(readScreenCheck(head, a1)?.outcome, "passed");
    fs.writeFileSync(path.join(a1.dir, "snapshot/design/01-screen.png"), "png v2");
    assert.equal(readScreenCheck(head, a1), null, "changed approved images refuse the old result");
    fs.writeFileSync(path.join(a1.dir, "snapshot/design/01-screen.png"), "png v1");
    fs.writeFileSync(path.join(a1.dir, "snapshot/design.json"), JSON.stringify({ images: "v2" }));
    assert.equal(readScreenCheck(head, a1), null, "a changed design record refuses it too");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-483 review: a host verification run has host rights; a review retry or task change it plants, edits or
// removes beside the launch pins is reported as touched evidence (the receipt is refused) and put back.
test("MONO-483 host run: planted, edited or removed review retries and task changes are touched evidence and put back", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-control-files-")), evidence = path.join(root, "evidence");
  try {
    const dir = path.join(root, "dispatch", "MONO-999-a1"), pinsFile = path.join(dir, "pins.json");
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(path.join(evidence, "history"), { recursive: true }); fs.writeFileSync(pinsFile, "{}");
    const retries = path.join(dir, "review-retries.json"), changes = path.join(dir, "task-changes.json");
    const planted = JSON.stringify([{ number: 1, recordedAt: "2099-01-01T00:00:00.000Z" }]);
    let snapshot = evidenceSnapshot(evidence, pinsFile);
    assert.equal(evidenceTouched(snapshot, evidence, pinsFile), null, "nothing changed, nothing touched");
    fs.writeFileSync(retries, planted);
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /evidence changed during host verification: review-retries\.json/);
    assert.equal(fs.existsSync(retries), false, "a planted retry is moved aside");
    const real = JSON.stringify([{ number: 1, recordedAt: "2026-11-25T10:00:00.000Z" }]);
    fs.writeFileSync(retries, real); fs.writeFileSync(changes, "[]");
    snapshot = evidenceSnapshot(evidence, pinsFile);
    fs.writeFileSync(retries, planted); fs.rmSync(changes);
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json.*review-retries\.json|review-retries\.json.*task-changes\.json/);
    assert.deepEqual([fs.readFileSync(retries, "utf8"), fs.readFileSync(changes, "utf8")], [real, "[]"], "edited and removed control files are put back");
    assert.equal(evidenceTouched(evidenceSnapshot(evidence, path.join(root, "dispatch", "MONO-999-a2", "pins.json")), evidence, path.join(root, "dispatch", "MONO-999-a2", "pins.json")), null,
      "another attempt's control files are not this run's");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-502: the review gate reads an earlier attempt's history receipts (their record carries over), so a host
// run of a later attempt that plants or edits one bound to the earlier attempt is touched evidence: edited ones are put
// back, planted ones quarantined; another issue's receipts stay out of it.
test("MONO-502 host run: a planted or edited history receipt of an earlier attempt of the issue is touched evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-source-receipts-")), evidence = path.join(root, "evidence"), history = path.join(evidence, "history");
  try {
    const pinsOf = name => path.join(root, "dispatch", name, "pins.json"), pinsFile = pinsOf("MONO-999-a2");
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true }); fs.mkdirSync(history, { recursive: true }); fs.writeFileSync(pinsFile, "{}");
    const seal = (name, attempt, outcome) => fs.writeFileSync(path.join(history, `${name}.json`), JSON.stringify({ receipt: { pins: { file: pinsOf(attempt) }, head, review: { spent: true, outcome } } }));
    seal("source", "MONO-999-a1", "not-converged"); seal("other-issue", "MONO-998-a1", "not-converged");
    const original = fs.readFileSync(path.join(history, "source.json"), "utf8");
    let snapshot = evidenceSnapshot(evidence, pinsFile);
    seal("source", "MONO-999-a1", "clean");
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /evidence changed during host verification: history\/source\.json/);
    assert.equal(fs.readFileSync(path.join(history, "source.json"), "utf8"), original, "an edited source receipt is put back");
    snapshot = evidenceSnapshot(evidence, pinsFile);
    seal("planted", "MONO-999-a1", "clean");
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /history\/planted\.json/);
    assert.equal(fs.existsSync(path.join(history, "planted.json")), false, "a planted source receipt is quarantined");
    snapshot = evidenceSnapshot(evidence, pinsFile);
    seal("foreign", "MONO-998-a1", "clean");
    assert.equal(evidenceTouched(snapshot, evidence, pinsFile), null, "another issue's new receipt is not this run's");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-483 review round 3: every read-modify-write of review-retries.json holds review-retries.lock, so a record
// waits for a void in progress instead of overwriting it; a restore of touched evidence keeps a later void.
test("MONO-483 review retries: a record waits for a void under review-retries.lock and the void survives", async () => {
  const { recordReviewRetry, voidReviewRetry } = await import("./orchestrator/command-state.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retry-lock-"));
  try {
    const dir = path.join(root, "dispatch", "MONO-999-a1"), file = path.join(dir, "review-retries.json"), lock = path.join(dir, "review-retries.lock");
    fs.mkdirSync(dir, { recursive: true });
    const first = recordReviewRetry(dir);
    // Another writer holds the lock: a record never writes around it.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, lockId: "outside" }));
    assert.throws(() => recordReviewRetry(dir, { tries: 2, delayMs: 10 }), error => error.code === "ELOCKED");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [first], "nothing was written around the held lock");
    fs.rmSync(lock);
    // Interleave: a separate process takes the lock, reads, waits, then voids and releases; the record started meanwhile
    // must read after the void and keep it.
    const commandState = new URL("./orchestrator/command-state.mjs", import.meta.url).href, ready = path.join(root, "ready");
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs"; import { withLockSync } from ${JSON.stringify(new URL("./runtime.mjs", import.meta.url).href)};
      import { reviewRetries } from ${JSON.stringify(commandState)};
      withLockSync(${JSON.stringify(lock)}, () => {
        const read = reviewRetries(${JSON.stringify(dir)}); fs.writeFileSync(${JSON.stringify(ready)}, "1");
        const until = Date.now() + 400; while (Date.now() < until) {}
        read[0] = { ...read[0], void: "startup refused: fixture" };
        fs.writeFileSync(${JSON.stringify(file)}, JSON.stringify(read));
      });`], { stdio: "inherit" });
    while (!fs.existsSync(ready)) await new Promise(resolve => setTimeout(resolve, 10));
    const second = recordReviewRetry(dir);
    await new Promise(resolve => child.once("exit", resolve));
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(after[0].void, "startup refused: fixture", "the void survives a concurrent record");
    assert.deepEqual(after[1], second);
    assert.equal(voidReviewRetry(dir, second, "startup refused: again"), true);
    assert.equal(fs.existsSync(lock), false, "the lock is released");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("MONO-483 review retries: restoring touched evidence never undoes a void recorded meanwhile", async () => {
  const { recordReviewRetry, voidReviewRetry } = await import("./orchestrator/command-state.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-retry-restore-")), evidence = path.join(root, "evidence");
  try {
    const dir = path.join(root, "dispatch", "MONO-999-a1"), pinsFile = path.join(dir, "pins.json"), file = path.join(dir, "review-retries.json");
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(path.join(evidence, "history"), { recursive: true }); fs.writeFileSync(pinsFile, "{}");
    const retry = recordReviewRetry(dir);
    const snapshot = evidenceSnapshot(evidence, pinsFile);
    // During the host run: the run plants a retry, and a refused startup's cleanup voids the real one.
    const planted = JSON.parse(fs.readFileSync(file, "utf8")).concat([{ number: 2, recordedAt: "2099-01-01T00:00:00.000Z" }]);
    fs.writeFileSync(file, JSON.stringify(planted));
    assert.equal(voidReviewRetry(dir, retry, "startup refused: fixture"), true);
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /review-retries\.json/, "the tampering still fails the collection");
    const restored = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(restored, [{ ...retry, void: "startup refused: fixture" }], "the plant is gone and the void stays");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-482 review round 1 (P1): a host verification run of one attempt has host rights over every attempt's control
// files under dispatch/: planting, editing or removing another attempt's retry or task change is touched
// evidence too and is put back (a void recorded meanwhile kept).
test("MONO-482 host run: another attempt's review retries and task changes are guarded too", async () => {
  const { recordReviewRetry, voidReviewRetry, reviewRetries } = await import("./orchestrator/command-state.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cross-attempt-")), evidence = path.join(root, "evidence");
  try {
    const own = path.join(root, "dispatch", "MONO-1-a1"), other = path.join(root, "dispatch", "MONO-2-a1"), pinsFile = path.join(own, "pins.json");
    for (const dir of [own, other]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(evidence, "history"), { recursive: true }); fs.writeFileSync(pinsFile, "{}");
    // Plant: attempt MONO-1's run writes a retry and a task change for MONO-2, and one for a later attempt.
    let snapshot = evidenceSnapshot(evidence, pinsFile);
    fs.writeFileSync(path.join(other, "review-retries.json"), JSON.stringify([{ number: 1, recordedAt: "2026-11-25T10:00:00.000Z" }]));
    fs.writeFileSync(path.join(other, "task-changes.json"), "[]");
    const later = path.join(root, "dispatch", "MONO-2-a2"); fs.mkdirSync(later); fs.writeFileSync(path.join(later, "task-changes.json"), "[]");
    const touched = evidenceTouched(snapshot, evidence, pinsFile);
    for (const name of ["MONO-2-a1/review-retries.json", "MONO-2-a1/task-changes.json", "MONO-2-a2/task-changes.json"])
      assert.ok(touched?.includes(name), `${name} in ${touched}`);
    for (const file of ["review-retries.json", "task-changes.json"]) assert.equal(fs.existsSync(path.join(other, file)), false, `planted ${file} removed`);
    assert.equal(fs.existsSync(path.join(later, "task-changes.json")), false);
    // Edit: a real retry of MONO-2 edited during the run goes back, keeping a void its refused startup wrote meanwhile.
    const retry = recordReviewRetry(other);
    snapshot = evidenceSnapshot(evidence, pinsFile);
    fs.writeFileSync(path.join(other, "review-retries.json"), JSON.stringify([{ ...retry, recordedAt: "2026-11-25T11:00:00.000Z" }]));
    assert.equal(voidReviewRetry(other, retry, "startup refused: fixture"), false, "the edited entry is not found");
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /MONO-2-a1\/review-retries\.json/);
    assert.deepEqual(reviewRetries(other), [retry]);
    // Remove: put back.
    snapshot = evidenceSnapshot(evidence, pinsFile);
    fs.rmSync(path.join(other, "review-retries.json"));
    assert.match(evidenceTouched(snapshot, evidence, pinsFile), /MONO-2-a1\/review-retries\.json/);
    assert.equal(reviewRetries(other).length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-482 review round 1 (P2): a running host verification snapshots the control files under launch.lock, and a
// resume that would write one refuses while any host run of the root is running or unrecovered.
test("MONO-482 host runs in progress are found across the root's attempts, and the marker opens under launch.lock", async () => {
  const { hostRunsInProgress, openHostRun } = await import("./review-rounds.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-runs-"));
  try {
    const evidence = path.join(root, "evidence"), other = path.join(root, "evidence-b");
    for (const [key, ev] of [["MONO-1-a1", evidence], ["MONO-2-a1", other]]) {
      fs.mkdirSync(path.join(root, "dispatch", key), { recursive: true });
      fs.writeFileSync(path.join(root, "dispatch", key, "pins.json"), JSON.stringify({ evidenceRoot: ev }));
    }
    assert.deepEqual(hostRunsInProgress(root), []);
    const pinsFile = path.join(root, "dispatch", "MONO-2-a1", "pins.json"), collectionId = `preflight-collect:${"a".repeat(40)}:1`;
    fs.writeFileSync(path.join(root, "launch.lock"), JSON.stringify({ pid: process.pid, lockId: "held" }));
    assert.throws(() => openHostRun(other, collectionId, pinsFile, { tries: 2, delayMs: 10 }), error => error.code === "ELOCKED");
    assert.equal(fs.existsSync(hostRunMarker(other, collectionId)), false, "no marker without launch.lock");
    fs.rmSync(path.join(root, "launch.lock"));
    openHostRun(other, collectionId, pinsFile);
    assert.deepEqual(hostRunsInProgress(root), [hostRunMarker(other, collectionId)]);
    assert.ok(Array.isArray(JSON.parse(fs.readFileSync(hostRunMarker(other, collectionId), "utf8")).snapshot));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-482 review round 2 (P1): host runs of one root never overlap. Overlapping, run B could snapshot run A's plant and
// put it back after A's settlement quarantined it. Run B is refused before its snapshot while A's marker is open.
test("MONO-482 host runs are serialized per root: B neither snapshots nor runs while A is open, so A's plant never survives", async () => {
  const { openHostRun, reviewRetries } = { ...(await import("./review-rounds.mjs")), ...(await import("./orchestrator/command-state.mjs")) };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-serial-")), evidence = path.join(root, "evidence");
  try {
    const dirA = path.join(root, "dispatch", "MONO-1-a1"), dirB = path.join(root, "dispatch", "MONO-2-a1");
    const pinsA = path.join(dirA, "pins.json"), pinsB = path.join(dirB, "pins.json");
    for (const [dir, pins] of [[dirA, pinsA], [dirB, pinsB]]) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(pins, JSON.stringify({ evidenceRoot: evidence })); }
    fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({ "MONO-1": { issue: "MONO-1", attempt: 1 }, "MONO-2": { issue: "MONO-2", attempt: 1 } }));
    const idA = `preflight-collect:${"a".repeat(40)}:1`, idB = `preflight-collect:${"b".repeat(40)}:1`;
    const markerA = openHostRun(evidence, idA, pinsA);
    // A's run plants B's retry; B's run is refused before it snapshots anything.
    fs.writeFileSync(path.join(dirB, "review-retries.json"), JSON.stringify([{ number: 1, recordedAt: "2026-11-25T10:00:00.000Z" }]));
    assert.throws(() => openHostRun(evidence, idB, pinsB), error => error.code === "EHOSTRUN" && /host verification preflight-collect-a{40}-1 is running or unrecovered/.test(error.message));
    assert.equal(fs.existsSync(hostRunMarker(evidence, idB)), false, "run B opened no marker and took no snapshot");
    // A settles: the plant is removed. B, opened only now, snapshots a clean tree.
    assert.match(evidenceTouched(JSON.parse(fs.readFileSync(markerA, "utf8")).snapshot, evidence, pinsA), /MONO-2-a1\/review-retries\.json/);
    fs.rmSync(markerA);
    const markerB = openHostRun(evidence, idB, pinsB);
    assert.equal(evidenceTouched(JSON.parse(fs.readFileSync(markerB, "utf8")).snapshot, evidence, pinsB), null);
    assert.deepEqual(reviewRetries(dirB), [], "the forged retry did not survive");
    fs.rmSync(markerB);
    // A marker left by a retired attempt (its collector is gone) is settled by the next opening, never blocking forever.
    const stale = openHostRun(evidence, idA, pinsA);
    fs.writeFileSync(path.join(dirB, "task-changes.json"), "[]");
    fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({ "MONO-1": { issue: "MONO-1", attempt: 2 }, "MONO-2": { issue: "MONO-2", attempt: 1 } }));
    const reopened = openHostRun(evidence, idB, pinsB);
    assert.equal(fs.existsSync(stale), false, "the retired attempt's marker was recovered");
    assert.equal(fs.existsSync(path.join(dirB, "task-changes.json")), false, "its run's plant was put back");
    assert.ok(fs.existsSync(reopened));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-482 review round 3 (P2): a collector that wakes after stopping the group must not reapply a snapshot whose marker
// the retired-attempt settlement already settled (every settle takes launch.lock and re-checks the marker).
test("MONO-482 a marker settled meanwhile is never settled twice: recovery re-checks it under launch.lock", async () => {
  const { openHostRun, settleRetiredHostRunsSync } = await import("./review-rounds.mjs");
  const { recordReviewRetry, reviewRetries } = await import("./orchestrator/command-state.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-settle-")), evidence = path.join(root, "evidence");
  try {
    const dirA = path.join(root, "dispatch", "MONO-1-a1"), dirB = path.join(root, "dispatch", "MONO-2-a1"), pinsA = path.join(dirA, "pins.json");
    for (const dir of [dirA, dirB]) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "pins.json"), JSON.stringify({ evidenceRoot: evidence })); }
    fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({ "MONO-2": { issue: "MONO-2", attempt: 1 } }));
    const id = `preflight-collect:${"a".repeat(40)}:1`;
    openHostRun(evidence, id, pinsA);
    let grant = null;
    const result = await recoverHostRun(evidence, id, pinsA, { afterStop() {
      // Meanwhile: the retired attempt's marker is settled by the next opening, then B's resume records a real retry.
      settleRetiredHostRunsSync(root);
      grant = recordReviewRetry(dirB);
    } });
    assert.equal(result, null, "the marker was already settled");
    assert.deepEqual(reviewRetries(dirB), [grant], "the stale snapshot was not reapplied over the real retry");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-482 review round 3 (P2): a group id reused by another process (another start identity) does not keep a retired
// attempt's marker busy; the run's own live group does.
test("MONO-482 retired-attempt settlement compares the group's start identity", async () => {
  const { openHostRun } = await import("./review-rounds.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-host-reuse-")), evidence = path.join(root, "evidence");
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  try {
    await new Promise(resolve => child.once("spawn", resolve));
    const dirA = path.join(root, "dispatch", "MONO-1-a1"), dirB = path.join(root, "dispatch", "MONO-2-a1"), pinsA = path.join(dirA, "pins.json"), pinsB = path.join(dirB, "pins.json");
    for (const dir of [dirA, dirB]) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "pins.json"), JSON.stringify({ evidenceRoot: evidence })); }
    fs.writeFileSync(path.join(root, "workers.json"), JSON.stringify({ "MONO-2": { issue: "MONO-2", attempt: 1 } }));
    const idA = `preflight-collect:${"a".repeat(40)}:1`, idB = `preflight-collect:${"b".repeat(40)}:1`, marker = hostRunMarker(evidence, idA);
    openHostRun(evidence, idA, pinsA);
    let start = null; for (let n = 0; n < 50 && !start; n++) { start = processStart(child.pid); if (!start) await new Promise(resolve => setTimeout(resolve, 20)); }
    const mark = procStart => fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")), group: child.pid, procStart }));
    mark(start);
    assert.throws(() => openHostRun(evidence, idB, pinsB), error => error.code === "EHOSTRUN", "the run's own live group keeps it busy");
    mark("another process incarnation");
    const opened = openHostRun(evidence, idB, pinsB);
    assert.equal(fs.existsSync(marker), false, "a reused group id counts as ended");
    assert.ok(fs.existsSync(opened));
  } finally { try { process.kill(child.pid, "SIGKILL"); } catch {} fs.rmSync(root, { recursive: true, force: true }); }
});

// Codex review round 2 on MONO-481: a symlink anywhere in consumed/KEY-aN/screen-check/<head>.json is refused,
// for writing and for reading.
test("MONO-481 screen check result path: a symlink in the chain is refused", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-screen-symlink-")), elsewhere = path.join(root, "elsewhere");
  try {
    const dir = path.join(root, "dispatch/MONO-999-a1"), file = path.join(dir, "pins.json");
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(elsewhere); fs.writeFileSync(file, "{}");
    const pins = { file, digest: crypto.createHash("sha256").update("{}").digest("hex") };
    for (const link of ["consumed", "consumed/MONO-999-a1", "consumed/MONO-999-a1/screen-check"]) {
      fs.rmSync(path.join(root, "consumed"), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
      fs.symlinkSync(elsewhere, path.join(root, link));
      assert.throws(() => writeScreenCheck(head, "passed", "report", pins), /symlink or non-directory/, link);
      assert.equal(readScreenCheck(head, pins), null, link);
    }
    fs.rmSync(path.join(root, "consumed"), { recursive: true, force: true });
    writeScreenCheck(head, "passed", "report", pins);
    const target = path.join(root, "consumed/MONO-999-a1/screen-check", `${head}.json`), real = path.join(elsewhere, "result.json");
    fs.renameSync(target, real); fs.symlinkSync(real, target);
    assert.equal(readScreenCheck(head, pins), null, "a symlinked result file");
    assert.throws(() => writeScreenCheck(head, "passed", "report", pins), /symlink/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// MONO-521 (U5): the screen check by items. A fixture names the saved list and checks on heads "a", "b", ...;
// evidence names become files of a scratch folder.
function screenAttempt(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix)), dir = path.join(root, "dispatch", "MONO-999-a1"), file = path.join(dir, "pins.json");
  fs.mkdirSync(path.join(dir, "snapshot/design"), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ screenCheck: true }));
  fs.writeFileSync(path.join(dir, "snapshot/design.json"), JSON.stringify({ images: "v1" }));
  fs.writeFileSync(path.join(dir, "snapshot/design/01-screen.png"), "png v1");
  const shots = path.join(root, "shots"); fs.mkdirSync(shots);
  const evidence = name => { const shot = path.join(shots, name); if (!fs.existsSync(shot)) fs.writeFileSync(shot, `shot ${name}`); return shot; };
  const findings = list => list.map(entry => ({ ...entry, ...(entry.evidence ? { evidence: entry.evidence.map(evidence) } : {}) }));
  return { root, pins: { file, digest: crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") }, findings, evidence };
}
const sha = letter => letter.repeat(40);
const screenFixture = name => JSON.parse(fs.readFileSync(path.join(scripts, "fixtures/screen-items", `${name}.json`), "utf8"));
const holdOf = (f, letter) => screenCheckHold({ pins: { screenCheck: true }, binding: f.pins, spent: 0, head: sha(letter) });

for (const name of ["ae1", "ae2", "forms-881"]) test(`MONO-521 screen check by items: fixture ${name}`, () => {
  const fixture = screenFixture(name), f = screenAttempt(`mono-screen-${name}-`);
  try {
    for (const check of fixture.checks) {
      writeScreenItems(sha(check.head), fixture.items, f.pins);
      const result = writeScreenFindings(sha(check.head), f.findings(check.findings), `https://linear.app/x#comment-${check.head}`, f.pins);
      assert.deepEqual({ outcome: result.outcome, holding: result.holding, unfinished: result.unfinished, remarks: result.remarks }, check.expect, `${name} head ${check.head}`);
      const hold = holdOf(f, check.head);
      if (check.expect.outcome === "passed") assert.equal(hold, null, "a passed check releases the first round; remarks never hold");
      else assert.equal(hold.state, "mismatches");
    }
    const remarks = readRemarks(f.root, "MONO-999");
    assert.deepEqual(remarks.map(remark => remark.id).sort(), [...new Set(fixture.checks.flatMap(check => check.expect.remarks))].sort());
    for (const remark of remarks) {
      assert.equal(remark.outcome, "open");
      assert.ok(remark.item && remark.artboard && remark.mode && remark.expected && remark.actual && remark.head, "id, item, artboard, mode, expected, actual and build");
      assert.ok(remark.evidence.length > 0);
      for (const file of remark.evidence) assert.ok(file.startsWith(path.join(fs.realpathSync(f.root), "qa/MONO-999", remark.head) + path.sep), "evidence copied beside the build");
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("MONO-521 screen check by items: 881 shape: the next head must give the blocked forms an outcome", () => {
  const fixture = screenFixture("forms-881"), f = screenAttempt("mono-screen-carry-");
  try {
    writeScreenItems(sha("a"), fixture.items, f.pins);
    writeScreenFindings(sha("a"), f.findings(fixture.checks[0].findings), "r1", f.pins);
    writeScreenItems(sha("b"), fixture.items, f.pins);
    // Only the menu is checked on the fixed head: L-01 passed on head a and carries, the blocked forms stay unfinished.
    const partial = writeScreenFindings(sha("b"), f.findings(fixture.checks[1].findings.filter(entry => entry.id === "A-MENU")), "r2", f.pins);
    assert.equal(partial.outcome, "continue");
    assert.deepEqual(partial.unfinished, ["L-02", "L-03", "L-04", "L-05", "L-06", "L-07", "V-SUM", "S-KEYBOARD", "A-ADD"]);
    const result = JSON.parse(fs.readFileSync(partial.file, "utf8"));
    assert.equal(result.results.find(entry => entry.id === "L-01").carriedFrom, sha("a"), "a passed look not touched carries from its head");
    const hold = holdOf(f, "b");
    assert.deepEqual([hold.state, hold.continuation], ["waiting", true], "a continuation keeps the first round waiting, never released");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("MONO-521 screen check by items: transient and missing modes need a continuation; the same head checks only items without a result", () => {
  const f = screenAttempt("mono-screen-transient-");
  const items = [
    { id: "L-01-light", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Artboard 01 light." },
    { id: "L-01-dark", source: "design", kind: "look", artboard: "01", mode: "dark", expectation: "Artboard 01 dark." },
    { id: "A-01", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
    { id: "S-01", source: "design", kind: "state", artboard: "01", mode: "light", expectation: "The error state appears on a failed save." },
  ];
  try {
    assert.throws(() => writeScreenFindings(sha("a"), [], "r", f.pins), /no saved list of screen items/, "--findings needs the saved list");
    writeScreenItems(sha("a"), items, f.pins);
    assert.throws(() => writeScreenCheck(sha("a"), "passed", "r", f.pins), /saved list of screen items; record the check with --findings/, "--outcome cannot go around the items");
    // No dark mode at all and a transient stand failure: no holding items, still not passed.
    const first = writeScreenFindings(sha("a"), f.findings([
      { id: "L-01-light", outcome: "passed", evidence: ["light.png"] },
      { id: "A-01", outcome: "transient", reason: "The stand answered 500." },
      { id: "S-01", outcome: "passed", evidence: ["error.png"] },
    ]), "r1", f.pins);
    assert.deepEqual([first.outcome, first.unfinished, first.missingModes], ["continue", ["L-01-dark", "A-01"], ["01 dark"]]);
    assert.equal(holdOf(f, "a").state, "waiting");
    assert.throws(() => writeScreenFindings(sha("a"), f.findings([{ id: "L-01-light", outcome: "remark", actual: "x", evidence: ["light.png"] }]), "r2", f.pins),
      /already has a result on this head/, "the continuation covers only items without a result");
    assert.throws(() => writeScreenItems(sha("a"), items.slice(1), f.pins), /already has a result; its list is fixed/);
    const second = writeScreenFindings(sha("a"), f.findings([
      { id: "L-01-dark", outcome: "stand-gap", reason: "The recipe has no dark mode switch.", evidence: ["recipe.md"] },
      { id: "A-01", outcome: "passed", evidence: ["save.mp4"] },
    ]), "r2", f.pins);
    assert.deepEqual([second.outcome, second.unfinished, second.missingModes], ["passed", [], []]);
    assert.equal(JSON.parse(fs.readFileSync(second.file, "utf8")).checks.length, 2, "both checks of the head are kept");
    assert.equal(holdOf(f, "a"), null);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("MONO-521 screen check by items: the saved kind decides what may not hold; a forged result does not count", () => {
  const f = screenAttempt("mono-screen-kinds-");
  const items = [
    { id: "L", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Look." },
    { id: "V", source: "design", kind: "value", artboard: "01", mode: "light", expectation: "Value." },
    { id: "T", source: "task", artboard: "01", mode: "light", expectation: "Named fix." },
  ];
  try {
    assert.throws(() => writeScreenItems(sha("a"), [{ ...items[0], kind: undefined }], f.pins), /needs kind/);
    assert.throws(() => writeScreenItems(sha("a"), [{ ...items[2], kind: "look" }], f.pins), /task item without kind/);
    writeScreenItems(sha("a"), items, f.pins);
    assert.equal(readScreenItems(sha("a"), f.pins).items.length, 3);
    const one = (entry, pattern) => assert.throws(() => writeScreenFindings(sha("a"), f.findings([entry]), "r", f.pins), pattern);
    one({ id: "V", outcome: "remark", actual: "x", evidence: ["v.png"] }, /not a look item; a difference there holds/);
    one({ id: "T", outcome: "remark", actual: "x", evidence: ["t.png"] }, /not a look item/);
    one({ id: "L", outcome: "holds", actual: "x", evidence: ["l.png"] }, /never holds; it is a remark/);
    one({ id: "V", outcome: "stand-gap", reason: "x", evidence: ["v.png"] }, /stand-gap only on a look or state/);
    one({ id: "V", outcome: "passed" }, /passed V needs evidence/);
    one({ id: "X", outcome: "passed", evidence: ["x.png"] }, /not on the saved list/);
    // A result by outcome written beside a saved list (an old command or a hand edit) is no result.
    const file = path.join(fs.realpathSync(f.root), "consumed/MONO-999-a1/screen-check", `${sha("a")}.json`);
    fs.writeFileSync(file, JSON.stringify({ head: sha("a"), outcome: "passed", report: "r", pins: f.pins, attempt: 1,
      design: JSON.parse(fs.readFileSync(path.join(path.dirname(file), `${sha("a")}.items.json`), "utf8")).design }));
    assert.equal(readScreenCheck(sha("a"), f.pins), null);
    assert.equal(holdOf(f, "a").state, "waiting");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("MONO-521 screen check by items: the result keeps the request time and collection of the collector's note", () => {
  const f = screenAttempt("mono-screen-request-");
  try {
    const note = path.join(f.root, "consumed/MONO-999-a1/screen-check-request.json");
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, JSON.stringify({ issue: "MONO-999", attempt: 1, head: sha("a"), collectionId: `preflight-collect:${sha("a")}:1`, requestedAt: "2026-12-01T10:00:00.000Z" }));
    writeScreenItems(sha("a"), [{ id: "A", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Action." }], f.pins);
    const written = writeScreenFindings(sha("a"), f.findings([{ id: "A", outcome: "passed", evidence: ["a.png"] }]), "r", f.pins);
    assert.deepEqual(JSON.parse(fs.readFileSync(written.file, "utf8")).request, { collectionId: `preflight-collect:${sha("a")}:1`, requestedAt: "2026-12-01T10:00:00.000Z" });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// Review round 1 on MONO-521: once an attempt is checked by items no head goes around the list, a shorter list cannot
// drop what is still open, and the stored outcome must follow from the item results.
test("MONO-521 screen check by items: no way around the list on a later head, no dropped open items, no forged verdict", () => {
  const fixture = screenFixture("forms-881"), f = screenAttempt("mono-screen-guard-");
  try {
    writeScreenItems(sha("a"), fixture.items, f.pins);
    writeScreenFindings(sha("a"), f.findings(fixture.checks[0].findings), "r1", f.pins);
    assert.throws(() => writeScreenCheck(sha("b"), "passed", "r", f.pins), /this attempt has a saved list/, "a later head cannot use --outcome");
    const file = path.join(fs.realpathSync(f.root), "consumed/MONO-999-a1/screen-check", `${sha("b")}.json`);
    const design = JSON.parse(fs.readFileSync(path.join(path.dirname(file), `${sha("a")}.items.json`), "utf8")).design;
    fs.writeFileSync(file, JSON.stringify({ head: sha("b"), outcome: "passed", report: "r", pins: f.pins, attempt: 1, design }));
    assert.equal(readScreenCheck(sha("b"), f.pins), null, "an outcome-only result on a head without a list does not count");
    fs.rmSync(file);
    assert.throws(() => writeScreenItems(sha("b"), fixture.items.filter(item => item.id !== "V-SUM"), f.pins), /drops or rewrites items left open on head a{40}: V-SUM/);
    const modes = screenAttempt("mono-screen-modes-");
    try {
      const both = [{ id: "L-light", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Light." },
        { id: "L-dark", source: "design", kind: "look", artboard: "01", mode: "dark", expectation: "Dark." }];
      writeScreenItems(sha("a"), both, modes.pins);
      writeScreenFindings(sha("a"), modes.findings(both.map(item => ({ id: item.id, outcome: "passed", evidence: [`${item.id}.png`] }))), "r", modes.pins);
      assert.throws(() => writeScreenItems(sha("b"), both.slice(0, 1), modes.pins), /drops drawn modes of head a{40}: 01 dark/);
    } finally { fs.rmSync(modes.root, { recursive: true, force: true }); }
    writeScreenItems(sha("b"), fixture.items, f.pins);
    // A stored verdict that does not follow from the item results is no result.
    const forged = path.join(path.dirname(file), `${sha("a")}.json`), stored = JSON.parse(fs.readFileSync(forged, "utf8"));
    fs.writeFileSync(forged, JSON.stringify({ ...stored, outcome: "passed" }));
    assert.equal(readScreenCheck(sha("a"), f.pins), null);
    fs.writeFileSync(forged, JSON.stringify({ ...stored, outcome: "passed", results: [] }));
    assert.equal(readScreenCheck(sha("a"), f.pins), null);
    assert.equal(holdOf(f, "a").state, "waiting");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// Review round 2 on MONO-521: an open item keeps its identity; an unchecked head passes all its items on; items the fix
// touched never carry.
test("MONO-521 screen check by items: open items keep their identity, an unchecked list stays open, touched items are checked again", () => {
  const fixture = screenFixture("forms-881"), f = screenAttempt("mono-screen-identity-");
  try {
    writeScreenItems(sha("a"), fixture.items, f.pins);
    writeScreenFindings(sha("a"), f.findings(fixture.checks[0].findings), "r1", f.pins);
    // The held action cannot come back as a look that a remark would pass.
    assert.throws(() => writeScreenItems(sha("b"), fixture.items.map(item => item.id === "A-MENU" ? { ...item, kind: "look" } : item), f.pins),
      /drops or rewrites items left open on head a{40}: A-MENU/);
    // Head b gets a list but the host stops before checking it; head c must still keep every item of b.
    writeScreenItems(sha("b"), fixture.items, f.pins);
    assert.throws(() => writeScreenItems(sha("c"), fixture.items.filter(item => item.id !== "L-01"), f.pins), /left open on head b{40}: L-01/);
    writeScreenItems(sha("c"), fixture.items, f.pins, { recheck: ["L-01"] });
    // Head b was never checked: nothing carries to c, L-01 included.
    const partial = writeScreenFindings(sha("c"), f.findings([{ id: "A-MENU", outcome: "passed", evidence: ["menu.mp4"] }]), "r3", f.pins);
    assert.ok(partial.unfinished.includes("L-01"));
    assert.throws(() => writeScreenItems(sha("d"), fixture.items, f.pins, { recheck: ["NOPE"] }), /recheck must name items of the list/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test("MONO-521 screen check by items: an item the fix touched does not carry its old pass", () => {
  const f = screenAttempt("mono-screen-recheck-");
  const items = [{ id: "A", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Action." },
    { id: "V", source: "design", kind: "value", artboard: "01", mode: "light", expectation: "Value." }];
  try {
    writeScreenItems(sha("a"), items, f.pins);
    writeScreenFindings(sha("a"), f.findings([{ id: "A", outcome: "passed", evidence: ["a.png"] }, { id: "V", outcome: "holds", actual: "x", evidence: ["v.png"] }]), "r1", f.pins);
    writeScreenItems(sha("b"), items, f.pins, { recheck: ["A"] });
    const fixed = writeScreenFindings(sha("b"), f.findings([{ id: "V", outcome: "passed", evidence: ["v2.png"] }]), "r2", f.pins);
    assert.deepEqual([fixed.outcome, fixed.unfinished], ["continue", ["A"]], "the touched action needs its outcome on the fix head");
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// MONO-529 finding 9: a partial result, then the approved snapshot is refreshed on the same head and attempt. The old
// list and result no longer count; the list is saved anew (the stale pair set aside) and the head is checked again.
test("MONO-529 finding 9: a refreshed mockup on the same head lets the list be saved anew; a result that still counts stays fixed", () => {
  const f = screenAttempt("mono-screen-refresh-");
  const items = [
    { id: "L-01", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Artboard 01." },
    { id: "A-01", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
  ];
  try {
    writeScreenItems(sha("a"), items, f.pins);
    writeScreenFindings(sha("a"), f.findings([{ id: "L-01", outcome: "passed", evidence: ["l.png"] }]), "r1", f.pins);
    assert.throws(() => writeScreenItems(sha("a"), items, f.pins), /already has a result; its list is fixed/);
    fs.writeFileSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"), "png v2");
    // The three refusals the review saw: --findings on the stale list and --outcome on the itemized attempt.
    assert.throws(() => writeScreenFindings(sha("a"), f.findings([{ id: "A-01", outcome: "passed", evidence: ["a.png"] }]), "r2", f.pins), /no saved list/);
    assert.throws(() => writeScreenCheck(sha("a"), "passed", "r2", f.pins), /record the check with --findings/);
    assert.equal(holdOf(f, "a").state, "waiting");
    // Recovery: the list is saved again for the new mockup; every item is checked on it.
    writeScreenItems(sha("a"), items, f.pins);
    const dir = path.join(f.root, "consumed", "MONO-999-a1", "screen-check");
    assert.equal(fs.readdirSync(dir).filter(name => name.startsWith("stale-")).length, 2, "the stale result and list are kept aside");
    const partial = writeScreenFindings(sha("a"), f.findings([{ id: "A-01", outcome: "passed", evidence: ["a.png"] }]), "r2", f.pins);
    assert.deepEqual([partial.outcome, partial.unfinished], ["continue", ["L-01"]], "the old pass of L-01 does not carry to the new mockup");
    const done = writeScreenFindings(sha("a"), f.findings([{ id: "L-01", outcome: "passed", evidence: ["l2.png"] }]), "r3", f.pins);
    assert.equal(done.outcome, "passed"); assert.equal(holdOf(f, "a"), null);
    // A result that counts for this mockup keeps its list fixed, held items included.
    assert.throws(() => writeScreenItems(sha("a"), items, f.pins), /already has a result; its list is fixed/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// MONO-529 review round 1 (Codex): the list saved after a mockup refresh keeps every item the stale result left
// open; a refused list sets nothing aside; once itemized, an attempt never falls back to --outcome.
test("MONO-529 review: a refreshed list cannot drop a held item; a refusal keeps the stale pair; no --outcome after it", () => {
  const f = screenAttempt("mono-screen-refresh2-");
  const items = [
    { id: "T-01", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Title." },
    { id: "S-01", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
  ];
  try {
    writeScreenItems(sha("a"), items, f.pins);
    writeScreenFindings(sha("a"), f.findings([{ id: "S-01", outcome: "holds", actual: "nothing saved", evidence: ["s.png"] }]), "r1", f.pins);
    fs.writeFileSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"), "png v2");
    const dir = path.join(f.root, "consumed", "MONO-999-a1", "screen-check");
    assert.throws(() => writeScreenItems(sha("a"), [items[0]], f.pins), /drops items left open on head a{40} \(checked before\): S-01/);
    assert.throws(() => writeScreenItems(sha("a"), items, f.pins, { recheck: ["X"] }), /recheck must name items/);
    assert.equal(fs.readdirSync(dir).filter(name => name.startsWith("stale-")).length, 0, "a refused list sets nothing aside");
    writeScreenItems(sha("a"), [{ ...items[0], expectation: "Title, new mockup." }, items[1]], f.pins);
    assert.throws(() => writeScreenCheck(sha("a"), "passed", "r2", f.pins), /record the check with --findings/);
    const result = writeScreenFindings(sha("a"), f.findings([{ id: "T-01", outcome: "passed", evidence: ["t.png"] }]), "r2", f.pins);
    assert.deepEqual([result.outcome, result.unfinished], ["continue", ["S-01"]]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// MONO-529 review round 2 (Codex): the held item stays required after the stale result is set aside: on a second save
// of the same head before any finding, and on the next head.
test("MONO-529 review 2: a held item stays in the list after the refresh, on a second save and on the next head", () => {
  const f = screenAttempt("mono-screen-refresh3-");
  const items = [
    { id: "T-01", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Title." },
    { id: "S-01", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
  ];
  try {
    writeScreenItems(sha("a"), items, f.pins);
    writeScreenFindings(sha("a"), f.findings([{ id: "S-01", outcome: "holds", actual: "nothing saved", evidence: ["s.png"] }]), "r1", f.pins);
    fs.writeFileSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"), "png v2");
    writeScreenItems(sha("a"), items, f.pins);
    assert.throws(() => writeScreenItems(sha("a"), [items[0]], f.pins), /drops items left open on head a{40} \(checked before\): S-01/);
    assert.throws(() => writeScreenItems(sha("b"), [items[0]], f.pins), /S-01/);
    writeScreenItems(sha("b"), items, f.pins);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// MONO-529 Greptile: after a mockup refresh an open item may change its wording, never its source, kind, artboard or
// mode: a held action cannot come back as a look that only gives a remark.
test("MONO-529 Greptile: a held item keeps its kind and place in a refreshed list", () => {
  const f = screenAttempt("mono-screen-refresh4-");
  const items = [
    { id: "T-01", source: "design", kind: "look", artboard: "01", mode: "light", expectation: "Title." },
    { id: "S-01", source: "design", kind: "action", artboard: "01", mode: "light", expectation: "Save stores the entry." },
  ];
  try {
    writeScreenItems(sha("a"), items, f.pins);
    writeScreenFindings(sha("a"), f.findings([{ id: "S-01", outcome: "holds", actual: "nothing saved", evidence: ["s.png"] }]), "r1", f.pins);
    fs.writeFileSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"), "png v2");
    for (const change of [{ kind: "look" }, { mode: "dark" }, { artboard: "02" }])
      assert.throws(() => writeScreenItems(sha("a"), [items[0], { ...items[1], ...change }], f.pins), /changes the source, kind, artboard or mode of items left open on head a{40}: S-01/);
    writeScreenItems(sha("a"), [items[0], { ...items[1], expectation: "Save stores the entry, new mockup." }], f.pins);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('host verification restores, quarantines and refuses changes to Greptile decisions by reserved filename', t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-host-greptile-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const evidence = path.join(scratch, 'evidence');
  const pins = path.join(scratch, 'root/dispatch/MONO-1-a1/pins.json');
  const name = (sha, scope) => `${sha.repeat(40)}.greptile-${scope.repeat(64)}.json`;
  const existing = path.join(evidence, name('a', 'd'));
  const removed = path.join(evidence, name('b', 'e'));
  const planted = path.join(evidence, name('c', 'f'));
  const irregular = path.join(evidence, name('d', 'a'));
  fs.mkdirSync(evidence);
  fs.writeFileSync(existing, '{"action":"call","commentId":1}\n');
  fs.writeFileSync(removed, '{"action":"skip","commentId":2}\n');
  const snapshot = evidenceSnapshot(evidence, pins);
  fs.writeFileSync(existing, '{"action":"skip","commentId":3}\n');
  fs.unlinkSync(removed);
  fs.writeFileSync(planted, 'invalid JSON');
  fs.symlinkSync(existing, irregular);
  const report = evidenceTouched(snapshot, evidence, pins);
  for (const file of [existing, removed, planted, irregular]) assert.ok(report.includes(path.basename(file)));
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"action":"call","commentId":1}\n');
  assert.equal(fs.readFileSync(removed, 'utf8'), '{"action":"skip","commentId":2}\n');
  assert.equal(fs.lstatSync(planted, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.lstatSync(irregular, { throwIfNoEntry: false }), undefined);
});

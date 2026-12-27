import { fixturePack, registerFixtureCatalog } from "./test-fixtures/decision-home.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import { ownerWatchdog } from "./test-fixtures/fixture-processes.mjs";
import { beginCollection, admitRound, recordResult, readLedger, inFlight, waitForRound, requestDigest, roundRequestName, collectorLock, hostRunMarker, hostRunCheckout, openHostRun, settleHostRun, evidenceSnapshot, evidenceTouched, recoverHostRun, writeScreenCheck, readScreenCheck, writeScreenItems, writeScreenFindings, readScreenItems, screenCheckHold, hostVerificationInRoot, dispatchEvidenceRoots, spentRounds, writeCollectorHeartbeat } from "./review-rounds.mjs";
import { acceptScreenRemark, readRemarks } from "./qa-remarks.mjs";
import { screenDesignFixture } from "./test-fixtures/qa-screen.mjs";
import { designArtifactFingerprint } from "./design-artifacts.mjs";
import { atomicJson, currentBootUuid, processStart, processStartEpoch, REVIEW_PRODUCER, SURFACE_REVISION } from "./runtime.mjs";
import { ideaAttemptFixture } from "./fixtures/idea-dispatch.mjs";
import { dispatchIdea, ideaBinding } from "./orchestrator/command-state.mjs";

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
    const holderExited = once(holder, "exit");
    process.kill(-holder.pid, "SIGKILL");
    await holderExited;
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
// back, planted ones quarantined. MONO-668 applies the same rule to all receipts in covered history.
test("MONO-502 host run: a planted or edited history receipt of an earlier attempt of the issue is touched evidence", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-source-receipts-")), evidence = path.join(root, "evidence"), history = path.join(evidence, "history");
  try {
    const pinsOf = name => path.join(root, "dispatch", name, "pins.json"), pinsFile = pinsOf("MONO-999-a2");
    fs.mkdirSync(path.dirname(pinsFile), { recursive: true }); fs.mkdirSync(history, { recursive: true }); fs.writeFileSync(pinsFile, "{}");
    const seal = (name, attempt, outcome) => fs.writeFileSync(path.join(history, `${name}.json`), JSON.stringify({ receipt: { pins: { file: pinsOf(attempt) }, head, review: { spent: true, outcome } } }));
    seal("source", "MONO-999-a1", "not-converged"); seal("other-issue", "MONO-998-a1", "not-converged");
    const original = fs.readFileSync(path.join(history, "source.json"), "utf8");
    const first = `preflight-collect:${head}:1`;
    openHostRun(evidence, first, pinsFile);
    seal("source", "MONO-999-a1", "clean");
    assert.match(settleHostRun(evidence, first, pinsFile).touched, /evidence changed during host verification: history\/source\.json/);
    assert.equal(fs.readFileSync(path.join(history, "source.json"), "utf8"), original, "an edited source receipt is put back");
    const second = `preflight-collect:${head}:2`;
    openHostRun(evidence, second, pinsFile);
    seal("planted", "MONO-999-a1", "clean");
    assert.match(settleHostRun(evidence, second, pinsFile).touched, /history\/planted\.json/);
    assert.equal(fs.existsSync(path.join(history, "planted.json")), false, "a planted source receipt is quarantined");
    const third = `preflight-collect:${head}:3`;
    openHostRun(evidence, third, pinsFile);
    seal("foreign", "MONO-998-a1", "clean");
    assert.match(settleHostRun(evidence, third, pinsFile).touched, /history\/foreign\.json/);
    assert.equal(fs.existsSync(path.join(history, "foreign.json")), false, "a new receipt in covered history is quarantined");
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
    let start = null; for (let n = 0; n < 500 && !start; n++) { start = processStart(child.pid); if (!start) await new Promise(resolve => setTimeout(resolve, 20)); }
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

test("MONO-612 approved screens require a comparison; accepted findings and noise release the early gate", t => {
  const f = screenAttempt("mono-screen-compare-"), issue = "MONO-999";
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.unlinkSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"));
  const design = screenDesignFixture(path.join(path.dirname(f.pins.file), "snapshot"), issue);
  const item = { id: "L", source: "design", kind: "look", artboard: "settings", mode: "default", expectation: "Settings matches the working file." };
  const itemResult = f.findings([{ id: "L", outcome: "passed", evidence: ["settings.png"] }]);
  const capture = (letter, findings) => design.capture(f.root, sha(letter), undefined, findings);
  const padding = { point: "card/padding", description: "Card padding is 24px instead of 16px.", kind: "visible" };
  const noise = { point: "font/baseline", description: "Font baseline shifts one pixel.", kind: "font-1px" };
  const itemHold = actual => f.findings([{ id: "L", outcome: "holds", actual, evidence: ["settings.png"] }]);
  function check(letter, findings, items = itemResult) {
    writeScreenItems(sha(letter), [item], f.pins, { recheck: ["L"] });
    return writeScreenFindings(sha(letter), { items, comparison: capture(letter, findings) }, "host report", f.pins);
  }
  assert.throws(() => writeScreenCheck(sha("a"), "passed", "claimed pass", f.pins), /approved design requires/);
  writeScreenItems(sha("a"), [item], f.pins);
  assert.equal(writeScreenFindings(sha("a"), [], "no comparison", f.pins).outcome, "continue");
  const held = writeScreenFindings(sha("a"), { items: itemHold(padding.description), comparison: capture("a", [padding, noise]) }, "host report", f.pins);
  assert.deepEqual(held.holding, ["L"]);
  assert.equal(holdOf(f, "a").state, "mismatches");
  for (const png of held.screenComparison.holding[0].evidence.slice(0, 2)) assert.ok(holdOf(f, "a").reason.includes(png));
  assert.equal(held.screenComparison.noise[0].description, noise.description);

  const row = held.screenComparison.holding[0];
  acceptScreenRemark(f.root, issue, { ...row, decision: "accept", reason: "Accepted by the orchestrator." });
  assert.equal(holdOf(f, "a"), null, "acceptance can release the held result without spending another revision");
  const same = check("b", [padding, noise]);
  assert.equal(same.outcome, "passed");
  assert.equal(same.screenComparison.accepted.length, 1);
  assert.equal(readRemarks(f.root, issue)[0].status, "принято");
  assert.equal(readRemarks(f.root, issue)[0].head, undefined);
  const changed = { ...padding, description: "Card padding is 32px instead of 16px." };
  const other = check("c", [changed], itemHold(changed.description));
  assert.equal(other.outcome, "mismatches");
  assert.equal(other.screenComparison.accepted.length, 0);
  const built = path.join(f.root, "qa", issue, sha("c"), "build.json");
  fs.writeFileSync(built, JSON.stringify({ ...JSON.parse(fs.readFileSync(built, "utf8")), state: "loading" }));
  assert.equal(holdOf(f, "c").state, "waiting", "the gate refuses a changed build artifact");
});

test("MONO-1309: acceptScreenRemark warns on unknown points without blocking, stays silent on accepted repeats, and screen-check filters unmatchedAccepted", t => {
  const f = screenAttempt("mono-1309-screen-point-"), issue = "MONO-999";
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.unlinkSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"));
  const design = screenDesignFixture(path.join(path.dirname(f.pins.file), "snapshot"), issue);
  const item = { id: "L", source: "design", kind: "look", artboard: "settings", mode: "default", expectation: "Settings matches." };
  const padding = { point: "card/padding", description: "Card padding is 24px instead of 16px.", kind: "visible" };
  const labelDesc = 'Ожидалось "Save changes". Получено "Save".';

  // 1. Original bug without <state>/: saves the record and warns with <state>/<point> and the matching point.
  const withoutState = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "children/2/props/label",
    description: labelDesc,
    decision: "accept",
    reason: "Forgot state prefix.",
  });
  assert.equal(withoutState.status, "принято");
  assert.match(withoutState.warning ?? "", /<state>\/<point>.*default\/children\/2\/props\/label/u);
  assert.equal(readRemarks(f.root, issue).length, 1);
  assert.equal(readRemarks(f.root, issue)[0].warning, undefined, "warning is not persisted to remarks.json");

  // 2. A point that exists only in the build (not in the approved snapshot) is still saved with a warning.
  const buildOnly = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "default/children/2/props/extraBuildProp",
    description: "Extra prop in build.",
    decision: "accept",
    reason: "Build-only field.",
  });
  assert.equal(buildOnly.status, "принято");
  assert.match(buildOnly.warning ?? "", /<state>\/<point>/u);

  // 3. update-design and another-screen remarks must not produce noise in screen-check.
  acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "default/screen/layout/padding",
    description: "Updated mockup padding.",
    decision: "update-design",
    reason: "Mockup updated.",
    link: "https://example.test/design/settings",
  });
  acceptScreenRemark(f.root, issue, {
    screen: "OtherScreen",
    point: "default/title",
    description: "Other screen.",
    decision: "accept",
    reason: "Another screen.",
  });

  // 4. Holding screen-check reports only THIS task's unmatched decision:"accept" remarks on checked screens.
  writeScreenItems(sha("a"), [item], f.pins);
  const held = writeScreenFindings(sha("a"), {
    items: f.findings([{ id: "L", outcome: "holds", actual: padding.description, evidence: ["settings.png"] }]),
    comparison: design.capture(f.root, sha("a"), actual => { actual.children[1].props.label = "Save"; }, [padding]),
  }, "host report", f.pins);
  assert.equal(held.outcome, "mismatches");
  assert.deepEqual(
    held.unmatchedAccepted.map(({ screen, point }) => `${screen}/${point}`),
    ["Settings/children/2/props/label", "Settings/default/children/2/props/extraBuildProp"],
  );
  assert.match(holdOf(f, "a").reason, /unmatched accepted: Settings\/children\/2\/props\/label/);
  assert.doesNotMatch(holdOf(f, "a").reason, /screen\/layout\/padding|OtherScreen/);

  // Missing state prefix against holding visual finding also saves and warns with default/card/padding.
  const visualWithoutState = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "card/padding",
    description: padding.description,
    decision: "accept",
    reason: "Visual finding without state.",
  });
  assert.equal(visualWithoutState.status, "принято");
  assert.match(visualWithoutState.warning ?? "", /<state>\/<point>.*default\/card\/padding/u);

  // 5. Accept the real holding points -> next screen-check passes with NO holding mismatches and NO unmatchedAccepted noise.
  const realVisual = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "default/card/padding",
    description: padding.description,
    decision: "accept",
    reason: "Accepted visual difference.",
  });
  assert.equal(realVisual.warning, undefined);
  const realLabel = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "default/children/2/props/label",
    description: labelDesc,
    decision: "accept",
    reason: "Accepted wording.",
  });
  assert.equal(realLabel.warning, undefined);

  writeScreenItems(sha("b"), [item], f.pins, { recheck: ["L"] });
  const passed = writeScreenFindings(sha("b"), {
    items: f.findings([{ id: "L", outcome: "passed", evidence: ["settings.png"] }]),
    comparison: design.capture(f.root, sha("b"), actual => { actual.children[1].props.label = "Save"; }, [padding]),
  }, "host report b", f.pins);
  assert.equal(passed.outcome, "passed");
  assert.equal(passed.unmatchedAccepted, undefined, "no unmatchedAccepted noise when nothing is holding");
  assert.deepEqual(passed.screenComparison.unmatchedAccepted, []);

  // 6. Repeating an already-accepted point (even after it left screenRounds.holding) emits no warning.
  const repeat = acceptScreenRemark(f.root, issue, {
    screen: "Settings",
    point: "default/card/padding",
    description: padding.description,
    decision: "accept",
    reason: "Repeated acceptance.",
  });
  assert.equal(repeat.status, "принято");
  assert.equal(repeat.warning, undefined);

  // 7. Without any snapshot yet, acceptScreenRemark saves with a warning and keeps remarks.json clean.
  const noSnapshotRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mono-1309-no-snap-"));
  t.after(() => fs.rmSync(noSnapshotRoot, { recursive: true, force: true }));
  const warned = acceptScreenRemark(noSnapshotRoot, "MONO-998", {
    screen: "Settings",
    point: "card/padding",
    description: padding.description,
    decision: "accept",
    reason: "Recorded before snapshot exists.",
  });
  assert.equal(warned.status, "принято");
  assert.match(warned.warning ?? "", /нет.*снимк.*<state>\/<point>/iu);
  assert.equal(readRemarks(noSnapshotRoot, "MONO-998")[0].warning, undefined);
});

test("MONO-612 early polish reads the source task acceptance from its bound design", t => {
  const f = screenAttempt("mono-screen-polish-"), issue = "MONO-999", original = "MONO-998";
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const snapshot = path.join(path.dirname(f.pins.file), "snapshot");
  fs.unlinkSync(path.join(snapshot, "design/01-screen.png"));
  const design = screenDesignFixture(snapshot, issue);
  fs.writeFileSync(design.manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(design.manifest, "utf8")), polishOf: original }));
  const padding = { point: "card/padding", kind: "visible", description: "Card padding is 24px instead of 16px." };
  acceptScreenRemark(f.root, original, { screen: "Settings", point: "default/card/padding", description: padding.description,
    decision: "accept", reason: "Approved on the original task." });
  writeScreenItems(sha("a"), [{ id: "L", source: "design", kind: "look", artboard: "settings", mode: "default",
    expectation: "Settings matches the working file." }], f.pins);
  const items = f.findings([{ id: "L", outcome: "passed", evidence: ["settings.png"] }]);
  const comparison = design.capture(f.root, sha("a"), undefined, [padding]);
  const result = writeScreenFindings(sha("a"), { items, comparison }, "host report", f.pins);
  assert.equal(result.outcome, "passed");
  assert.equal(result.screenComparison.accepted[0].description, padding.description);
  assert.equal(holdOf(f, "a"), null);
  assert.deepEqual(readRemarks(f.root, issue), []);
});

test("MONO-612 an early task selects its PNGs from a project snapshot and keeps unreachable evidence tied to the selected image", t => {
  const f = screenAttempt("mono-screen-task-scope-"), issue = "MONO-999";
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const snapshot = path.join(path.dirname(f.pins.file), "snapshot");
  const directory = path.join(snapshot, "design");
  fs.unlinkSync(path.join(directory, "01-screen.png"));
  const design = screenDesignFixture(snapshot, issue);
  const image = "01-settings-default.png", account = "02-account-default.png";
  fs.writeFileSync(path.join(directory, account), "another approved screenshot");
  fs.writeFileSync(path.join(directory, "02-account-default.json"), JSON.stringify({ ...design.approved, screen: "Account", snapshot_png: account }));
  const manifest = JSON.parse(fs.readFileSync(design.manifest, "utf8"));
  manifest.files = fs.readdirSync(directory).sort();
  manifest.images = designArtifactFingerprint(directory, manifest.files);
  fs.writeFileSync(design.manifest, JSON.stringify(manifest));
  const item = { id: "L", source: "design", kind: "look", artboard: "settings", mode: "default", expectation: "Settings matches.", image };
  assert.throws(() => writeScreenItems(sha("a"), [item], f.pins), /select the approved PNGs/);
  writeScreenItems(sha("a"), [item], f.pins, { files: [image] });
  const comparison = { head: sha("a"), images: manifest.images, screens: [{ image, screen: "Settings", state: "default", standGap: "L" }] };
  assert.throws(() => writeScreenFindings(sha("a"), { items: [], comparison }, "report", f.pins), /needs a matching current result/);
  const items = f.findings([{ id: "L", outcome: "stand-gap", reason: "This recipe cannot open the state.", evidence: ["recipe.txt"] }]);
  assert.equal(writeScreenFindings(sha("a"), { items, comparison }, "report", f.pins).outcome, "passed");
  assert.equal(holdOf(f, "a"), null, "the other approved screen is out of task scope");
  assert.throws(() => writeScreenItems(sha("b"), [{ ...item, image: account }], f.pins, { files: [account] }), /drops selected PNGs/);
});

test("MONO-612 the third holding screen comparison asks for an outcome without spending a review round", t => {
  const f = screenAttempt("mono-screen-refinements-"), issue = "MONO-999";
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.unlinkSync(path.join(path.dirname(f.pins.file), "snapshot/design/01-screen.png"));
  const design = screenDesignFixture(path.join(path.dirname(f.pins.file), "snapshot"), issue);
  const item = { id: "L", source: "design", kind: "look", artboard: "settings", mode: "default", expectation: "Settings matches." };
  for (const [index, letter] of ["a", "b", "c"].entries()) {
    writeScreenItems(sha(letter), [item], f.pins, { recheck: ["L"] });
    const comparison = design.capture(f.root, sha(letter), actual => { actual.layout.padding = '24px'; });
    const result = writeScreenFindings(sha(letter), { items: f.findings([{ id: "L", outcome: "holds", actual: "Card padding changed.", evidence: ["screen.png"] }]), comparison },
      "host report", f.pins);
    assert.equal(result.outcome, "mismatches");
    assert.equal(result.screenComparison.holding[0].origin, "composition");
    assert.equal(result.screenDecisions.length, index === 2 ? 1 : 0);
    assert.deepEqual(writeScreenFindings(sha(letter), { items: [], comparison }, "retry", f.pins).screenDecisions, result.screenDecisions);
  }
  assert.match(holdOf(f, "c").reason, /^needs-decision: .*two screen refinement rounds spent for Settings.*await the orchestrator.*no review round spent/);
});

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
  const calls = path.join(evidence, `greptile-calls-${'a'.repeat(64)}.json`);
  fs.mkdirSync(evidence);
  fs.writeFileSync(existing, '{"action":"call","commentId":1}\n');
  fs.writeFileSync(removed, '{"action":"skip","commentId":2}\n');
  const snapshot = evidenceSnapshot(evidence, pins);
  fs.writeFileSync(existing, '{"action":"skip","commentId":3}\n');
  fs.unlinkSync(removed);
  fs.writeFileSync(planted, 'invalid JSON');
  fs.symlinkSync(existing, irregular);
  fs.writeFileSync(calls, "{}");
  const report = evidenceTouched(snapshot, evidence, pins);
  for (const file of [existing, removed, planted, irregular, calls]) assert.ok(report.includes(path.basename(file)));
  assert.equal(fs.readFileSync(existing, 'utf8'), '{"action":"call","commentId":1}\n');
  assert.equal(fs.readFileSync(removed, 'utf8'), '{"action":"skip","commentId":2}\n');
  assert.equal(fs.lstatSync(planted, { throwIfNoEntry: false }), undefined);
  assert.equal(fs.existsSync(calls), false);
  assert.equal(fs.lstatSync(irregular, { throwIfNoEntry: false }), undefined);
});

// MONO-629: the 0.63.0 contract is SHA-256 of the JSON string, with these exact
// separators. Keep the expected digest independent of mark and the gate.
const legacyContract = (issueText, changes) => crypto.createHash("sha256").update(JSON.stringify(
  issueText + changes.map(change => `\n\n## Изменение задачи ${change.number} (${change.url})\n${change.text}`).join("")
)).digest("hex");

function editorialIssueOnly(snapshot, issue, issueText, put) {
  const config = {};
  const lane = { marker: "fixture", label: "issue-only", config: "fixture enabled",
    fingerprint: crypto.createHash("sha256").update(issueText).digest("hex"), ownerApproval: { id: "issue-only-approval" },
    seam: { package_kind: "issue-only", lifecycle_state_entity: "issue", approval_status: "approved-fresh" } };
  put(path.join(snapshot, "issue-only.json"), lane);
  put(path.join(snapshot, "idea/gate-config.json"), config);
  put(path.join(snapshot, "idea/selected-record.json"), null);
  fs.writeFileSync(path.join(snapshot, "approval.md"), "Approved fixture fingerprint.");
  return ideaBinding(snapshot, dispatchIdea(snapshot, config, issue, lane));
}

function editorialAttempt(t, { withEarlier = true, issueOnly = false } = {}) {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-editorial-")));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  registerFixtureCatalog(scratch, { t });
  const root = path.join(scratch, "orchestrator"), worktree = path.join(scratch, "repo");
  const evidenceRoot = path.join(scratch, "evidence"), history = path.join(evidenceRoot, "history");
  const issue = "MONO-615", attempt = 3, branch = "mono/mono-615", baseRef = "refs/heads/main";
  const packRoot = fixturePack(), attemptDir = path.join(root, "dispatch", `${issue}-a${attempt}`);
  const pinsFile = path.join(attemptDir, "pins.json"), activeFile = path.join(attemptDir, "task-changes.json");
  const editorialFile = path.join(attemptDir, "task-changes-editorial.json");
  const commentsFile = path.join(scratch, "comments.json");
  const put = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
  };
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const git = (...args) => {
    const run = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "core.hooksPath=/dev/null", ...args], { cwd: worktree, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  fs.mkdirSync(worktree);
  git("init", "-q", "-b", "main");
  put(path.join(worktree, ".agents/mono-workflow.config.json"), { orchestration: { delivery: { quietSec: 0.001, pollSec: 0.005 } } });
  git("add", ".agents/mono-workflow.config.json");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", branch);
  fs.writeFileSync(path.join(worktree, "input"), "reviewed change\n");
  git("add", "input");
  git("commit", "-qm", "reviewed work");
  const head = git("rev-parse", "HEAD");
  const issueText = "# Обязательство\nПроверить основной путь.\n";
  const snapshot = path.join(attemptDir, "snapshot");
  const idea = issueOnly ? editorialIssueOnly(snapshot, issue, issueText, put) : ideaAttemptFixture(snapshot, issue);
  const packVersion = fs.readFileSync(path.join(packRoot, "VERSION"), "utf8").trim();
  const pins = { root, worktree, branch, baseRef, packRoot, packVersion, surfaceRevision: SURFACE_REVISION, product: "editorial-fixture", idea,
    skillsRoot: path.join(scratch, "skills"), evidenceRoot, workerWritableRoots: [worktree, path.join(root, "reports")],
    risk: "risky", critical: null, hostVerification: true, verification: { command: "node", args: ["scripts/verify.mjs"] } };
  put(pinsFile, pins);
  const binding = { file: pinsFile, digest: crypto.createHash("sha256").update(fs.readFileSync(pinsFile)).digest("hex") };
  put(path.join(root, "workers.json"), { [issue]: { ...pins, issue, attempt, stage: "mono-deliver", pins: binding } });
  fs.writeFileSync(path.join(snapshot, `issue-${issue}.md`), issueText);
  const link = id => `https://linear.app/fixture/issue/${issue}/probe#comment-${id}`;
  const changeUrl = link("a5400eea-0000-4000-8000-000000000001");
  const earlierUrl = link("a5400eea-0000-4000-8000-000000000002");
  const decisionId = "dec15100-0000-4000-8000-000000000001", decisionUrl = link(decisionId);
  const recordedAt = "2026-12-05T02:45:00.000Z";
  const earlier = { number: 1, url: earlierUrl, text: `${earlierUrl}\nСохранить отчёт.`, recordedAt };
  const previous = withEarlier ? [earlier] : [];
  const change = { number: previous.length + 1, url: changeUrl, text: `${changeUrl}\nУточнить формулировку отчёта.`, recordedAt };
  const active = [...previous, change];
  put(activeFile, active);
  const entrySha256 = crypto.createHash("sha256").update(change.text).digest("hex");
  const machine = `mono-task-change: editorial issue=${issue} attempt=${attempt} entry=${change.number} url=${change.url} sha256=${entrySha256}`;
  const body = `Без нового обязательства: уточнена формулировка.\nОбязательства: до и после одинаковы\n- Проверить основной путь.\n- Сохранить отчёт.\n\n\`\`\`text\n${machine}\n\`\`\``;
  const savedDecision = { id: decisionId, url: decisionUrl, body };
  put(commentsFile, { issueKey: issue, comments: [{ id: decisionId, body }], hasNextPage: false });
  const preflight = { root, worktree, baseRef, packRoot, product: pins.product, skillsRoot: pins.skillsRoot, evidenceRoot, idea,
    workerWritableRoots: pins.workerWritableRoots, verification: pins.verification, risk: pins.risk, critical: pins.critical,
    pins: binding, head, collectionId: `preflight-collect:${head}:2`, collect: false };
  const { baseRef: _baseRef, verification, collect: _collect, ...receiptBinding } = preflight;
  const receipt = { ...receiptBinding, workerWritableRoots: [...pins.workerWritableRoots].sort(),
    producer: "gate-review-v3", runId: "review-two", recordedAt: "2026-12-05T02:41:59.000Z", base,
    verification: { ...verification, host: true, exitCode: 0, head }, consistency: { passed: true, error: null },
    review: { outcome: "clean", contractDigest: legacyContract(issueText, previous), round: 2, attemptLimit: 2, spent: true },
    size: { taskChanges: previous.length } };
  const currentReceipt = path.join(evidenceRoot, `${head}.json`), savedReceipt = path.join(history, "review-two.json");
  const seal = value => { put(currentReceipt, { receipt: value }); put(savedReceipt, { receipt: value }); };
  seal(receipt);
  put(path.join(history, "review-one.json"), { receipt: { ...receipt, runId: "review-one",
    collectionId: `preflight-collect:${head}:1`, review: { ...receipt.review, outcome: "not-converged", round: 1 } } });
  const mark = { root, issue, attempt, entry: change.number, entrySha256, decisionUrl, commentsFile };
  const controls = () => [activeFile, editorialFile].map(file => fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);
  return { scratch, root, worktree, evidenceRoot, history, attemptDir, pins, pinsFile, head, base, issueText, earlier, change,
    activeFile, editorialFile, commentsFile, currentReceipt, savedReceipt, savedDecision, receipt, preflight, mark, git, put, read, seal, controls };
}

function editorialShip(f) {
  // Keep the real Ship CLI and Git reads. Starting Node per fake gh request
  // exhausted the ten-second deadline before a second quiet-period snapshot.
  const state = path.join(f.scratch, "github.json"), gh = path.join(f.scratch, "github.cjs");
  fs.writeFileSync(gh, `
const cp = require("node:child_process"), run = cp.execFileSync;
const fixture = require(${JSON.stringify(state)});
const repliedAt = new Date().toISOString();
cp.execFileSync = (command, bits, options) => {
  if (command !== "gh") return run(command, bits, options);
  const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
  const query = bits.find(value => value.startsWith("query=")) ?? "";
  const pr = { baseRefName: "main", baseRefOid: fixture.base, headRefOid: fixture.head,
    state: "OPEN", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN",
    timelineItems: page([]), reviewThreads: page(fixture.reply ? [{ id: "thread", isResolved: true }] : []) };
  let data;
  if (query.includes("on PullRequestReviewThread")) {
    data = { node: { comments: page([{ id: "question" }, fixture.reply]) } };
  } else if (query.includes("object(oid:")) {
    data = { repository: { object: { statusCheckRollup: { contexts: page([
      { __typename: "StatusContext", context: "CI", state: "SUCCESS" },
      { __typename: "StatusContext", context: "Greptile Review", state: "SUCCESS", createdAt: repliedAt }
    ]) } } } };
  } else if (query) data = { repository: { pullRequest: pr } };
  return JSON.stringify(data ? { data } : bits.includes("user") ? { login: "fixture" } : []);
};
require("node:module").syncBuiltinESMExports();
`);
  const requestFile = path.join(f.scratch, "ship-request.json"), config = path.join(f.scratch, "config.json");
  const judgmentFile = path.join(f.scratch, "judgment.json"), stateFile = path.join(f.scratch, "ship-state.json");
  const repo = "fixture/repo", number = 1;
  f.put(config, { orchestration: { delivery: { quietSec: 0.001, pollSec: 0.005 } } });
  const ship = ({ preflight = f.preflight, base = f.base, reply = null } = {}) => {
    f.put(state, { head: preflight.head, base, reply });
    f.put(judgmentFile, { head: preflight.head, preShipReview: "выполнено", readinessCheck: "пройдена",
      documentation: "без изменений", closures: reply ? [{ threadId: "thread", replyId: reply.id }] : [], botRemarks: [] });
    f.put(requestFile, { repo, number, attempt: 3, stateFile, judgmentFile, config, preflight, watch: true });
    const result = spawnSync(process.execPath, ["--require", gh, path.join(f.pins.packRoot, "scripts", "gate.mjs"), "ship", "--request", requestFile],
      { encoding: "utf8", timeout: 120_000 });
    return { status: result.status, output: result.error?.message ?? result.stdout + result.stderr, state: fs.existsSync(stateFile) ? f.read(stateFile) : null };
  };
  return ship;
}

test("MONO-629 Ship: a late editorial change blocks round 2 of 2 until mark restores the same receipt", async t => {
  const f = editorialAttempt(t), ship = editorialShip(f);
  const before = ship(), history = fs.readdirSync(f.history);
  assert.equal(before.status, 1);
  assert.match(before.output, /the task changed after this review round \(«Изменение задачи»\); request a new round on this head/);
  const requestFile = path.join(f.scratch, "mark.json");
  f.put(requestFile, f.mark);
  const mark = spawnSync(process.execPath, [path.join(scripts, "orchestrator/task-change.mjs"), "mark", "--request", requestFile], { encoding: "utf8" });
  assert.equal(mark.status, 0, mark.stdout + mark.stderr);
  const after = ship();
  assert.equal(after.status, 0, after.output);
  assert.equal(after.state.preflightReceipt.runId, f.receipt.runId);
  assert.deepEqual(fs.readdirSync(f.history), history, "no review round was created");

  const { taskChanges } = await import("./orchestrator/command-state.mjs");
  assert.deepEqual(taskChanges(f.attemptDir), [f.earlier]);
  assert.equal(legacyContract(f.issueText, taskChanges(f.attemptDir)), f.receipt.review.contractDigest);
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const saved = f.controls();
  assert.equal((await markTaskChange(f.mark)).runId, f.receipt.runId);
  assert.deepEqual(f.controls(), saved);

  const differentId = "dec15100-0000-4000-8000-000000000002", differentUrl = f.mark.decisionUrl.replace(f.savedDecision.id, differentId);
  f.put(f.commentsFile, [{ ...f.savedDecision, id: differentId, url: differentUrl }]);
  await assert.rejects(markTaskChange({ ...f.mark, decisionUrl: differentUrl }), /different editorial decision/);
  assert.deepEqual(f.controls(), saved);

  f.git("update-ref", f.pins.baseRef, f.head);
  let stale = ship({ base: f.head });
  assert.equal(stale.status, 1); assert.match(stale.output, /missing or stale review receipt\/head\/base/);
  f.git("commit", "-qm", "new head", "--allow-empty");
  const newHead = f.git("rev-parse", "HEAD");
  stale = ship({ preflight: { ...f.preflight, head: newHead, collectionId: `preflight-collect:${newHead}:1` }, base: f.head });
  assert.equal(stale.status, 1); assert.match(stale.output, /missing or stale review receipt\/head\/base/);
});

test("MONO-629 Ship: publishing a reply without code keeps the reviewed contract and receipt", t => {
  const f = editorialAttempt(t), ship = editorialShip(f);
  f.put(f.activeFile, [f.earlier]);
  const first = ship();
  assert.equal(first.status, 0, first.output);
  const reply = { id: "reply", body: "Уточнение опубликовано.", publishedAt: "2026-12-05T03:00:00Z", author: { login: "fixture" } };
  const after = ship({ reply });
  assert.equal(after.status, 0, after.output);
  assert.deepEqual(after.state.preflightReceipt, first.state.preflightReceipt);
  assert.equal(fs.existsSync(f.editorialFile), false);
});

test("MONO-629 mark: the only active change can be removed using a clean-with-successors receipt in history", async t => {
  const f = editorialAttempt(t, { withEarlier: false });
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const { taskChanges } = await import("./orchestrator/command-state.mjs");
  const { issueId } = f.read(path.join(f.pins.idea.path, "issue-context.json"));
  f.put(f.commentsFile, { issueId, comments: [{ ...f.savedDecision, issueId }] });
  f.seal({ ...f.receipt, review: { ...f.receipt.review, outcome: "clean-with-successors" } });
  fs.rmSync(f.currentReceipt);
  assert.equal((await markTaskChange(f.mark)).contractDigest, legacyContract(f.issueText, []));
  assert.deepEqual(taskChanges(f.attemptDir), []);
  assert.equal(f.controls()[0], "[]\n");
});

test("MONO-661 mark: an unreadable peer head with same-root history leaves the editorial result unchanged", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const control = editorialAttempt(t), f = editorialAttempt(t);
  const expected = await markTaskChange(control.mark);
  const head = "e".repeat(40), peer = path.join(f.root, "dispatch/MONO-616-a1/pins.json");
  const receipt = { receipt: { head, pins: { file: peer } } };
  const unreadable = path.join(f.evidenceRoot, `${head}.json`);
  f.put(path.join(f.history, "peer.json"), receipt);
  f.put(unreadable, receipt);
  fs.chmodSync(unreadable, 0);
  const { head: _head, base: _base, collectionId: _collection, ...stable } = await markTaskChange(f.mark);
  assert.deepEqual(stable, { contractDigest: expected.contractDigest, runId: expected.runId });
  assert.deepEqual(f.read(f.activeFile), control.read(control.activeFile));
  assert.equal(f.read(f.editorialFile).at(-1).status, "complete");
  assert.equal(fs.statSync(unreadable).mode & 0o777, 0);
});

for (const ownership of ["own", "mixed", "unknown"]) {
  test(`MONO-661 mark: an unreadable ${ownership} head leaves both control files unchanged`, async t => {
    const { markTaskChange } = await import("./orchestrator/task-change.mjs");
    const f = editorialAttempt(t);
    const head = ownership === "unknown" ? "e".repeat(40) : f.head;
    if (ownership === "mixed") {
      const peer = path.join(f.root, "dispatch/MONO-616-a1/pins.json");
      f.put(path.join(f.history, "peer.json"), { receipt: { head, pins: { file: peer } } });
    }
    const unreadable = path.join(f.evidenceRoot, `${head}.json`);
    if (ownership === "unknown") f.put(unreadable, {});
    fs.chmodSync(unreadable, 0);
    const starting = f.controls();
    await assert.rejects(markTaskChange(f.mark), error => error.code === "EACCES" && error.path === unreadable);
    assert.deepEqual(f.controls(), starting);
  });
}

test("MONO-661 mark: the mutable head alone cannot supply a receipt", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const f = editorialAttempt(t);
  fs.rmSync(f.savedReceipt);
  const starting = f.controls();
  await assert.rejects(markTaskChange(f.mark), /no clean receipt/);
  assert.deepEqual(f.controls(), starting);
});

test("MONO-661 mark: a mutable head with conflicting receipt metadata is rejected", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const f = editorialAttempt(t);
  f.put(f.currentReceipt, { receipt: { ...f.receipt, size: { ...f.receipt.size, taskChanges: 0 } } });
  const starting = f.controls();
  await assert.rejects(markTaskChange(f.mark), /conflicting receipts/);
  assert.deepEqual(f.controls(), starting);
});

test("MONO-629 mark: the receipt's contract digest decides even when its size was counted later", async t => {
  const f = editorialAttempt(t);
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  // The gate reviewed only the earlier entry. Resume added the last entry
  // before the receipt counted the current entries for its size advisory.
  f.seal({ ...f.receipt, size: { taskChanges: 2 } });
  const receipt = await markTaskChange(f.mark);
  assert.equal(receipt.contractDigest, legacyContract(f.issueText, [f.earlier]));
  assert.deepEqual(f.read(f.activeFile), [f.earlier]);
});

test("MONO-629 mark: issue-only attempts bind fresh comments without a project issue-context", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const issueId = "9f57fbd0-c7a4-472c-bb72-5cc253a742f9";
  const otherId = "0968da2c-35ce-4edc-8f8d-4c51c291e282";
  const exports = [
    ["export ID and key", f => ({ issueId, issueKey: f.mark.issue,
      comments: [{ id: f.savedDecision.id, body: f.savedDecision.body }] })],
    ["decision ID and URL", f => [{ ...f.savedDecision, issueId }]],
    ["different issue", f => ({ issueId: otherId, issueKey: "MONO-580",
      comments: [{ id: f.savedDecision.id, body: f.savedDecision.body }] }), /decision comment missing/],
    ["conflicting IDs", f => ({ issueId: otherId, issueKey: f.mark.issue,
      comments: [{ ...f.savedDecision, issueId }] }), /Issue ID differs/],
    ["unbound export", f => ({ issueId,
      comments: [{ id: f.savedDecision.id, body: f.savedDecision.body }] }), /Issue key or decision link required/],
    ["missing ID", f => [f.savedDecision], /Issue ID differs/],
  ];
  for (const [name, comments, error] of exports) await t.test(name, async t => {
    const f = editorialAttempt(t, { withEarlier: false, issueOnly: true });
    f.put(f.commentsFile, comments(f));
    const before = f.controls();
    if (error) {
      await assert.rejects(markTaskChange(f.mark), error);
      assert.deepEqual(f.controls(), before);
    } else {
      const receipt = await markTaskChange(f.mark);
      assert.equal(receipt.contractDigest, legacyContract(f.issueText, []));
      assert.deepEqual(f.read(f.activeFile), []);
      const completed = f.controls();
      assert.deepEqual(await markTaskChange(f.mark), receipt);
      assert.deepEqual(f.controls(), completed);
    }
  });
});

test("MONO-629 mark: an interruption before the active write resumes or voids after the resume writer adds a change", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const { recordTaskChange, taskChanges } = await import("./orchestrator/command-state.mjs");
  for (const resumed of [false, true]) await t.test(resumed ? "resume added another change" : "same transfer", async t => {
    const f = editorialAttempt(t), rename = fs.renameSync;
    const interruption = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === f.activeFile) throw new Error("interrupted before the active write");
      return rename(from, to);
    });
    await assert.rejects(markTaskChange(f.mark), /interrupted before the active write/);
    interruption.mock.restore();
    assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark"]);
    assert.deepEqual(taskChanges(f.attemptDir), [f.earlier, f.change]);
    if (resumed) {
      const url = f.change.url.replace("000000000001", "000000000003");
      const extra = recordTaskChange(f.attemptDir, url, `${url}\nНовое обязательство.`);
      await assert.rejects(markTaskChange(f.mark), /not the last active entry/);
      assert.deepEqual(taskChanges(f.attemptDir), [f.earlier, f.change, extra]);
      assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "void"]);
    } else {
      assert.equal((await markTaskChange(f.mark)).runId, f.receipt.runId);
      assert.deepEqual(taskChanges(f.attemptDir), [f.earlier]);
      assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "complete"]);
    }
  });
});

test("MONO-629 mark: a substitution at either write voids the mark and preserves the substituted file", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  for (const point of ["after journal write", "after active write"]) await t.test(point, async t => {
    const f = editorialAttempt(t), rename = fs.renameSync;
    const substitute = [{ ...f.earlier, text: "Заменённый текст" }];
    let swapped = false;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (!swapped && to === (point === "after journal write" ? f.editorialFile : f.activeFile)) {
        swapped = true;
        f.put(f.activeFile, substitute);
      }
    });
    await assert.rejects(markTaskChange(f.mark), /changed before the transfer|differ on read-back/);
    mock.mock.restore();
    assert.deepEqual(f.read(f.activeFile), substitute);
    assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "void"]);
  });
});

test("MONO-629 mark: recovery after the active write checks the receipt again", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const { recordTaskChange, taskChanges } = await import("./orchestrator/command-state.mjs");
  for (const interruptedBy of ["nothing", "new head", "resume", "resume with the same link"]) await t.test(interruptedBy, async t => {
    const f = editorialAttempt(t), rename = fs.renameSync;
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === f.editorialFile && fs.existsSync(to)) throw new Error("interrupted before completion");
      return rename(from, to);
    });
    await assert.rejects(markTaskChange(f.mark), /interrupted before completion/);
    mock.mock.restore();
    assert.deepEqual(f.read(f.activeFile), [f.earlier]);
    if (interruptedBy === "new head") {
      f.git("commit", "-qm", "new code", "--allow-empty");
      await assert.rejects(markTaskChange(f.mark), /no clean receipt/);
      assert.deepEqual(f.read(f.activeFile), [f.earlier, f.change]);
      assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "void"]);
    } else if (interruptedBy.startsWith("resume")) {
      const url = interruptedBy === "resume" ? f.change.url.replace("000000000001", "000000000003") : f.change.url;
      const added = recordTaskChange(f.attemptDir, url, `${url}\nНовое обязательство.`);
      assert.equal(added.number, f.change.number, "resume reused the slot of the tentatively removed change");
      await assert.rejects(markTaskChange(f.mark), /new task change was recorded/);
      assert.deepEqual(taskChanges(f.attemptDir), [f.earlier, f.change, { ...added, number: 3 }]);
      const saved = f.controls();
      await assert.rejects(markTaskChange(f.mark), /editorial mark is void/);
      assert.deepEqual(f.controls(), saved);
      assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "void"]);
    } else {
      assert.equal((await markTaskChange(f.mark)).runId, f.receipt.runId);
      assert.deepEqual(f.read(f.editorialFile).map(event => event.status), ["mark", "complete"]);
    }
  });
});

test("MONO-629 mark: refusal leaves both control files byte for byte", async t => {
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const cases = [
    ["new code", f => f.git("commit", "-qm", "code written for the change", "--allow-empty"), /no clean receipt/],
    ["base changed", f => f.git("update-ref", f.pins.baseRef, f.head), /no clean receipt/],
    ["dirty worktree", f => fs.writeFileSync(path.join(f.worktree, "untracked"), "dirty"), /working tree is dirty/],
    ["wrong entry", f => f.put(f.commentsFile, [{ ...f.savedDecision, body: f.savedDecision.body.replace("entry=2", "entry=1") }]), /machine line/],
    ["wrong SHA", f => f.put(f.commentsFile, [{ ...f.savedDecision, body: f.savedDecision.body.replace(f.mark.entrySha256, "0".repeat(64)) }]), /machine line/],
    ["missing comparison", f => f.put(f.commentsFile, [{ ...f.savedDecision, body: f.savedDecision.body.replace("Обязательства: до и после одинаковы\n", "") }]), /Обязательства/],
    ["missing decision", f => f.put(f.commentsFile, []), /decision comment missing/],
    ["project export has no issue binding", f => f.put(f.commentsFile,
      [{ id: f.savedDecision.id, body: f.savedDecision.body }]), /Issue binding required/],
    ["different issue", f => f.put(f.commentsFile, [{ ...f.savedDecision, url: f.savedDecision.url.replace("MONO-615", "MONO-580") }]), /decision comment missing/],
    ["different export scope", f => f.put(f.commentsFile, { issueKey: "MONO-580", comments: [f.savedDecision] }), /decision comment missing/],
    ["different export Issue ID", f => f.put(f.commentsFile, { issueId: "0968da2c-35ce-4edc-8f8d-4c51c291e282",
      comments: [{ id: f.savedDecision.id, body: f.savedDecision.body }] }), /decision comment missing/],
    ["different comment Issue ID", f => f.put(f.commentsFile, [{ ...f.savedDecision, issueId: "0968da2c-35ce-4edc-8f8d-4c51c291e282" }]), /decision comment missing/],
    ["in receipt history", f => f.put(path.join(f.history, "earlier-head.json"), { receipt: { ...f.receipt, collectionId: "earlier-head", head: "0".repeat(40),
      review: { ...f.receipt.review, contractDigest: legacyContract(f.issueText, [f.earlier, f.change]) }, size: { taskChanges: 1 } } }), /already entered receipt/],
    ["in current receipt", f => f.put(f.currentReceipt, { receipt: { ...f.receipt,
      review: { ...f.receipt.review, contractDigest: legacyContract(f.issueText, [f.earlier, f.change]) }, size: { taskChanges: 2 } } }), /already entered receipt/],
    ["receipt pins differ", f => f.seal({ ...f.receipt, pins: { ...f.receipt.pins, digest: "0".repeat(64) } }), /receipt pins digest mismatch/],
    ["no receipt", f => { fs.rmSync(f.currentReceipt); fs.rmSync(f.savedReceipt); }, /no clean receipt/],
    ["review is open", f => f.seal({ ...f.receipt, review: { ...f.receipt.review, outcome: "not-converged" } }), /no clean receipt/],
    ["not last", f => f.put(f.activeFile, [f.earlier, f.change, { ...f.change, number: 3 }]), /not the last active entry/],
    ["broken active JSON", f => fs.writeFileSync(f.activeFile, "["), /JSON/],
    ["broken journal", f => f.put(f.editorialFile, [{ status: "wrong" }]), /invalid task-changes-editorial/],
    ["launch locked", f => f.put(path.join(f.root, "launch.lock"), { pid: process.pid }), /operation locked/],
    ["another host run", f => {
      const evidence = path.join(f.scratch, "other-evidence");
      f.put(path.join(f.root, "dispatch", "MONO-580-a1", "pins.json"), { evidenceRoot: evidence });
      f.put(hostRunMarker(evidence, f.preflight.collectionId), {});
    }, /host verification .* running or unrecovered/],
    ["round in flight", f => admitRound(f.root, f.mark.issue, f.mark.attempt, f.preflight), /round .* has no result yet/],
  ];
  for (const [name, setup, error] of cases) await t.test(name, async t => {
    const f = editorialAttempt(t);
    setup(f);
    const before = f.controls();
    await assert.rejects(markTaskChange(f.mark), error);
    assert.deepEqual(f.controls(), before);
  });
});

test("MONO-629 host verification detects and restores an edited editorial journal", t => {
  const f = editorialAttempt(t);
  f.put(f.editorialFile, [{ status: "mark", at: "2026-12-05T03:00:00.000Z" }]);
  const before = f.controls(), snapshot = evidenceSnapshot(f.evidenceRoot, f.pinsFile);
  fs.appendFileSync(f.editorialFile, "host changed the file");
  assert.match(evidenceTouched(snapshot, f.evidenceRoot, f.pinsFile), /evidence changed during host verification: task-changes-editorial\.json/);
  assert.deepEqual(f.controls(), before);
});

test('MONO-780: only successful gate results start the clock, in attempt order across heads', async t => {
  const { cleanRounds } = await import('./review-rounds.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-clean-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const args = [root, 'MONO-780', 1];
  const finish = (n, gate, sha = head) => recordResult(...args, admitRound(...args, request(root, n, { head: sha })),
    { status: 'done', gate: `gate preflight: ${gate}: result` });
  finish(1, 'fail');
  const first = finish(2, 'pass');
  const next = finish(3, 'pass', 'd'.repeat(40));
  const recovered = recordResult(...args, admitRound(...args, request(root, 4)),
    { status: 'done', gate: 'gate preflight: fail: fetch unavailable', cleanReceipt: true });
  admitRound(...args, request(root, 5));
  assert.deepEqual(cleanRounds(readLedger(...args)).map(item => item.result), [first, next, recovered]);
});

test("sandboxed collections overlap across issues and settle only their own evidence", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-parallel-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const evidence = path.join(root, "evidence"), history = path.join(evidence, "history");
  fs.mkdirSync(history, { recursive: true });
  const attempts = [];
  for (const n of [1, 2, 3, 4]) {
    const file = path.join(root, "dispatch", `MONO-${n}-a1`, "pins.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ evidenceRoot: evidence, hostVerification: true }));
    const id = `preflight-collect:${String(n).repeat(40)}:1`;
    const pins = { file }, saved = path.join(history, n + ".json");
    const bytes = JSON.stringify({ receipt: { pins, collectionId: id } });
    fs.writeFileSync(saved, bytes);
    const reservation = beginCollection(pins, id, true);
    t.after(() => reservation.end(false));
    const marker = openHostRun(evidence, id, file, { sandboxed: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(marker)).snapshot.filter(([, r]) => r.history).map(([f]) => f), [saved]);
    attempts.push({ id, file, saved, bytes });
  }
  const [a, b, c, d] = attempts;
  assert.throws(() => beginCollection({ file: b.file }, a.id, true), /waiting/);
  fs.writeFileSync(a.saved, "edited");
  fs.writeFileSync(b.saved, "edited");
  assert.match(settleHostRun(evidence, a.id, a.file).touched, /1.json/);
  assert.equal(fs.readFileSync(a.saved, "utf8"), a.bytes);
  assert.equal(fs.readFileSync(b.saved, "utf8"), "edited");
  assert.match(await recoverHostRun(evidence, b.id, b.file), /2.json/);
  assert.equal(fs.existsSync(b.saved), false);
  fs.writeFileSync(path.join(history, "published.json"), a.bytes);
  for (const peer of [c, d]) assert.equal(settleHostRun(evidence, peer.id, peer.file).touched, null);
  assert.equal(fs.readFileSync(path.join(history, "published.json"), "utf8"), a.bytes);
});

test("pending task-changes.json settlement guards against tampering while accepting confirmed and refused startup resolutions", async t => {
  const { recordPendingTaskChange, confirmPendingTaskChange, dropPendingTaskChange, taskChanges } =
    await import("./orchestrator/command-state.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-pending-tc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const evidence = path.join(root, "evidence");
  const dir = path.join(root, "dispatch", "MONO-88-a1");
  const pinsFile = path.join(dir, "pins.json");
  const changesFile = path.join(dir, "task-changes.json");
  const workersFile = path.join(root, "workers.json");
  fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ evidenceRoot: evidence }));

  const url = "https://linear.app/fixture/issue/MONO-88/x#comment-1";
  const text = `Изменение задачи: ${url}\nKeep error codes intact.`;
  const meta = { attempt: 1, thread_id: "cid-88", pid: 424242, procStart: "start-88", logOffset: 128 };
  const writeWorkers = startup => fs.writeFileSync(workersFile, JSON.stringify({
    "MONO-88": { issue: "MONO-88", attempt: 1, thread_id: "cid-88", pid: meta.pid, procStart: meta.procStart, logOffset: meta.logOffset, ...(startup ? { startup } : {}) },
  }));

  // Starting state: premature strip or deletion during host verification is tampering and restores the pending entry.
  writeWorkers({ status: "ready", pid: 111111, logOffset: 0 });
  const pending = recordPendingTaskChange(dir, url, text, meta);
  assert.deepEqual(taskChanges(dir), [], "pending entry is hidden from active taskChanges");
  const snapshot = evidenceSnapshot(evidence, pinsFile);

  const forgedConfirmed = [{ number: 1, url, text, recordedAt: pending.recordedAt }];
  fs.writeFileSync(changesFile, JSON.stringify(forgedConfirmed));
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "premature confirmation while starting must fail consistency");
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), [pending], "tampered premature confirmation restores pending entry");

  fs.rmSync(changesFile);
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "premature deletion while starting must fail consistency");
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), [pending], "tampered deletion restores pending entry");

  // Confirmed state: legitimate confirmation passes cleanly; rollback to pending, extra plant, chmod 000,
  // or deletion after a later plain resume (new PID) are all caught while keeping confirmation.
  const pendingBytes = fs.readFileSync(changesFile);
  confirmPendingTaskChange(dir, pending);
  writeWorkers({ status: "ready", pid: meta.pid, logOffset: meta.logOffset, identity: { thread_id: "cid-88" } });
  assert.equal(evidenceTouched(snapshot, evidence, pinsFile), null, "confirmed pending -> confirmed transition must pass");
  assert.deepEqual(taskChanges(dir), forgedConfirmed);

  // Blocker 2: byte-for-byte rollback to original pending bytes after confirmation must fail and restore confirmed.
  fs.writeFileSync(changesFile, pendingBytes);
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "byte-for-byte rollback to pending after confirmation must fail");
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), forgedConfirmed, "rollback to pending restores confirmed entry");

  // Blocker 3: later plain resume updates workers.json to a new PID; confirmed file still passes intact,
  // while deleting it must fail and restore confirmed.
  fs.writeFileSync(workersFile, JSON.stringify({
    "MONO-88": { issue: "MONO-88", attempt: 1, thread_id: "cid-88", pid: 999999, procStart: "start-later", logOffset: 512, startup: { status: "ready", pid: 999999, logOffset: 512 } },
  }));
  assert.equal(evidenceTouched(snapshot, evidence, pinsFile), null, "confirmed file survives a later plain resume");
  fs.rmSync(changesFile);
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "deletion after confirm + plain resume must fail");
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), forgedConfirmed, "deletion after confirm + plain resume restores confirmed entry");

  fs.writeFileSync(changesFile, JSON.stringify([...forgedConfirmed, { number: 2, url: url + "2", text: `Plant ${url}2`, recordedAt: pending.recordedAt }]));
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "planted second entry after confirmation must fail consistency");
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), forgedConfirmed, "legitimate confirmation survives plant cleanup");

  fs.chmodSync(changesFile, 0o000);
  assert.match(evidenceTouched(snapshot, evidence, pinsFile), /task-changes\.json/, "chmod 000 after confirmation must fail consistency");
  assert.equal(fs.statSync(changesFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(changesFile, "utf8")), forgedConfirmed);

  // Refused state: legitimate removal passes; forged confirmation or byte-for-byte rollback to pending
  // (including after a later plain resume) is caught and removed.
  fs.rmSync(changesFile);
  writeWorkers({ status: "ready", pid: 111111, logOffset: 0 });
  const pending2 = recordPendingTaskChange(dir, url, text, meta);
  const snapshot2 = evidenceSnapshot(evidence, pinsFile);
  writeWorkers({ status: "refused", pid: meta.pid, logOffset: meta.logOffset, reason: "wrong model" });
  fs.writeFileSync(changesFile, JSON.stringify([{ number: 1, url, text, recordedAt: pending2.recordedAt }]));
  assert.match(evidenceTouched(snapshot2, evidence, pinsFile), /task-changes\.json/, "forged confirmation on refused startup must fail");
  assert.equal(fs.existsSync(changesFile), false, "refused pending entry stays removed");

  // Re-create pending3, drop it without updating workers.json (simulating ELOCKED on launch.lock),
  // then verify clean removal passes, while rollback to pending or forged confirm after plain resume fails.
  writeWorkers({ status: "ready", pid: 111111, logOffset: 0 });
  const pending3 = recordPendingTaskChange(dir, url, text, meta);
  const pending3Bytes = fs.readFileSync(changesFile);
  const snapshot3 = evidenceSnapshot(evidence, pinsFile);
  assert.equal(dropPendingTaskChange(dir, pending3, { recordRefusal: true }), true);
  assert.equal(evidenceTouched(snapshot3, evidence, pinsFile), null, "refused removal recorded in resolution ledger passes even without workers.json update");
  assert.equal(fs.existsSync(changesFile), false);

  fs.writeFileSync(changesFile, pending3Bytes);
  assert.match(evidenceTouched(snapshot3, evidence, pinsFile), /task-changes\.json/, "byte-for-byte rollback to pending after refusal must fail");
  assert.equal(fs.existsSync(changesFile), false);

  fs.writeFileSync(workersFile, JSON.stringify({
    "MONO-88": { issue: "MONO-88", attempt: 1, thread_id: "cid-88", pid: 888888, procStart: "start-later-2", logOffset: 768 },
  }));
  fs.writeFileSync(changesFile, JSON.stringify([{ number: 1, url, text, recordedAt: pending3.recordedAt }]));
  assert.match(evidenceTouched(snapshot3, evidence, pinsFile), /task-changes\.json/, "forged confirmation after refusal + plain resume must fail");
  assert.equal(fs.existsSync(changesFile), false);

  // Editorial mark refuses while a pending task change has not settled yet.
  const { markTaskChange } = await import("./orchestrator/task-change.mjs");
  const f = editorialAttempt(t);
  const rawActive = JSON.parse(fs.readFileSync(f.activeFile, "utf8"));
  rawActive.push({
    number: rawActive.length + 1,
    url: `https://linear.app/example/issue/${f.mark.issue}/x#comment-pending`,
    text: `https://linear.app/example/issue/${f.mark.issue}/x#comment-pending\nPending change.`,
    recordedAt: new Date().toISOString(),
    status: "pending",
    pending: { attempt: f.mark.attempt, thread_id: "cid-mark", pid: 55555, procStart: "start-mark", logOffset: 64 },
  });
  f.put(f.activeFile, rawActive);
  await assert.rejects(markTaskChange(f.mark), /pending task change startup has not settled yet/);
});

test("MONO-659 / MONO-1102: beginCollection reclaims its own orphaned live-gate record without deadlocking while allowing unrelated peer attempts concurrently", async t => {
  const { processStart } = await import("./runtime.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-659-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const evidence = path.join(root, "evidence");
  fs.mkdirSync(path.join(evidence, "history"), { recursive: true });
  const pinsAFile = path.join(root, "dispatch", "MONO-659-a1", "pins.json");
  const pinsBFile = path.join(root, "dispatch", "MONO-660-a1", "pins.json");
  for (const file of [pinsAFile, pinsBFile]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ evidenceRoot: evidence, hostVerification: true }));
  }
  const head = "a".repeat(40);
  const cid1 = `preflight-collect:${head}:1`;
  const cid2 = `preflight-collect:${head}:2`;
  const pinsA = { file: pinsAFile, digest: "1".repeat(64) };
  const pinsB = { file: pinsBFile, digest: "2".repeat(64) };
  const runFileA = path.join(root, "consumed", "MONO-659-a1", "collection-running.json");

  // Spawn a detached process group where the leader exits while a descendant survives in the same pgid.
  const readyFile = path.join(root, "descendant.pid");
  const leader = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(readyFile)}, String(child.pid));
    child.unref();
    process.exit(0);
  `], { detached: true, stdio: "ignore" });
  const leaderStart = processStart(leader.pid) ?? "fixture-leader-start";
  const pgid = leader.pid;
  await new Promise(resolve => leader.once("exit", resolve));
  let descendantPid = 0;
  for (let i = 0; i < 100 && !descendantPid; i++) {
    if (fs.existsSync(readyFile)) descendantPid = Number(fs.readFileSync(readyFile, "utf8").trim()) || 0;
    if (!descendantPid) await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(descendantPid > 0, "descendant process must start");
  t.after(() => { try { process.kill(-pgid, "SIGKILL"); } catch {} });

  // 1. Initial collection registers the gate group and ends with keepGate=true (GateAlive -> owner: null).
  const first = beginCollection(pinsA, cid1, true);
  first.registerGate({ pid: pgid, procStart: leaderStart, processGroup: pgid });
  first.end(true);
  const orphaned = JSON.parse(fs.readFileSync(runFileA, "utf8"));
  assert.equal(orphaned.owner, null);
  assert.equal(orphaned.gate.processGroup, pgid);

  // 2. Same attempt and collectionId reclaims ownership instead of self-deadlocking, while preserving gate & hostVerification.
  const reclaimed = beginCollection(pinsA, cid1, false);
  const duringRecovery = JSON.parse(fs.readFileSync(runFileA, "utf8"));
  assert.equal(duringRecovery.owner.pid, process.pid);
  assert.equal(duringRecovery.gate.processGroup, pgid);
  assert.equal(duringRecovery.hostVerification, true);

  // 3. While owned by a live collector, even the same attempt+collectionId cannot double-enter,
  // while an unrelated peer attempt is never frozen by this attempt's host verification (MONO-1102).
  assert.throws(() => beginCollection(pinsA, cid1, true), /waiting/);
  const peerConcurrent = beginCollection(pinsB, cid1, true);
  peerConcurrent.end(false);

  // 4. Even end(false) preserves owner:null while the gate group is still alive so peers stay protected.
  reclaimed.end(false);
  const stillHeld = JSON.parse(fs.readFileSync(runFileA, "utf8"));
  assert.equal(stillHeld.owner, null);
  assert.equal(stillHeld.gate.processGroup, pgid);

  // 5. A different collectionId of the same attempt and a standalone gate call stay blocked;
  // an unrelated peer attempt proceeds concurrently without product-wide freeze.
  assert.throws(() => beginCollection(pinsA, cid2, true), /waiting/);
  assert.throws(() => beginCollection(pinsA, cid1, true, { gate: true }), /waiting/);
  const peerDuringOrphan = beginCollection(pinsB, cid1, true);
  peerDuringOrphan.end(false);

  // 5b. A malformed record with missing owner (not explicit null) fails closed; a proven-dead owner still reclaims.
  const { owner: _omitted, ...missingOwner } = stillHeld;
  fs.writeFileSync(runFileA, JSON.stringify(missingOwner));
  assert.throws(() => beginCollection(pinsA, cid1, true), /waiting/);
  const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { detached: true, stdio: "ignore" });
  const deadPid = deadChild.pid;
  await new Promise(resolve => deadChild.once("exit", resolve));
  fs.writeFileSync(runFileA, JSON.stringify({
    ...stillHeld,
    owner: { pid: deadPid, procStart: "dead-collector-start", processGroup: deadPid },
  }));

  // 5c. Round-1 P1 regression: registering a short-lived reconciliation gate while the prior gate group is still alive
  // never drops the prior gate on end(false), so a conflicting peer remains blocked until the old group dies.
  const reconcileHold = beginCollection(pinsA, cid1, true);
  reconcileHold.registerGate({ pid: deadPid, procStart: "reconcile-gate-start", processGroup: deadPid });
  reconcileHold.end(false);
  const afterReconcile = JSON.parse(fs.readFileSync(runFileA, "utf8"));
  assert.equal(afterReconcile.owner, null);
  assert.equal(afterReconcile.gate.processGroup, pgid, "live prior gate group must survive registerGate + end(false)");
  assert.throws(() => beginCollection(pinsA, cid2, true), /waiting/, "same attempt stays blocked while prior gate group is still live");
  const peerDuringReconcile = beginCollection(pinsB, cid1, true);
  peerDuringReconcile.end(false);

  // 6. Once the surviving descendant group stops, reclaiming and ending removes collection-running.json cleanly.
  const finalRecovery = beginCollection(pinsA, cid1, true);
  process.kill(-pgid, "SIGKILL");
  for (let i = 0; i < 100; i++) {
    try { process.kill(-pgid, 0); await new Promise(resolve => setTimeout(resolve, 20)); }
    catch { break; }
  }
  finalRecovery.end(false);
  assert.equal(fs.existsSync(runFileA), false, "collection-running.json removed once the gate group is confirmed dead");
});

test("MONO-716 stopHostGroup never signals reused, foreign-leaderless, or unconfirmed groups and reapHostTempProcesses cleans leaked detached children", async t => {
  const { stopHostGroup, reapHostTempProcesses } = await import("./review-rounds.mjs");
  const T0 = Date.UTC(2026, 11, 12, 10, 0, 0);
  const START = "Sat Dec 12 10:00:00 2026";
  const GROUP = 4958;
  const runCase = async (rows, procStart, options = {}) => {
    const signals = [];
    let current = rows;
    const error = await stopHostGroup(GROUP, procStart, {
      waitMs: 1,
      readProcessTable: () => typeof current === "function" ? current(signals) : current,
      signal: (target, sig) => { signals.push([target, sig]); },
      ...options,
    });
    return { error, signals };
  };

  // 1. Empty group -> null, 0 signals.
  assert.deepEqual(await runCase([], START, { procStartEpoch: T0 }), { error: null, signals: [] });

  // 2. Live leader with another start identity -> null, 0 signals.
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: "Sat Dec 12 11:00:00 2026", procStartEpoch: T0 + 3_600_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });

  // 3. Live leader present after our leader already exited (reused PID) -> null, 0 signals.
  assert.deepEqual(await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }],
    START, { procStartEpoch: T0, leaderExited: true }), { error: null, signals: [] });

  // 4. Leaderless foreign survivor started BEFORE our host run (e.g. 5 days earlier) -> null, 0 signals.
  assert.deepEqual(await runCase(
    [{ pid: 6387, group: GROUP, state: "S", procStart: "Mon Dec  7 09:00:00 2026", procStartEpoch: T0 - 5 * 86_400_000 }],
    START, { procStartEpoch: T0 }), { error: null, signals: [] });

  // 5. Leaderless foreign survivor started AFTER a confirmed empty-group observation (stoppedEpoch) -> null, 0 signals.
  assert.deepEqual(await runCase(
    [{ pid: 6388, group: GROUP, state: "S", procStart: "Sat Dec 12 11:00:00 2026", procStartEpoch: T0 + 3_600_000 }],
    START, { procStartEpoch: T0, leaderExited: true, stoppedEpoch: T0 + 5_000 }), { error: null, signals: [] });

  // 6. Unconfirmed leaderless group (leaderExited=false, member not proven foreign) -> refuses, 0 signals.
  const unconfirmed = await runCase(
    [{ pid: 6389, group: GROUP, state: "S", procStart: "Sat Dec 12 10:05:00 2026", procStartEpoch: T0 + 300_000 }],
    START, { procStartEpoch: T0 });
  assert.match(unconfirmed.error ?? "", /identity not confirmed/u);
  assert.deepEqual(unconfirmed.signals, []);

  // 7. Missing identity (procStart=null, procStartEpoch=null, leaderExited=false) -> refuses, 0 signals.
  const noId = await runCase(
    [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }],
    null);
  assert.match(noId.error ?? "", /identity not confirmed/u);
  assert.deepEqual(noId.signals, []);

  // 8. Confirmed live leader killed on attempt 0; own descendant lingers one poll, then empties -> null, 2 signals.
  const confirmed = await runCase(signals => {
    if (signals.length === 0) return [{ pid: GROUP, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 }];
    if (signals.length === 1) return [{ pid: GROUP + 1, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 1000 }];
    return [];
  }, START, { procStartEpoch: T0 });
  assert.equal(confirmed.error, null);
  assert.deepEqual(confirmed.signals, [[-GROUP, "SIGKILL"], [-GROUP, "SIGKILL"]]);

  // 9. leaderExited=true with genuine surviving descendant (including grandchild spawned after leader exit) -> killed, null.
  const ownDesc = await runCase(signals => (
    signals.length === 0 ? [{ pid: GROUP + 2, group: GROUP, state: "S", procStart: START, procStartEpoch: T0 + 10_000 }] : []
  ), START, { procStartEpoch: T0, leaderExited: true });
  assert.equal(ownDesc.error, null);
  assert.deepEqual(ownDesc.signals, [[-GROUP, "SIGKILL"]]);

  // 9b. Live PID reused outside the group proves the old group ended -> null, 0 signals.
  assert.deepEqual(await runCase([
    { pid: GROUP, group: GROUP + 100, state: "S", procStart: "Sat Dec 12 11:00:00 2026", procStartEpoch: T0 + 3_600_000 },
    { pid: 6390, group: GROUP, state: "S", procStart: "Sat Dec 12 10:05:00 2026", procStartEpoch: T0 + 300_000 },
  ], START, { procStartEpoch: T0 }), { error: null, signals: [] });

  // 9c. Leaderless member without a start epoch stays unconfirmed even when leaderExited=true -> refuses, 0 signals.
  const unknownEpoch = await runCase(
    [{ pid: 6391, group: GROUP, state: "S", procStart: "unknown", procStartEpoch: null }],
    START, { procStartEpoch: T0, leaderExited: true });
  assert.match(unknownEpoch.error ?? "", /identity not confirmed/u);
  assert.deepEqual(unknownEpoch.signals, []);

  // 10. reapHostTempProcesses unit guards: matches ONLY via checkTempRoot (kernel env), never argv (`tail -f`),
  //     and guards ancestors/own group, uid, start time, and group vs single-pid target.
  {
    const signals = [];
    const envMatched = new Set([100, 200, 300, 301, 401, 402]);
    let aliveRows = [
      { pid: 100, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/ancestor" },
      { pid: 200, ppid: 100, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/self" },
      { pid: 300, ppid: 1, group: 300, state: "S", uid: 502, procStartEpoch: T0, command: "node /tmp/v716unit/other-user" },
      { pid: 301, ppid: 1, group: 301, state: "S", uid: 501, procStartEpoch: T0 - 60_000, command: "node /tmp/v716unit/too-old" },
      { pid: 302, ppid: 1, group: 302, state: "S", uid: 501, procStartEpoch: T0, command: "tail -f /tmp/v716unit/verify.log" },
      { pid: 401, ppid: 1, group: 401, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/mono-command-fixture/bin/codex debug" },
      { pid: 402, ppid: 1, group: 100, state: "S", uid: 501, procStartEpoch: T0, command: "node /tmp/v716unit/shared-ancestor-pgid" },
    ];
    const reaped = await reapHostTempProcesses("/tmp/v716unit", {
      startedAt: T0,
      ownPid: 200,
      ownUid: 501,
      waitMs: 1,
      maxWaitMs: 20,
      readProcessTable: () => aliveRows,
      checkTempRoot: row => (envMatched.has(row.pid) ? "matched" : "absent"),
      signal: (target, sig) => {
        signals.push([target, sig]);
        const pid = Math.abs(target);
        aliveRows = aliveRows.filter(row => row.pid !== pid);
      },
    });
    assert.deepEqual(reaped.map(row => row.pid), [401, 402]);
    assert.deepEqual(signals, [[-401, "SIGKILL"], [402, "SIGKILL"]]);
  }

  // 11. reapHostTempProcesses kills real detached fixture children whose kernel TMPDIR belongs to the private
  //     host-verify temp dir, while leaving independent processes inspecting files inside it (`tail -f` style)
  //     and sibling-prefix / unrelated processes completely untouched.
  const { processTableAvailable } = await import("./test-fixtures/fixture-processes.mjs");
  if (processTableAvailable()) {
    const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "v716tst")));
    const siblingRoot = `${tempRoot}2`;
    const otherRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "v716oth")));
    fs.mkdirSync(siblingRoot, { recursive: true });
    t.after(() => {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      fs.rmSync(siblingRoot, { recursive: true, force: true });
      fs.rmSync(otherRoot, { recursive: true, force: true });
    });
    const fakeCodex = path.join(tempRoot, "mono-command-fixture-abc", "bin", "codex");
    const readyFile = path.join(tempRoot, "leaked.ready");
    const logFile = path.join(tempRoot, "verify.log");
    fs.mkdirSync(path.dirname(fakeCodex), { recursive: true });
    const watchdog = ownerWatchdog();
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node\n${watchdog}\nrequire("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "ok");\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
    fs.writeFileSync(logFile, "line 1\n");
    const bystanderScript = path.join(otherRoot, "bystander.cjs");
    fs.writeFileSync(bystanderScript, `${watchdog}\nsetInterval(() => {}, 1000);\n`);
    const startedAt = Date.now();
    const leaked = spawn(process.execPath, [fakeCodex, "debug", "models", "--bundled"], {
      detached: true, stdio: "ignore", env: { ...process.env, TMPDIR: path.join(tempRoot, "sub"), TMP: tempRoot, TEMP: tempRoot },
    });
    const leakedExited = new Promise(resolve => leaked.once("exit", (code, sig) => resolve({ code, sig })));
    // Independent user process inspecting a file inside tempRoot (argv names tempRoot, but env TMPDIR does not).
    const inspector = spawn(process.execPath, ["-e", `${watchdog} setInterval(() => {}, 1000);`, logFile, `TMPDIR=${tempRoot}`], {
      detached: true, stdio: "ignore", env: { ...process.env, TMPDIR: otherRoot, TMP: otherRoot, TEMP: otherRoot },
    });
    const sibling = spawn(process.execPath, [bystanderScript], {
      detached: true, stdio: "ignore", env: { ...process.env, TMPDIR: siblingRoot, TMP: siblingRoot, TEMP: siblingRoot },
    });
    t.after(() => {
      for (const child of [leaked, inspector, sibling]) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
    });
    const readyDeadline = Date.now() + 60_000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(readyFile), "leaked host-verify detached child did not start");
    const reaped = await reapHostTempProcesses(tempRoot, { startedAt });
    assert.ok(reaped.some(row => row.pid === leaked.pid), "leaked host-verify detached child must be reaped");
    assert.ok(!reaped.some(row => row.pid === inspector.pid), "independent process inspecting tempRoot must never match");
    assert.ok(!reaped.some(row => row.pid === sibling.pid), "sibling-prefix TMPDIR process must never match");
    let exitTimer;
    const exitInfo = await Promise.race([
      leakedExited,
      new Promise((_, reject) => {
        exitTimer = setTimeout(() => reject(new Error("leaked process did not exit after SIGKILL")), 30_000);
      }),
    ]).finally(() => clearTimeout(exitTimer));
    assert.equal(exitInfo.sig, "SIGKILL");
    assert.throws(() => process.kill(leaked.pid, 0), { code: "ESRCH" });
    assert.doesNotThrow(() => process.kill(inspector.pid, 0), "independent inspector (`tail -f` style) must stay alive");
    assert.doesNotThrow(() => process.kill(sibling.pid, 0), "sibling-prefix bystander must stay alive");
    for (const child of [inspector, sibling]) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  }
});

test("MONO-908: receiptHistoryEntries rejects hard-linked receipts and reapHostTempProcesses accepts volume temp root", async t => {
  const { receiptHistoryEntries, reapHostTempProcesses } = await import("./review-rounds.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rr-908-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = path.join(root, "history");
  fs.mkdirSync(history, { recursive: true });
  const receiptFile = path.join(history, "r1.json");
  fs.writeFileSync(receiptFile, JSON.stringify({ receipt: { head: "a".repeat(40) } }));
  assert.equal(receiptHistoryEntries(root).length, 1);
  fs.linkSync(receiptFile, path.join(root, "linked-copy.json"));
  assert.throws(() => receiptHistoryEntries(root), /linked review history receipt/);

  const volumeTemp = "/Users/Shared/.mvAbC123/t";
  let aliveRows = [
    { pid: 100, ppid: 1, group: 100, uid: 501, state: "S", procStartEpoch: 1000 * 1000, command: "node" },
    { pid: 501, ppid: 1, group: 501, uid: 501, state: "S", procStartEpoch: 2000 * 1000, command: "swift-child" },
  ];
  const seenRefs = [];
  const signals = [];
  const reaped = await reapHostTempProcesses(volumeTemp, {
    startedAt: 1500 * 1000,
    ownPid: 100,
    ownUid: 501,
    waitMs: 5,
    maxWaitMs: 50,
    readProcessTable: () => aliveRows,
    checkTempRoot: (row, refs) => {
      if (row.pid === 501) { seenRefs.push(...refs); return "matched"; }
      return "none";
    },
    signal: (target, sig) => {
      signals.push([target, sig]);
      aliveRows = aliveRows.filter(row => row.pid !== Math.abs(target));
    },
  });
  assert.deepEqual(reaped.map(row => row.pid), [501]);
  assert.deepEqual(signals, [[-501, "SIGKILL"]]);
  assert.ok(seenRefs.includes(volumeTemp));
  assert.ok(seenRefs.includes("/System/Volumes/Data" + volumeTemp));
});

test("MONO-1119: hostVerificationInRoot scans dispatch pins without taking launch.lock; writeCollectorHeartbeat skips fsync; spentRounds cache invalidates on change", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rr-1119-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ev = path.join(root, "evidence");
  const pinsFile = path.join(root, "dispatch", "MONO-1119-a1", "pins.json");
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  fs.mkdirSync(path.join(ev, "history"), { recursive: true });
  atomicJson(pinsFile, { evidenceRoot: ev, hostVerification: true });
  atomicJson(path.join(root, "workers.json"), { "MONO-1119": { issue: "MONO-1119", attempt: 1, evidenceRoot: ev } });

  // Plant a live launch.lock held by our own PID: hostVerificationInRoot must NOT block or throw ELOCKED.
  const launchLock = path.join(root, "launch.lock");
  atomicJson(launchLock, {
    pid: process.pid,
    procStart: processStart(process.pid),
    procStartEpoch: processStartEpoch(process.pid),
    bootUuid: currentBootUuid(),
    lockId: "live-launch-holder",
    createdAt: new Date().toISOString(),
  }, { durable: false });
  assert.equal(hostVerificationInRoot(root), true);
  assert.deepEqual([...dispatchEvidenceRoots(root)], [ev]);
  fs.rmSync(launchLock, { force: true });

  // writeCollectorHeartbeat skips fsyncSync.
  const origFsync = fs.fsyncSync;
  let fsyncs = 0;
  fs.fsyncSync = (...args) => { fsyncs += 1; return origFsync.apply(fs, args); };
  try {
    writeCollectorHeartbeat(root, "MONO-1119", 1, { pid: process.pid });
    assert.equal(fsyncs, 0, "collector heartbeat must be ephemeral without fsync");
  } finally {
    fs.fsyncSync = origFsync;
  }

  // spentRounds caches per-file stats and notices newly added receipts immediately.
  const r1 = path.join(ev, "history", "r1.json");
  const r2 = path.join(ev, "history", "r2.json");
  fs.writeFileSync(r1, JSON.stringify({ receipt: { producer: REVIEW_PRODUCER, pins: { file: pinsFile }, head: "a".repeat(40), review: { outcome: "not-converged", spent: true } } }));
  assert.equal(spentRounds(ev, pinsFile), 1);
  assert.equal(spentRounds(ev, pinsFile), 1);
  fs.writeFileSync(r2, JSON.stringify({ receipt: { producer: REVIEW_PRODUCER, pins: { file: pinsFile }, head: "b".repeat(40), review: { outcome: "not-converged", spent: true } } }));
  assert.equal(spentRounds(ev, pinsFile), 2);
});

test("MONO-1119 Astra #6: repeated hostVerificationInRoot calls stay consistent when workers.json points to external pins", t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rr-1119-repeat-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // External pins file outside root/dispatch/ (so it is only discovered via workers.json).
  const extPins = path.join(root, "external", "EXT-1-a1", "pins.json");
  fs.mkdirSync(path.dirname(extPins), { recursive: true });
  atomicJson(extPins, { evidenceRoot: path.join(root, "evidence"), hostVerification: true });
  atomicJson(path.join(root, "workers.json"), {
    "EXT-1": { issue: "EXT-1", attempt: 1, pins: { file: extPins } },
  });

  // Must return true on call 1, call 2, and call 3 (cached pin meta must be evaluated, not skipped).
  assert.equal(hostVerificationInRoot(root), true, "first call must detect hostVerification: true");
  assert.equal(hostVerificationInRoot(root), true, "second call must still return true from cached pin meta");
  assert.equal(hostVerificationInRoot(root), true, "third call must stay consistent");

  // Once external pins flips to hostVerification: false, cache invalidates on stat change and returns false.
  atomicJson(extPins, { evidenceRoot: path.join(root, "evidence"), hostVerification: false });
  assert.equal(hostVerificationInRoot(root), false);
  assert.equal(hostVerificationInRoot(root), false);
});

test("MONO-1127: receipt lookup narrows history reads by pins date, keeps hard-link and duplicate checks, and skips sourceReceipts for a1", async t => {
  const { collectionReceiptFiles, pinsHistoryFloorNs, receiptHistoryEntries } = await import("./review-rounds.mjs");
  const { sourceReceipts } = await import("./gate.mjs");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-rr-1127-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ev = path.join(root, "evidence");
  const history = path.join(ev, "history");
  const pinsA1 = path.join(root, "dispatch", "MONO-1127-a1", "pins.json");
  const pinsA2 = path.join(root, "dispatch", "MONO-1127-a2", "pins.json");
  fs.mkdirSync(history, { recursive: true });
  fs.mkdirSync(path.dirname(pinsA1), { recursive: true });
  fs.mkdirSync(path.dirname(pinsA2), { recursive: true });
  atomicJson(pinsA1, { worktree: "/wt/1", branch: "mono/mono-1127" });
  atomicJson(pinsA2, { worktree: "/wt/1", branch: "mono/mono-1127" });

  const oldFile = path.join(history, "old-unrelated.json");
  const a1File = path.join(history, "a1-receipt.json");
  const a2File = path.join(history, "a2-receipt.json");
  const a2Dup = path.join(history, "a2-dup.json");
  const head = "a".repeat(40);
  const bindingA1 = { file: pinsA1, digest: "d1" };
  const bindingA2 = { file: pinsA2, digest: "d2" };
  const cidA2 = `preflight-collect:${head}:1`;

  fs.writeFileSync(oldFile, JSON.stringify({ receipt: { producer: REVIEW_PRODUCER, pins: { file: "/other/dispatch/OLD-1-a1/pins.json", digest: "d0" }, collectionId: "preflight-collect:old:1", head } }));
  fs.writeFileSync(a1File, JSON.stringify({ receipt: { producer: REVIEW_PRODUCER, pins: bindingA1, collectionId: `preflight-collect:${head}:1`, head, risk: "standard", critical: null, recordedAt: "2026-12-20T00:00:00Z", review: { spent: true, outcome: "not-converged" } } }));
  fs.writeFileSync(a2File, JSON.stringify({ receipt: { producer: REVIEW_PRODUCER, pins: bindingA2, collectionId: cidA2, head, risk: "standard", critical: null, recordedAt: "2026-12-23T00:00:00Z", review: { spent: true, outcome: "clean" } } }));

  // Simulate realistic timeline via lstatSync: oldFile is 2 days older than pinsA1, a1 is 1 day older than pinsA2.
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const dayNs = 86_400n * 1_000_000_000n;
  const fakeTimes = new Map([
    [oldFile, nowNs - 3n * dayNs],
    [pinsA1, nowNs - 2n * dayNs],
    [a1File, nowNs - 2n * dayNs + 5_000_000_000n],
    [pinsA2, nowNs - 1n * dayNs],
    [a2File, nowNs - 1n * dayNs + 5_000_000_000n],
  ]);
  const origLstat = fs.lstatSync;
  const origRead = fs.readFileSync;
  const readHistoryFiles = [];
  t.mock.method(fs, "lstatSync", (file, opts) => {
    const stat = origLstat.call(fs, file, opts);
    if (!stat || typeof file !== "string") return stat;
    const tNs = fakeTimes.get(file);
    if (tNs === undefined) return stat;
    const isBig = Boolean(opts?.bigint);
    return new Proxy(stat, {
      get(target, prop) {
        if (prop === "mtimeNs" || prop === "ctimeNs" || prop === "birthtimeNs") return isBig ? tNs : Number(tNs);
        if (prop === "mtimeMs" || prop === "ctimeMs" || prop === "birthtimeMs") return Number(tNs) / 1e6;
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
  });
  t.mock.method(fs, "readFileSync", (file, ...rest) => {
    if (typeof file === "string" && file.startsWith(history + path.sep)) readHistoryFiles.push(path.basename(file));
    return origRead.call(fs, file, ...rest);
  });

  // 1. collectionReceiptFiles for a2 reads ONLY a2File (skips oldFile and a1File).
  assert.deepEqual(collectionReceiptFiles(ev, cidA2, bindingA2), [a2File]);
  assert.deepEqual(readHistoryFiles, ["a2-receipt.json"]);

  // 2. spentRounds for a2 hits cache and still skips oldFile and a1File.
  readHistoryFiles.length = 0;
  assert.equal(spentRounds(ev, pinsA2), 1);
  assert.deepEqual(readHistoryFiles, []);

  // 3. sourceReceipts for a1 does ZERO history reads.
  readHistoryFiles.length = 0;
  assert.deepEqual(sourceReceipts(ev, pinsA1, { worktree: "/wt/1", branch: "mono/mono-1127", risk: "standard", critical: null }), []);
  assert.deepEqual(readHistoryFiles, []);

  // 4. sourceReceipts for a2 reads a1File (since pinsA1 floor covers it) and STILL skips oldFile.
  readHistoryFiles.length = 0;
  const sources = sourceReceipts(ev, pinsA2, { worktree: "/wt/1", branch: "mono/mono-1127", risk: "standard", critical: null });
  assert.equal(sources.length, 1);
  assert.equal(sources[0].pins.file, pinsA1);
  assert.deepEqual(readHistoryFiles, ["a1-receipt.json"]);

  // 5. Backdating a newly written duplicate receipt via utimesSync still gets caught because ctime is current.
  fs.writeFileSync(a2Dup, fs.readFileSync(a2File));
  const ancient = new Date("2020-01-01T00:00:00Z");
  fs.utimesSync(a2Dup, ancient, ancient);
  assert.deepEqual(collectionReceiptFiles(ev, cidA2, bindingA2).sort(), [a2Dup, a2File].sort());
  fs.rmSync(a2Dup);

  // 6. Hard-linked old history file is STILL rejected even when older than pinsA2.
  const hardLink = path.join(root, "hard-link.json");
  fs.linkSync(oldFile, hardLink);
  assert.throws(() => collectionReceiptFiles(ev, cidA2, bindingA2), /linked review history receipt/);
  fs.rmSync(hardLink);

  // 7. Missing pins.json falls back cleanly to null (full scan).
  assert.equal(pinsHistoryFloorNs(path.join(root, "dispatch", "MISSING-1-a1", "pins.json")), null);
  assert.equal(receiptHistoryEntries(ev).length, 3);
});

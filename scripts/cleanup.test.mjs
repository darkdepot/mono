import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { removeReviewSessions } from "./cleanup.mjs";
import { reviewSessionsDirectory, reviewSessionStore } from "./review-rounds.mjs";

const BASE = "a".repeat(40), CONTRACT = "c".repeat(64);
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const makeScratch = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const makeScope = (root, name, content) => {
  const dir = path.join(root, name), home = path.join(dir, "codex-home-code-review.noindex");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "state.txt"), "x\n");
  if (content !== undefined) fs.writeFileSync(path.join(dir, "sessions.json"), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
};

test("MONO-1176 removeReviewSessions removes only own real folders and preserves targets and non-matching entries", t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence"), sessionsRoot = reviewSessionsDirectory(evidenceRoot);
  const pinsA1 = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json");
  const pinsA2 = path.join(scratch, "root", "dispatch", "MONO-1-a2", "pins.json");
  const pinsOther = path.join(scratch, "root", "dispatch", "MONO-2-a1", "pins.json");
  const own1 = makeScope(sessionsRoot, "scope-base-1", { pinsFile: pinsA1, base: BASE, contractDigest: CONTRACT, roles: {} });
  const own2 = makeScope(sessionsRoot, "scope-base-2", { pinsFile: pinsA1, base: "b".repeat(40), contractDigest: CONTRACT, roles: {} });
  const outsideFile = path.join(scratch, "outside-auth.json");
  fs.writeFileSync(outsideFile, '{"token":"keep"}\n');
  fs.symlinkSync(outsideFile, path.join(own1, "codex-home-code-review.noindex", "auth.json"));

  const keep = [
    makeScope(sessionsRoot, "other-a2", { pinsFile: pinsA2, roles: {} }),
    makeScope(sessionsRoot, "other-issue", { pinsFile: pinsOther, roles: {} }),
    makeScope(sessionsRoot, "null-pins", { pinsFile: null, roles: {} }),
    makeScope(sessionsRoot, "no-sessions"),
    makeScope(sessionsRoot, "broken-json", "{broken"),
  ];
  const symlinkTarget = path.join(scratch, "external-scope");
  fs.mkdirSync(symlinkTarget, { recursive: true });
  fs.writeFileSync(path.join(symlinkTarget, "sessions.json"), JSON.stringify({ pinsFile: pinsA1, roles: {} }));
  const symlinkChild = path.join(sessionsRoot, "linked-scope");
  fs.symlinkSync(symlinkTarget, symlinkChild);
  const symlinkSessions = makeScope(sessionsRoot, "linked-sessions");
  fs.symlinkSync(path.join(symlinkTarget, "sessions.json"), path.join(symlinkSessions, "sessions.json"));

  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile: pinsA1 }), { removed: 2, failed: [] });
  assert.equal(fs.existsSync(own1), false);
  assert.equal(fs.existsSync(own2), false);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), '{"token":"keep"}\n');
  for (const dir of [...keep, symlinkTarget, symlinkSessions]) assert.equal(fs.existsSync(dir), true, path.basename(dir));
  assert.equal(fs.lstatSync(symlinkChild).isSymbolicLink(), true);
  assert.deepEqual(removeReviewSessions(), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot: "relative", pinsFile: pinsA1 }), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile: "relative/pins.json" }), { removed: 0, failed: [] });
  assert.deepEqual(removeReviewSessions({ evidenceRoot: path.join(scratch, "missing"), pinsFile: pinsA1 }), { removed: 0, failed: [] });
});

test("MONO-1176 removeReviewSessions reports an unremovable folder without throwing and still removes siblings", { skip: isRoot ? "running as root" : false }, t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence"), sessionsRoot = reviewSessionsDirectory(evidenceRoot);
  const pinsA1 = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json");
  const blocked = makeScope(sessionsRoot, "a-blocked", { pinsFile: pinsA1, roles: {} });
  const removable = makeScope(sessionsRoot, "b-removable", { pinsFile: pinsA1, roles: {} });
  fs.chmodSync(blocked, 0o500);
  try {
    const res = removeReviewSessions({ evidenceRoot, pinsFile: pinsA1 });
    assert.equal(res.removed, 1);
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0], /a-blocked/u);
    assert.equal(fs.existsSync(removable), false);
    assert.equal(fs.existsSync(blocked), true);
  } finally { fs.chmodSync(blocked, 0o700); }
});

test("MONO-1176 reviewSessionStore codexHome attributes the folder before first put and keeps put/get working", t => {
  const scratch = makeScratch(t), evidenceRoot = path.join(scratch, "evidence");
  const pinsFile = path.join(scratch, "root", "dispatch", "MONO-1-a1", "pins.json");
  const store = reviewSessionStore(evidenceRoot, { pinsFile, base: BASE, contractDigest: CONTRACT });
  const home = store.codexHome("code-review");
  assert.equal(fs.existsSync(home), true);
  assert.equal(JSON.parse(fs.readFileSync(store.file, "utf8")).pinsFile, pinsFile);
  assert.equal(store.get("code-review"), null);
  store.put("code-review", { sessionId: "sess-1", head: "b".repeat(40) });
  assert.equal(store.get("code-review")?.sessionId, "sess-1");
  assert.equal(store.codexHome("code-review"), home);
  assert.equal(store.get("code-review")?.sessionId, "sess-1");
  assert.deepEqual(removeReviewSessions({ evidenceRoot, pinsFile }), { removed: 1, failed: [] });
  assert.equal(fs.existsSync(store.directory), false);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "./test-fixtures/shard.mjs";
import { readControl, setControl } from "./orchestrator/control.mjs";
import { guard, requireWatcher } from "./orchestrator/launch.mjs";
import { verifyQuiescence } from "./verify-pack-state.mjs";
import { readJson } from "./runtime.mjs";

const controlScript = fileURLToPath(new URL("./orchestrator/control.mjs", import.meta.url));

function scratch(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mono-control-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(...args) {
  return spawnSync(process.execPath, [controlScript, ...args], { encoding: "utf8" });
}

test("MONO-852: control.mjs transitions active, draining/pause, idle, halt/stop with read-back and status", t => {
  const root = scratch(t);

  const init = runCli("active", "--root", root, "--reason", "wave start");
  assert.equal(init.status, 0, init.stderr);
  const active = JSON.parse(init.stdout);
  assert.equal(active.state, "active");
  assert.equal(active.halt, false);
  assert.equal(active.effective, "active");
  assert.equal(active.previous, null);
  assert.equal(active.reason, "wave start");
  assert.equal(readJson(path.join(root, "control.json")).state, "active");

  const paused = JSON.parse(runCli("pause", "--root", root, "--reason", "draining wave").stdout);
  assert.equal(paused.state, "draining");
  assert.equal(paused.halt, false);
  assert.equal(paused.effective, "draining");
  assert.equal(paused.previous, "active");

  const halted = JSON.parse(runCli("stop", "--root", root, "--reason", "pack update").stdout);
  assert.equal(halted.state, "draining");
  assert.equal(halted.halt, true);
  assert.equal(halted.effective, "halt");
  assert.equal(halted.previous, "draining");
  assert.equal(readJson(path.join(root, "control.json")).halt, true);

  const status = JSON.parse(runCli("status", "--root", root).stdout);
  assert.equal(status.effective, "halt");
  assert.equal(status.state, "draining");
  assert.equal(status.halt, true);
  assert.equal(status.reason, "pack update");

  const resumed = JSON.parse(runCli("resume", "--root", root).stdout);
  assert.equal(resumed.state, "active");
  assert.equal(resumed.halt, false);
  assert.equal(resumed.effective, "active");
  assert.equal(resumed.previous, "halt");
  assert.equal(resumed.reason, undefined);

  const idle = JSON.parse(runCli("idle", "--root", root).stdout);
  assert.equal(idle.state, "idle");
  assert.equal(idle.halt, false);
  assert.equal(idle.effective, "idle");
  assert.equal(readControl(root).effective, "idle");
});

test("MONO-852: invalid targets, relative root, and corrupt control.json fail cleanly without modifying disk", t => {
  const root = scratch(t);
  setControl(root, "active");
  const before = fs.readFileSync(path.join(root, "control.json"), "utf8");

  const unknown = runCli("bogus", "--root", root);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /invalid control target/);
  assert.equal(fs.readFileSync(path.join(root, "control.json"), "utf8"), before);

  const relative = runCli("active", "--root", "relative/dir");
  assert.equal(relative.status, 1);
  assert.match(relative.stderr, /absolute --root required/);

  fs.writeFileSync(path.join(root, "control.json"), JSON.stringify({ state: "broken" }));
  const corrupt = runCli("pause", "--root", root);
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stderr, /invalid control\.json state/);
});

test("MONO-852: control.mjs output stays compatible with launch guard, requireWatcher, landing-drain halt, and pack-install quiescence", t => {
  const root = scratch(t);

  setControl(root, "active");
  assert.doesNotThrow(() => guard(root, false));
  assert.doesNotThrow(() => guard(root, true));
  assert.throws(() => requireWatcher(root), /watcher-required/);

  setControl(root, "pause");
  assert.throws(() => guard(root, false), /control state draining refuses spawn/);
  assert.doesNotThrow(() => guard(root, true));

  setControl(root, "idle");
  assert.throws(() => guard(root, false), /control state idle refuses spawn/);
  assert.throws(() => guard(root, true), /control state idle refuses resume/);

  setControl(root, "stop", { reason: "release install" });
  assert.throws(() => guard(root, false), /halt:/);
  assert.throws(() => guard(root, true), /halt:/);
  const disk = readJson(path.join(root, "control.json"));
  assert.equal(disk.halt, true, "landing-drain requireHalt sees halt: true");
  assert.doesNotThrow(() => verifyQuiescence(disk, {}), "pack-install verifyQuiescence accepts control.mjs halt record");
});

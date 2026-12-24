// Records the currently executing test inside a `node --test` worker process so
// `scripts/verify.mjs` can name the stalled test if a step hangs or is cancelled,
// without adding per-test output on normal runs.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { afterEach, beforeEach } from "node:test";

const dir = process.env.MONO_VERIFY_ACTIVE_DIR;
const step = process.env.MONO_VERIFY_ACTIVE_STEP;
if (dir && step && process.env.NODE_TEST_CONTEXT && process.argv[1]) {
  // Nested `node --test` invocations inside tests must not overwrite parent tracking.
  delete process.env.MONO_VERIFY_ACTIVE_DIR;
  delete process.env.MONO_VERIFY_ACTIVE_STEP;
  const recordFile = path.join(dir, `${step}.${process.pid}.json`);
  const file = path.relative(process.cwd(), process.argv[1]) || process.argv[1];
  const active = new Map();
  let last = null;
  let seq = 0;

  const writeState = (test, startedAt = Date.now()) => {
    try {
      fs.writeFileSync(recordFile, JSON.stringify({ step, pid: process.pid, file, test, startedAt }));
    } catch {}
  };
  const clear = () => {
    try { fs.unlinkSync(recordFile); } catch {}
  };

  writeState("(loading)");
  process.on("exit", clear);

  beforeEach((t) => {
    const name = t?.fullName || t?.name || "(unnamed)";
    const key = `${++seq}:${name}`;
    t.__monoActiveKey = key;
    const entry = { name, startedAt: Date.now() };
    active.set(key, entry);
    last = name;
    writeState(entry.name, entry.startedAt);
  });

  afterEach((t) => {
    if (t?.__monoActiveKey) active.delete(t.__monoActiveKey);
    const current = [...active.values()].at(-1);
    if (current) writeState(current.name, current.startedAt);
    else writeState(last ? `(after ${last})` : "(idle)");
  });
}

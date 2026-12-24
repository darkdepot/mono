// Ends a test process as soon as the process that started it is gone.
//
// `node --test` runs every test file in its own child process. When the runner
// is killed (a harness time limit, `kill` of the runner PID, a closed terminal),
// Node does not stop those children: they are reparented to launchd and keep
// running every remaining test, fixture copies and fake CLI installs included.
// On 23.12.2026 such orphans wrote ~137 GB in 86 minutes and the Mac hung.
//
// The check runs in its own Worker thread, so it still fires while the test
// thread is blocked in execFileSync, Atomics.wait or a large fs.cpSync.
// It also stops when the `node --test` runner itself was orphaned, which is
// what happens when a harness kills only the shell around the runner.
// Child processes the test started exit on their own: the Workbench runner
// exits on IPC disconnect and long-lived stubs carry ownerWatchdog.
import { isMainThread, Worker } from 'node:worker_threads';

const KEY = Symbol.for('mono.test.orphanGuard');

const body = `
const { workerData } = require('node:worker_threads');
const { spawnSync } = require('node:child_process');
const { parent, runner } = workerData;
const stop = () => {
  clearInterval(tick);
  try { process.kill(process.pid, 'SIGTERM'); } catch {}
  setTimeout(() => { try { process.kill(process.pid, 'SIGKILL'); } catch {} }, 1000);
};
let beat = 0;
const tick = setInterval(() => {
  if (process.ppid !== parent) return stop();
  // The runner itself was orphaned (its shell was killed): on macOS its
  // parent becomes launchd (1). Checked every 2 s, off the test thread.
  if (runner && ++beat % 8 === 0) {
    const ps = spawnSync('/bin/ps', ['-o', 'ppid=', '-p', String(parent)], { encoding: 'utf8' });
    if (ps.status === 0 && ps.stdout.trim() === '1') stop();
  }
}, 250);
`;

export function startOrphanGuard() {
  if (!isMainThread || globalThis[KEY]) return globalThis[KEY] ?? null;
  const parent = process.ppid;
  // Already detached at start (parent is launchd): nothing to watch.
  if (!Number.isInteger(parent) || parent <= 1) return (globalThis[KEY] = null);
  // Only a `node --test` runner on macOS: there launchd adopts orphans, while a
  // container may legitimately start the runner under PID 1.
  const runner = Boolean(process.env.NODE_TEST_CONTEXT) && process.platform === 'darwin';
  const worker = new Worker(body, { eval: true, workerData: { parent, runner } });
  worker.unref();
  worker.on('error', () => {});
  globalThis[KEY] = worker;
  return worker;
}

startOrphanGuard();
// Tests never read the owner's personal model profiles (MONO-819).
process.env.MONO_MODEL_PROFILES_FILE ??= '/nonexistent/mono-model-profiles.json';

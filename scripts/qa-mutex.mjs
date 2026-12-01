// MONO-529 (finding 8): one host step at a time per task folder qa/<KEY>/. Pass progress files of every build and
// scope of the task and its remark ledger qa/<KEY>/remarks.json are read and written under one mutex: an SQLite
// database qa/<KEY>/host-mutex.db held by a BEGIN IMMEDIATE transaction, the primitive of the simulator seat queue
// (sim-seats.mjs). SQLite serializes the writers, and the system releases the lock when its process dies, so there is
// no lock file to judge dead or take over. The mutex is re-entrant within one process: a settle that moves remarks
// takes it once. The database holds no data; its name never matches a build folder (40 hex characters).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// node:sqlite loads on the first mutex use, so a gate that never takes the mutex (an unconnected product, a kind-less
// build) never needs it. It is experimental on older Node releases: only its ExperimentalWarning is silenced.
const require = createRequire(import.meta.url);
let sqlite;
function database(file) {
  if (!sqlite) {
    const emit = process.emitWarning;
    process.emitWarning = function (warning, ...rest) {
      const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
      if (type === "ExperimentalWarning" && /SQLite/iu.test(String(warning?.message ?? warning))) return;
      return emit.call(process, warning, ...rest);
    };
    try { sqlite = require("node:sqlite"); } finally { process.emitWarning = emit; }
  }
  return new sqlite.DatabaseSync(file);
}

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
export const MUTEX_FILE = "host-mutex.db";
export const MUTEX_BUSY_MS = 60000;
const held = new Set();

// qa/ and qa/<KEY>/ as real folders, created when missing; a symlink is refused.
function taskFolder(root, issue) {
  if (!KEY.test(issue ?? "")) throw new Error("QA mutex: issue key required");
  let dir = fs.realpathSync(root);
  for (const part of ["qa", issue]) {
    dir = path.join(dir, part);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); stat = fs.lstatSync(dir); }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`QA mutex: symlink or non-directory in ${dir}`);
  }
  return dir;
}

// Runs the synchronous `action` while this process holds the mutex of qa/<KEY>/; waits up to `busyMs` for another.
export function withTaskMutex(root, issue, action, { busyMs = MUTEX_BUSY_MS } = {}) {
  const file = path.join(taskFolder(root, issue), MUTEX_FILE);
  if (held.has(file)) return action();
  const db = database(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyMs))}`);
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (/locked|busy/iu.test(error.message)) throw Object.assign(new Error(`QA mutex: qa/${issue}/ is held by another host step (${error.message})`), { code: "QA_MUTEX_BUSY" });
      throw error;
    }
    held.add(file);
    try { return action(); }
    finally { held.delete(file); try { db.exec("ROLLBACK"); } catch {} }
  } finally { db.close(); }
}

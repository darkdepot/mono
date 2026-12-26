// MONO-529 (finding 8): one host step at a time per task folder qa/<KEY>/. Pass progress files of every build and
// scope of the task and its remark ledger qa/<KEY>/remarks.json are read and written under one mutex: an SQLite
// database qa/<KEY>/host-mutex.db held by a BEGIN IMMEDIATE transaction, the primitive of the simulator seat queue
// (sim-seats.mjs). SQLite serializes the writers, and the system releases the lock when its process dies, so there is
// no lock file to judge dead or take over. The mutex is re-entrant within one process: a settle that moves remarks
// takes it once. The database holds no data; its name never matches a build folder (40 hex characters).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { monoHome } from "./mono-home.mjs";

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

// The real folders under root (created when missing); a symlink is refused.
function realFolder(root, parts) {
  let dir;
  try { dir = fs.realpathSync(root); } catch (error) {
    if (error.code === "ENOENT") monoHome();
    throw error;
  }
  for (const part of parts) {
    dir = path.join(dir, part);
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); stat = fs.lstatSync(dir); }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`QA mutex: symlink or non-directory in ${dir}`);
  }
  return dir;
}

function acquire(file, label, busyMs) {
  const db = database(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyMs))}`);
    try { db.exec("BEGIN IMMEDIATE"); }
    catch (error) {
      if (/locked|busy/iu.test(error.message)) throw Object.assign(new Error(`QA mutex: ${label} is held by another host step (${error.message})`), { code: "QA_MUTEX_BUSY" });
      throw error;
    }
    held.add(file);
  } catch (error) { db.close(); throw error; }
  return () => {
    held.delete(file);
    try { db.exec("ROLLBACK"); } catch {}
    db.close();
  };
}

function hold(file, label, action, busyMs) {
  if (held.has(file)) return action();
  const release = acquire(file, label, busyMs);
  try { return action(); }
  finally { release(); }
}

// Runs the synchronous `action` while this process holds the mutex of qa/<KEY>/; waits up to `busyMs` for another.
export function withTaskMutex(root, issue, action, { busyMs = MUTEX_BUSY_MS } = {}) {
  if (!KEY.test(issue ?? "")) throw new Error("QA mutex: issue key required");
  return hold(path.join(realFolder(root, ["qa", issue]), MUTEX_FILE), `qa/${issue}/`, action, busyMs);
}

export function withTaskMutexes(root, issues, action) {
  const keys = [...new Set(issues)].sort();
  const take = index => index === keys.length ? action() : withTaskMutex(root, keys[index], () => take(index + 1));
  return take(0);
}

// The host state qa/state.json: every write of it (qa.mjs state-write, close-polish) and Deploy's read of one snapshot
// from its last QA check through `gh pr merge` run under qa/state-mutex.db. Taken before any task mutex, never inside.
export const STATE_MUTEX_FILE = "state-mutex.db";
export function withStateMutex(root, action, { busyMs = MUTEX_BUSY_MS } = {}) {
  return hold(path.join(realFolder(root, ["qa"]), STATE_MUTEX_FILE), "qa/state.json", action, busyMs);
}

export async function withTerminalRecipeMutex(root, action) {
  const dir = realFolder(root, ["qa"]);
  const release = acquire(path.join(dir, "terminal-recipe-mutex.db"), "terminal QA recipe", 0);
  try { return await action(); }
  finally { release(); }
}

// Splits one test file between processes. MONO_TEST_SHARD="<k>/<n>" keeps the
// top-level tests whose registration index i satisfies i % n === k - 1; unset,
// every test runs. Registration is synchronous on import, so every shard sees
// the same list, and the n shards together run each test exactly once.
// With MONO_TEST_SHARD_REPORT=<dir> each process records the file, its total
// registrations and the ones it kept, so the caller can prove the split
// covered the whole file. Nested tests (t.test) follow their parent.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import * as nodeTest from "node:test";
// A killed test runner must not leave this file running and writing to disk.
import "./orphan-guard.mjs";

function parseShard(value) {
  if (value === undefined || value === "") return null;
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`invalid MONO_TEST_SHARD ${JSON.stringify(value)}`);
  return { k: Number(match[1]), n: Number(match[2]) };
}

const shard = parseShard(process.env.MONO_TEST_SHARD);
const reportDir = process.env.MONO_TEST_SHARD_REPORT;
// The variable is cleared below, so importers must ask this instead of the environment.
export const isShard = shard !== null;
// The split belongs to this process only: a nested node --test or script a
// test starts must run whole and must not write into this process's report.
delete process.env.MONO_TEST_SHARD;
delete process.env.MONO_TEST_SHARD_REPORT;
let total = 0, kept = 0;

if (reportDir) {
  process.on("exit", () => {
    const real = (target) => { try { return fs.realpathSync(target); } catch { return target; } };
    const file = path.relative(real(process.cwd()), real(process.argv[1] ?? "unknown"));
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, `${file.replace(/[^A-Za-z0-9.-]/g, "_")}.${process.pid}.json`),
      JSON.stringify({ file, shard: shard ? `${shard.k}/${shard.n}` : null, total, kept }));
  });
}

const owned = () => {
  const index = total++;
  const mine = !shard || index % shard.n === shard.k - 1;
  if (mine) kept += 1;
  return mine;
};

export function test(...args) {
  if (owned()) return nodeTest.test(...args);
  return undefined;
}

// Splits a script's named sections ({ name, weight, run }) the same way: under
// MONO_TEST_SHARD=k/n the heaviest section goes to the lightest of n bins and
// this process keeps bin k, in the original order. Each section counts as one
// registration in the shard report.
export function shardSections(sections) {
  const names = new Set(sections.map((section) => section.name));
  if (names.size !== sections.length || sections.some((section) => !(section.weight > 0))) throw new Error("sections need unique names and positive weights");
  let mine = new Set(sections.map((section) => section.name));
  if (shard) {
    const bins = Array.from({ length: shard.n }, () => ({ load: 0, names: new Set() }));
    for (const section of [...sections].sort((left, right) => right.weight - left.weight || left.name.localeCompare(right.name))) {
      const bin = bins.reduce((best, candidate) => (candidate.load < best.load ? candidate : best));
      bin.load += section.weight;
      bin.names.add(section.name);
    }
    mine = bins[shard.k - 1].names;
  }
  total += sections.length;
  kept += mine.size;
  return sections.filter((section) => mine.has(section.name));
}

// Atomic JSON write for scratch test fixtures: preserves temp+rename atomicity
// and 0700/0600 modes without global APFS fsync barriers. Production code keeps
// runtime.mjs atomicJson.
export function atomicFixtureJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

export const { before, after, beforeEach, afterEach, mock } = nodeTest;
export default test;

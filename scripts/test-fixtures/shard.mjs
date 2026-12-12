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

function parseShard(value) {
  if (value === undefined || value === "") return null;
  const match = /^([1-9][0-9]*)\/([1-9][0-9]*)$/.exec(value);
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`invalid MONO_TEST_SHARD ${JSON.stringify(value)}`);
  return { k: Number(match[1]), n: Number(match[2]) };
}

const shard = parseShard(process.env.MONO_TEST_SHARD);
const reportDir = process.env.MONO_TEST_SHARD_REPORT;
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

export const { before, after, beforeEach, afterEach, mock } = nodeTest;
export default test;

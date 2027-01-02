import './test-fixtures/decision-home.mjs';
import { envWithoutPackRoot, resolveNativeBin } from './mono-parity.mjs';
const DELIVERY_SKILLS = ['delivery'];
const nativeEnv = resolveNativeBin({ label: 'delivery-runtime' });
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "./test-fixtures/shard.mjs";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
const run = (command, args, cwd, env) => spawnSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const pass = result => { assert.equal(result.status, 0, result.stderr + result.stdout); return result; };

test("standalone read-budget CLI prints diagnostic totals without ceiling warnings, warns on missing inputs, and skips ledger.md", t => {
  if (!nativeEnv.bin) { t.skip(nativeEnv.skipReason); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) write(path.join(root, "skills", skill, "SKILL.md"), "Read now:\n1. `AGENTS.md`\n\nRead when:\n- `missing.md` — optional note.\n- `ledger.md` — runtime state.\n");
  write(path.join(root, "AGENTS.md"), "x".repeat(4096));
  const args = ["read-budget", "--root", root];
  const bare = pass(run(nativeEnv.bin, args, root, envWithoutPackRoot()));
  assert.match(bare.stdout, /^Read budget: \d+ bytes \/ ~[\d.]+ tokens; 2 files$/m);
  assert.match(bare.stdout, /^Deploy: \d+ bytes \/ ~[\d.]+ tokens; 2 files$/m);
  assert.doesNotMatch(bare.stdout, /WARNING|ceiling/);
  assert.match(bare.stderr, /warning:.*missing reading input missing\.md/);
  assert.doesNotMatch(bare.stderr, /ledger\.md/);
  const advisory = pass(run(nativeEnv.bin, [...args, "--advisory"], root, envWithoutPackRoot()));
  assert.equal(advisory.stdout, bare.stdout);
});

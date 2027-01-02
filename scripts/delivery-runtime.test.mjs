import './test-fixtures/decision-home.mjs';
import { DELIVERY_SKILLS } from './read-budget.mjs';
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) write(path.join(root, "skills", skill, "SKILL.md"), "Read now:\n1. `AGENTS.md`\n\nRead when:\n- `missing.md` — optional note.\n- `ledger.md` — runtime state.\n");
  write(path.join(root, "AGENTS.md"), "x".repeat(4096));
  const args = [path.join(checkout, "scripts/read-budget.mjs"), "--root", root];
  const bare = pass(run(process.execPath, args, root));
  assert.match(bare.stdout, /^Read budget: \d+ bytes \/ ~[\d.]+ tokens; 4 files$/m);
  assert.match(bare.stdout, /^Deploy: \d+ bytes \/ ~[\d.]+ tokens; 2 files$/m);
  assert.doesNotMatch(bare.stdout, /WARNING|ceiling/);
  assert.match(bare.stderr, /warning:.*missing reading input missing\.md/);
  assert.doesNotMatch(bare.stderr, /ledger\.md/);
  const advisory = pass(run(process.execPath, [...args, "--advisory"], root));
  assert.equal(advisory.stdout, bare.stdout);
});

test("wave cost independently selects delivery, legacy and ledger metrics", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-cost-sources-"));
  const issue = "MONO-995", reportDir = path.join(root, "reports");
  const dispatch = "- 2026-09-15T10:00:00Z MONO-995 DISPATCHED\n";
  const green = "2026-09-15T10:10:00Z", merge = "2026-09-15T10:20:00Z";
  const deliverFile = path.join(reportDir, `${issue}-mono-deliver.json`), shipFile = path.join(reportDir, `${issue}-mono-ship.json`);
  const marker = "- 2026-09-15T10:30:00Z MONO-995 SHIP GREEN\n- 2026-09-15T10:40:00Z MONO-995 MERGED\n";
  const measure = ({ deliver, ship, ledger = dispatch }) => {
    fs.rmSync(reportDir, { recursive: true, force: true }); fs.mkdirSync(reportDir);
    if (deliver) write(deliverFile, { issue, stage: "mono-deliver", ...deliver });
    if (ship) write(shipFile, { issue, stage: "mono-ship", ...ship });
    write(path.join(root, "ledger.md"), ledger);
    const output = pass(run(process.execPath, [path.join(checkout, "scripts/wave-cost.mjs"), issue, "--root", root], checkout, process.env)).stdout;
    const [data, line] = output.split("\nЦена волны");
    return { data: JSON.parse(data), line };
  };
  try {
    write(path.join(root, "logs", `${issue}-mono-deliver-a1.jsonl`), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) + "\n");
    fs.mkdirSync(reportDir);
    let result = measure({ deliver: { green_at: green, review_rounds: 0 } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.sources.green_pr, deliverFile);
    assert.equal(result.data.review_rounds, 0);
    assert.equal(result.data.review_rounds_source, deliverFile);
    assert.match(result.line, /круги ревью 0/);
    assert.match(result.line, /до слияния н\/д \([^)]+\)/);
    for (const field of ["merged_at", "merge_at"]) {
      result = measure({ deliver: { green_at: green, [field]: merge } });
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.merge, deliverFile);
    }
    result = measure({ deliver: { green_at: green, completed_at: merge }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
    assert.match(result.data.intervals.sources.merge, /^ledger.md:/);
    result = measure({ deliver: { completed_at: green } });
    assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    result = measure({ deliver: { green_at: green, merged_at: merge }, ledger: "" });
    assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    for (const topLevel of [{}, { green_at: "bad", merged_at: "bad", merge_at: "bad" }]) {
      const deliver = { ...topLevel, capsule: { green_at: "2026-09-15T10:01:00Z", merged_at: "2026-09-15T10:02:00Z" }, tests: { merge_at: "2026-09-15T10:03:00Z" } };
      result = measure({ deliver, ship: { green_at: green, merged_at: merge } });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.green_pr, shipFile);
      assert.equal(result.data.intervals.sources.merge, shipFile);
      result = measure({ deliver, ledger: dispatch + marker });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 1800);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
      result = measure({ deliver });
      assert.match(result.line, /до зелёного PR н\/д \([^)]+\), до слияния н\/д \([^)]+\)/);
    }
    result = measure({ ship: { legacy: { green_at: green, merge_at: merge } } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    const legacyForms = [
      { review_rounds: 2 }, { review_rounds: { novel_resolver_rounds: 2 } },
      { notes: "review rounds: 2" }, { tests: { result: "novel_resolver_rounds=2" } },
    ];
    for (const timestamp of ["green_at", "completed_at", "reported_at"]) {
      for (const rounds of legacyForms) {
        result = measure({ ship: { [timestamp]: green, merge_at: merge, ...rounds } });
        assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
        assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
        assert.equal(result.data.review_rounds, 2);
        assert.equal(result.data.review_rounds_source, shipFile);
        assert.equal(result.data.intervals.sources.green_pr, shipFile);
      }
    }
    result = measure({ deliver: { green_at: green, merged_at: merge, review_rounds: 0 }, ship: { green_at: merge, merged_at: "2026-09-15T10:25:00Z", review_rounds: 3 }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    assert.equal(result.data.review_rounds, 0);
    for (const invalid of [undefined, "bad date", 123, null]) {
      result = measure({ deliver: { green_at: invalid, merged_at: merge }, ship: { green_at: green, review_rounds: 2 } });
      assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
      assert.equal(result.data.intervals.sources.green_pr, shipFile);
      assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
      assert.equal(result.data.intervals.sources.merge, deliverFile);
      assert.equal(result.data.review_rounds, 2);
    }
    for (const invalid of [-1, 1.5, "3", { novel_resolver_rounds: 9 }, null]) {
      result = measure({ deliver: { review_rounds: invalid }, ship: { notes: "review rounds: 2" } });
      assert.equal(result.data.review_rounds, 2);
      assert.equal(result.data.review_rounds_source, shipFile);
    }
    result = measure({ deliver: { green_at: "bad", merged_at: "bad", review_rounds: -1 }, ship: { green_at: "bad", merged_at: "bad" }, ledger: dispatch + marker });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 1800);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 2400);
    assert.match(result.line, /круги ревью н\/д \([^)]+\)/);
    result = measure({ ship: { reported_at: merge, completed_at: merge, green_at: green } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    result = measure({ ship: { green_at: "bad", completed_at: green, merged_at: "bad", merge_at: merge, review_rounds: -1, notes: "review rounds: 2" } });
    assert.equal(result.data.intervals.dispatch_to_green_pr.seconds, 600);
    assert.equal(result.data.intervals.dispatch_to_merge.seconds, 1200);
    assert.equal(result.data.review_rounds, 2);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('wave cost ignores newer retired registry reports', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-review-cost-')),issue='MONO-995';
  try {
    write(path.join(root,'logs',`${issue}-mono-deliver-a1.jsonl`),JSON.stringify({type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1}})+'\n');
    write(path.join(root,'consumed',`${issue}-mono-deliver.json`),{issue,stage:'mono-deliver',review_rounds:2});
    write(path.join(root,'reports',`${issue}-registry-retired.json`),{issue,stage:'mono-deliver',retired_at:'2026-09-15T15:34:24Z',review_rounds:999});
    const result=run(process.execPath,[path.join(checkout,'scripts/wave-cost.mjs'),issue,'--root',root,'--evidence-root',path.join(root,'evidence')],checkout,process.env);
    pass(result);const output=JSON.parse(result.stdout.split('\nЦена волны')[0]);
    assert.equal(output.review_rounds,2);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

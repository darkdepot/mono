import './test-fixtures/host-slots-isolation.mjs';
import './test-fixtures/decision-home.mjs';
import { DELIVERY_SKILLS, READ_BUDGET_MAX_BYTES } from './read-budget.mjs';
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

test("standalone read-budget CLI warns without failing on oversized fixtures, missing inputs, and skips state files like ledger.md", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mono-read-budget-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const skill of [...DELIVERY_SKILLS, "deploy"]) write(path.join(root, "skills", skill, "SKILL.md"), "Read now:\n1. `AGENTS.md`\n\nRead when:\n- `missing.md` — optional note.\n- `ledger.md` — runtime state.\n");
  write(path.join(root, "AGENTS.md"), "x".repeat(READ_BUDGET_MAX_BYTES));
  const args = [path.join(checkout, "scripts/read-budget.mjs"), "--root", root];
  const bare = pass(run(process.execPath, args, root));
  assert.match(bare.stdout, /^Read budget: .*WARNING$/m);
  assert.match(bare.stderr, /warning:.*missing reading input missing\.md/);
  assert.doesNotMatch(bare.stderr, /ledger\.md/);
  const advisory = pass(run(process.execPath, [...args, "--advisory"], root));
  assert.match(advisory.stdout, /^Read budget: .*WARNING$/m);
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

test('phase reports keep free-form capsule decisions and warn on deprecated decision-entry fields',async()=>{
  const {validatePhase}=await import('./delivery-state.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mono-phase-report-'));
  const report={issue:'MONO-999',stage:'mono-deliver',attempt:1,packVersion:'test',sourceCommit:'a'.repeat(40),surfaceRevision:4,phase:'code',sequence:1,kind:'phase',head:'b'.repeat(40),linear_mutations_pending:[],capsule:{phase:'code',head:'b'.repeat(40),decisions:[],open_queue:[],writable_roots:[path.join(root,'reports')]}};
  try {
    assert.equal(validatePhase(report),report);
    const started={...report,capsule:{...report.capsule,decisions:['Start: approved package, attempt 1']},review_dispositions:[],behaviour_matrices:[]};
    assert.deepEqual(validatePhase(started),{...report,capsule:started.capsule});
    for(const fields of [{review_dispositions:[{type:'decision',id:'d1'}]},{review_dispositions:{}},{behaviour_matrices:[{type:'matrix',id:'m1'}]},{checkpoint:{confirmedDefects:'one'}},{progress_claim:{progress:'none',evidence:'e',eventIds:['1']}}]) {
      const warns=[],orig=console.warn;
      console.warn=(...args)=>warns.push(args.join(' '));
      try {
        assert.deepEqual(validatePhase({...report,...fields}),report);
        assert.match(warns.join('\n'),/deprecated and ignored/);
      } finally { console.warn=orig; }
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('MONO-601: verifyModelPins handles first-host exception before checking second host for second-voice', async t => {
  const { digest, resolveModelRoutes, resolveRole } = await import('./runtime.mjs');
  const { verifyModelPins } = await import('./gate.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-host-err-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (...args) => pass(run('git', args, root, env)).stdout.trim();
  git('init', '-b', 'main');
  const commitConfig = config => {
    write(path.join(root, '.agents/mono-workflow.config.json'), config);
    git('add', '.');
    git('commit', '--allow-empty', '-m', 'host error fixture');
    return git('rev-parse', 'HEAD');
  };

  // 1. First host (claude-code) throws while second host (codex) matches the pinned second-voice route.
  const anthropic = { id: 'anthropic', endpoint: null, credentialEnv: null };
  const openai = { id: 'openai', endpoint: null, credentialEnv: null };
  const codexOnlyConfig = { models: { roles: { 'second-voice': { provider: anthropic } } } };
  const codexOnlyBase = commitConfig(codexOnlyConfig);
  const codexVoice = resolveModelRoutes(root, codexOnlyBase, 'second-voice', { host: 'codex' });
  assert.doesNotThrow(() => verifyModelPins({ worktree: root, modelRoutes: codexVoice, risk: 'risky', critical: null }, codexOnlyBase));

  // 2. First host throws and second host mismatches: first host name and reason stay visible.
  const tamperedCodex = { ...codexVoice, roles: { ...codexVoice.roles, 'second-voice': { ...codexVoice.roles['second-voice'], effort: 'low' } } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: tamperedCodex, risk: 'risky', critical: null }, codexOnlyBase),
    error => /claude-code/.test(error.message) && /external provider requires credentialEnv/.test(error.message) && /fingerprint mismatch/.test(error.message));

  // 3. First host throws error A (idea-helper on claude-code) and second host throws error B (scout on codex):
  //    second host must not mask the first host's name and reason.
  const bothFailConfig = { models: { roles: { 'idea-helper': { provider: openai }, scout: { provider: anthropic } } } };
  const bothFailBase = commitConfig(bothFailConfig);
  const placeholder = resolveRole('second-voice', {});
  const reviewPlaceholder = { 'code-review': resolveRole('code-review', {}), 'code-review-checker': resolveRole('code-review-checker', {}) };
  const bothFailPins = { base: bothFailBase, configDigest: digest(bothFailConfig), choices: true,
    roles: { 'second-voice': placeholder, ...reviewPlaceholder } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: bothFailPins, risk: 'risky', critical: null }, bothFailBase),
    error => /claude-code/.test(error.message) && /idea-helper/.test(error.message) &&
      /codex/.test(error.message) && /scout/.test(error.message));

  // 4. First host mismatches without error while second host throws: second host name and reason stay visible.
  const secondOnlyFailConfig = { models: { roles: { scout: { provider: anthropic } } } };
  const secondOnlyFailBase = commitConfig(secondOnlyFailConfig);
  const secondOnlyFailPins = { base: secondOnlyFailBase, configDigest: digest(secondOnlyFailConfig), choices: true,
    roles: { 'second-voice': { ...placeholder, effort: 'low' }, ...reviewPlaceholder } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: secondOnlyFailPins, risk: 'risky', critical: null }, secondOnlyFailBase),
    error => /codex/.test(error.message) && /scout/.test(error.message));

  // 5. Both hosts mismatch with no exceptions: original mismatch error stays intact.
  const cleanBase = commitConfig({});
  const cleanPins = resolveModelRoutes(root, cleanBase, 'second-voice');
  const badCleanPins = { ...cleanPins, roles: { ...cleanPins.roles, 'second-voice': { ...cleanPins.roles['second-voice'], effort: 'low' } } };
  assert.throws(() => verifyModelPins({ worktree: root, modelRoutes: badCleanPins, risk: 'risky', critical: null }, cleanBase),
    /^Error: model route fingerprint mismatch: second-voice$|model route fingerprint mismatch: second-voice$/);
});

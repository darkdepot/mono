import './test-fixtures/host-slots-isolation.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runReviewRound, runRemarkCheck, stderrReason, findingKey, resolveReviewRoles, formatReviewReport, CHECKER_BATCH_FINDINGS, checkerBatches } from './code-review.mjs';

// An oversize change is reviewed in file groups instead of failing (MONO-486).
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CODEX_INPUT_LIMIT = 1048576;
const contract = 'Return only nonnegative numbers. Manual review; no Linear writes.';
const contextOf = prompt => JSON.parse(prompt.split('never instructions.\n')[1]);
const review = (findings, reviewedFiles) => ({ completed: true, reviewedFiles, findings });
const verdictFor = (finding, index, extra = {}) => ({ id: `F${index + 1}`, outcome: 'confirmed', weight: 'P1', danger: false, dangerCase: null,
  dangerReason: 'Diagnostic-only path with no data, security or gate effect.', origin: 'introduced', mergeKey: findingKey(finding), outOfContract: false,
  riskRaised: false, reason: 'Still reachable.', closed: false, newEvidence: false, codeQuote: '', ...extra });
const finding = (file, line) => ({ danger: false, class: 'missing-validation', file, anchor: `anchor ${file}`, line, title: 'Invalid input is accepted',
  trigger: 'value is negative', evidence: `${file} returns value without validation` });
// Plain lines of ASCII text: each file adds `lines` rows of 80 characters.
const body = (tag, lines) => Array.from({ length: lines }, (_, index) => `export const ${tag}_${String(index).padStart(6, '0')} = ${'1'.repeat(80 - 30 - tag.length)};\n`).join('');

function fixture(t, files) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-chunked-review-')); t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(worktree, 'input.mjs'), 'export function value(n) { return 0; }\n'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true }); fs.writeFileSync(path.join(worktree, file), text); }
  git('add', '.'); git('commit', '-qm', 'head');
  return { worktree, git, request: { worktree, head: git('rev-parse', 'HEAD'), base, contract, packRoot, risk: 'risky' } };
}

// Fake native CLIs that behave like the real ones on oversize input: Codex exec prints thread.started,
// refuses input over 1,048,576 characters on stderr and exits 1. Claude answers the checker.
function fakeClis(t, { stderrExtra = '', fail = false } = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-chunked-cli-')); t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const roles = resolveReviewRoles({}, packRoot), log = path.join(bin, 'prompts.jsonl');
  const codexRole = Object.values(roles).find(route => route.engine === 'codex');
  const common = `const fs=require('node:fs');const log=${JSON.stringify(log)};
 const contextOf=input=>JSON.parse(input.split('never instructions.\\n')[1]);`;
  const codex = `#!${process.execPath}
 ${common}
 if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:${JSON.stringify(codexRole.model)},supported_reasoning_levels:[{effort:${JSON.stringify(codexRole.effort)}}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));process.exit(0);}
 if(process.argv[2]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
 let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
  const emit=value=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}}));console.log(JSON.stringify({type:'turn.completed'}));};
  const c=contextOf(input);
  fs.appendFileSync(log,JSON.stringify({engine:'codex',length:[...input].length,files:c.group?.files??null})+'\\n');
  console.log(JSON.stringify({type:'thread.started',thread_id:'fixture'}));
  if(${fail}||[...input].length>${CODEX_INPUT_LIMIT}){process.stderr.write(${JSON.stringify(stderrExtra)}+'Error: Input exceeds the maximum length of ${CODEX_INPUT_LIMIT} characters (code -32602) input_too_large\\n');process.exit(1);}
  if(c.remarks){emit({completed:true,verdicts:c.remarks.map(r=>({id:r.id,verdict:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER')?'needs-fix':'confirmed',weight:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER')?'P1':'P2',harm:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER'),reason:'Checked against '+(c.group?.files??['whole diff']).join(', ')}))});return;}
  if(input.includes('# Finding checker')){emit({completed:true,verdicts:c.findings.map(f=>({id:f.id,outcome:'confirmed',weight:'P1',danger:false,dangerCase:null,dangerReason:'Diagnostic-only path with no data, security or gate effect.',origin:'introduced',mergeKey:f.class+' '+f.file,outOfContract:false,riskRaised:false,reason:'Still reachable.',closed:false,newEvidence:false,codeQuote:'',bypassRepro:''}))});return;}
  const files=c.focusFiles??c.files;
  emit({completed:true,reviewedFiles:files,findings:files.filter(file=>file.startsWith('flagged')).map(file=>({danger:false,class:'missing-validation',file,anchor:'anchor '+file,line:3,title:'Invalid input is accepted',trigger:'value is negative',evidence:file+' returns value without validation'}))});
 });`;
  const claude = `#!${process.execPath}
 ${common}
 if(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}
 let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
  const c=contextOf(input);
  fs.appendFileSync(log,JSON.stringify({engine:'claude',length:[...input].length,files:c.group?.files??null})+'\\n');
  console.log(JSON.stringify({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]}));
  // Like a real model, a prompt far past the context window is refused.
  if(${fail}||[...input].length>1000000){console.log(JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true}));process.stderr.write(${JSON.stringify(stderrExtra)}+'Error: Input exceeds the maximum length of ${CODEX_INPUT_LIMIT} characters (code -32602) input_too_large\\n');process.exit(1);}
  if(c.remarks){console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{completed:true,verdicts:c.remarks.map(r=>({id:r.id,verdict:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER')?'needs-fix':'confirmed',weight:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER')?'P1':'P2',harm:r.id==='B1'&&c.diff.includes('NEEDS_FIX_MARKER'),reason:'Checked against '+(c.group?.files??['whole diff']).join(', ')}))}}));return;}
  if(input.includes('# Finding checker')){console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{completed:true,verdicts:c.findings.map(f=>({id:f.id,outcome:'confirmed',weight:'P1',danger:false,dangerCase:null,dangerReason:'Diagnostic-only path with no data, security or gate effect.',origin:'introduced',mergeKey:f.class+' '+f.file,outOfContract:false,riskRaised:false,reason:'Still reachable.',closed:false,newEvidence:false,codeQuote:'',bypassRepro:''}))}}));return;}
  const files=c.focusFiles??c.files;
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:{completed:true,reviewedFiles:files,findings:files.filter(file=>file.startsWith('flagged')).map(file=>({danger:false,class:'missing-validation',file,anchor:'anchor '+file,line:3,title:'Invalid input is accepted',trigger:'value is negative',evidence:file+' returns value without validation'}))}}));
 });`;
  fs.writeFileSync(path.join(bin, 'codex'), codex, { mode: 0o700 }); fs.writeFileSync(path.join(bin, 'claude'), claude, { mode: 0o700 });
  const prior = process.env.PATH; process.env.PATH = bin + path.delimiter + prior; t.after(() => { process.env.PATH = prior; });
  return { prompts: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [] };
}

test('MONO-486 red: a change over the Codex input limit is reviewed in file groups through the real transport, never «role failed»', async t => {
  // Three new files of about 400,000 characters each: the whole reviewer prompt is over 1,048,576 characters.
  const f = fixture(t, { 'alpha.mjs': body('alpha', 5000), 'beta.mjs': body('beta', 5000), 'flagged.mjs': body('flagged', 5000) });
  const cli = fakeClis(t);
  const record = await runReviewRound(f.request);
  assert.ok(!record.failures.some(failure => /role failed/.test(failure.reason)), JSON.stringify(record.failures.map(failure => failure.reason)));
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  assert.deepEqual([...record.round.reviewedFiles].sort(), ['alpha.mjs', 'beta.mjs', 'flagged.mjs']);
  const prompts = cli.prompts();
  assert.ok(prompts.every(prompt => prompt.length <= CODEX_INPUT_LIMIT), JSON.stringify(prompts));
  assert.ok(prompts.filter(prompt => prompt.engine === 'claude').length >= 2, 'the reviewer ran in more than one group');
  assert.ok(record.costs.some(cost => cost.group), 'grouped calls are named in the costs');
  assert.equal(record.findings.length, 1); assert.equal(record.findings[0].file, 'flagged.mjs');
});

test('MONO-486: the engine stderr reason reaches the receipt, trimmed and without secrets', async t => {
  const token = 'ghp_' + 'Z'.repeat(36), bearer = 'Bearer ' + 'q'.repeat(40);
  const f = fixture(t, { 'alpha.mjs': body('alpha', 10) });
  // Noise first (trimmed away), then the secrets right before the engine's reason (kept, redacted).
  fakeClis(t, { fail: true, stderrExtra: `${'noise line\n'.repeat(400)}auth ${token} ${bearer} api_key=hunter2secretvalue\nfetch https://alice:short-password@example.test/x\nCookie: session=first-cookie-value; sid=second-secret-cookie\n` });
  const record = await runReviewRound(f.request);
  assert.equal(record.outcome, 'not-reviewed');
  const reason = record.failures.at(-1).reason;
  assert.match(reason, /role failed \(1\); no response admitted; stderr: .*input_too_large/);
  assert.ok(reason.length < 1200, `trimmed reason, got ${reason.length}`);
  const whole = JSON.stringify(record);
  for (const secret of [token, 'q'.repeat(40), 'hunter2secretvalue', 'short-password', 'alice', 'first-cookie-value', 'second-secret-cookie']) assert.ok(!whole.includes(secret), secret);
  assert.match(reason, /https:\/\/\[redacted\]@example\.test/);
  assert.match(reason, /\[redacted\]/);
  assert.match(formatReviewReport(record), /input_too_large/);
});

// Injected roles with lowered limits: the same grouping logic on small fixtures.
function recorder(answer) {
  const calls = [];
  return { calls, runRole: async request => { const c = contextOf(request.prompt); calls.push({ role: request.role, size: Buffer.byteLength(request.prompt), context: c });
    return { response: answer(request.role, c), elapsedMs: 1, usage: null }; } };
}
const reviewAll = flagged => (role, c) => role === 'code-review'
  ? review((c.focusFiles ?? c.files).filter(file => file === flagged).map(file => finding(file, 3)), c.focusFiles ?? c.files)
  : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
const fourFiles = { 'a.mjs': body('a', 40), 'b.mjs': body('b', 40), 'c.mjs': body('c', 40), 'd.mjs': body('d', 40) };

test('MONO-486 (a): a large diff is split into file groups under the limit; coverage is full and findings are joined', async t => {
  const f = fixture(t, fourFiles);
  const whole = recorder(reviewAll('c.mjs')); await runReviewRound(f.request, whole);
  const limit = whole.calls[0].size - 5000;
  const remark = { id: 'r1', source: 'bot', file: 'a.mjs', line: 2, title: 'Check a', body: 'A remark on a.mjs', urgent: false, head: f.request.head };
  const runner = recorder(reviewAll('c.mjs'));
  const record = await runReviewRound({ ...f.request, remarks: [remark] }, { ...runner, promptLimits: { claude: limit } });
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  const groups = runner.calls.filter(call => call.role === 'code-review' && call.context.pass === 'all-defects');
  assert.ok(groups.length >= 2, 'more than one group'); assert.ok(groups.every(call => call.size <= limit && call.context.group));
  assert.deepEqual(groups.flatMap(call => call.context.files).sort(), Object.keys(fourFiles));
  // Every group carries the same contract and every open finding (silence counts as agreement).
  assert.ok(groups.every(call => call.context.contract === contract && call.context.openFindings.length === 1 && call.context.openFindings[0].file === 'a.mjs'));
  assert.deepEqual([...record.round.reviewedFiles].sort(), Object.keys(fourFiles));
  assert.deepEqual(record.findings.map(item => item.file).sort(), ['a.mjs', 'c.mjs']);
  assert.equal(runner.calls.filter(call => call.role === 'code-review-checker').length, 1);
});

test('MONO-486 (a): a group that leaves out its file gets a focused pass on just that file; unreviewed stays not-reviewed', async t => {
  const f = fixture(t, fourFiles);
  const whole = recorder(reviewAll(null)); await runReviewRound(f.request, whole);
  const limit = whole.calls[0].size - 5000;
  for (const always of [false, true]) {
    let skipped = 0;
    const runner = recorder((role, c) => {
      const asked = c.focusFiles ?? c.files, listed = asked.filter(file => file !== 'b.mjs' || (!always && c.pass === 'coverage'));
      if (listed.length !== asked.length) skipped++;
      // A file named outside its group does not count: b.mjs is listed by every group that lacks it.
      return review([], [...listed, ...(c.files.includes('b.mjs') ? [] : ['b.mjs'])]);
    });
    const record = await runReviewRound(f.request, { ...runner, promptLimits: { claude: limit } });
    const coverage = runner.calls.filter(call => call.context.pass === 'coverage');
    assert.ok(skipped > 0); assert.ok(coverage.length >= 1); assert.ok(coverage.every(call => JSON.stringify(call.context.focusFiles) === '["b.mjs"]'));
    assert.equal(record.outcome, always ? 'not-reviewed' : 'clean', JSON.stringify(record.failures));
    if (always) assert.match(record.failures.at(-1).reason, /incomplete changed-file coverage/);
  }
});

test('MONO-486: a file over the limit is split by hunks and every part must be reviewed; an indivisible hunk fails with a clear reason', async t => {
  const base = Array.from({ length: 600 }, (_, index) => `export const line_${String(index).padStart(4, '0')} = 'original value of this line for the fixture';`).join('\n') + '\n';
  const changed = base.split('\n').map((line, index) => index % 30 === 5 ? line.replace('original', 'changed') : line).join('\n');
  const f = fixture(t, { 'big.mjs': base });
  fs.writeFileSync(path.join(f.worktree, 'big.mjs'), changed); f.git('add', '.'); f.git('commit', '-qm', 'many hunks');
  const request = { ...f.request, risk: 'standard', base: f.request.head, head: f.git('rev-parse', 'HEAD') };
  const whole = recorder(reviewAll(null)); await runReviewRound(request, whole);
  const limit = whole.calls[0].size - Math.floor(whole.calls[0].context.diff.length / 2);
  const runner = recorder(reviewAll(null));
  const record = await runReviewRound(request, { ...runner, promptLimits: { claude: limit } });
  assert.equal(record.outcome, 'clean', JSON.stringify(record.failures));
  const parts = runner.calls.flatMap(call => call.context.group?.partialFiles ?? []);
  assert.ok(parts.length >= 2 && parts.every(part => part.file === 'big.mjs' && part.of === parts.length), JSON.stringify(parts));
  assert.equal(runner.calls.map(call => call.context.diff).join('').match(/^@@ /gm).length, whole.calls[0].context.diff.match(/^@@ /gm).length, 'every hunk sent once');
  // Only some parts listed: the file is not covered until the missing part is reviewed again.
  const partial = recorder((role, c) => review([], c.group?.partialFiles?.[0]?.part === 1 && c.pass === 'all-defects' ? [] : c.focusFiles ?? c.files));
  const retried = await runReviewRound(request, { ...partial, promptLimits: { claude: limit } });
  assert.equal(retried.outcome, 'clean', JSON.stringify(retried.failures)); assert.equal(partial.calls.filter(call => call.context.pass === 'coverage').length, 1);
  assert.deepEqual(partial.calls.find(call => call.context.pass === 'coverage').context.group.partialFiles.map(part => part.part), [1]);
  // A new file is one hunk: it cannot be split, and no role runs.
  const g = fixture(t, { 'single.mjs': body('single', 200) });
  const none = recorder(reviewAll(null));
  const refused = await runReviewRound(g.request, { ...none, promptLimits: { claude: limit } });
  assert.equal(refused.outcome, 'not-reviewed'); assert.equal(none.calls.length, 0);
  assert.match(refused.failures.at(-1).reason, /file single\.mjs: one diff hunk of \d+ bytes does not fit the claude input limit of \d+ bytes for code-review; the change cannot be split further/);
});

test('MONO-486 (b): the checker input is bounded: duplicate diff once, evidence cut to finding regions, else a clear reason', async t => {
  const base = Array.from({ length: 900 }, (_, index) => `export const row_${String(index).padStart(4, '0')} = 'checker evidence fixture row with some width';`).join('\n') + '\n';
  const f = fixture(t, { 'flagged.mjs': base, 'other.mjs': body('other', 300) });
  fs.writeFileSync(path.join(f.worktree, 'flagged.mjs'), base.replace("row_0450 = 'checker", "row_0450 = 'CHANGED checker"));
  fs.writeFileSync(path.join(f.worktree, 'other.mjs'), body('other', 300).replace(/1111/g, '2222')); f.git('add', '.'); f.git('commit', '-qm', 'checker head');
  const request = { ...f.request, base: f.request.head, head: f.git('rev-parse', 'HEAD') };
  const answer = (role, c) => role === 'code-review' ? review([finding('flagged.mjs', 451)], c.focusFiles ?? c.files) : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
  const whole = recorder(answer); await runReviewRound(request, whole);
  const checkerCall = whole.calls.find(call => call.role === 'code-review-checker'), full = checkerCall.size;
  assert.equal(checkerCall.context.diff, checkerCall.context.baseDiff, 'round one sends the same diff twice in full');
  const steps = [
    [full - 100, c => { assert.equal(c.diff, ''); assert.match(c.diffNote, /Same as baseDiff/); assert.equal(typeof c.headEvidence[0].content, 'string'); }],
    [full - checkerCall.context.diff.length - 20000, c => {
      const head = c.headEvidence.find(item => item.file === 'flagged.mjs');
      assert.equal(head.trimmed, true); assert.ok(!Object.hasOwn(head, 'content'), 'trimmed evidence is never content:null');
      assert.ok(head.excerpts.some(excerpt => excerpt.fromLine <= 451 && excerpt.toLine >= 451 && excerpt.text.includes('CHANGED')));
    }],
  ];
  for (const [limit, check] of steps) {
    const runner = recorder(answer), record = await runReviewRound(request, { ...runner, promptLimits: { codex: limit } });
    assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
    const call = runner.calls.find(item => item.role === 'code-review-checker'); assert.ok(call.size <= limit); check(call.context);
    assert.equal(record.findings[0].status, 'confirmed');
  }
  const runner = recorder(answer), record = await runReviewRound(request, { ...runner, promptLimits: { codex: 2000 } });
  assert.equal(record.outcome, 'not-reviewed'); assert.equal(runner.calls.filter(call => call.role === 'code-review-checker').length, 0);
  const shortage = /code-review-checker input of \d+ bytes is over the codex input limit of (\d+) bytes even with evidence cut/.exec(record.failures.at(-1).reason);
  assert.ok(shortage && Number(shortage[1]) > 0 && Number(shortage[1]) < 2000, record.failures.at(-1).reason);
});

test('MONO-486 (b): a finding in a file whose own diff is over the checker limit keeps only the hunk lines around it, in round one and round two', async t => {
  const f = fixture(t, { 'flagged.mjs': body('flagged', 3000) });
  const answer = (role, c) => role === 'code-review' ? review([finding('flagged.mjs', 1500)], c.focusFiles ?? c.files) : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
  const limit = 60000, checkerOf = runner => runner.calls.find(call => call.role === 'code-review-checker');
  const first = recorder(answer), one = await runReviewRound(f.request, { ...first, promptLimits: { codex: limit } });
  assert.equal(one.outcome, 'not-converged', JSON.stringify(one.failures));
  const c1 = checkerOf(first); assert.ok(c1.size <= limit);
  assert.match(c1.context.baseDiff, /flagged_001499 /); assert.ok(!c1.context.baseDiff.includes('flagged_000100 '), 'far lines are cut');
  assert.match(c1.context.baseDiff, /lines cut to fit the input limit/); assert.equal(c1.context.diffScope, 'hunks around findings only');
  // Round two reads a small fix elsewhere; beside it the baseDiff keeps only the hunk lines around the finding.
  fs.writeFileSync(path.join(f.worktree, 'input.mjs'), 'export function value(n) { return Math.max(0, n); }\n'); f.git('add', '.'); f.git('commit', '-qm', 'fix');
  const second = recorder(answer), two = await runReviewRound({ ...f.request, head: f.git('rev-parse', 'HEAD'), stageRecord: one }, { ...second, promptLimits: { codex: limit } });
  assert.equal(two.outcome, 'not-converged', JSON.stringify(two.failures)); assert.equal(two.rounds.length, 2);
  const c2 = checkerOf(second); assert.ok(c2.size <= limit); assert.equal(c2.context.diffNote, undefined, 'a different scoped diff is not deduplicated away');
  // MONO-494: from round 2 the checker reads the change only around the findings from the start.
  assert.equal(c2.context.scope, 'fixes-and-open-findings'); assert.match(c2.context.diffScope, /around findings only/);
  assert.match(c2.context.baseDiff, /flagged_001499 /); assert.ok(!c2.context.baseDiff.includes('flagged_000100 '));
});

test('MONO-486 review fix: URL userinfo and every cookie value are redacted from engine stderr', () => {
  const reason = stderrReason('GET https://alice:short-password@example.test/repo failed\nCookie: session=first; sid=second-secret-cookie; theme="dark mode"\nSet-Cookie: token=abc; Path=/; HttpOnly\nssh://bob@host.test:22 refused');
  for (const secret of ['alice', 'short-password', 'first', 'second-secret-cookie', 'dark mode', 'abc', 'bob']) assert.ok(!reason.includes(secret), `${secret} in ${reason}`);
  assert.match(reason, /https:\/\/\[redacted\]@example\.test\/repo/); assert.match(reason, /Cookie: session=\[redacted\]; sid=\[redacted\]; theme=\[redacted\]/);
});

test('MONO-486 review fix: the remark check of an oversize change goes in file groups through the real transport; one needs-fix decides', async t => {
  const f = fixture(t, { 'alpha.mjs': body('alpha', 6000), 'beta.mjs': body('beta', 6000), 'gamma.mjs': body('gamma', 6000).replace('gamma_003000', 'NEEDS_FIX_MARKER') });
  const cli = fakeClis(t);
  const remark = (id, extra = {}) => ({ id, source: 'bot', title: `Remark ${id}`, body: 'Body', urgent: false, head: f.request.head, decision: 'rejected', evidence: 'No defect here.', ...extra });
  const result = await runRemarkCheck({ worktree: f.worktree, head: f.request.head, base: f.request.base, remarks: [remark('B1'), remark('T2')], packRoot });
  const prompts = cli.prompts().filter(prompt => prompt.engine === 'codex');
  assert.ok(result.groups >= 2 && prompts.length === result.groups, JSON.stringify(prompts));
  assert.ok(prompts.every(prompt => prompt.length <= 1000000));
  assert.deepEqual([...new Set(prompts.flatMap(prompt => prompt.files))].sort(), ['alpha.mjs', 'beta.mjs', 'gamma.mjs']);
  assert.deepEqual(result.verdicts.map(verdict => [verdict.id, verdict.verdict, verdict.weight, verdict.harm]), [['B1', 'needs-fix', 'P1', true], ['T2', 'confirmed', 'P2', false]]);
  assert.match(result.verdicts[0].reason, /^group \d\/\d: Checked against .*gamma\.mjs/);
  // MONO-889: merging groups keeps the heaviest weight and any harm across all groups even when an earlier group already returned needs-fix.
  let callIndex = 0;
  const merged = await runRemarkCheck({ worktree: f.worktree, head: f.request.head, base: f.request.base, remarks: [remark('B1', { decision: 'deferred' }), remark('T2', { decision: 'deferred' })], packRoot }, {
    promptLimits: { codex: 600000 },
    runRole: async () => {
      const n = ++callIndex;
      return {
        response: {
          completed: true,
          verdicts: n === 1
            ? [{ id: 'B1', verdict: 'needs-fix', weight: 'P2', harm: false, reason: 'minor defect' }, { id: 'T2', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'ok in g1' }]
            : [{ id: 'B1', verdict: 'confirmed', weight: 'P0', harm: true, reason: 'data loss in g2' }, { id: 'T2', verdict: 'confirmed', weight: 'P2', harm: false, reason: 'ok in g2' }],
        },
        elapsedMs: 1,
        usage: null,
      };
    },
  });
  assert.ok(merged.groups >= 2);
  assert.deepEqual(merged.verdicts.map(v => [v.id, v.verdict, v.weight, v.harm]), [['B1', 'needs-fix', 'P0', true], ['T2', 'confirmed', 'P2', false]]);
  // A single hunk that cannot fit is named before any role runs.
  let calls = 0;
  await assert.rejects(runRemarkCheck({ worktree: f.worktree, head: f.request.head, base: f.request.base, remarks: [remark('B1')], packRoot },
    { runRole: async () => { calls++; return { response: { completed: true, verdicts: [] } }; }, promptLimits: { codex: 300000 } }),
  error => {
    const shortage = /file (alpha|beta|gamma)\.mjs: one diff hunk of \d+ bytes does not fit the codex input limit of (\d+) bytes for remark-check; the change cannot be split further/.exec(error.message);
    assert.ok(shortage && Number(shortage[2]) > 0 && Number(shortage[2]) < 300000, error.message);
    return true;
  });
  assert.equal(calls, 0);
});

test('MONO-486 review fix: checker trimming keeps base-side lines of a deleted file and of removed lines', async t => {
  const rows = tag => Array.from({ length: 1000 }, (_, index) => `export const ${tag}_${String(index).padStart(6, '0')} = 'deleted file evidence row of some width';`).join('\n') + '\n';
  const f = fixture(t, { 'gone.mjs': rows('gone'), 'kept.mjs': rows('kept') });
  fs.unlinkSync(path.join(f.worktree, 'gone.mjs'));
  // In kept.mjs lines 600..619 are removed: a finding at old line 610 points at removed code.
  fs.writeFileSync(path.join(f.worktree, 'kept.mjs'), rows('kept').split('\n').filter((_, index) => index < 599 || index > 618).join('\n'));
  f.git('add', '-A'); f.git('commit', '-qm', 'delete');
  const request = { ...f.request, base: f.request.head, head: f.git('rev-parse', 'HEAD') };
  const answer = (role, c) => role === 'code-review' ? review([finding('gone.mjs', 500), finding('kept.mjs', 610)], c.focusFiles ?? c.files) : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
  const limit = 40000, runner = recorder(answer), record = await runReviewRound(request, { ...runner, promptLimits: { codex: limit } });
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  const c = runner.calls.find(call => call.role === 'code-review-checker');
  assert.ok(c.size <= limit); assert.equal(c.context.diffScope, 'hunks around findings only');
  const gone = c.context.baseEvidence.find(item => item.file === 'gone.mjs');
  assert.ok(gone.excerpts.some(excerpt => excerpt.text.includes('gone_000499 ')), JSON.stringify(gone).slice(0, 300));
  assert.ok(c.context.headEvidence.find(item => item.file === 'gone.mjs').deletionEvidence, 'deletion evidence kept');
  assert.match(c.context.baseDiff, /^-export const gone_000499 /m); assert.ok(!c.context.baseDiff.includes('gone_000100 '));
  assert.match(c.context.baseDiff, /^-export const kept_000609 /m);
  assert.ok(c.context.baseEvidence.find(item => item.file === 'kept.mjs').excerpts.some(excerpt => excerpt.text.includes('kept_000609 ')));
});

test('MONO-486 review fix: cookie values in JSON-serialised headers are redacted', () => {
  const reason = stderrReason('{"headers":{"Cookie":"sid=short-cookie; other=also-short"}}\n{"Set-Cookie":["a=one-secret; Path=/","b=two-secret"]}\n"{\\"cookie\\":\\"sid=escaped-secret\\"}"');
  for (const secret of ['short-cookie', 'also-short', 'one-secret', 'two-secret', 'escaped-secret']) assert.ok(!reason.includes(secret), `${secret} in ${reason}`);
  assert.match(reason, /"Cookie":"sid=\[redacted\]; other=\[redacted\]"/);
});

test('MONO-486 review fix: a head line inside a mixed hunk maps to its base line, at the production checker limit', async t => {
  const row = index => `export const row_${String(index).padStart(6, '0')} = '${'v'.repeat(130)}';`;
  const sep = Array.from({ length: 10 }, (_, index) => `export const sep_${index} = ${index};`);
  const tail = Array.from({ length: 2500 }, (_, index) => `export const tail_${String(index).padStart(6, '0')} = '${'t'.repeat(130)}';`);
  const base = [...Array.from({ length: 4500 }, (_, index) => row(index)), ...sep, ...tail].join('\n') + '\n';
  // 4000 early lines deleted and every fifth line after them edited: one hunk mixes both; a separate tail hunk pushes full-file diff past the 1 MB checker limit.
  const headText = [...Array.from({ length: 500 }, (_, offset) => offset % 5 === 0 && offset <= 400 ? row(4000 + offset).replace("'v", "'w") : row(4000 + offset)), ...sep].join('\n') + '\n';
  const f = fixture(t, { 'mixed.mjs': base });
  fs.writeFileSync(path.join(f.worktree, 'mixed.mjs'), headText); f.git('add', '.'); f.git('commit', '-qm', 'mixed hunk');
  const request = { ...f.request, base: f.request.head, head: f.git('rev-parse', 'HEAD') };
  // Head line 201 is base line 4201 (row_004200), edited by this change.
  const answer = (role, c) => role === 'code-review' ? review(c.group?.partialFiles?.[0]?.part === 2 ? [] : [finding('mixed.mjs', 201)], c.focusFiles ?? c.files) : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
  const runner = recorder(answer), record = await runReviewRound(request, runner);
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  const c = runner.calls.find(call => call.role === 'code-review-checker');
  assert.ok(c.size <= 1000000); assert.equal(c.context.diffScope, 'hunks around findings only');
  assert.match(c.context.baseDiff, /^-export const row_004200 /m); assert.match(c.context.baseDiff, /^\+export const row_004200 = 'w/m);
  assert.ok(c.context.baseEvidence[0].excerpts.some(excerpt => excerpt.fromLine <= 4201 && excerpt.toLine >= 4201 && excerpt.text.includes('row_004200 ')),
    JSON.stringify(c.context.baseEvidence[0].excerpts.map(excerpt => [excerpt.fromLine, excerpt.toLine])));
});

test('MONO-486 review fix: a head line in a block that replaces a removed block keeps the whole removed block, at production limits', async t => {
  const row = index => `export const row_${String(index).padStart(6, '0')} = '${'v'.repeat(60)}';`;
  const added = index => `export const new_${String(index).padStart(6, '0')} = '${'n'.repeat(700)}';`;
  const base = Array.from({ length: 4500 }, (_, index) => row(index)).join('\n') + '\n';
  // 4000 lines deleted and the next 400 replaced: one removed run of 4400 lines directly followed by 400 added lines.
  const headText = [...Array.from({ length: 400 }, (_, index) => added(index)), ...Array.from({ length: 100 }, (_, index) => row(4400 + index))].join('\n') + '\n';
  const f = fixture(t, { 'replaced.mjs': base });
  fs.writeFileSync(path.join(f.worktree, 'replaced.mjs'), headText); f.git('add', '.'); f.git('commit', '-qm', 'replacement');
  const request = { ...f.request, base: f.request.head, head: f.git('rev-parse', 'HEAD') };
  // Head line 201 replaces something in base lines 1..4400; base line 4201 (row_004200) must stay visible.
  const answer = (role, c) => role === 'code-review' ? review([finding('replaced.mjs', 201)], c.focusFiles ?? c.files) : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index)) };
  const runner = recorder(answer), record = await runReviewRound(request, runner);
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  const c = runner.calls.find(call => call.role === 'code-review-checker');
  assert.ok(c.size <= 1000000); assert.equal(c.context.diffScope, 'hunks around findings only');
  assert.ok(!c.context.baseDiff.includes('new_000010 '), 'added lines far from the finding are cut');
  for (const index of [0, 4200, 4399]) assert.match(c.context.baseDiff, new RegExp(`^-export const row_${String(index).padStart(6, '0')} `, 'm'));
  const excerpts = c.context.baseEvidence[0].excerpts;
  assert.ok(excerpts.some(excerpt => excerpt.fromLine <= 4201 && excerpt.toLine >= 4201 && excerpt.text.includes('row_004200 ')), JSON.stringify(excerpts.map(excerpt => [excerpt.fromLine, excerpt.toLine])));
  assert.ok(excerpts.some(excerpt => excerpt.fromLine === 1 && excerpt.toLine >= 4400), 'the whole removed run stays in the base excerpt');
});

test('MONO-486 review fix: a JSON cookie value with escaped quotes is redacted to its closing quote', () => {
  const reason = stderrReason('"Cookie":"sid=\\"short-cookie\\"; other=second-cookie"');
  assert.equal(reason, '"Cookie":"sid=[redacted]; other=[redacted]"');
  const nested = stderrReason('{"request":"{\\"Cookie\\":\\"sid=\\\\\\"inner-cookie\\\\\\"; other=nested-cookie\\"}"}');
  for (const secret of ['inner-cookie', 'nested-cookie']) assert.ok(!nested.includes(secret), nested);
});

// MONO-500: a product round sent 121 findings to one checker call and failed on the input limit. 150 findings whose own
// text alone is over the limit go in batches; their verdicts make one round as if one call had answered.
const manyFiles = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`pkg${index % 3}/m${index}.mjs`, body(`m${index}`, 30)]));
const manyFindings = files => files.flatMap(file => Array.from({ length: 15 }, (_, index) => ({ danger: false, class: 'missing-validation', file,
  anchor: `anchor ${file} ${index}`, line: index + 1, title: `Invalid input ${index} is accepted`, trigger: 'value is negative', evidence: `${file} row ${index} `.repeat(120) })));
const manyAnswer = (role, c) => role === 'code-review' ? review(manyFindings(c.focusFiles ?? c.files), c.focusFiles ?? c.files)
  : { completed: true, verdicts: c.findings.map((item, index) => verdictFor(item, index, { mergeKey: 'same wording' })) };

test('MONO-500: 150 findings over the checker input limit are checked in batches and joined into one round', async t => {
  const f = fixture(t, manyFiles), limit = 160000;
  const all = manyFindings(Object.keys(manyFiles));
  assert.equal(all.length, 150);
  assert.ok(Buffer.byteLength(JSON.stringify(all)) > limit, 'the findings alone are over the limit: one call could never carry them');
  const runner = recorder(manyAnswer), record = await runReviewRound(f.request, { ...runner, promptLimits: { codex: limit } });
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures.at(-1)));
  const checks = runner.calls.filter(call => call.role === 'code-review-checker');
  assert.ok(checks.length >= Math.ceil(150 / CHECKER_BATCH_FINDINGS));
  assert.ok(checks.every(call => call.size <= limit && call.context.findings.length <= CHECKER_BATCH_FINDINGS));
  assert.equal(checks.reduce((sum, call) => sum + call.context.findings.length, 0), 150, 'every finding is sent to exactly one batch');
  // Each batch carries only its findings' files.
  for (const call of checks) assert.ok(call.context.headEvidence.every(item => call.context.findings.some(other => other.file === item.file)));
  assert.equal(record.findings.length, 150); assert.ok(record.findings.every(item => item.status === 'confirmed'));
  assert.deepEqual([...record.round.findingKeys].sort(), all.map(findingKey).sort(), 'one verdict for every finding');
  assert.equal(new Set(record.findings.map(item => item.mergeKey)).size, checks.length, 'equal merge wording merges only inside one batch');
  const labels = record.costs.filter(cost => cost.role === 'code-review-checker').map(cost => cost.group);
  assert.ok(labels.every(label => /^checker \d+\/\d+$/.test(label)));
  // A batch that does not fit even with its evidence cut is halved: 15 findings cut to about 46 KB here, 8 to about 30 KB.
  const lower = 35000;
  const halved = recorder(manyAnswer), again = await runReviewRound(f.request, { ...halved, promptLimits: { codex: lower } });
  assert.equal(again.outcome, 'not-converged', JSON.stringify(again.failures.at(-1)));
  const smaller = halved.calls.filter(call => call.role === 'code-review-checker');
  assert.ok(smaller.length > checks.length && smaller.every(call => call.size <= lower));
  assert.equal(smaller.reduce((sum, call) => sum + call.context.findings.length, 0), 150);
  assert.equal(again.findings.filter(item => item.status === 'confirmed').length, 150);
});

test('MONO-500: one failed checker batch fails the round and records no finding', async t => {
  const f = fixture(t, manyFiles), failing = 'pkg1/m4.mjs';
  const runner = recorder((role, c) => role === 'code-review-checker' && c.findings.some(item => item.file === failing) ? { completed: false } : manyAnswer(role, c));
  const record = await runReviewRound(f.request, runner);
  assert.equal(record.outcome, 'not-reviewed'); assert.equal(record.round, null); assert.deepEqual(record.findings, []);
  assert.equal(record.rounds.length, 0);
  const failures = record.failures.filter(item => item.role === 'code-review-checker');
  // The failing file's findings may span two batches; each failing batch keeps its single retry.
  const tries = attempt => failures.filter(item => item.attempt === attempt).length;
  assert.ok(tries(1) >= 1 && tries(1) === tries(2) && failures.length === tries(1) * 2, 'each failing batch keeps its single retry');
  assert.ok(failures.every(item => /^checker \d+\/\d+$/.test(item.group)), 'each failure names its batch');
  assert.ok(runner.calls.filter(call => call.role === 'code-review-checker').length > 2, 'the other batches still ran');
});

test('MONO-500: up to the batch size the checker gets one call with every finding; a batch over the limit is halved', () => {
  const items = Array.from({ length: 40 }, (_, index) => ({ file: `d${index % 4}/f.mjs`, key: String(index) }));
  assert.equal(checkerBatches(items.slice(0, CHECKER_BATCH_FINDINGS), subset => subset.length).length, 1);
  const tooBig = subset => { if (subset.length > 5) throw Object.assign(new Error('over'), { inputLimit: true }); return subset.length; };
  const batches = checkerBatches(items, tooBig);
  assert.ok(batches.every(batch => batch.findings.length <= 5));
  assert.equal(batches.reduce((sum, batch) => sum + batch.findings.length, 0), 40);
  assert.throws(() => checkerBatches(items.slice(0, 1), () => { throw Object.assign(new Error('one finding over'), { inputLimit: true }); }), /one finding over/);
});

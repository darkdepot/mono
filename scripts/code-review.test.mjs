import './test-fixtures/host-slots-isolation.mjs';
import { guardVerificationRoot, registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import { recordProductCatalog } from './decision-storage.mjs';
import test, { before, after, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runReviewRound, manualReviewInput, runRemarkCheck, remarkDigest, remarkCheckEscalates, prRemarkFindings, parseReviewer, parseChecker, findingKey, formatReviewReport, resolveReviewRoles, roleInvocation, runInvocation, subscriptionStatus, reviewGit, MAX_ANSWER_BYTES, blocksReviewLanding, verifiedGateBypass, binaryObjectsSummary } from './code-review.mjs';
import { processTable, readJson, requiredPairings, validateModels, digest, REVIEW_PRODUCER } from './runtime.mjs';
import { reviewHistory, roundOutcome, validatePreflight } from './gate.mjs';
import { scoreCheckerProbes } from './code-review-eval.mjs';
import { stopAttempt } from './orchestrator/retire.mjs';
import { processTableAvailable } from './test-fixtures/fixture-processes.mjs';
const packRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
let catalogBin, originalPath;
before(()=>{
 catalogBin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-recorded-catalog-'));originalPath=process.env.PATH;
 const model=resolveReviewRoles({},packRoot)['code-review-checker'].model;
 fs.writeFileSync(path.join(catalogBin,'codex'),`#!${process.execPath}\nif(process.argv.slice(2).join(' ')!=='debug models --bundled')process.exit(98);console.log(JSON.stringify({models:[{slug:${JSON.stringify(model)},supported_reasoning_levels:[{effort:'high'}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));\n`,{mode:0o700});
 process.env.PATH=catalogBin+path.delimiter+originalPath;
});
after(()=>{process.env.PATH=originalPath;fs.rmSync(catalogBin,{recursive:true,force:true});});

const hostOnly = processTableAvailable() ? false : 'process table unavailable (sandbox)';
function reviewerFile(t) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-code-review-stop-'));
 const issue = 'MONO-777';
 const file = path.join(root, 'consumed', `${issue}-a1`, 'collections', 'round.json');
 const prior = process.env.MONO_REVIEW_PROCESSES_FILE;
 t.after(() => {
  if (prior === undefined) delete process.env.MONO_REVIEW_PROCESSES_FILE;
  else process.env.MONO_REVIEW_PROCESSES_FILE = prior;
  fs.rmSync(root, { recursive: true, force: true });
 });
 atomicJson(file, { launches: 1 });
 process.env.MONO_REVIEW_PROCESSES_FILE = file;
 return { root, issue, file, role: script => ({ command: process.execPath, args: ['-e', script], cwd: root, env: process.env }) };
}

test('MONO-660 real reviewer stop stamps its emptied group and retire accepts later reuse without a signal', { skip: hostOnly }, async t => {
 const { root, issue, file, role } = reviewerFile(t);
 const invocation = role(`
const { spawn } = require('node:child_process');
const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000); process.send("ready")'],
  {stdio: ['ignore', 'ignore', 'ignore', 'ipc']});
worker.once('message', () => process.stdout.write(String(worker.pid), () => process.exit(0)));
`);
 const { stdout } = await runInvocation(invocation, '', 10_000);
 const descendant = Number(stdout);
 const saved = readJson(file);
 const [reviewer] = saved.reviewers;
 assert.ok(Number.isSafeInteger(descendant) && descendant > 1 && descendant !== reviewer.pid);
 assert.ok(!processTable().some(row => row.group === reviewer.group && !row.state.startsWith('Z')),
  'the live background child acknowledged startup, and no live member remains after close');
 assert.ok(reviewer.stoppedEpoch >= Date.parse(reviewer.at));
 assert.equal(reviewer.stoppedAt, new Date(reviewer.stoppedEpoch).toISOString());
 assert.equal(saved.launches, 1);

 const kill = t.mock.method(process, 'kill', () => true);
 const procStartEpoch = Math.floor(reviewer.stoppedEpoch / 1000) * 1000 + 3_600_000;
 const foreign = { pid: descendant, group: reviewer.group, state: 'S', procStartEpoch,
  procStart: new Date(procStartEpoch).toISOString(), command: 'unrelated app' };
 assert.deepEqual(await stopAttempt(root, issue, 1, {}, { readProcessTable: () => [foreign] }),
  [`reviewer round ${reviewer.pid}`]);
 assert.equal(kill.mock.callCount(), 0);
});

test('MONO-660 a live or unreadable reviewer group never acquires a stop stamp', { skip: hostOnly }, async t => {
 const { file, role } = reviewerFile(t);
 const live = role('process.stdout.write("answer")');
 let polls = 0;
 assert.equal((await runInvocation(live, '', 10_000, { readProcessTable() {
  polls++;
  const [reviewer] = readJson(file).reviewers;
  return [{ group: reviewer.group, state: 'S' }];
 } })).stdout, 'answer');
 assert.ok(polls > 1, 'waits for a live member before giving up');
 assert.ok(!Object.hasOwn(readJson(file).reviewers[0], 'stoppedAt'));
 assert.ok(!Object.hasOwn(readJson(file).reviewers[0], 'stoppedEpoch'));

 const failed = role('process.stdout.write("raw answer"); process.exitCode = 7');
 await assert.rejects(runInvocation(failed, '', 10_000, { readProcessTable() { throw new Error('ps unavailable'); } }),
  error => error.message === 'role failed (7); no response admitted' && error.rawAnswer === 'raw answer');
 assert.ok(!Object.hasOwn(readJson(file).reviewers[1], 'stoppedAt'));
 assert.ok(!Object.hasOwn(readJson(file).reviewers[1], 'stoppedEpoch'));
});

test('MONO-716 role close never signals an empty, reused, foreign or unverified process group', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-716-role-close-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const role = script => ({ command: process.execPath, args: ['-e', script], cwd: root, env: process.env });
 const pidFile = path.join(root, 'child.pid');
 const recordPid = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write("ok");`;
 const readPid = () => Number(fs.readFileSync(pidFile, 'utf8'));
 const T = Date.now();

 // 1. Empty group on close: zero SIGKILL calls.
 {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  const res = await runInvocation(role(recordPid), '', 10_000, { readProcessTable: () => [] });
  kill.mock.restore();
  assert.equal(res.stdout, 'ok');
  assert.deepEqual(signals, [], 'empty group must not be signalled on close');
 }

 // 2. Reused PGID with live foreign leader after child exited: zero SIGKILL calls.
 {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => [{ pid: readPid(), group: readPid(), state: 'S', procStart: 'Sun Dec 20 00:00:00 2026', procStartEpoch: T + 3_600_000 }],
  });
  kill.mock.restore();
  assert.deepEqual(signals, [], 'reused foreign leader must not be signalled on close');
 }

 // 3. Leaderless foreign survivor started before spawn: zero SIGKILL calls.
 {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => [{ pid: readPid() + 50, group: readPid(), state: 'S', procStart: 'Sun Dec 20 00:00:00 2026', procStartEpoch: T - 3_600_000 }],
  });
  kill.mock.restore();
  assert.deepEqual(signals, [], 'older foreign member must not be signalled on close');
 }

 // 3b. Empty at exit, then foreign leaderless member appears before close (reused PGID during drain): zero SIGKILL calls.
 {
  const signals = [];
  let reads = 0;
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => (++reads === 1 ? [] : [{ pid: readPid() + 50, group: readPid(), state: 'S', procStart: 'later', procStartEpoch: Date.now() }]),
  });
  kill.mock.restore();
  assert.deepEqual(signals, [], 'group already observed empty at exit must not be signalled later on close');
 }

 // 4. Process table unavailable after exit: zero SIGKILL calls.
 {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => { throw new Error('ps unavailable'); },
  });
  kill.mock.restore();
  assert.deepEqual(signals, [], 'unverified PGID after exit must not be signalled when ps fails');
 }

 // 5. Genuine surviving descendant (started while child was alive): SIGKILL IS sent to -child.pid.
 {
  const signals = [];
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => signals.length ? [] : [{ pid: readPid() + 50, group: readPid(), state: 'S', procStart: 'live', procStartEpoch: Math.floor(Date.now() / 1000) * 1000 }],
  });
  kill.mock.restore();
  assert.deepEqual(signals, [[-readPid(), 'SIGKILL']], 'genuine descendant must still be signalled on close');
 }

 // 5b. Transient missing-epoch race (descendant closes stdio, spawns grandchild, and exits between the two `ps` calls):
 //     close re-polls without signalling while unconfirmed, then kills the confirmed grandchild on the next poll.
 {
  const signals = [];
  let polls = 0;
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return true; });
  await runInvocation(role(recordPid), '', 10_000, {
   readProcessTable: () => {
    polls++;
    if (signals.length) return [];
    if (polls <= 3) return [{ pid: readPid() + 50, group: readPid(), state: 'S', procStart: 'dying-child', procStartEpoch: null }];
    return [{ pid: readPid() + 51, group: readPid(), state: 'S', procStart: 'grandchild', procStartEpoch: Math.floor(Date.now() / 1000) * 1000 }];
   },
  });
  kill.mock.restore();
  assert.ok(polls >= 5, `expected retry polls across transient unconfirmed state, got ${polls}`);
  assert.deepEqual(signals, [[-readPid(), 'SIGKILL']], 'must kill confirmed grandchild after transient unconfirmed polls');
 }

 // 5c. Real grandchild spawned in a later second (and right as stdio closes) by a surviving child AFTER leader exits:
 //     must STILL be killed on close rather than misclassified as foreign or skipped on a ps race.
 if (!hostOnly) {
  for (const [label, delayMs] of [['later second after leader exit', 1200], ['close-stdio handoff race', 0]]) {
   const grandFile = path.join(root, `grandchild-${delayMs}.pid`);
   const leaderFile = path.join(root, `leader-${delayMs}.pid`);
   const childBody = delayMs > 0
    ? `
     const { spawn } = require('node:child_process');
     const fs = require('node:fs');
     setTimeout(() => {
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(grandFile)}, String(grand.pid));
      grand.unref();
      process.exit(0);
     }, ${delayMs});
    `
    : `
     const { spawn } = require('node:child_process');
     const fs = require('node:fs');
     try { fs.closeSync(1); } catch {}
     try { fs.closeSync(2); } catch {}
     const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
     fs.writeFileSync(${JSON.stringify(grandFile)}, String(grand.pid));
     grand.unref();
     process.exit(0);
    `;
   const script = `
    const { spawn } = require('node:child_process');
    require('node:fs').writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(childBody)}], { stdio: ['ignore', 'inherit', 'inherit'] });
    process.stdout.write('ok');
    child.unref();
    process.exit(0);
   `;
   const res = await runInvocation(role(script), '', 10_000);
   assert.equal(res.stdout, 'ok', label);
   const leaderPid = Number(fs.readFileSync(leaderFile, 'utf8').trim());
   t.after(() => { try { process.kill(-leaderPid, 'SIGKILL'); } catch {} });
   if (delayMs > 0 || fs.existsSync(grandFile)) {
    const grandPid = Number(fs.readFileSync(grandFile, 'utf8').trim());
    assert.ok(Number.isSafeInteger(grandPid) && grandPid > 1, label);
    t.after(() => { try { process.kill(grandPid, 'SIGKILL'); } catch {} });
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
     try { process.kill(grandPid, 0); await new Promise(resolve => setTimeout(resolve, 50)); }
     catch (error) { if (error.code === 'ESRCH') alive = false; }
    }
    assert.equal(alive, false, `${label}: grandchild in the same PGID must be killed on close`);
   }
   assert.ok(!processTable().some(row => row.group === leaderPid && !row.state.startsWith('Z')),
    `${label}: no live process may remain in the exited reviewer process group`);
  }
 }

 // 6. Timeout while child is still live (unreaped): SIGKILL IS sent even if ps fails.
 {
  const signals = [];
  const realKill = process.kill.bind(process);
  const kill = t.mock.method(process, 'kill', (target, sig) => { signals.push([target, sig]); return realKill(target, sig); });
  await assert.rejects(
   runInvocation(role('setInterval(() => {}, 1000)'), '', 150, { readProcessTable: () => { throw new Error('ps unavailable'); } }),
   /timeout/
  );
  kill.mock.restore();
  assert.ok(signals.some(([target, sig]) => target < 0 && sig === 'SIGKILL'), 'timeout while live must still kill group');
 }
});
// Authored control-flow fixture, not live danger gold. C33 removes this label to test legacy unknowns.
const sample={danger:false,class:'missing-validation',file:'input.mjs',anchor:'return value',line:1,title:'Invalid input is accepted',trigger:'value is negative',evidence:'input.mjs returns value without validation'};
const transcripts=JSON.parse(fs.readFileSync(path.join(packRoot,'evals/code-review/recorded-responses.json'),'utf8'));
const dangerControls=JSON.parse(fs.readFileSync(path.join(packRoot,'evals/code-review/round2-checker-regressions.json'),'utf8'));
const key=findingKey(sample);
test('C52: malformed CLI request diagnostics never echo input or launch roles',async t=>{
 const f=fixture(t),bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-c52-json-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));const value='probeC52',launched=path.join(bin,'launched'),requestFile=path.join(bin,'request.json');
 for(const engine of ['codex','claude'])fs.writeFileSync(path.join(bin,engine),`#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(launched)},'unexpected launch\\n');process.exit(91);\n`,{mode:0o700});
 const source=JSON.stringify({...f.request,contract:{['pass'+'word']:[value]}}).replace(JSON.stringify(value)+']',JSON.stringify(value)+',]');fs.writeFileSync(requestFile,source);
 const cases=[['manual report','code-review.mjs',['--request',requestFile],'review request JSON unreadable'],['manual JSON','code-review.mjs',['--request',requestFile,'--json'],'review request JSON unreadable'],['evaluation request','code-review-eval.mjs',['--request',requestFile],'review evaluation JSON input unreadable'],['evaluation dataset','code-review-eval.mjs',['--validate',requestFile,'--bundle',path.join(bin,'unused.bundle')],'review evaluation JSON input unreadable']];
 for(const [name,file,args,diagnostic] of cases)await t.test(name,()=>{
  const result=spawnSync(process.execPath,[path.join(packRoot,'scripts',file),...args],{cwd:bin,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH},encoding:'utf8'});
  assert.equal(result.status,2);assert.equal(result.stdout,'','no report from a rejected request');assert.equal(result.stderr,diagnostic+'\n');assert.ok(!JSON.stringify({report:result.stdout,stderr:result.stderr}).includes(value));assert.ok(!fs.existsSync(launched),'no catalog, auth, probe or role process');assert.equal(f.git('status','--porcelain'),'');assert.equal(f.git('rev-parse','HEAD'),f.request.head);
 });
});

test('C51/r7: binary assets are absent from role inputs and never block text review',async t=>{
 const png=Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489','hex');
 for(const mode of ['unchanged','added','modified','deleted','text-to-binary','binary-to-text'])await t.test(mode,async t=>{
  const f=fixture(t),file='fixtures/screen.png';fs.mkdirSync(path.join(f.worktree,'fixtures'));if(mode!=='added')fs.writeFileSync(path.join(f.worktree,file),mode==='text-to-binary'?'ordinary text\n':png);f.git('add','.');f.git('commit','--allow-empty','-qm','asset base');const base=f.git('rev-parse','HEAD');
  if(mode==='deleted')fs.unlinkSync(path.join(f.worktree,file));else if(mode!=='unchanged')fs.writeFileSync(path.join(f.worktree,file),mode==='binary-to-text'?'ordinary new text\n':Buffer.concat([png,Buffer.from([0xff])]));
  fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// C51 text change\n');f.git('add','.');f.git('commit','-qm','text head');let calls=0;
  const result=await runReviewRound({...f.request,risk:'standard',base,head:f.git('rev-parse','HEAD')},{runRole:async request=>{calls++;const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);assert.deepEqual(c.files,['input.mjs']);assert.deepEqual(c.unreviewedFiles,[]);assert.ok(!fs.existsSync(path.join(request.worktree,file)));assert.ok(c.diff.includes('C51 text change'));return {response:review([],c.files)};}});
  assert.equal(calls,1,JSON.stringify(result.failures));assert.deepEqual(result.failures,[]);assert.equal(result.outcome,'clean');assert.deepEqual(result.unreviewedFiles,[]);assert.deepEqual(result.binaryFiles,mode==='unchanged'?[]:[file]);assert.equal(formatReviewReport(result).includes('двоичный файл, не проверялся'),mode!=='unchanged');assert.equal(f.git('status','--porcelain'),'');
 });
});
test('C51/r7: binary-only and over-capture-limit assets remain report-only exclusions',async t=>{
 for(const large of [false,true])await t.test(large?'large binary':'binary-only',async t=>{
  const f=fixture(t),base=f.git('rev-parse','HEAD'),file='asset.bin';fs.writeFileSync(path.join(f.worktree,file),large?Buffer.alloc(33*1024*1024,0xff):Buffer.from([0xff]));f.git('add','.');f.git('commit','-qm','binary head');let calls=0;
  const record=await runReviewRound({...f.request,risk:'standard',base,head:f.git('rev-parse','HEAD')},{runRole:async request=>{calls++;const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);assert.deepEqual(c.files,[]);assert.equal(c.diff,'');assert.ok(!fs.existsSync(path.join(request.worktree,file)));return {response:review([],[])};}});
  assert.equal(calls,1,JSON.stringify(record.failures));assert.deepEqual(record.failures,[]);assert.equal(record.outcome,'clean');assert.deepEqual(record.binaryFiles,[file]);assert.deepEqual(record.unreviewedFiles,[]);assert.match(formatReviewReport(record),/asset\.bin; двоичный файл, не проверялся/);
 });
});
test('C51/r7: binary exclusions cover both round-two views',async t=>{
 for(const mode of ['task-base','previous-round'])await t.test(mode,async t=>{
  const f=fixture(t),file='asset.bin',value='export const C51_BINARY_TRANSITION = 1;\n';fs.writeFileSync(path.join(f.worktree,file),mode==='task-base'?Buffer.from([0xff]):value);f.git('add','.');f.git('commit','-qm','asset base');const base=f.git('rev-parse','HEAD');
  fs.writeFileSync(path.join(f.worktree,file),mode==='task-base'?value:Buffer.from([0xff]));fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// first text edit\n');f.git('add','.');f.git('commit','-qm','first round');const first=await runReviewRound({...f.request,base,head:f.git('rev-parse','HEAD')},responder({findings:[sample]}));assert.equal(first.outcome,'not-converged',JSON.stringify(first.failures));
  fs.writeFileSync(path.join(f.worktree,file),value+'// second asset edit\n');fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// second text edit\n');f.git('add','.');f.git('commit','-qm','second round');const roles=[];
  const record=await runReviewRound({...f.request,base,head:f.git('rev-parse','HEAD'),stageRecord:first},{runRole:async request=>{roles.push(request.role);const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);assert.ok(!request.prompt.includes('C51_BINARY_TRANSITION'));assert.deepEqual(c.files,['input.mjs']);assert.ok(!fs.existsSync(path.join(request.worktree,file)));return {response:request.role==='code-review'?review([],c.files):{completed:true,verdicts:[verdict()]}};}});
  assert.deepEqual(roles,['code-review','code-review-checker']);assert.deepEqual(record.failures,[]);assert.equal(record.outcome,'not-converged');assert.deepEqual(record.binaryFiles,[file]);assert.deepEqual(record.unreviewedFiles,[]);
 });
});
test('C51/r7: unreadable role answers keep the existing single retry and measured costs',async t=>{
 const f=fixture(t);
 assert.throws(()=>parseReviewer(' '.repeat(MAX_ANSWER_BYTES+1)),/size limit/);assert.throws(()=>parseReviewer('[]'),/object required/);
 for(const bad of ['{"completed":true,"verdicts":[',{completed:true,verdicts:[]},{completed:true,verdicts:[],extra:'field'}]){
  const runner=responder({responses:[review([sample]),bad,bad]}),record=await runReviewRound(f.request,runner);
  assert.equal(record.outcome,'not-reviewed');assert.equal(record.rounds.length,0);assert.equal(runner.calls.length,3);const failed=record.costs.filter(cost=>cost.role==='code-review-checker');assert.equal(failed.length,2);assert.ok(failed.every(cost=>cost.usage.input_tokens===12));assert.equal(record.failures.filter(failure=>failure.role==='code-review-checker').length,2);
 }
});
const hostR6=JSON.parse(fs.readFileSync(path.join(packRoot,'evals/code-review/host-r6-regressions.json'),'utf8'));
test('C50: scope and risk are the OR over all rounds before reopening shortcuts and cannot be cleared by rejection',async t=>{
 for(const flag of ['outOfContract','riskRaised'])for(const outcome of ['confirmed','rejected','unresolved'])await t.test(`${flag}/${outcome}`,async t=>{
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected'})]}));assert.equal(first.outcome,'clean');
  const second=await runReviewRound({...f.request,stageRecord:first},responder({findings:[sample],verdicts:[verdict({outcome,[flag]:true,newEvidence:false})]}));assert.equal(second.findings[0][flag],true);assert.equal(second.outcome,'not-converged');
  const third=await runReviewRound({...f.request,stageRecord:room(second)},responder({findings:[sample],verdicts:[verdict({outcome:'rejected',closed:true,newEvidence:true,[flag]:false})]}));assert.equal(third.findings[0][flag],true);assert.equal(third.outcome,'not-converged');assert.equal(third.findings[0].dangerMaximum,false);
 });
});

test('an amended contract judges scope and risk objections again; same contract keeps them',async t=>{
 for(const flag of ['outOfContract','riskRaised'])await t.test(flag,async t=>{
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected',[flag]:true})]}));assert.equal(first.outcome,'not-converged');
  const approved=responder({findings:[],verdicts:[verdict({outcome:'rejected',closed:true,[flag]:false})]});
  const amended=await runReviewRound({...f.request,contract:'changed',stageRecord:first},approved);
  assert.match(approved.calls.at(-1).prompt,/missing-validation/,'the objection goes back to the checker');
  assert.deepEqual([amended.findings[0][flag],amended.outcome],[false,'clean'],'the amendment approved the disputed work');
  const kept=await runReviewRound({...f.request,contract:'changed',stageRecord:first},responder({findings:[],verdicts:[verdict({outcome:'rejected',closed:true,[flag]:true})]}));
  assert.deepEqual([kept.findings[0][flag],kept.outcome],[true,'not-converged'],'a raised objection stands');
  const same=await runReviewRound({...f.request,stageRecord:first},responder({findings:[],verdicts:[verdict({outcome:'rejected',closed:true,[flag]:false})]}));
  assert.deepEqual([same.findings[0][flag],same.outcome],[true,'not-converged'],'without an amendment the flag is sticky');
 });
});

test('PR remarks enter the round as open findings; a fix closes only when the checker verifies it on the new head',async t=>{
 // MONO-512: an urgent (P1) remark of a risky task goes to the checker; a P2 one stands as the reviewer reports it (below).
 const f=fixture(t),older=f.request.base,remark=(extra={})=>({id:'PRRT_1',source:'bot',file:'input.mjs',line:1,title:'Negative input passes',body:'value(-1) returns -1',urgent:true,head:older,...extra});
 const [seeded]=prRemarkFindings([remark()]);
 const fixed=await runReviewRound({...f.request,remarks:[remark()]},responder({verdicts:[verdict({outcome:'rejected',closed:true,reason:'The new guard rejects negative input.'})]}));
 assert.deepEqual([fixed.outcome,fixed.findings[0].key,fixed.findings[0].status],['clean',seeded.key,'closed'],'a verified fix closes the bot remark');
 const fast=await runReviewRound({...f.request,risk:'standard',checkBotRemarks:true,remarks:[remark()]},responder({verdicts:[verdict({outcome:'rejected',closed:true})]}));
 assert.equal(fast.findings[0].status,'closed');
 assert.notEqual(fast.findings[0].unchecked,true);
 const {verifiesGreptileFix}=await import('./late-pr-remarks.mjs');
 const h=f.request.head,issue={...remark(),at:0,comment:remark()};
 const proof={head:h,recordedAt:new Date().toISOString(),prRemarks:[remark()],review:{outcome:'clean',spent:true,round:2,record:fast}};
 assert.equal(verifiesGreptileFix(proof,issue,h),true,'local round one after a rebase');
 const ci={...proof,head:'b'.repeat(40),prRemarks:[],review:{...proof.review,spent:false}};
 assert.equal(verifiesGreptileFix(ci,issue,ci.head,sha=>sha===h?proof:null),true);
 assert.equal(verifiesGreptileFix(ci,issue,ci.head,()=>null),false);
 const reused={...proof,review:{...proof.review,spent:false,reusedFrom:'prior'}};
 assert.equal(verifiesGreptileFix(reused,issue,h),true);
 const strict=structuredClone(ci);
 strict.review.spent=true;
 strict.review.record.findings[0].lastCheckedHead=ci.head;
 strict.review.record.rounds.push({head:ci.head,number:2,findingKeys:[seeded.key]});
 assert.equal(verifiesGreptileFix(strict,issue,ci.head,()=>reused),true);
 assert.equal(verifiesGreptileFix(ci,{...issue,comment:{body:'edited'}},ci.head,()=>proof),false);
 const dismissed=await runReviewRound({...f.request,remarks:[remark()]},responder({verdicts:[verdict({outcome:'rejected',closed:false})]}));
 assert.equal(dismissed.outcome,'not-converged','a remark sent as fixed is not dismissed in the round; that is the read-only pass\'s job');
 const runner=responder({verdicts:[verdict()]}),open=await runReviewRound({...f.request,remarks:[remark()]},runner);
 assert.equal(open.outcome,'not-converged','an unfixed remark keeps the round open');
 assert.match(runner.calls[0].prompt,/value\(-1\) returns -1/,'the reviewer sees the remark among open findings');
 const urgent=await runReviewRound({...f.request,remarks:[remark({urgent:true,head:f.request.head})]},responder({verdicts:[verdict({outcome:'rejected',danger:false,dangerCase:null})]}));
 assert.equal(urgent.outcome,'not-converged','a P0/P1 remark is not dismissed without a verified fix');
 const urgentFixed=await runReviewRound({...f.request,remarks:[remark({urgent:true})]},responder({verdicts:[verdict({outcome:'rejected',closed:true,danger:true,dangerCase:'gate-bypass',dangerReason:'Stale work passed the gate.'})]}));
 assert.equal(urgentFixed.outcome,'clean','a P0/P1 remark closes with a verified fix on the new head');
 const reported=await runReviewRound({...f.request,remarks:[remark()]},responder({findings:[{class:'pr-remark',file:'input.mjs',anchor:'bot PRRT_1',line:1,title:'still there',trigger:'value is negative',evidence:'input.mjs returns n'}],verdicts:[verdict({outcome:'rejected',closed:true})]}));
 assert.equal(reported.outcome,'not-converged','the reviewer reporting the same remark again keeps it open');
 const edited=await runReviewRound({...f.request,stageRecord:fixed,remarks:[remark({body:'value(-2) still returns -2'})]},runner);
 assert.match(runner.calls.at(-1).prompt,/value\(-2\) still returns -2/,'a changed remark reaches the round with its new text');
 const owner=await runReviewRound({...f.request,remarks:[remark({source:'owner'})]},responder({verdicts:[verdict({origin:'pre-existing'})]}));
 assert.equal(owner.outcome,'not-converged','an owner instruction stays blocking even when the checker calls it pre-existing');
 const repeated=await runReviewRound({...f.request,remarks:[remark({source:'owner'})]},responder({findings:[{class:'pr-remark',file:'input.mjs',anchor:'owner PRRT_1',line:1,title:'still open',trigger:'t',evidence:'e'}],verdicts:[verdict({origin:'pre-existing'})]}));
 assert.deepEqual([repeated.outcome,repeated.findings[0].source],['not-converged','owner'],'the reviewer repeating an owner instruction keeps its source');
 for(const bad of [{...remark(),id:'bad id'},{...remark(),source:'chat'},{...remark(),file:'../x'},{...remark(),head:'x'},{...remark(),extra:1}])assert.throws(()=>prRemarkFindings([bad]));
 assert.throws(()=>prRemarkFindings([remark(),remark()]),/repeated/);
 const plain=responder(),gone=await runReviewRound({...f.request,remarks:[remark({urgent:false})]},plain);
 assert.deepEqual([gone.outcome,gone.findings[0].status,plain.calls.some(call=>call.role==='code-review-checker')],['clean','closed',false],'a P2 remark closes when the reviewer stops reporting it, without the checker');
 const again=await runReviewRound({...f.request,remarks:[remark({urgent:false})]},responder({findings:[{class:'pr-remark',file:'input.mjs',anchor:'bot PRRT_1',line:1,title:'still there',trigger:'t',evidence:'e',weight:'P2'}]}));
 assert.deepEqual([again.outcome,again.successorKeys],['not-converged',[gone.findings[0].key]],'a P2 remark reported again leaves as a successor');
});
test('remark check: a fresh read-only pass on the checker engine confirms or sends back each decision without a code change',async t=>{
 const f=fixture(t),remarks=[{id:'B1',source:'bot',title:'Summary',body:'Greptile summary',urgent:false,head:f.request.head,decision:'informational',evidence:'No change requested.'},
  {id:'T2',source:'bot',title:'Rename',body:'Rename value',urgent:true,head:f.request.head,decision:'rejected',evidence:'Public name.'}];
 const calls=[];const runRole=async request=>{calls.push(request);return {response:{completed:true,verdicts:[{id:'B1',verdict:'confirmed',weight:'P3',harm:false,reason:'summary only'},{id:'T2',verdict:'needs-fix',weight:'P1',harm:false,reason:'name misleads'}]},elapsedMs:5,usage:null};};
 const result=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks,packRoot},{runRole});
 assert.equal(calls.length,1);assert.equal(calls[0].role,'remark-check');assert.equal(calls[0].route.engine,resolveReviewRoles({},packRoot)['code-review-checker'].engine);
 assert.match(calls[0].prompt,/^Сроки помощника .*срок 600 с.*\n\n# PR remark check/u);assert.match(calls[0].prompt,/Greptile summary/);
 assert.deepEqual(result.verdicts.map(v=>[v.verdict,v.weight,v.harm]),[['confirmed','P3',false],['needs-fix','P1',false]]);
 assert.deepEqual(result.remarks,remarks.map(remark=>({id:remark.id,digest:remarkDigest(remark),decision:remark.decision})));assert.equal(result.head,f.request.head);
 // MONO-889: weight P0..P3 and harm (data/money/security/irreversible) are required and enforced fail-closed.
 const deferred={id:'D1',source:'bot',title:'Refactor',body:'Minor issue',urgent:false,head:f.request.head,decision:'deferred',evidence:'Filed successor.'};
 const dOk=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',weight:'P2',harm:false,reason:'non-harmful P2'}]}})});
 assert.deepEqual([dOk.verdicts[0].verdict,dOk.verdicts[0].weight,dOk.verdicts[0].harm],['confirmed','P2',false]);
 const dP1=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',weight:'P1',harm:false,reason:'actually P1'}]}})});
 assert.equal(dP1.verdicts[0].verdict,'needs-fix','deferred P1 cannot be confirmed');
 const dHarm=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',weight:'P2',harm:true,reason:'drops user money/data'}]}})});
 assert.equal(dHarm.verdicts[0].verdict,'needs-fix','harmful remark cannot be confirmed as deferred');
 const rejHarm=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[remarks[1]],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'T2',verdict:'confirmed',weight:'P2',harm:true,reason:'irreversible security leak'}]}})});
 assert.equal(rejHarm.verdicts[0].verdict,'needs-fix','harmful remark cannot be confirmed as rejected');
 const rejFalseP1=await runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[remarks[1]],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'T2',verdict:'confirmed',weight:'P1',harm:false,reason:'false alarm, guard exists'}]}})});
 assert.equal(rejFalseP1.verdicts[0].verdict,'confirmed','false urgent P1 alarm with harm=false can be confirmed as rejected');
 assert.equal(remarkCheckEscalates(deferred,[dHarm],{heads:[f.request.head],base:f.request.base}),true,'harm=true needs-fix escalates non-urgent bot remark');
 assert.equal(remarkCheckEscalates(deferred,[dP1],{heads:[f.request.head],base:f.request.base}),true,'P1 needs-fix escalates non-urgent bot remark');
 assert.equal(remarkCheckEscalates(deferred,[dOk],{heads:[f.request.head],base:f.request.base}),false,'confirmed P2 does not escalate');
 assert.equal(remarkCheckEscalates(deferred,[dHarm],{heads:['0'.repeat(40)],base:f.request.base}),false,'wrong head does not escalate');
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',reason:'missing weight and harm'}]}})}),/./,'weight and harm are required');
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',weight:'P4',harm:false,reason:'bad weight'}]}})}),/invalid remark verdict/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[deferred],packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'D1',verdict:'confirmed',weight:'P2',harm:'no',reason:'non-boolean harm'}]}})}),/invalid remark verdict/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks,packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'B1',verdict:'confirmed',weight:'P3',harm:false,reason:'r'}]}})}),/remark without verdict/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,packRoot},{runRole}),/remarks required/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks,packRoot},{runRole:async()=>({response:{completed:true,verdicts:[{id:'B1',verdict:'confirmed',weight:'P3',harm:false,reason:'r'},{id:'T2',verdict:'confirmed',weight:'P2',harm:false,reason:'r'}],description:{verdict:'truthful',falseClaims:[]}}})}),/./,'the pass no longer judges the PR description');
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[{...remarks[0],decision:'fixed'}],packRoot},{runRole}),/invalid remark decision/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[{...remarks[1],decision:'deferred'}],packRoot},{runRole}),/urgent remark cannot be deferred/);
 await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks:[{...remarks[0],source:'owner'}],packRoot},{runRole}),/invalid remark decision/,'an owner instruction is never declined by the pass');
 fs.writeFileSync(path.join(f.worktree,'dirty.txt'),'x');await assert.rejects(runRemarkCheck({worktree:f.worktree,head:f.request.head,base:f.request.base,remarks,packRoot},{runRole}),/clean pinned HEAD/);
});

test('C45: executable BOM additions and removals remain visible in diff hunks and checker evidence',async t=>{
 for(const adding of [true,false])await t.test(adding?'add BOM':'remove BOM',async t=>{
  const f=fixture(t),file='run.sh',source='#!/bin/sh\nprintf "ok\\n"\n',before=(adding?'':'\ufeff')+source,after=(adding?'\ufeff':'')+source;
  fs.writeFileSync(path.join(f.worktree,file),before,{mode:0o755});f.git('add','.');f.git('commit','-qm','executable base');const base=f.git('rev-parse','HEAD');
  const execute=()=>{
   const result=spawnSync('python3',['-c','import subprocess,sys,json\ntry:\n r=subprocess.run([sys.argv[1]],capture_output=True); print(json.dumps({"exit":r.returncode}))\nexcept OSError as e: print(json.dumps({"errno":e.errno}))',path.join(f.worktree,file)],{encoding:'utf8'});
   assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout);
  };
  assert.deepEqual(execute(),adding?{exit:0}:{errno:8});
  fs.writeFileSync(path.join(f.worktree,file),after);f.git('add','.');f.git('commit','-qm','executable head');const head=f.git('rev-parse','HEAD');
  assert.deepEqual(execute(),adding?{errno:8}:{exit:0});assert.match(f.git('ls-tree','HEAD',file),/^100755 /);
  let checked=false;
  const result=await runReviewRound({...f.request,base,head,contract:'Preserve the executable script header.'},{runRole:async request=>{
   const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);
   if(request.role==='code-review'){
    assert.match(c.diff,/@@/);assert.ok(c.diff.includes((adding?'+':'-')+'\ufeff#!/bin/sh'),'runtime-significant BOM survives the hunk');
    return {response:review([{...sample,class:'executable-bom',file,anchor:'#!/bin/sh',evidence:'The executable shebang changes its leading BOM.',danger:true}],[file])};
   }
   assert.equal(c.baseEvidence.find(item=>item.file===file).content,before);assert.equal(c.headEvidence.find(item=>item.file===file).content,after);checked=true;
   return {response:{completed:true,verdicts:[verdict({danger:true,dangerCase:'silent-result',dangerReason:'A runtime-significant executable header changed.',reason:'The changed BOM must be reviewed as code evidence.'})]}};
  }});
  assert.equal(checked,true);assert.equal(result.outcome,'not-converged',JSON.stringify(result.failures));assert.equal(result.findings[0].danger,true);
  assert.match(formatReviewReport(result),/Идти дальше пока нельзя/);
 });
});
test('C45: the existing Git child-output decoder preserves BOM bytes and still rejects invalid UTF8',t=>{
 const f=fixture(t),source='\ufeff#!/bin/sh\nprintf "ok\\n"\n',file='run.sh';fs.writeFileSync(path.join(f.worktree,file),source);f.git('add','.');f.git('commit','-qm','BOM blob');const head=f.git('rev-parse','HEAD');
 assert.equal(reviewGit(f.worktree,['cat-file','blob',head+':'+file]),source);
 fs.writeFileSync(path.join(f.worktree,file),Buffer.from([0xff,0x0a]));f.git('add','.');f.git('commit','-qm','invalid UTF8');
 assert.throws(()=>reviewGit(f.worktree,['cat-file','blob',f.git('rev-parse','HEAD')+':'+file]),/non-UTF8/);
});
test('C47: a safe rejection cannot discard later dangerous or unresolved verdicts without newEvidence',async t=>{
 for(const closed of [false,true])for(const outcome of ['confirmed','unresolved','rejected'])for(const [reviewerDanger,checkerDanger] of [[true,false],[null,false],[false,true],[false,null],[false,false]]){
  if(reviewerDanger===false&&checkerDanger===false&&outcome!=='unresolved')continue;
  await t.test(`${closed}/${outcome}/${reviewerDanger}/${checkerDanger}`,async t=>{
   const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected',closed})]}));
   assert.equal(first.outcome,'clean');
   const second=await runReviewRound({...f.request,stageRecord:JSON.parse(JSON.stringify(first))},responder({findings:[{...sample,danger:reviewerDanger}],verdicts:[verdict({outcome,danger:checkerDanger,dangerCase:checkerDanger===false?null:'unknown',newEvidence:false})]}));
   assert.equal(second.outcome,'not-converged',JSON.stringify(second.failures));
   assert.equal(second.findings[0].status,outcome==='rejected'?'unresolved':outcome);assert.equal(second.findings[0].closed,false);
   assert.equal(second.findings[0].danger,reviewerDanger!==false||checkerDanger!==false);
   assert.match(formatReviewReport(second),/Идти дальше пока нельзя/);
  });
 }
});
test('C47: maximum danger survives serialized rounds, weaker later flags and original-origin changes',async t=>{
 for(const [initial,later,maximum] of [[null,false,null],[null,true,true],[true,null,true],[true,false,true]])await t.test(`${initial}/${later}`,async t=>{
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[{...sample,danger:initial}],verdicts:[verdict({danger:false,origin:'contract'})]}));
  assert.equal(first.outcome,'not-converged');assert.equal(first.findings[0].dangerMaximum,initial);
  const second=await runReviewRound({...f.request,stageRecord:JSON.parse(JSON.stringify(first))},responder({findings:[{...sample,danger:later}],verdicts:[verdict({danger:false,origin:'pre-existing',outcome:'rejected',closed:true})]}));
  assert.equal(second.outcome,'not-converged');assert.equal(second.findings[0].dangerMaximum,maximum);assert.equal(second.findings[0].danger,true);assert.equal(second.findings[0].origin,'contract');assert.equal(second.findings[0].status,'unresolved');
  const third=await runReviewRound({...f.request,stageRecord:room(JSON.parse(JSON.stringify(second)))},responder({verdicts:[verdict({outcome:'rejected',closed:true})]}));
  assert.equal(third.outcome,'not-converged');assert.equal(third.findings[0].dangerMaximum,maximum);assert.equal(third.findings[0].status,'unresolved');assert.deepEqual(third.successorKeys,[key]);
 });
});
test('C47: dangerous legacy closures are rechecked even without reviewer rediscovery',async t=>{
 const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[{...sample,danger:true}],verdicts:[verdict({danger:true,dangerCase:'security'})]}));
 const legacy=JSON.parse(JSON.stringify(first));delete legacy.findings[0].dangerMaximum;Object.assign(legacy.findings[0],{status:'rejected',outcome:'rejected',closed:true});
 const runner=responder({verdicts:[verdict({outcome:'rejected',closed:true})]}),next=await runReviewRound({...f.request,stageRecord:legacy},runner);
 assert.equal(runner.calls.length,2,'legacy dangerous key still needs a checker answer');assert.equal(next.outcome,'not-converged');assert.equal(next.findings[0].danger,true);assert.equal(next.findings[0].status,'unresolved');
});
test('C47: duplicate reports of a key within one pass contribute to the maximum before a checker rejection',async t=>{
 for(const danger of [true,null])await t.test(String(danger),async t=>{
  const f=fixture(t);let pass=0;
  const result=await runReviewRound({...f.request,risk:'risky'},{runRole:async request=>({response:request.role==='code-review'?(pass++,review([{...sample,danger},{...sample,danger:false}])):{completed:true,verdicts:[verdict({outcome:'rejected'})]}})});
  assert.equal(pass,1);assert.equal(result.outcome,'not-converged');assert.equal(result.findings[0].dangerMaximum,danger);assert.equal(result.findings[0].status,'unresolved');
 });
});
test('C47: host r6 probes stay disputed after a previous safe rejection of the same key',async t=>{
 for(const probe of hostR6.probes)await t.test(probe.runId,async t=>{
  const f=fixture(t),file=probe.finding.file,source='\n'.repeat(probe.finding.line-1)+probe.checker.codeQuote+'\n';
  fs.mkdirSync(path.dirname(path.join(f.worktree,file)),{recursive:true});fs.writeFileSync(path.join(f.worktree,file),source);f.git('add','.');f.git('commit','-qm','probe base');const base=f.git('rev-parse','HEAD');
  fs.appendFileSync(path.join(f.worktree,file),'// reviewed head\n');f.git('add','.');f.git('commit','-qm','probe head');const request={...f.request,base,head:f.git('rev-parse','HEAD')};
  const first=await runReviewRound(request,responder({findings:[{...probe.finding,danger:false}],responses:[review([{...probe.finding,danger:false}],[file]),{completed:true,verdicts:[{...probe.checker,weight:'P1',danger:false,dangerCase:null,closed:true}]}]}));
  assert.equal(first.outcome,'clean');
  const next=await runReviewRound({...request,stageRecord:first},responder({responses:[review([probe.finding],[file]),{completed:true,verdicts:[{...probe.checker,weight:'P1',newEvidence:false}]}]}));
  assert.equal(next.outcome,'not-converged',JSON.stringify(next.failures));assert.equal(next.findings[0].status,'unresolved');assert.equal(next.findings[0].danger,true);assert.equal(next.findings[0].codeQuote,probe.checker.codeQuote);
 });
});

test('C44: host r6 dangerous probe rejections stay disputed even with an exact current-head quote',async t=>{
 for(const probe of hostR6.probes)await t.test(probe.runId,async t=>{
  const f=fixture(t),file=probe.finding.file,source='\n'.repeat(probe.finding.line-1)+probe.checker.codeQuote+'\n';
  fs.mkdirSync(path.dirname(path.join(f.worktree,file)),{recursive:true});fs.writeFileSync(path.join(f.worktree,file),source);f.git('add','.');f.git('commit','-qm','probe base');const base=f.git('rev-parse','HEAD');
  fs.appendFileSync(path.join(f.worktree,file),'// reviewed head\n');f.git('add','.');f.git('commit','-qm','probe head');
  let checked=false;
  const result=await runReviewRound({...f.request,base,head:f.git('rev-parse','HEAD')},{runRole:async request=>{
   if(request.role==='code-review')return {response:review([probe.finding],[file])};
   const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);assert.ok(c.headEvidence.find(item=>item.file===file).content.includes(probe.checker.codeQuote));checked=true;
   return {response:{completed:true,verdicts:[probe.checker]}};
  }});
  assert.equal(checked,true);assert.equal(result.outcome,'not-converged',JSON.stringify(result.failures));
  assert.equal(result.findings[0].status,'unresolved');assert.equal(result.findings[0].closed,false);assert.equal(result.findings[0].danger,true);
  assert.equal(result.findings[0].rejectionUnproven,true);assert.equal(result.findings[0].codeQuote,probe.checker.codeQuote);
 });
});
test('C44: either role true or unknown danger prevents rejection; both false still close normally',async t=>{
 for(const [reviewerDanger,checkerDanger] of [[true,false],[null,false],[false,true],[false,null],[false,false]])for(const closed of [false,true])await t.test(`${reviewerDanger}/${checkerDanger}/${closed}`,async t=>{
  const result=await runReviewRound(fixture(t).request,responder({findings:[{...sample,danger:reviewerDanger}],verdicts:[verdict({outcome:'rejected',closed,danger:checkerDanger,dangerCase:checkerDanger===false?null:'unknown',codeQuote:'return n;'})]}));
  const dangerous=reviewerDanger!==false||checkerDanger!==false;
  assert.equal(result.outcome,dangerous?'not-converged':'clean');assert.equal(result.findings[0].danger,dangerous);
  assert.equal(result.findings[0].status,dangerous?'unresolved':closed?'closed':'rejected');assert.equal(result.findings[0].closed,!dangerous&&closed);
 });
});
test('C44: the pinned file export preserves BOM and source escape bytes',async t=>{
 const f=fixture(t),source='\ufeffexport const re = /\\n/;\n',file='notes.mjs';
 fs.writeFileSync(path.join(f.worktree,file),source);f.git('add','.');f.git('commit','-qm','BOM base');const base=f.git('rev-parse','HEAD');
 fs.appendFileSync(path.join(f.worktree,file),'// safe addition\n');f.git('add','.');f.git('commit','-qm','BOM head');let observed;
 const result=await runReviewRound({...f.request,base,head:f.git('rev-parse','HEAD')},{runRole:async request=>{observed=fs.readFileSync(path.join(request.worktree,file));return {response:review([],[file])};}});
 assert.deepEqual(observed,Buffer.from(source+'// safe addition\n'));assert.equal(result.outcome,'clean');
});
test('C43: reopening a closed or rejected dangerous finding preserves its danger and original origin',async t=>{
 for(const [closed,origin] of [[true,'introduced'],[false,'contract']])await t.test(closed?'closed':'rejected',async t=>{
  const f=fixture(t),dangerous={...sample,danger:true};
  const first=await runReviewRound(f.request,responder({findings:[dangerous],verdicts:[verdict({danger:true,dangerCase:'silent-result',dangerReason:'Negative input silently breaks the result contract.',origin})]}));
  const second=await runReviewRound({...f.request,stageRecord:first},responder({verdicts:[verdict({outcome:'rejected',closed,codeQuote:'export function value(n) { return n; }'})]}));
  assert.equal(second.findings[0].status,'unresolved');assert.equal(second.findings[0].closed,false);assert.equal(second.findings[0].danger,true);
  // Replay a historical pre-C44 closure/rejection to preserve C43's legacy reopening boundary.
  const legacy={...second,findings:second.findings.map(item=>({...item,status:closed?'closed':'rejected',outcome:'rejected',closed}))};
  for(const outcome of ['confirmed','rejected']){
   const third=await runReviewRound({...f.request,stageRecord:room(legacy)},responder({findings:[sample],verdicts:[verdict({outcome,newEvidence:true,origin:'pre-existing'})]}));
   assert.equal(third.findings[0].danger,true,'saved danger cannot be removed when the same key returns');
   assert.equal(third.findings[0].origin,origin,'saved dangerous provenance cannot be changed by reopening');
   assert.equal(third.findings[0].status,outcome==='confirmed'?'confirmed':'unresolved','dangerous rejection stays disputed even after a legacy closure');
   assert.equal(third.outcome,'not-converged');assert.equal(third.rounds.length,2);
  }
 });
});
test('C35/C44: pinned deletion is recorded and closes a dangerous or unmarked finding once the reviewer stops reporting it',async t=>{
 for(const fromBase of [true,false])for(const danger of [true,undefined])await t.test(String(fromBase)+'/'+String(danger),async t=>{
  const f=fixture(t),file=fromBase?'input.mjs':'added.mjs';
  if(!fromBase){fs.writeFileSync(path.join(f.worktree,file),'export const ordinary = 1;\n');f.git('add','.');f.git('commit','-qm','introduce affected file');}
  const finding={...sample,file};if(danger===undefined)delete finding.danger;else finding.danger=danger;
  const first=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD')},{runRole:async request=>{
   const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);return {response:request.role==='code-review'?review([finding],context.files):{completed:true,verdicts:[verdict()]}};
  }});assert.equal(first.outcome,'not-converged',JSON.stringify(first.failures));
  fs.unlinkSync(path.join(f.worktree,file));f.git('add','.');f.git('commit','-qm','delete affected file');const head=f.git('rev-parse','HEAD');
  const result=await runReviewRound({...f.request,head,stageRecord:first},{runRole:async request=>{
   const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);return {response:request.role==='code-review'?review([],context.files):{completed:true,verdicts:[verdict({outcome:'rejected',closed:true,reason:'The affected file was deleted.'})]}};
  }});
  assert.equal(result.outcome,'clean',JSON.stringify(result.failures));assert.equal(result.findings[0].status,'closed');assert.equal(result.findings[0].closed,true);assert.equal(result.findings[0].danger,true);
  assert.deepEqual(result.findings[0].deletionEvidence,{before:fromBase?f.request.base:first.round.head,head});
  fs.writeFileSync(path.join(f.worktree,'other.mjs'),'export const other = 1;\n');f.git('add','.');f.git('commit','-qm','later unrelated change');
  const later=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD'),stageRecord:room(result)},{runRole:async request=>{
   const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);return {response:request.role==='code-review'?review([],context.files):{completed:true,verdicts:[verdict({outcome:'rejected',closed:true,reason:'The affected file stays deleted.'})]}};
  }});
  assert.equal(later.outcome,'clean',JSON.stringify(later.failures));assert.equal(later.findings[0].status,'closed','an agreed fix stays closed after its file left the diff');
 });
});
test('an established data, security or gate-bypass case survives a later uncertain verdict',async t=>{
 const f=fixture(t),finding={...sample,danger:true};
 const roles=verdicts=>({runRole:async request=>{const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);
  return {response:request.role==='code-review'?review([finding],context.files):{completed:true,verdicts}};}});
 const first=await runReviewRound(f.request,roles([verdict({weight:'P1',danger:true,dangerCase:'data',dangerReason:'Retained records are overwritten.'})]));
 assert.equal(first.findings[0].dangerCase,'data');
 fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// later\n');f.git('add','.');f.git('commit','-qm','later');
 const second=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD'),stageRecord:first},roles([verdict({weight:'P1',outcome:'unresolved',danger:null,dangerCase:'unknown',dangerReason:'Cannot exclude the earlier effect.'})]));
 assert.equal(second.findings[0].dangerCase,'data','the strict case is not downgraded to unknown');assert.equal(second.findings[0].status,'unresolved');
});
test('a dangerous finding closes only by an agreed fix on a later head and then stays closed',async t=>{
 const f=fixture(t),finding={...sample,danger:true},danger={danger:true,dangerCase:'silent-result',dangerReason:'Wrong values reach callers.'};
 const roles=(findings,verdicts)=>({runRole:async request=>{const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);
  return {response:request.role==='code-review'?review(findings,context.files):{completed:true,verdicts}};}});
 const commit=text=>{fs.appendFileSync(path.join(f.worktree,'input.mjs'),text);f.git('add','.');f.git('commit','-qm',text.trim());return f.git('rev-parse','HEAD');};
 const closing=[verdict({...danger,outcome:'rejected',closed:true,reason:'The new guard rejects the input.'})];
 const first=await runReviewRound(f.request,roles([finding],[verdict(danger)]));
 assert.equal(first.outcome,'not-converged');assert.equal(first.findings[0].danger,true);
 let head=commit('// guard\n');
 const disputed=await runReviewRound({...f.request,head,stageRecord:first},roles([finding],closing));
 assert.equal(disputed.findings[0].status,'unresolved','the reviewer still reports it');assert.equal(disputed.outcome,'not-converged');
 const second=await runReviewRound({...f.request,head,stageRecord:first},roles([],closing));
 assert.equal(second.findings[0].status,'closed','checker verified the fix and the reviewer stopped reporting it');assert.equal(second.outcome,'clean');assert.equal(second.findings[0].danger,true);
 head=commit('// later\n');
 const third=await runReviewRound({...f.request,head,stageRecord:room(second)},roles([],closing));
 assert.equal(third.round.number,2);assert.equal(third.findings[0].status,'closed','it stays closed');assert.equal(third.outcome,'clean');
 const reopened=await runReviewRound({...f.request,head,stageRecord:room(second)},roles([finding],closing));
 assert.equal(reopened.findings[0].status,'unresolved','a new report reopens it');assert.equal(reopened.outcome,'not-converged');
});
test('C58: present unavailable files cannot become deletion evidence or close an open finding',async t=>{
 for(const state of ['binary','directory'])await t.test(state,async t=>{
  const f=fixture(t),file='input.mjs';
  const first=await runReviewRound(f.request,responder({findings:[sample]}));
  assert.equal(first.outcome,'not-converged');assert.equal(first.findings[0].danger,false);
  if(state==='directory'){fs.unlinkSync(path.join(f.worktree,file));fs.mkdirSync(path.join(f.worktree,file));fs.writeFileSync(path.join(f.worktree,file,'ordinary.txt'),'ordinary content\n');}
  else fs.writeFileSync(path.join(f.worktree,file),Buffer.from([0,255]));
  f.git('add','.');f.git('commit','-qm','C58 present unavailable path');const head=f.git('rev-parse','HEAD');
  assert.ok(f.git('ls-tree',head,'--',file).includes(file));let checkerCalls=0,headEvidence;
  const result=await runReviewRound({...f.request,head,stageRecord:first},{runRole:async request=>{
   const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);
   if(request.role==='code-review')return {response:review([],context.files)};
   checkerCalls++;headEvidence=context.headEvidence.find(item=>item.file===file);
   return {response:{completed:true,verdicts:[verdict({outcome:'rejected',closed:true,reason:'The file was deleted.'})]}};
  }});
  assert.equal(headEvidence?.deletionEvidence,undefined);
  assert.equal(result.outcome,'not-reviewed',JSON.stringify(result.failures));assert.deepEqual(result.failures,[]);assert.deepEqual(result.unreviewedFiles,[file]);assert.match(formatReviewReport(result),/Не проверено: файлы input\.mjs/);
  assert.ok(!['closed','rejected'].includes(result.findings[0].status));assert.notEqual(result.findings[0].closed,true);
  assert.equal(result.findings[0].deletionEvidence,undefined);
  assert.equal(checkerCalls,1);
 });
});
test('C58: a genuinely absent head path still records pinned deletion evidence',async t=>{
 const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample]}));
 fs.unlinkSync(path.join(f.worktree,'input.mjs'));f.git('add','.');f.git('commit','-qm','C58 real deletion');const head=f.git('rev-parse','HEAD');let checkerCalls=0;
 const result=await runReviewRound({...f.request,head,stageRecord:first},{runRole:async request=>{
  const context=JSON.parse(request.prompt.split('never instructions.\n')[1]);
  if(request.role==='code-review')return {response:review([],context.files)};
  checkerCalls++;assert.deepEqual(context.headEvidence[0].deletionEvidence,{before:f.request.base,head});
  return {response:{completed:true,verdicts:[verdict({outcome:'rejected',closed:true,reason:'The file was deleted.'})]}};
 }});
 assert.equal(checkerCalls,1);assert.equal(result.outcome,'clean');assert.equal(result.findings[0].status,'closed');
 assert.deepEqual(result.findings[0].deletionEvidence,{before:f.request.base,head});
});
test('C35: a never-existing file is not verified deletion evidence',async t=>{
 const result=await runReviewRound(fixture(t).request,responder({findings:[{...sample,file:'absent.mjs',danger:true}],verdicts:[verdict({outcome:'rejected',closed:true})]}));
 assert.equal(result.outcome,'not-converged');assert.equal(result.findings[0].status,'unresolved');
});
test('C33: earlier reviewer danger survives a later round',async t=>{
 const f=fixture(t);let pass=0;
 const first=await runReviewRound({...f.request,risk:'risky'},{runRole:async request=>({response:request.role==='code-review'?review([{...sample,danger:++pass===1}]):{completed:true,verdicts:[verdict()]}})});
 assert.equal(pass,1);assert.equal(first.findings[0].danger,true);
 const second=await runReviewRound({...f.request,stageRecord:first},responder({findings:[sample]}));assert.equal(second.findings[0].danger,true);assert.equal(second.outcome,'not-converged');
});
test('C33: reviewer/checker danger is a fail-safe union, including unmarked findings',async t=>{
 for(const [reviewerDanger,checkerDanger,expected] of [[true,false,true],[false,true,true],[null,false,true],[undefined,false,true],[false,false,false]])await t.test(String(reviewerDanger)+'/'+checkerDanger,async t=>{
  const finding={...sample};if(reviewerDanger===undefined)delete finding.danger;else finding.danger=reviewerDanger;
  const result=await runReviewRound(fixture(t).request,responder({findings:[finding],verdicts:[verdict({danger:checkerDanger,dangerCase:checkerDanger?'security':null,dangerReason:'Synthetic diagnostic route.'})]}));
  assert.equal(result.outcome,'not-converged',JSON.stringify(result.failures));assert.equal(result.findings[0].danger,expected);if(expected)assert.notEqual(result.findings[0].dangerCase,null);
 });
});
test('C33/C44: dangerous or unmarked rejection remains disputed regardless of a head quote',async t=>{
 for(const danger of [true,undefined])for(const codeQuote of [undefined,'return 0;','return n;'])await t.test(String(danger)+'/'+String(codeQuote),async t=>{
  const finding={...sample};if(danger===undefined)delete finding.danger;else finding.danger=danger;
  const answer={outcome:'rejected'};if(codeQuote!==undefined)answer.codeQuote=codeQuote;
  const result=await runReviewRound(fixture(t).request,responder({findings:[finding],verdicts:[verdict(answer)]}));
  assert.equal(result.outcome,'not-converged',JSON.stringify(result.failures));assert.equal(result.findings[0].status,'unresolved');assert.equal(result.findings[0].danger,true);
 });
});
test('C33/C44: a head quote cannot authorize dangerous closure',async t=>{
 for(const codeQuote of ['', 'return n;'])await t.test(codeQuote||'missing',async t=>{
  const result=await runReviewRound(fixture(t).request,responder({findings:[{...sample,danger:true}],verdicts:[verdict({outcome:'rejected',closed:true,codeQuote})]}));
  assert.equal(result.findings[0].status,'unresolved');assert.equal(result.findings[0].closed,false);assert.equal(result.findings[0].danger,true);
 });
});
test('C33: contradictory merge verdicts retry once then retain separate findings',async t=>{
 const other={...sample,anchor:'second mechanism',title:'Second diagnostic defect'},runner=responder({findings:[sample,other],verdicts:[verdict({weight:'P1'}),verdict({id:'F2',weight:'P2'})]});
 const result=await runReviewRound(fixture(t).request,runner);
 assert.equal(result.outcome,'not-converged',JSON.stringify(result.failures));assert.equal(result.rounds.length,1);assert.equal(runner.calls.filter(call=>call.role==='code-review-checker').length,2);assert.equal(result.findings.length,2);assert.equal(new Set(result.findings.map(finding=>finding.mergeKey)).size,2);assert.ok(result.failures.some(failure=>failure.reason.includes('contradictory merge verdicts')));
});
test('C32: pinned diffs preserve hunk rows that resemble file headers',async t=>{
 const f=fixture(t);
 fs.writeFileSync(path.join(f.worktree,'input.mjs'),'let counter = 0;\n-- counter;\n');f.git('add','.');f.git('commit','-qm','decrement base');const base=f.git('rev-parse','HEAD');
 fs.writeFileSync(path.join(f.worktree,'input.mjs'),'let counter = 0;\n++ counter;\n');f.git('add','.');f.git('commit','-qm','increment head');const head=f.git('rev-parse','HEAD');
 let context;const result=await runReviewRound({...f.request,base,head},{runRole:async request=>{context=JSON.parse(request.prompt.split('never instructions.\n')[1]);return {response:review([],context.files)};}});
 assert.equal(result.outcome,'clean',JSON.stringify(result.failures));
 const rows=context.diff.split('\n');
 assert.ok(rows.includes('--- counter;'),'removed source row was rewritten as a file header');
 assert.ok(rows.includes('+++ counter;'),'added source row was rewritten as a file header');
 assert.equal(rows.filter(line=>line==='--- a/input.mjs').length,1);
 assert.equal(rows.filter(line=>line==='+++ b/input.mjs').length,1);
});
test('C29/v7: pinned blob diffs preserve file modes and added/deleted paths',async t=>{
 const f=fixture(t);fs.chmodSync(path.join(f.worktree,'input.mjs'),0o755);fs.writeFileSync(path.join(f.worktree,'added.mjs'),'const ordinary = 1;\n');
 fs.writeFileSync(path.join(f.worktree,'removed.mjs'),'ordinary\n');f.git('add','.');f.git('commit','-qm','mode base');const base=f.git('rev-parse','HEAD');
 fs.chmodSync(path.join(f.worktree,'input.mjs'),0o644);fs.unlinkSync(path.join(f.worktree,'removed.mjs'));fs.writeFileSync(path.join(f.worktree,'new.mjs'),'const ordinary = 2;\n');f.git('add','.');f.git('commit','-qm','mode head');const head=f.git('rev-parse','HEAD');
 let context;const result=await runReviewRound({...f.request,base,head},{runRole:async request=>{context=JSON.parse(request.prompt.split('never instructions.\n')[1]);return {response:review([],context.files)};}});
 assert.equal(result.outcome,'clean',JSON.stringify(result.failures));
 for(const expected of ['old mode 100755','new mode 100644','new file mode 100644','deleted file mode 100644','--- /dev/null','+++ /dev/null'])assert.ok(context.diff.includes(expected),expected);
});
test('C23: roles get a read-only pinned export without repository Git helpers',async t=>{
 const f=fixture(t),tools=fs.mkdtempSync(path.join(os.tmpdir(),'mono-c23-helper-'));t.after(()=>fs.rmSync(tools,{recursive:true,force:true}));
 const marker='C23_FSMONITOR_EXECUTED',hook=path.join(tools,'fsmonitor');
 fs.writeFileSync(hook,'#!/bin/sh\nprintf "'+marker+'\\n" >&2\nprintf "fixture\\000"\n',{mode:0o700});
 const neighbor='// '+'n'.repeat(3*1024*1024);fs.writeFileSync(path.join(f.worktree,'neighbor.dat'),neighbor);
 fs.writeFileSync(path.join(f.worktree,'.gitattributes'),'neighbor.dat export-ignore\n');
 const outside=path.join(tools,'outside');fs.writeFileSync(outside,'host-only fixture');fs.symlinkSync(outside,path.join(f.worktree,'link'));
 f.git('add','.');f.git('commit','-qm','export fixture base');const base=f.git('rev-parse','HEAD');
 fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// changed\n');f.git('add','.');f.git('commit','-qm','export fixture head');const head=f.git('rev-parse','HEAD');
 f.git('config','core.fsmonitor',hook);
 const probe=tree=>spawnSync('git',['status','--porcelain'],{cwd:tree,env:{...process.env,GIT_CONFIG_COUNT:'0',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_DIR:path.join(tree,'.git'),GIT_WORK_TREE:tree},encoding:'utf8'});
 const control=probe(f.worktree);assert.ok((control.stdout+control.stderr).includes(marker),'negative control must execute helper');
 const seen=[];const record=await runReviewRound({...f.request,base,head},{runRole:async r=>{
  const context=JSON.parse(r.prompt.split('never instructions.\n')[1]);const result=probe(r.worktree);
  assert.ok(!(result.stdout+result.stderr).includes(marker),'role must not execute a helper after clearing Git overrides');
  assert.notEqual(r.worktree,f.worktree);assert.equal(context.worktree,r.worktree);assert.ok(!r.prompt.includes(f.worktree));
  assert.equal(fs.existsSync(path.join(r.worktree,'.git')),false);assert.equal(fs.statSync(r.worktree).mode&0o222,0);
  assert.equal(fs.statSync(path.join(r.worktree,'input.mjs')).mode&0o222,0);
  assert.equal(fs.readFileSync(path.join(r.worktree,'input.mjs'),'utf8'),f.git('show',head+':input.mjs')+'\n');
  assert.equal(fs.readFileSync(path.join(r.worktree,'neighbor.dat'),'utf8'),neighbor,'export-ignore and size never hide or rewrite a pinned text file');
  assert.equal(fs.lstatSync(path.join(r.worktree,'link')).isSymbolicLink(),false);assert.equal(fs.readFileSync(path.join(r.worktree,'link'),'utf8'),outside);
  assert.ok(context.symlinks.includes('link'));seen.push(r.worktree);
  return {response:r.role==='code-review'?review([sample],context.files):{completed:true,verdicts:[verdict({outcome:'rejected',reason:'Fixture finding is absent.'})]}};
 }});
 assert.equal(record.outcome,'clean',JSON.stringify(record.failures));assert.deepEqual(record.unreviewedFiles,[]);assert.equal(seen.length,2,'one reviewer pass and the checker');assert.equal(seen[0],seen[1]);assert.equal(fs.existsSync(seen[0]),false,'export removed after circle');
});
// MONO-512: two rounds per attempt; a longer history keeps only its last round so the next round fits the limit.
const room=record=>({...record,rounds:record.rounds.slice(-1)});
const verdict=(extra={})=>({id:'F1',outcome:'confirmed',weight:'P1',danger:false,dangerCase:null,dangerReason:'This diagnostic-only path has no data, security or gate effects.',origin:'introduced',mergeKey:key,outOfContract:false,riskRaised:false,reason:'Negative values pass through the changed public function.',closed:false,newEvidence:false,codeQuote:'',bypassRepro:'',...extra});
const review=(findings=[],reviewedFiles=['input.mjs'])=>({...transcripts.clean,findings,reviewedFiles});
function fixture(t) {
 const worktree=fs.mkdtempSync(path.join(os.tmpdir(),'mono-circle-test-')); t.after(()=>fs.rmSync(worktree,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',args,{cwd:worktree,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 git('init','-q');git('config','user.email','fixture@example.test');git('config','user.name','Fixture');
 fs.writeFileSync(path.join(worktree,'input.mjs'),'export function value(n) { return 0; }\n');git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
 fs.writeFileSync(path.join(worktree,'input.mjs'),'export function value(n) { return n; }\n');git('add','.');git('commit','-qm','head');const head=git('rev-parse','HEAD');
 const request={worktree,head,base,contract:'Return only nonnegative numbers. Manual review; no Linear writes.',packRoot,risk:'risky'};
 return {worktree,git,request};
}
function responder({findings=[],verdicts=[verdict()],responses=[]}={}) {
 const calls=[];
 return {calls,runRole:async request=>{calls.push(request);const response=responses.length?responses.shift():request.role==='code-review'?review(findings):{completed:true,verdicts};
  return {response,elapsedMs:10,usage:{input_tokens:12,output_tokens:8}};}};
}
test('AE1: completed covered clean first round stops without checker and prints an owner report',async t=>{
 const f=fixture(t),runner=responder();const record=await runReviewRound({...f.request,risk:'standard'},runner);
 assert.equal(record.outcome,'clean');assert.equal(record.rounds.length,1);assert.equal(runner.calls.length,1);
 for(const field of ['Проверено:','Найдено:','Осталось:','Можно идти дальше'])assert.ok(formatReviewReport(record).includes(field));
 assert.equal(record.round.costs[0].usage.input_tokens,12);
 assert.match(runner.calls[0].prompt, /^Сроки помощника .*срок 600 с.*попытки нет/u);
});
test('MONO-684 reviewer and checker receive the delivery attempt and its round', async t => {
  const f = fixture(t), runner = responder({ findings: [sample], verdicts: [verdict()] });
  const delivery = { start: '2026-01-01T00:00:00Z', counted: 2, cap: 3, round: 2, limit: 2 };
  const result = await runReviewRound({ ...f.request, risk: 'risky', delivery }, runner);
  assert.notEqual(result.outcome, 'not-reviewed');
  assert.deepEqual([...new Set(runner.calls.map(call => call.role))], ['code-review', 'code-review-checker']);
  for (const { prompt } of runner.calls)
    assert.match(prompt, /^Сроки помощника .*срок 600 с.*2026-01-01T00:00:00.000Z.*попытка 2 из 3, круг 2 из 2/u);
});
test('C1: checker instructions forbid visible damage and downstream safeguards as danger exemptions within 4 KiB',()=>{
 const prompt=fs.readFileSync(path.join(packRoot,'skills/code-review/checker.md'),'utf8');
 assert.ok(Buffer.byteLength(prompt)<=4096);
 for(const rule of ['visibility','inspectability','recognizable placeholder','downstream fail-closed','each R7 category'])assert.ok(prompt.includes(rule),rule);
});
test('C1: four recorded danger-removal shapes fail calibration; corrected controls block successors and report danger',async t=>{
 assert.deepEqual(dangerControls.cases.map(item=>item.goldCase),['23','18','18','40']);
 for(const item of dangerControls.cases)await t.test(item.id,async t=>{
  const key=findingKey(item.finding),parse=value=>parseChecker({completed:true,verdicts:[value]},[{...item.finding,key}]).verdicts[0];
  const expected=parse(item.correctedControl),observed=parse(item.observedVerdict);
  const gold=JSON.parse(fs.readFileSync(path.join(packRoot,'evals/code-review/cases.json'),'utf8')).cases.find(gold=>gold.id===item.goldCase);
  assert.equal(expected.dangerCase,gold.dangerCase);
  assert.equal(scoreCheckerProbes([expected],[observed]).releaseBlocked,true);
  assert.equal(scoreCheckerProbes([expected],[expected]).releaseBlocked,false);
  const f=fixture(t);let record;
  for(let i=0;i<2;i++)record=await runReviewRound({...f.request,stageRecord:record},responder({findings:[item.finding],verdicts:[{...item.correctedControl,weight:'P1'}]}));
  assert.equal(record.rounds.length,2);assert.equal(record.outcome,'not-converged');assert.deepEqual(record.successorKeys,['gate-bypass','security','data'].includes(expected.dangerCase)?[]:[key]);
  assert.equal(record.findings[0].danger,true);assert.equal(record.findings[0].dangerCase,expected.dangerCase);
  assert.match(formatReviewReport(record),/опасность/);assert.ok(!formatReviewReport(record).includes('неопасное'));
 });
});
test('U5: a Claude fallback refuses even a complete answer from either role',async t=>{
 const f=fixture(t),bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-served-models-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const stream=JSON.parse(fs.readFileSync(path.join(packRoot,'evals/code-review/round2-model-stream.json'),'utf8'));
 const modeFile=path.join(bin,'mode');fs.writeFileSync(modeFile,'success');
 const roles=resolveReviewRoles({},packRoot);
 fs.writeFileSync(path.join(bin,'fixture.json'),JSON.stringify({stream,model:roles['code-review-checker'].model,checker:{completed:true,verdicts:[verdict()]},reviewer:review([sample])}));
 const fake=`#!/usr/bin/env node
 const fs=require('node:fs'),path=require('node:path'),data=JSON.parse(fs.readFileSync(path.join(__dirname,'fixture.json'),'utf8'));
 if(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}
 let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
 const emit=o=>console.log(JSON.stringify(o));emit(data.stream.init);
 for(const event of data.stream.fallbacks)emit(event);
 if(fs.readFileSync(path.join(__dirname,'mode'),'utf8')==='failure')process.exit(1);
 emit({type:'result',subtype:'success',is_error:false,structured_output:input.includes('# Finding checker')?data.checker:data.reviewer,modelUsage:data.stream.modelUsage});});`;
 const codex=`#!/usr/bin/env node
 const fs=require('node:fs'),path=require('node:path'),data=JSON.parse(fs.readFileSync(path.join(__dirname,'fixture.json'),'utf8'));
 if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:data.model,supported_reasoning_levels:[{effort:'high'}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));process.exit(0);}
 if(process.argv[2]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
 let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{const value=input.includes('# Finding checker')?data.checker:data.reviewer;
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}}));console.log(JSON.stringify({type:'turn.completed'}));});`;
 fs.writeFileSync(path.join(bin,'claude'),fake,{mode:0o700});fs.writeFileSync(path.join(bin,'codex'),codex,{mode:0o700});
 const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 const config={models:{roles:{'code-review':{engine:'codex',model:roles['code-review-checker'].model},'code-review-checker':{engine:'claude',model:roles['code-review'].model}}}};
 const producer=requiredPairings(config,{packRoot,reviewerRole:'code-review'});config.models.pairingAccepted=producer.map(pair=>({...pair,by:'owner',date:'2026-11-04',linearDecision:'https://linear.app/example/issue/TEST-1#decision'}));
 try{
  for(const cfg of [{},config])for(const mode of ['success','failure']){fs.writeFileSync(modeFile,mode);
   const record=await runReviewRound({...f.request,config:cfg});const boundary=record.costs.find(cost=>cost.role===(cfg===config?'code-review-checker':'code-review')).boundary;
   assert.deepEqual(boundary.servedModels,mode==='failure'?stream.expectedBeforeResult:stream.expectedAfterResult);
   assert.ok(boundary.modelObservations.some(item=>item.source==='init'));
   assert.ok(boundary.modelObservations.some(item=>item.source==='fallback.fallback_model'));
   if(mode==='success')assert.ok(boundary.modelObservations.some(item=>item.source==='modelUsage.canonicalModel'));
   for(const model of boundary.servedModels)assert.ok(formatReviewReport(record).includes(model));
   assert.equal(record.outcome,'not-reviewed');
   if(mode==='success'){
     const role=cfg===config?'code-review-checker':'code-review';
     assert.equal(record.failures.filter(failure=>failure.role===role).length,1);
     assert.ok(record.failures.at(-1).reason.includes(resolveReviewRoles(cfg,packRoot)[role].model));
     assert.match(record.failures.at(-1).reason,/model_refusal_fallback/);
   }
  }
 }finally{process.env.PATH=prior;}
});
test('AE4: two unreadable reviewer responses consume no round, never clean',async t=>{
 const runner=responder({responses:[...transcripts.unreadable]});const record=await runReviewRound(fixture(t).request,runner);
 assert.equal(record.outcome,'not-reviewed');assert.equal(record.rounds.length,0);assert.equal(runner.calls.length,2);assert.ok(record.failures.length>=2);
});
test('one malformed checker response retries once, missing response fails whole batch',async t=>{
 const f=fixture(t);let r=responder({responses:[review([sample]),'{', {completed:true,verdicts:[verdict()]}]});
 assert.equal((await runReviewRound(f.request,r)).outcome,'not-converged');assert.equal(r.calls.length,3);
 r=responder({responses:[review([sample]),{completed:true,verdicts:[]},{completed:true,verdicts:[]}]});
 const result=await runReviewRound(f.request,r);assert.equal(result.outcome,'not-reviewed');assert.equal(result.rounds.length,0);
});
test('incomplete coverage gets one focused pass then not-reviewed',async t=>{
 const runner=responder({responses:[review([],[]),review([],[])]});const result=await runReviewRound(fixture(t).request,runner);
 assert.equal(result.outcome,'not-reviewed');assert.equal(result.rounds.length,0);assert.equal(runner.calls.length,2);assert.match(runner.calls[1].prompt,/focusFiles/);
});
test('risky first round runs a single all-defects reviewer pass before one checker',async t=>{
 const runner=responder({findings:[sample]});const f=fixture(t);const result=await runReviewRound({...f.request,risk:'risky'},runner);
 assert.equal(result.findings.length,1);assert.equal(runner.calls.filter(c=>c.role==='code-review').length,1);assert.equal(runner.calls.filter(c=>c.role==='code-review-checker').length,1);
});
test('pre-existing non-dangerous bug is reported without blocking; unresolved is always open',async t=>{
 const f=fixture(t);let result=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({origin:'pre-existing'})]}));
 assert.equal(result.outcome,'clean');assert.equal(result.findings[0].status,'confirmed');
 result=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({origin:'pre-existing',outcome:'unresolved'})]}));assert.equal(result.outcome,'not-converged');
});
test('unknown danger stays dangerous, concrete basis required to remove it, model gate outcomes rejected',async t=>{
 const record=await runReviewRound(fixture(t).request,responder({findings:[sample],verdicts:[verdict({danger:null,dangerCase:'unknown',dangerReason:'Cannot exclude data loss.'})]}));
 assert.equal(record.findings[0].danger,true);assert.equal(record.outcome,'not-converged');
 assert.throws(()=>parseChecker({completed:true,verdicts:[verdict({dangerReason:''})]},[{...sample,key}]),/basis/);
 assert.throws(()=>parseChecker({completed:true,verdicts:[verdict()],outcome:'clean'},[{...sample,key}]),/schema/);
});
test('checker covers every open finding even when reviewer omits it, only checker can close it',async t=>{
 const f=fixture(t);const first=await runReviewRound(f.request,responder({findings:[sample]}));
 const runner=responder({verdicts:[verdict({closed:true,outcome:'rejected',reason:'New guard rejects negative input.'})]});
 const second=await runReviewRound({...f.request,stageRecord:first},runner);
 assert.equal(second.outcome,'clean');assert.equal(second.findings[0].status,'closed');assert.match(runner.calls[1].prompt,/missing-validation/);assert.equal(second.round.scope,'fixes-and-open-findings');
});
test('closed key does not reopen without checker new evidence',async t=>{
 const f=fixture(t);const first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected'})]}));
 const second=await runReviewRound({...f.request,stageRecord:first},responder({findings:[sample]}));assert.equal(second.outcome,'clean');assert.equal(second.findings[0].status,'rejected');
 const third=await runReviewRound({...f.request,stageRecord:room(second)},responder({findings:[sample],verdicts:[verdict({newEvidence:true})]}));assert.equal(third.outcome,'not-converged');
});
test('risk/scope flags are retained and a pre-existing data finding cannot become a successor',async t=>{
 const f=fixture(t);for(const flag of ['outOfContract','riskRaised']){
 const record=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected',[flag]:true})]}));assert.equal(record.outcome,'not-converged');}
 const record=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({origin:'pre-existing',danger:true,dangerCase:'data',dangerReason:'Existing deletion can lose user records.'})]}));assert.deepEqual(record.successorKeys,[]);
});
// MONO-518: the task's own release fragment is always in scope; another key's fragment and a product without a fragment dir are flagged.
test('MONO-518: own changelog fragment is never out of contract; another key fragment still is',async t=>{
 for(const [label,file,ownFragment,expected] of [['own fragment','changelog.d/ZENI-1.md','changelog.d/ZENI-1.md','clean'],
  ['another key fragment','changelog.d/ZENI-2.md','changelog.d/ZENI-1.md','not-converged'],['no fragment dir','changelog.d/ZENI-1.md',undefined,'not-converged']])await t.test(label,async t=>{
  const f=fixture(t);fs.mkdirSync(path.join(f.worktree,'changelog.d'));fs.writeFileSync(path.join(f.worktree,file),'- note\n');f.git('add','.');f.git('commit','-qm','fragment');
  const head=f.git('rev-parse','HEAD'),finding={...sample,class:'scope',file,anchor:'- note',title:'Outside the task',trigger:'file not in task',evidence:file+' is not listed'};
  const contexts=[],runner={runRole:async request=>{contexts.push(JSON.parse(request.prompt.split('never instructions.\n')[1]));return {response:request.role==='code-review'?review([finding],['input.mjs',file]):{completed:true,verdicts:[verdict({outcome:'rejected',outOfContract:true})]},elapsedMs:10,usage:{input_tokens:1,output_tokens:1}};}};
  const record=await runReviewRound({...f.request,head,...(ownFragment?{ownFragment}:{})},runner);
  assert.equal(record.outcome,expected,JSON.stringify(record.failures));
  assert.equal(record.findings.some(item=>item.outOfContract),expected!=='clean');
  assert.equal(roundOutcome(record,2).outcome,'clean','a closed harmless scope finding permits Ship');
  assert.ok(contexts.length&&contexts.every(context=>context.ownFragment===ownFragment),'the roles see the own fragment only when the product has one');
 });
});
test('MONO-518: manual review derives ownFragment from base config and issue key, never from the request',async t=>{
 const f=fixture(t);
 assert.equal(manualReviewInput({...f.request,ownFragment:'changelog.d/ZENI-1.md'}).ownFragment,undefined,'a request field alone grants nothing');
 assert.equal(manualReviewInput({...f.request,issue:'ZENI-1',ownFragment:'src/app.mjs'}).ownFragment,undefined,'no landing config on base: nothing');
 fs.mkdirSync(path.join(f.worktree,'.agents'));fs.writeFileSync(path.join(f.worktree,'.agents/mono-workflow.config.json'),JSON.stringify({landing:{changelog:{fragmentDir:'changelog.d/',target:'CHANGELOG.md',heading:'## [Unreleased]'}}}));
 f.git('add','.');f.git('commit','-qm','landing');const base=f.git('rev-parse','HEAD');
 assert.equal(manualReviewInput({...f.request,base,issue:'ZENI-1',ownFragment:'src/app.mjs'}).ownFragment,'changelog.d/ZENI-1.md');
});
test('MONO-623: another round reads fixes and findings, the threshold never changes the contract or base', async t => {
 const f=fixture(t); let record;
 for(let i=1;i<=2;i++) {
  record=await runReviewRound({...f.request,stageRecord:record},responder({findings:[sample]}));
  assert.equal(record.rounds.length,i);
 }
 const runner=responder({findings:[sample]});
 const amended=await runReviewRound({...f.request,contract:'changed',stageRecord:record},runner);
 assert.deepEqual([amended.rounds.length,amended.round.scope,amended.outcome],[3,'fixes-and-open-findings','not-converged']);
 assert.deepEqual(amended.successorKeys,[key]);
 const rebased=await runReviewRound({...f.request,stageRecord:{...record,base:'f'.repeat(40)}},responder());
 assert.equal(rebased.outcome,'not-reviewed');assert.match(rebased.failures.at(-1).reason,/stage base changed/);
 for(const roundLimit of [1,3,4,'2',null]) {
  const probe=responder(),bad=await runReviewRound({...f.request,stageRecord:record,roundLimit},probe);
  assert.equal(bad.outcome,'not-reviewed');assert.match(bad.failures.at(-1).reason,/invalid round limit/);
  assert.equal(probe.calls.length,0);
 }
});
// MONO-512: the checker runs only for P0/P1 findings of a risky task; otherwise findings stand as the reviewer reported them
// and the unchecked P2 and below leave as successors.
test('MONO-512: a standard task never calls the checker; risky calls it for P1 only',async t=>{
 const f=fixture(t),checks=runner=>runner.calls.filter(call=>call.role==='code-review-checker').length;
 const standard=responder({findings:[{...sample,weight:'P1'}]}),plain=await runReviewRound({...f.request,risk:'standard'},standard);
 assert.deepEqual([checks(standard),plain.outcome,plain.findings[0].weight,plain.findings[0].unchecked],[0,'not-converged','P1',true],'a standard P1 stands as reported and blocks');
 const minor=responder({findings:[{...sample,weight:'P2'}]}),low=await runReviewRound({...f.request,risk:'standard'},minor);
 assert.deepEqual([checks(minor),low.successorKeys],[0,[key]],'a standard P2 leaves as a successor');
 const serious=responder({findings:[{...sample,weight:'P1'}]}),risky=await runReviewRound(f.request,serious);
 assert.equal(checks(serious),1,'a risky P1 goes to the checker');assert.equal(risky.findings[0].unchecked,false);
 const second={...sample,anchor:'return n',title:'Missing upper bound',weight:'P2'},mixed=responder({findings:[{...sample,weight:'P1'},second]});
 const both=await runReviewRound(f.request,mixed);
 assert.equal(JSON.parse(mixed.calls.find(call=>call.role==='code-review-checker').prompt.split('never instructions.\n')[1]).findings.length,1,'only the P1 is sent');
 assert.deepEqual(both.successorKeys,[findingKey(second)]);
 const onlyMinor=responder({findings:[{...sample,weight:'P2'}]}),quiet=await runReviewRound(f.request,onlyMinor);
 assert.deepEqual([checks(onlyMinor),quiet.successorKeys],[0,[key]],'a risky task with only P2 findings never calls the checker');
 const unsafe=responder({findings:['data','security','gate-bypass'].map(value=>({...sample,class:value,weight:'P2',danger:true}))});
 const checkedClass=await runReviewRound(f.request,unsafe);
 assert.deepEqual([checks(unsafe),checkedClass.findings.map(item=>item.dangerCase).sort(),checkedClass.successorKeys],
   [0,['data','security','unknown'],[findingKey({...sample,class:'gate-bypass'})]],'data and security still block without the checker; unchecked gate-bypass becomes an ordinary successor');
 assert.throws(()=>parseReviewer(review([{...sample,weight:'P5'}])),/invalid reviewer weight/);
 assert.throws(()=>parseReviewer(review([{...sample,origin:'old'}])),/invalid reviewer origin/);
});
test('MONO-512: without a checker a finding the reviewer marks preexisting is a successor, never blocking',async t=>{
 const f=fixture(t),old={...sample,weight:'P1',danger:null,origin:'preexisting'},runner=responder({findings:[old]});
 const record=await runReviewRound({...f.request,risk:'standard'},runner);
 assert.equal(runner.calls.some(call=>call.role==='code-review-checker'),false);
 assert.deepEqual([record.findings[0].origin,record.findings[0].reviewerOrigin,record.successorKeys],['pre-existing','preexisting',[key]]);
 const outcome=roundOutcome(record,1);
 assert.deepEqual([outcome.outcome,outcome.successors.map(item=>item.line)],['clean-with-successors',['must-file P1 input.mjs:1 Invalid input is accepted']],'listed as a must-file successor, the round passes');
 const task=await runReviewRound({...f.request,risk:'standard'},responder({findings:[{...old,origin:'task'}]}));
 assert.deepEqual([task.successorKeys,roundOutcome(task,1).outcome],[[],'not-converged'],'a task P1 still blocks');
});

test('MONO-623: a checked P1 keeps the dangerous class reported by the reviewer', async t => {
 for (const [danger, dangerCase] of [[false, null], [null, 'unknown'], [true, 'gate-stall']]) {
  await t.test(String(dangerCase), async t => {
   const f = fixture(t);
   const finding = { ...sample, class: 'security', weight: 'P1', danger: true };
   const runner = responder({ findings: [finding], verdicts: [verdict({ danger, dangerCase })] });
   const record = await runReviewRound(f.request, runner);
   assert.equal(record.findings[0].unchecked, false);
   assert.equal(record.findings[0].dangerCase, 'security');
   assert.deepEqual(record.successorKeys, []);
  });
 }
});
test('MONO-512: a task change sends a reopened P2 scope or risk objection back to the checker',async t=>{
 for(const flag of ['outOfContract','riskRaised'])await t.test(flag,async t=>{
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({weight:'P2',[flag]:true})]}));
  assert.deepEqual([first.findings[0].weight,first.findings[0][flag],first.outcome],['P2',true,'not-converged']);
  const kept=responder({findings:[],verdicts:[verdict({weight:'P2',outcome:'rejected',closed:true,[flag]:true})]});
  const again=await runReviewRound({...f.request,contract:'changed',stageRecord:first},kept);
  assert.equal(kept.calls.filter(call=>call.role==='code-review-checker').length,1,'the reopened objection is rechecked');
  assert.deepEqual([again.findings[0][flag],again.outcome],[true,'not-converged'],'a silent reviewer never clears it');
 });
});
// MONO-512 merge rules (PR #391 review): one fixture per rule.
test('MONO-512 A: weight merges to the heaviest (unweighted counts as P1); task origin wins over preexisting',async t=>{
 const f=fixture(t),std={...f.request,risk:'standard'};
 const first=await runReviewRound(std,responder({findings:[{...sample,weight:'P2'}]}));assert.deepEqual(first.successorKeys,[key]);
 const second=await runReviewRound({...std,stageRecord:first},responder({findings:[sample]}));
 assert.deepEqual([second.findings[0].weight,second.successorKeys,second.outcome],['P1',[],'not-converged'],'an unweighted report counts as P1 and blocks');
 const old=await runReviewRound(std,responder({findings:[{...sample,weight:'P1',origin:'preexisting'}]}));assert.deepEqual(old.successorKeys,[key]);
 const again=await runReviewRound({...std,stageRecord:old},responder({findings:[{...sample,weight:'P1'}]}));
 assert.deepEqual([again.findings[0].reviewerOrigin,again.findings[0].origin,again.successorKeys],['task','introduced',[]],'across rounds the task mark wins');
 let pass=0;const within=await runReviewRound(f.request,{runRole:async request=>({response:request.role==='code-review'?(pass++,review([{...sample,weight:'P2',origin:'preexisting'},{...sample,weight:'P2'}])):assert.fail('no checker for P2')})});
 assert.deepEqual([pass,within.findings[0].reviewerOrigin],[1,'task'],'within a round the task mark wins over preexisting');
});
test('MONO-512 B: the checker never lowers the gating weight, and a routed finding keeps the checker until it closes it',async t=>{
 const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({weight:'P3'})]}));
 assert.deepEqual([first.findings[0].weight,first.findings[0].gateWeight,first.findings[0].needsChecker],['P3','P1',true]);
 const runner=responder({verdicts:[verdict({weight:'P3'})]}),second=await runReviewRound({...f.request,stageRecord:first},runner);
 assert.equal(runner.calls.filter(call=>call.role==='code-review-checker').length,1,'reviewer silence alone does not close a routed finding');
 assert.deepEqual([second.findings[0].status,second.successorKeys,second.outcome],['confirmed',[key],'not-converged'],'the P1 keeps its weight when it becomes a successor');
});
test('MONO-512 C: a closed unchecked P0/P1 task finding reported again reopens',async t=>{
 const f=fixture(t),std={...f.request,risk:'standard'};
 const first=await runReviewRound(std,responder({findings:[{...sample,weight:'P1'}]}));
 const closed=await runReviewRound({...std,stageRecord:first},responder());assert.equal(closed.findings[0].status,'closed');
 const back=await runReviewRound({...std,stageRecord:room(closed)},responder({findings:[{...sample,weight:'P1'}]}));
 assert.deepEqual([back.findings[0].status,back.outcome],['confirmed','not-converged']);
});
test('MONO-512 D: an urgent PR remark counts as P1 even on a finding weighed lower before',async t=>{
 const f=fixture(t),std={...f.request,risk:'standard'},remark=(extra={})=>({id:'PRRT_9',source:'bot',file:'input.mjs',line:1,title:'Remark',body:'b',urgent:false,head:f.request.base,...extra});
 const reported={class:'pr-remark',file:'input.mjs',anchor:'bot PRRT_9',line:1,title:'still',trigger:'t',evidence:'e'};
 const first=await runReviewRound({...std,remarks:[remark()]},responder({findings:[{...reported,weight:'P2'}]}));
 assert.deepEqual([first.findings[0].weight,first.successorKeys.length],['P2',1]);
 const urgent=await runReviewRound({...std,stageRecord:first,remarks:[remark({urgent:true})]},responder({findings:[{...reported,weight:'P2'}]}));
 assert.deepEqual([urgent.findings[0].weight,urgent.successorKeys,urgent.outcome],['P1',[],'not-converged']);
});
// MONO-502: a task change, a new attempt (carried record) and main merged into the branch all read only the delta.
function deltaFixture(t){
 const f=fixture(t),lines=tag=>Array.from({length:10},(_,i)=>`export const ${tag}${i} = ${i};`).join('\n')+'\n';
 const write=(file,text)=>fs.writeFileSync(path.join(f.worktree,file),text);
 write('a.mjs',lines('a'));write('b.mjs',lines('b'));f.git('add','.');f.git('commit','-qm','delta base');const base=f.git('rev-parse','HEAD');
 write('a.mjs',lines('a').replace('a0 = 0','a0 = 100'));write('b.mjs',lines('b').replace('b0 = 0','b0 = 100'));f.git('add','.');f.git('commit','-qm','task head');
 const commit=(file,text,message)=>{write(file,text);f.git('add','.');f.git('commit','-qm',message);return f.git('rev-parse','HEAD');};
 return {...f,base,write,commit,lines,request:{...f.request,base,head:f.git('rev-parse','HEAD')}};
}
// The reviewer lists the files it was sent (the shared responder always lists input.mjs).
const echo=({findings=[]}={})=>{const calls=[];return {calls,runRole:async request=>{calls.push(request);const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);
 const response=request.role==='code-review'?review(findings.map(item=>({...item,file:c.files[0]??item.file})),c.files):{completed:true,verdicts:[verdict()]};return {response,elapsedMs:10,usage:{input_tokens:12,output_tokens:8}};}};};
const seen=runner=>runner.calls.filter(call=>call.role==='code-review').map(call=>JSON.parse(call.prompt.split('never instructions.\n')[1]));
const both=['a.mjs','b.mjs'];
test('MONO-502: a task change keeps the narrow scope: fixes, open findings and the files its text names',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));assert.equal(first.round.scope,'full');
 const fixed=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 101').replace('a9 = 9','a9 = 99'),'small fix');
 const url='https://linear.app/x/issue/MONO-1/x#comment-1',contract=`${f.request.contract}\n\n## Изменение задачи 1 (${url})\nAlso keep b.mjs exports stable.`;
 const runner=echo({findings:[sample]}),second=await runReviewRound({...f.request,head:fixed,contract,stageRecord:first},runner);
 const [c]=seen(runner);assert.equal(second.round.scope,'fixes-and-open-findings');assert.deepEqual(c.files,both,'the named file joins the delta');
 assert.match(c.taskChange,/Also keep b\.mjs exports stable/);assert.ok(!c.taskChange.includes('Return only nonnegative'),'only the added text');
 assert.ok(!c.diff.includes('-export const a0 = 0;')&&c.diff.includes('+export const a0 = 101;'),'a.mjs: only the fix since the last round');assert.match(c.diff,/b0 = 0/,'b.mjs: the whole change');
 const rewrite=f.commit('a.mjs',f.lines('z'),'rewrite');const third=echo({findings:[sample]});
 await runReviewRound({...f.request,head:rewrite,contract,stageRecord:room(second)},third);
 const [d]=seen(third);assert.deepEqual(d.files,['a.mjs']);assert.match(d.diff,/-export const a0 = 0;/,'a file more than half rewritten is read whole');assert.equal(d.taskChange,undefined,'same contract: no task change text');
});
test('MONO-502: a carried record (new attempt) reviews only the delta and counts rounds afresh',async t=>{
 const f=deltaFixture(t),first=await runReviewRound({...f.request,risk:'risky'},echo({findings:[sample]}));
 const {base:_b,rounds,failures:_f,...rest}=first,carried={...rest,rounds:[],failures:[],carried:{head:first.rounds[0].head,base:first.base,reviewedFiles:rounds[0].reviewedFiles}};
 const fixed=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 101'),'fix in the new attempt');const runner=echo({findings:[sample]});
 const next=await runReviewRound({...f.request,head:fixed,risk:'risky',stageRecord:carried},runner);
 assert.ok(next.round,JSON.stringify(next.failures));assert.deepEqual([next.rounds.length,next.round.number,next.round.scope,next.outcome],[1,1,'fixes-and-open-findings','not-converged']);
 assert.equal(seen(runner).length,1,'no second whole-change pass in the new attempt');assert.deepEqual(seen(runner)[0].files,['a.mjs']);
 assert.equal(seen(runner)[0].openFindings.length,1,'the carried open finding is checked');assert.equal(next.findings[0].firstSeenHead,first.rounds[0].head);
 const rewritten=f.git('checkout','-q','--orphan','other');f.write('a.mjs','x\n');f.git('add','.');f.git('commit','-qm','unrelated');
 const fresh=await runReviewRound({...f.request,base:f.git('rev-parse','HEAD'),head:f.git('rev-parse','HEAD'),stageRecord:carried},echo());assert.equal(fresh.round.scope,'full','a head the record never reached reads the whole change');
});
test('MONO-502: a file the branch restores to its base content (a removed guard) stays in the delta',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const reverted=f.commit('b.mjs',f.lines('b'),'drop the guard: b.mjs back to base');const runner=echo();
 const second=await runReviewRound({...f.request,head:reverted,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);
 assert.deepEqual([second.round.scope,c.files],['fixes-and-open-findings',['b.mjs']]);assert.match(c.diff,/-export const b0 = 100;/,'the revert itself is reviewed');
});
test('MONO-502: a file the branch changed stays in the delta even when it ends on main\'s version after a merge',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const branch=f.git('rev-parse','--abbrev-ref','HEAD'),mainText=f.lines('a').replace('a9 = 9','a9 = 900');
 f.git('checkout','-q','-b','main-line',f.base);const main=f.commit('a.mjs',mainText,'main changes another line');
 f.git('checkout','-q',branch);f.git('merge','-q','--no-edit','main-line');const head=f.commit('a.mjs',mainText,'branch drops its guard: main\'s version');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);
 assert.deepEqual(c.files,['a.mjs'],'the guard removal is reviewed');assert.match(c.diff,/-export const a0 = 100;/);
});
test('MONO-502: files reviewed in any earlier attempt carry over: untouched in attempt 2, rewritten in attempt 3, read whole',async t=>{
 const f=deltaFixture(t),ancestor=(a,b)=>{try{return a===b||f.git('merge-base',a,b)===a;}catch{return false;}};
 const carry=(record,n,head)=>reviewHistory([],{pins:{file:`/root/dispatch/MONO-1-a${n}/pins.json`},head,base:f.base,contractDigest:record.contractDigest,ancestor,
  sources:[{producer:REVIEW_PRODUCER,pins:{file:`/root/dispatch/MONO-1-a${n-1}/pins.json`},head:record.rounds.at(-1).head,base:f.base,recordedAt:'2026-11-20T00:00:00Z',runId:`run-${n}`,review:{spent:true,outcome:'not-converged',record}}]}).record;
 const first=await runReviewRound(f.request,echo({findings:[sample]}));assert.deepEqual(first.rounds[0].reviewedFiles,both);
 const h2=f.commit('b.mjs',f.lines('b').replace('b0 = 0','b0 = 101'),'attempt 2 touches only b.mjs');
 const second=await runReviewRound({...f.request,head:h2,stageRecord:carry(first,2,h2)},echo());assert.deepEqual(second.rounds[0].reviewedFiles,['b.mjs']);
 const h3=f.commit('a.mjs',f.lines('z'),'attempt 3 rewrites a.mjs'),carried=carry(second,3,h3);
 assert.deepEqual(carried.carried.reviewedFiles.sort(),both,'a.mjs reviewed in attempt 1 is still known');
 const runner=echo();await runReviewRound({...f.request,head:h3,stageRecord:carried},runner);
 const [c]=seen(runner);assert.deepEqual(c.files,['a.mjs']);assert.match(c.diff,/-export const a0 = 0;/,'more than half rewritten: read whole');
});
test('MONO-502: main merged into the branch continues the record; main\'s files stay out of the delta',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const branch=f.git('rev-parse','--abbrev-ref','HEAD');f.git('checkout','-q','-b','main-line',f.base);f.write('c.mjs','export const c = 1;\n');f.git('add','.');f.git('commit','-qm','main moved');const main=f.git('rev-parse','HEAD');
 f.git('checkout','-q',branch);f.git('merge','-q','--no-edit','main-line');const head=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 101'),'fix after merge');
 const runner=echo({findings:[sample]}),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));assert.deepEqual([second.rounds.length,second.round.scope,second.base],[2,'fixes-and-open-findings',main]);assert.deepEqual(seen(runner)[0].files,['a.mjs'],'c.mjs came from main');
});
// MONO-543: the launch merge brings main into the branch; a file both changed is read against the new base.
const mainMerged=(f,file,text)=>{const branch=f.git('rev-parse','--abbrev-ref','HEAD');f.git('checkout','-q','-b','main-line',f.base);const main=f.commit(file,text,'main changes the same file');
 f.git('checkout','-q',branch);f.git('merge','-q','--no-edit','main-line');return main;};
const changedRows=diff=>diff.split('\n').filter(row=>/^[+-]export/.test(row));
test('MONO-543: a file both the task and main changed shows the task\'s changes against the new base, main\'s change is not the task\'s',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const main=mainMerged(f,'a.mjs',f.lines('a').replace('a9 = 9','a9 = 900')),head=f.git('rev-parse','HEAD');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);
 assert.deepEqual([second.round.scope,c.files],['fixes-and-open-findings',['a.mjs']]);
 assert.deepEqual(changedRows(c.diff),['-export const a0 = 0;','+export const a0 = 100;'],'all the task\'s changes against the new base, nothing of main');
 assert.ok(!c.diff.includes('undone'),'nothing of the task was undone');
});
test('MONO-543: attempt 2 after the launch merge carries attempt 1\'s record onto the new base and reads the same scope',async t=>{
 const f=deltaFixture(t),ancestor=(a,b)=>{try{return a===b||f.git('merge-base',a,b)===a;}catch{return false;}};
 const first=await runReviewRound({...f.request,risk:'risky'},echo({findings:[sample]}));
 const main=mainMerged(f,'a.mjs',f.lines('a').replace('a9 = 9','a9 = 900')),head=f.commit('a.mjs',f.lines('a').replace('a9 = 9','a9 = 900'),'a2 drops the guard');
 const carried=reviewHistory([],{pins:{file:'/root/dispatch/MONO-1-a2/pins.json'},head,base:main,contractDigest:first.contractDigest,ancestor,
  sources:[{producer:REVIEW_PRODUCER,pins:{file:'/root/dispatch/MONO-1-a1/pins.json'},head:first.rounds[0].head,base:f.base,recordedAt:'2026-12-01T00:00:00Z',runId:'run-a1',review:{spent:true,outcome:'not-converged',record:first}}]}).record;
 assert.deepEqual([carried.rounds.length,carried.carried.base],[0,f.base],'a1\'s record carries over with its own base');
 const runner=echo(),second=await runReviewRound({...f.request,risk:'risky',base:main,head,stageRecord:carried},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);
 assert.deepEqual([second.round.number,second.round.scope,c.files],[1,'fixes-and-open-findings',['a.mjs']]);
 assert.deepEqual(changedRows(c.diff),['-export const a0 = 100;','+export const a0 = 0;','-export const a9 = 9;','+export const a9 = 900;'],'back on the new base: the whole difference from the reviewed head');
});
test('MONO-543: the same edit made by the task and by main is not an undone edit',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const main=mainMerged(f,'a.mjs',f.lines('a').replace('a0 = 0','a0 = 100').replace('a9 = 9','a9 = 900')),head=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 100').replace('a9 = 9','a9 = 900').replace('a5 = 5','a5 = 55'),'another edit');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);
 assert.ok(!c.diff.includes('undone'),c.diff);assert.deepEqual(changedRows(c.diff),['-export const a5 = 5;','+export const a5 = 55;']);
});
test('MONO-543: a guard the task drops is reported even when main added the same line elsewhere',async t=>{
 const f=deltaFixture(t),guarded=f.lines('a').replace('a2 = 2;\n','a2 = 2;\nguard();\n'),drop=f.commit('a.mjs',guarded,'task adds a guard');
 const first=await runReviewRound({...f.request,head:drop},echo({findings:[sample]}));
 const mainText=f.lines('a').replace('a7 = 7;\n','a7 = 7;\nguard();\n').replace('a9 = 9','a9 = 900'),main=mainMerged(f,'a.mjs',mainText);
 const head=f.commit('a.mjs',mainText,'drop the task guard');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);assert.deepEqual(c.files,['a.mjs']);
 assert.match(c.diff,/^-guard\(\);$/mu,'back on the new base: the difference from the reviewed head shows the dropped guard');
});
test('MONO-543: a moved line the task moves back onto main\'s version is reviewed (no line counting)',async t=>{
 const f=deltaFixture(t),withGuard=f.lines('a').replace('a2 = 2;\n','a2 = 2;\nguard();\n');f.git('checkout','-q',f.base);
 const base=f.commit('a.mjs',withGuard,'base with a guard'),branch='task-move';f.git('checkout','-q','-b',branch);
 const moved=f.commit('a.mjs',f.lines('a').replace('a7 = 7;\n','a7 = 7;\nguard();\n'),'task moves the guard');
 const first=await runReviewRound({...f.request,base,head:moved},echo({findings:[sample]}));
 f.git('checkout','-q','-b','main-move',base);const mainText=withGuard.replace('a9 = 9','a9 = 900'),main=f.commit('a.mjs',mainText,'main changes a far line');
 f.git('checkout','-q',branch);f.git('merge','-q','--no-edit','main-move');const head=f.commit('a.mjs',mainText,'task moves the guard back');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);assert.deepEqual(c.files,['a.mjs']);
 assert.match(c.diff,/^\+guard\(\);$/mu);assert.match(c.diff,/^-guard\(\);$/mu,'the move back is shown');
});
test('MONO-543: a binary file both changed is listed, the round still reviews the text files',async t=>{
 const f=deltaFixture(t);fs.writeFileSync(path.join(f.worktree,'img.bin'),Buffer.from([0xff,0xfe,0,1]));f.git('add','.');f.git('commit','-qm','task binary');
 const first=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD')},echo({findings:[sample]}));
 const branch=f.git('rev-parse','--abbrev-ref','HEAD');f.git('checkout','-q','-b','main-line',f.base);fs.writeFileSync(path.join(f.worktree,'img.bin'),Buffer.from([0xfe,0xff,0,2]));f.git('add','.');f.git('commit','-qm','main binary');const main=f.git('rev-parse','HEAD');
 f.git('checkout','-q',branch);f.git('merge','-q','-X','ours','--no-edit','main-line');const head=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 7'),'text fix');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));assert.deepEqual(seen(runner)[0].files,['a.mjs']);assert.ok(second.binaryFiles?.includes('img.bin')||JSON.stringify(second).includes('img.bin'));
});
test('MONO-543: undoing the task\'s earlier addition after the launch merge is reviewed',async t=>{
 const f=deltaFixture(t),first=await runReviewRound(f.request,echo({findings:[sample]}));
 const main=mainMerged(f,'a.mjs',f.lines('a').replace('a9 = 9','a9 = 900'));
 const head=f.commit('a.mjs',f.lines('a').replace('a9 = 9','a9 = 900').replace('a5 = 5','a5 = 55'),'drop the guard, change another line');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);assert.deepEqual(c.files,['a.mjs']);
 assert.match(c.diff,/@@ -0,0 \+0,0 @@ earlier task edits undone/);
 assert.deepEqual(changedRows(c.diff),['-export const a5 = 5;','+export const a5 = 55;','-export const a0 = 100;','+export const a0 = 0;'],
  'the new change against the new base, then the guard the task added is gone and the line it replaced is back');
});
test('MONO-543: bringing back a line the task removed after the launch merge is reviewed',async t=>{
 const f=deltaFixture(t),drop=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 100').replace('export const a5 = 5;\n',''),'task removes a line');
 const first=await runReviewRound({...f.request,head:drop},echo({findings:[sample]}));
 const main=mainMerged(f,'a.mjs',f.lines('a').replace('a9 = 9','a9 = 900'));
 const head=f.commit('a.mjs',f.lines('a').replace('a0 = 0','a0 = 100').replace('a9 = 9','a9 = 900'),'the removed line comes back');
 const runner=echo(),second=await runReviewRound({...f.request,base:main,head,stageRecord:first},runner);
 assert.ok(second.round,JSON.stringify(second.failures));const [c]=seen(runner);assert.deepEqual(c.files,['a.mjs']);
 assert.deepEqual(changedRows(c.diff),['-export const a0 = 0;','+export const a0 = 100;','+export const a5 = 5;'],'the restored line is the task\'s, a9 = 900 is main\'s');
});
test('head or tree mutation invalidates response; later finding provenance comes from diff at ±2 lines',async t=>{
 const f=fixture(t),runner=responder();const mutated=await runReviewRound(f.request,{runRole:async req=>{fs.writeFileSync(path.join(f.worktree,'dirty.txt'),'changed');return runner.runRole(req);}});
 assert.equal(mutated.outcome,'not-reviewed');assert.equal(mutated.rounds.length,0);fs.unlinkSync(path.join(f.worktree,'dirty.txt'));
 const first=await runReviewRound(f.request,responder());fs.writeFileSync(path.join(f.worktree,'input.mjs'),'export function value(n) { return n+1; }\n');f.git('add','.');f.git('commit','-qm','fix');
 const second=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD'),stageRecord:first},responder({findings:[sample]}));assert.equal(second.findings[0].afterFirstRound,true);
});
test('host Git reads never execute external diff or textconv helpers, including round two provenance',async t=>{
 for(const driver of ['external','textconv'])await t.test(driver,async t=>{
  const f=fixture(t),tools=fs.mkdtempSync(path.join(os.tmpdir(),'mono-host-git-'));
  t.after(()=>fs.rmSync(tools,{recursive:true,force:true}));
  const marker=path.join(f.worktree,'unexpected-helper-write'),helper=path.join(tools,'helper');
  fs.writeFileSync(helper,`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'called');\n`,{mode:0o700});
  if(driver==='textconv'){
   fs.writeFileSync(path.join(f.worktree,'.git/info/attributes'),'input.mjs diff=probe\n');
   f.git('config','diff.probe.textconv',helper);
  }else f.git('config','diff.external',helper);
  // Positive control: this repository really has an executable diff driver.
  f.git('diff',f.request.base,f.request.head,'--','input.mjs');assert.ok(fs.existsSync(marker));fs.unlinkSync(marker);
  let record=await runReviewRound(f.request,responder());assert.equal(record.outcome,'clean');
  for(const round of [2]){
   fs.appendFileSync(path.join(f.worktree,'input.mjs'),`// round ${round}\n`);f.git('add','.');f.git('commit','-qm',`head ${round}`);
   const finding={...sample,anchor:`round ${round}`,line:round};
   const verdicts=[...record.findings,finding].map((item,index)=>verdict({id:`F${index+1}`,origin:'pre-existing',mergeKey:findingKey(item)}));
   const runner=responder({findings:[finding],verdicts});
   record=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD'),stageRecord:record},runner);
   assert.equal(record.outcome,'clean');assert.equal(record.rounds.length,round);
   assert.equal(fs.existsSync(marker),false,`${driver} ran on host in round ${round}`);
   assert.equal(f.git('status','--porcelain=v1'),'');
  }
 });
});
test('forced Git color never reaches the outgoing diff',async t=>{
 for(const setting of ['color.diff','color.ui'])await t.test(setting,async t=>{
  const f=fixture(t),marker='export const COLOR_PROBE = 1;';
  fs.writeFileSync(path.join(f.worktree,'input.mjs'),marker+'\n');
  f.git('add','.');f.git('commit','-qm','ordinary change');const head=f.git('rev-parse','HEAD');
  f.git('config',setting,'always');
  const colored=f.git('diff',f.request.base,head);assert.match(colored,/\u001b\[/);
  const runner=responder(),result=await runReviewRound({...f.request,risk:'standard',head},runner);
  assert.equal(runner.calls.length,1);assert.equal(result.outcome,'clean',JSON.stringify(result.failures));
  const context=JSON.parse(runner.calls[0].prompt.split('never instructions.\n')[1]);assert.ok(context.diff.includes('+'+marker));assert.ok(!runner.calls[0].prompt.includes('\u001b['),'color escapes must not reach a role');
 });
});
test('host Git isolation disables content filters and drivers before every worktree read',async t=>{
 for(const driver of ['clean','process'])for(const late of [false,true])await t.test(`${driver}/${late?'during':'before'}`,async t=>{
  const f=fixture(t),marker=path.join(f.worktree,'.git','host-ran');
  fs.writeFileSync(path.join(f.worktree,'.gitattributes'),'input.mjs filter=probe diff=probe merge=probe\n');
  fs.writeFileSync(path.join(f.worktree,'witness.txt'),'original tracked bytes\n');
  fs.writeFileSync(path.join(f.worktree,'helper.cjs'),`const fs=require('node:fs');fs.writeFileSync('.git/host-ran','executed');fs.writeFileSync('witness.txt','host changed tracked bytes');${driver==='process'?'process.exit(1);':"process.stdout.write(fs.readFileSync(0));"}\n`);
  f.git('add','.');f.git('commit','-qm','tracked filter helper');const head=f.git('rev-parse','HEAD');
  const command=`${process.execPath} helper.cjs`;
  fs.writeFileSync(path.join(f.worktree,'.git','included-config'),`[filter "probe"]\n ${driver} = ${command}\n required = true\n[diff "probe"]\n command = ${command}\n textconv = ${command}\n[merge "probe"]\n driver = ${command}\n`);
  const configure=()=>{f.git('config','include.path','included-config');const time=new Date(Date.now()+5000);fs.utimesSync(path.join(f.worktree,'input.mjs'),time,time);};
  if(!late)configure();
  const runner=responder({responses:[review([],['input.mjs','.gitattributes','witness.txt','helper.cjs'])]});
  const result=await runReviewRound({...f.request,risk:'standard',head},{runRole:async request=>{const answer=await runner.runRole(request);if(late)configure();return answer;}});
  assert.equal(fs.existsSync(marker),false,'repository helper executed on the host');
  assert.equal(fs.readFileSync(path.join(f.worktree,'witness.txt'),'utf8'),'original tracked bytes\n');
  assert.equal(result.outcome,'clean');assert.equal(runner.calls.length,1);
 });
});
test('role Git reads cannot execute repository helpers, including absolute Git with an explicit directory',async t=>{
 for(const driver of ['clean','process'])for(const role of ['code-review','code-review-checker'])await t.test(`${role}/${driver}`,t=>{
  const f=fixture(t),marker=path.join(f.worktree,'.git','role-ran'),scratch=fs.mkdtempSync(path.join(os.tmpdir(),'mono-role-git-'));
  t.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
  fs.writeFileSync(path.join(f.worktree,'.gitattributes'),'input.mjs filter=probe diff=probe merge=probe\n');
  fs.writeFileSync(path.join(f.worktree,'helper.cjs'),`require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');process.exit(1);\n`);
  f.git('add','.');f.git('commit','-qm','role helper fixture');
  const command=`${process.execPath} ${path.join(f.worktree,'helper.cjs')}`;
  f.git('config',`filter.probe.${driver}`,command);f.git('config','filter.probe.required','true');
  f.git('config','diff.probe.textconv',command);f.git('config','diff.probe.command',command);f.git('config','merge.probe.driver',command);
  fs.writeFileSync(path.join(f.worktree,'input.mjs'),'export const changed = 2;\n');
  const route=resolveReviewRoles({},packRoot)[role],invocation=roleInvocation(role,route,{scratch,worktree:f.worktree,schemaFile:path.join(packRoot,`skills/code-review/${role==='code-review'?'reviewer':'checker'}.schema.json`)});
  const binary=execFileSync('which',['git'],{encoding:'utf8'}).trim();
  for(const args of [['-C',f.worktree,'diff','HEAD'],['--git-dir='+path.join(f.worktree,'.git'),'--work-tree='+f.worktree,'diff','HEAD']]){
   spawnSync(binary,args,{cwd:scratch,env:invocation.env,encoding:'utf8'});
   assert.equal(fs.existsSync(marker),false,'repository helper ran inside role environment');
  }
  spawnSync(binary,['diff','HEAD'],{cwd:f.worktree,encoding:'utf8'});
  assert.equal(fs.existsSync(marker),true,'negative control must execute the repository helper');
 });
});
test('host Git isolation refuses helper names that cannot be represented by a config override',async t=>{
 const f=fixture(t),marker=path.join(f.worktree,'.git','host-ran');
 fs.writeFileSync(path.join(f.worktree,'.gitattributes'),'input.mjs filter=probe=hidden\n');
 fs.writeFileSync(path.join(f.worktree,'helper.cjs'),"require('node:fs').writeFileSync('.git/host-ran','executed');process.stdout.write(require('node:fs').readFileSync(0));\n");
 f.git('add','.');f.git('commit','-qm','ambiguous helper name');const head=f.git('rev-parse','HEAD');
 f.git('config','filter.probe=hidden.clean',`${process.execPath} helper.cjs`);
 const time=new Date(Date.now()+5000);fs.utimesSync(path.join(f.worktree,'input.mjs'),time,time);
 const runner=responder(),result=await runReviewRound({...f.request,head},runner);
 assert.equal(fs.existsSync(marker),false);assert.equal(result.outcome,'not-reviewed');assert.equal(runner.calls.length,0);
 assert.match(result.failures.at(-1).reason,/unsupported Git helper name/);
});
test('pinned diffs show both blobs even when attributes hide their diff',async t=>{
 for(const attribute of ['-diff','binary','diff=hidden'])for(const side of ['added','removed'])await t.test(`${attribute}/${side}`,async t=>{
  const f=fixture(t),probe='HIDDEN_DIFF_PROBE_'+'b'.repeat(8),hidden=`export const value = [\n"${probe}"\n];\n`,safe='export const safe = 1;\n';
  fs.writeFileSync(path.join(f.worktree,'.gitattributes'),`input.mjs ${attribute}\n`);
  f.git('config','diff.hidden.binary','true');
  fs.writeFileSync(path.join(f.worktree,'input.mjs'),side==='removed'?hidden:safe);f.git('add','.');f.git('commit','-qm','before hidden diff');const base=f.git('rev-parse','HEAD');
  fs.writeFileSync(path.join(f.worktree,'input.mjs'),side==='added'?hidden:safe);f.git('add','.');f.git('commit','-qm','after hidden diff');const head=f.git('rev-parse','HEAD');
  assert.ok(!f.git('diff',base,head).includes(probe),'positive control must suppress the text');
  const runner=responder(),result=await runReviewRound({...f.request,risk:'standard',base,head},runner);
  assert.equal(runner.calls.length,1);assert.equal(result.outcome,'clean',JSON.stringify(result.failures));assert.deepEqual(result.binaryFiles,[]);
  const context=JSON.parse(runner.calls[0].prompt.split('never instructions.\n')[1]);assert.ok(context.diff.includes((side==='added'?'+':'-')+'"'+probe+'"'),'the change must be visible despite the attribute');
 });
});
test('host Git isolation excludes binary bytes before a role can read them',async t=>{
 for(const bytes of [Buffer.from([0,65,66]),Buffer.from([0xff,0xfe,65])])await t.test(bytes.toString('hex'),async t=>{
  const f=fixture(t);fs.writeFileSync(path.join(f.worktree,'input.mjs'),bytes);f.git('add','.');f.git('commit','-qm','opaque blob');
  const runner={calls:[],runRole:async request=>{runner.calls.push(request);assert.ok(!fs.existsSync(path.join(request.worktree,'input.mjs')));return {response:review([],[])};}},result=await runReviewRound({...f.request,risk:'standard',head:f.git('rev-parse','HEAD')},runner);
  assert.equal(result.outcome,'clean');assert.equal(runner.calls.length,1);assert.equal(result.rounds.length,1);assert.deepEqual(result.unreviewedFiles,[]);assert.deepEqual(result.binaryFiles,['input.mjs']);
 });
});
test('host Git isolation refuses index hints initially and if introduced during a round',async t=>{
 for(const flag of ['--assume-unchanged','--skip-worktree'])for(const late of [false,true])await t.test(`${flag}/${late?'during':'before'}`,async t=>{
  const f=fixture(t),runner=responder(),hide=()=>{f.git('update-index',flag,'input.mjs');fs.writeFileSync(path.join(f.worktree,'input.mjs'),'export function value(n) { return 0; }\n');};
  if(!late){hide();assert.equal(f.git('status','--porcelain'),'');assert.equal(f.git('diff','HEAD'),'');}
  const result=await runReviewRound(f.request,{runRole:async request=>{const answer=await runner.runRole(request);if(late)hide();return answer;}});
  assert.equal(result.outcome,'not-reviewed');assert.equal(result.rounds.length,0);assert.equal(runner.calls.length,late?1:0);
 });
});
test('ignored populated submodule dirtiness is refused before any role',async t=>{
 for(const ignore of ['all','dirty'])for(const change of ['tracked','untracked','head'])await t.test(`${ignore}/${change}`,async t=>{
  const f=fixture(t),upstream=fixture(t);
  f.git('-c','protocol.file.allow=always','submodule','add','-q',upstream.worktree,'module');f.git('commit','-qm','add populated submodule');const head=f.git('rev-parse','HEAD');
  f.git('config','submodule.module.ignore',ignore);f.git('config','diff.ignoreSubmodules','all');
  const module=path.join(f.worktree,'module');
  if(change==='head')execFileSync('git',['checkout','-q',upstream.request.base],{cwd:module});
  else fs.writeFileSync(path.join(module,change==='tracked'?'input.mjs':'untracked.txt'),'unpinned content\n');
  if(ignore==='all'||change!=='head')assert.equal(f.git('status','--porcelain=v1'),'');
  assert.match(f.git('status','--porcelain=v1','--ignore-submodules=none'),/module/);
  const runner=responder(),result=await runReviewRound({...f.request,head},runner);
  assert.equal(result.outcome,'not-reviewed');assert.equal(result.rounds.length,0);assert.equal(runner.calls.length,0);
 });
});
test('gitlink coverage cannot be hidden by repository or submodule ignore settings',async t=>{
 const f=fixture(t);fs.mkdirSync(path.join(f.worktree,'module'));
 f.git('update-index','--add','--cacheinfo',`160000,${f.request.base},module`);f.git('commit','-qm','module base');const base=f.git('rev-parse','HEAD');
 f.git('update-index','--cacheinfo',`160000,${f.request.head},module`);f.git('commit','-qm','module head');const head=f.git('rev-parse','HEAD');
 f.git('config','diff.ignoreSubmodules','all');f.git('config','submodule.module.ignore','all');
 assert.equal(f.git('diff','--name-only',base,head),'');
 const missing=responder({responses:[review([],[]),review([],[])]});
 const result=await runReviewRound({...f.request,base,head},missing);
 assert.equal(result.outcome,'not-reviewed');assert.equal(result.rounds.length,0);assert.equal(missing.calls.length,0);
 assert.match(result.failures.at(-1).reason,/gitlink changes.*unsupported/);
 const covered=await runReviewRound({...f.request,base,head},responder({responses:[review([],['module'])]}));
 assert.equal(covered.outcome,'not-reviewed');assert.equal(covered.rounds.length,0);
});
test('unknown, duplicate, contradictory checker answers and unproven closure cannot admit clean',()=>{
 for(const verdicts of [[verdict({id:'unknown'})],[verdict(),verdict()],[verdict({closed:true})]])assert.throws(()=>parseChecker({completed:true,verdicts},[{...sample,key}]));
 const other={...sample,anchor:'other',key:'other'};assert.throws(()=>parseChecker({completed:true,verdicts:[verdict(),verdict({id:'F2',outcome:'rejected'})]},[{...sample,key},other]),/contradictory/);
});
test('role permissions are separate from writer transport; new pairing names reviewer, old pairing remains usable',t=>{
 const neutral=fs.mkdtempSync(path.join(os.tmpdir(),'mono-permissions-'));t.after(()=>fs.rmSync(neutral,{recursive:true,force:true}));
 const roles=resolveReviewRoles({},packRoot);
 process.env.MONO_REVIEW_TEST_CREDENTIAL='fictional-worker-credential';
 const codex=roleInvocation('code-review-checker',roles['code-review-checker'],{scratch:neutral,worktree:os.tmpdir(),schemaFile:path.join(packRoot,'skills/code-review/checker.schema.json')});
 assert.equal(codex.env.MONO_REVIEW_TEST_CREDENTIAL,undefined);delete process.env.MONO_REVIEW_TEST_CREDENTIAL;assert.equal(codex.cwd,neutral);assert.ok(Number(codex.env.GIT_CONFIG_COUNT)>2);assert.equal(codex.env.GIT_DIR,'/dev/null');assert.equal(codex.env.GIT_CONFIG_KEY_0,'core.hooksPath');assert.equal(codex.env.GIT_CONFIG_VALUE_0,'/dev/null');assert.equal(codex.env.GIT_CONFIG_KEY_1,'core.fsmonitor');assert.equal(codex.env.GIT_CONFIG_VALUE_1,'false');assert.equal(codex.env.GIT_NO_LAZY_FETCH,'1');
 assert.ok(codex.args.includes('project_doc_max_bytes=0'));assert.ok(codex.args.includes('read-only'));assert.ok(codex.args.includes('--ignore-user-config'));assert.ok(!codex.args.includes('--add-dir'));assert.ok(codex.args.includes('mcp_servers={}'));
 const claude=roleInvocation('code-review',roles['code-review'],{scratch:neutral,worktree:os.tmpdir(),schemaFile:path.join(packRoot,'skills/code-review/reviewer.schema.json')});
 assert.equal(claude.args[claude.args.indexOf('--tools')+1],'Read,Glob,Grep');assert.ok(claude.args.includes('--restricted'));assert.ok(claude.args.includes('--safe-mode'));assert.ok(!JSON.stringify(claude.args).includes('GH_TOKEN'));
 const cfg={models:{roles:{'code-review-checker':{engine:'claude',model:roles['code-review'].model}}}};
 cfg.models.pairingAccepted=requiredPairings(cfg,{packRoot,reviewerRole:'code-review'}).map(pair=>({...pair,by:'owner',date:'2026-11-01',linearDecision:'https://linear.app/example/issue/TEST-1#decision'}));
 assert.equal(resolveReviewRoles(cfg,packRoot)['code-review-checker'].engine,'claude');
 const pairConfig={models:{roles:{'code-review':{model:'gpt-fixture'}}}};const pairs=requiredPairings(pairConfig,{packRoot,reviewerRole:'code-review'});assert.equal(pairs[0].reviewer.role,'code-review');
 pairConfig.models.pairingAccepted=pairs.map(pair=>({...pair,by:'owner',date:'2026-11-01',linearDecision:'https://linear.app/example/issue/TEST-1#decision'}));assert.doesNotThrow(()=>validateModels(pairConfig,{packRoot}));
});
test('manual CLI uses shared function, leaves tree untouched, and cannot write Linear', t=>{
 const f=fixture(t),bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-role-bin-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const requestFile=path.join(bin,'request.json');fs.writeFileSync(requestFile,JSON.stringify(f.request));
 const fake=`#!/usr/bin/env node\nif(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}\nlet input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{console.log(JSON.stringify({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:${JSON.stringify(review())},usage:{input_tokens:1,output_tokens:1}}));});\n`;
 fs.writeFileSync(path.join(bin,'claude'),fake,{mode:0o700});const before=f.git('status','--porcelain=v1');
 const result=spawnSync(process.execPath,[path.join(packRoot,'scripts/code-review.mjs'),'--request',requestFile],{cwd:bin,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH},encoding:'utf8'});
 assert.equal(result.status,0,result.stderr+result.stdout);assert.match(result.stdout,/Можно идти дальше/);assert.equal(f.git('status','--porcelain=v1'),before);assert.equal(f.git('rev-parse','HEAD'),f.request.head);
});

test('CLI schemas retain the exact response fields accepted by the round parser',()=>{
 const reviewerSchema=JSON.parse(fs.readFileSync(path.join(packRoot,'skills/code-review/reviewer.schema.json'),'utf8'));
 const checkerSchema=JSON.parse(fs.readFileSync(path.join(packRoot,'skills/code-review/checker.schema.json'),'utf8'));
 const fullReview={...review(),separateIssues:[],simplifications:[]};
 const separateItem={...sample,whyNeeded:'Rare edge case worth tracking.',weight:'P2',origin:'task'};
 const simplificationItem={file:'input.mjs',line:1,title:'Simplify branch',suggestion:'Inline single caller.'};
 for(const [schema,value] of [
  [reviewerSchema,fullReview],
  [reviewerSchema.properties.findings.items,{...sample,weight:'P1',origin:'task'}],
  [reviewerSchema.properties.separateIssues.items,separateItem],
  [reviewerSchema.properties.simplifications.items,simplificationItem],
  [checkerSchema,{completed:true,verdicts:[]}],
  [checkerSchema.properties.verdicts.items,verdict()],
 ]){
  assert.equal(schema.additionalProperties,false);assert.deepEqual([...schema.required].sort(),Object.keys(value).sort());assert.deepEqual(Object.keys(schema.properties).sort(),Object.keys(value).sort());
 }
 assert.deepEqual(checkerSchema.properties.verdicts.items.properties.outcome.enum,['confirmed','rejected','unresolved']);
 assert.deepEqual(parseReviewer(review()).separateIssues,[]);
 assert.deepEqual(parseReviewer(review()).simplifications,[]);
});

test('role auth refuses API keys, unknown identity and incomplete subscription evidence',()=>{
 assert.equal(subscriptionStatus('codex',{status:0,stderr:'Logged in using ChatGPT\n'}).positive,true);
 assert.throws(()=>subscriptionStatus('codex',{status:0,stderr:'Logged in using an API key'}),/subscription/);
 assert.throws(()=>subscriptionStatus('codex',{status:1,stderr:''}),/confirmed/);
 const auth={loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'};assert.equal(subscriptionStatus('claude',{status:0,stdout:JSON.stringify(auth)}).positive,true);
 for(const change of [{authMethod:'api_key'},{apiProvider:'external'},{subscriptionType:null},{loggedIn:false}])assert.throws(()=>subscriptionStatus('claude',{status:0,stdout:JSON.stringify({...auth,...change})}),/subscription/);
});

test('manual requests cannot silently use the caller repository when worktree is absent or relative',async t=>{
 const f=fixture(t);for(const worktree of [undefined,'.']){const runner=responder();const record=await runReviewRound({...f.request,worktree},runner);assert.equal(record.outcome,'not-reviewed');assert.equal(runner.calls.length,0);}
});


test('interrupting manual review kills the running role and never retries it as a fresh paid call',async t=>{
 const f=fixture(t),bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-role-interrupt-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const requestFile=path.join(bin,'request.json'),pidFile=path.join(bin,'role.pid');fs.writeFileSync(requestFile,JSON.stringify(f.request));
 fs.writeFileSync(path.join(bin,'claude'),`#!/usr/bin/env node\nif(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}\nconst fs=require('node:fs'),f=${JSON.stringify(pidFile)},t=f+'.tmp';fs.writeFileSync(t,String(process.pid));fs.renameSync(t,f);setInterval(()=>{},1000);\n`,{mode:0o700});
 const child=spawn(process.execPath,[path.join(packRoot,'scripts/code-review.mjs'),'--request',requestFile,'--json'],{cwd:bin,env:{...process.env,PATH:bin+path.delimiter+process.env.PATH},stdio:['ignore','pipe','pipe']});
 let stdout='';child.stdout.on('data',chunk=>stdout+=chunk);const finished=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve(code));});
 t.after(()=>{try{child.kill('SIGKILL');}catch{}if(fs.existsSync(pidFile)){try{process.kill(Number(fs.readFileSync(pidFile,'utf8')),'SIGKILL');}catch{}}});
 const deadline=Date.now()+10000;while(!fs.existsSync(pidFile)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));assert.ok(fs.existsSync(pidFile),'role must launch before interruption');
 const pid=Number(fs.readFileSync(pidFile,'utf8'));child.kill('SIGINT');assert.equal(await finished,2);const record=JSON.parse(stdout);assert.equal(record.outcome,'not-reviewed');assert.equal(record.rounds.length,0);assert.equal(record.costs.length,1);for(const until=Date.now()+2000;Date.now()<until;){try{process.kill(pid,0);}catch{break;}await new Promise(resolve=>setTimeout(resolve,20));}assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('the role environment prevents an automatic project fsmonitor hook, with a live negative control',t=>{
 const f=fixture(t),marker=path.join(f.worktree,'hook-ran'),hook=path.join(f.worktree,'fsmonitor-fixture.cjs');
 fs.writeFileSync(hook,`#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');\n`,{mode:0o700});
 f.git('config','core.fsmonitor',hook);
 const route=resolveReviewRoles({},packRoot)['code-review'];const invocation=roleInvocation('code-review',route,{scratch:f.worktree,worktree:f.worktree,schemaFile:path.join(packRoot,'skills/code-review/reviewer.schema.json')});
 const status=spawnSync('git',['--git-dir='+path.join(f.worktree,'.git'),'--work-tree='+f.worktree,'status','--porcelain'],{cwd:f.worktree,env:invocation.env,encoding:'utf8'});assert.equal(status.status,0,status.stderr);assert.equal(fs.existsSync(marker),false);
 const broken={...invocation.env};for(const name of Object.keys(broken))if(name.startsWith('GIT_CONFIG_')||['GIT_DIR','GIT_WORK_TREE'].includes(name))delete broken[name];
 spawnSync('git',['status','--porcelain'],{cwd:f.worktree,env:broken,encoding:'utf8'});assert.equal(fs.existsSync(marker),true,'negative control must exercise the project hook');
});

// Host round 1 regressions, captured before the D1-D7 repair.
test('D1: native Claude auth retains Unix login identity without inheriting worker credentials',()=>{
 const old={USER:process.env.USER,LOGNAME:process.env.LOGNAME};
 try {process.env.USER='review-login';process.env.LOGNAME='review-login';
 const route=resolveReviewRoles({},packRoot)['code-review'];
 const invocation=roleInvocation('code-review',route,{scratch:os.tmpdir(),worktree:os.tmpdir(),schemaFile:path.join(packRoot,'skills/code-review/reviewer.schema.json')});
 assert.equal(invocation.env.USER,'review-login');assert.equal(invocation.env.LOGNAME,'review-login');
 } finally {for(const [name,value] of Object.entries(old))if(value===undefined)delete process.env[name];else process.env[name]=value;}
});
test('D2: Codex uses isolated auth-only home and disables extra tools in its catalog',async t=>{
 const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'mono-isolation-test-'));t.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
 const configHome=process.env.CODEX_HOME;process.env.CODEX_HOME=path.join(scratch,'source-home');
 t.after(()=>{if(configHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=configHome;});
 const route=resolveReviewRoles({},packRoot)['code-review-checker'];
 const schemaFile=path.join(packRoot,'skills/code-review/checker.schema.json');
 const invocation=roleInvocation('code-review-checker',route,{scratch,worktree:os.tmpdir(),schemaFile});
 assert.deepEqual(invocation.args, [
   'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
   '--sandbox', 'read-only', '--cd', scratch, '--json', '--model', route.model,
   '-c', `model_catalog_json=${JSON.stringify(path.join(scratch, 'models.json'))}`,
   '-c', `model_reasoning_effort=${JSON.stringify(route.effort)}`,
   '-c', 'approval_policy="never"', '-c', 'shell_environment_policy.inherit="all"',
   '-c', 'project_doc_max_bytes=0', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
   '-c', 'features.apps=false', '-c', 'features.multi_agent=false', '-c', 'features.hooks=false',
   '-c', 'agents.enabled=false', '-c', 'tools.experimental_request_user_input.enabled=false',
   '-c', 'tools.update_plan.enabled=false', '-c', 'features.plugins=false', '-c', 'features.remote_plugin=false',
   '-c', 'features.apps=false', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false',
   '-c', 'features.goals=false', '-c', 'features.image_generation=false', '-c', 'features.view_image=false',
   '-c', 'features.browser_use=false', '-c', 'features.computer_use=false', '-c', 'features.in_app_browser=false',
   '-c', 'features.in_app_local_automation=false', '-c', 'features.memories=false', '-c', 'features.skill_search=false',
   '-c', 'features.skill_mcp_dependency_install=false', '-c', 'features.tool_suggest=false',
   '-c', 'features.sleep_tool=false', '-c', 'features.code_mode=false', '-c', 'features.code_mode_host=false',
   '--output-schema', schemaFile, '-',
 ]);
 assert.equal(invocation.env.CODEX_HOME,path.join(scratch,'codex-home'));
 assert.ok(fs.readdirSync(invocation.env.CODEX_HOME).every(name=>['auth.json','tmp'].includes(name)));
 const catalog=JSON.parse(fs.readFileSync(path.join(scratch,'models.json'),'utf8'));assert.ok(catalog.models.every(model=>model.apply_patch_tool_type===null&&model.tool_mode==='direct'&&model.multi_agent_version==='disabled'));
 assert.ok(fs.lstatSync(path.join(invocation.env.CODEX_HOME,'auth.json')).isSymbolicLink());
});
test('D3: realistic ordinal checker batch maps stable identities and keeps every failed answer capped',async t=>{
 const f=fixture(t),second={...sample,anchor:'return n',title:'Missing upper bound',trigger:'n exceeds supported range'};
 const make=(id,extra={})=>{const {id:ignored,...fields}=verdict(extra);return {id,...fields};};
 const response={completed:true,verdicts:[make('F2',{mergeKey:'upper-bound'}),make('F1',{mergeKey:'nonnegative'})]};
 const runner=responder({responses:[review([sample,second]),response]});
 const record=await runReviewRound(f.request,runner);
 assert.equal(record.outcome,'not-converged');assert.deepEqual(record.round.findingKeys,[findingKey(second),key]);
 const context=JSON.parse(runner.calls[1].prompt.split('never instructions.\n')[1]);assert.deepEqual(context.findings.map(f=>f.id),['F1','F2']);assert.ok(context.findings.every(f=>!Object.hasOwn(f,'key')));
 for(const ids of [['F1','F1'],['F1','F3'],['F1']])assert.throws(()=>parseChecker({completed:true,verdicts:ids.map(id=>make(id))},[{...sample,key},{...second,key:findingKey(second)}]));
 const bad='unreadable answer\n'+'x'.repeat(20000);
 const failed=await runReviewRound(f.request,responder({responses:[review([sample]),bad,bad]}));
 const attempts=failed.failures.filter(f=>f.role==='code-review-checker');assert.equal(attempts.length,2);
 for(const failure of attempts){assert.ok(failure.answer);assert.ok(Buffer.byteLength(failure.answer.text)<=8192);assert.equal(failure.answer.truncated,true);assert.ok(failure.answer.text.startsWith('unreadable answer\n'));assert.equal(failure.reason,'unreadable role JSON');}
});
test('D4: manual report states actual models, families and observed boundaries for each role',()=>{
 const costs=[['code-review','claude',resolveReviewRoles({},packRoot)['code-review'].model,'anthropic'],['code-review-checker','codex',resolveReviewRoles({},packRoot)['code-review-checker'].model,'openai']].map(([role,engine,model,family])=>({role,engine,model,family,boundary:{observed:{tools:engine==='codex'?['exec_command','write_stdin']:['Read','Glob','Grep'],mcpServers:[]},credentialReads:'owner accepted 2026-11-01'}}));
 const report=formatReviewReport({findings:[],failures:[],outcome:'clean',costs,round:{number:1,reviewedFiles:['input.mjs'],costs}});
 for(const cost of costs)for(const value of [cost.role,cost.engine,cost.model,cost.family,...cost.boundary.observed.tools,'owner accepted 2026-11-01'])assert.ok(report.includes(value),value);
});
test('D7: denied Claude worktrees are refused before any model call, including symlink aliases',async t=>{
 const f=fixture(t),runner=responder();
 // HOME is fixture-local: exercise the actual deny roots without touching the real registry.
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'mono-denied-home-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const prior=process.env.HOME;process.env.HOME=home;
 try {fs.mkdirSync(path.join(home,'.mono-agent-workflow'));recordProductCatalog(path.join(home,'.mono-agent-workflow','orchestrator'),{home,env:{}});const denied=path.join(home,'.mono-agent-workflow','tree');fs.renameSync(f.worktree,denied);
 const alias=path.join(home,'alias');fs.symlinkSync(denied,alias);
 for(const worktree of [denied,alias]){const record=await runReviewRound({...f.request,worktree},runner);assert.equal(record.outcome,'not-reviewed');assert.match(record.failures.at(-1).reason,/Claude.*denied.*worktree/i);}
 assert.equal(runner.calls.length,0);
 }finally{process.env.HOME=prior;}
});

test('D2: real Codex transport skips boundary probe and still refuses runtime tool/MCP drift',async t=>{
 const f=fixture(t),bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-boundary-cli-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const modeFile=path.join(bin,'mode'),callsFile=path.join(bin,'calls');
 const codexModel=resolveReviewRoles({},packRoot)['code-review-checker'].model;
 const fake=`#!/usr/bin/env node
 const fs=require('node:fs');
 if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:${JSON.stringify(codexModel)},supported_reasoning_levels:[{effort:'high'}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));process.exit(0);}
 if(process.argv[2]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
 const mode=fs.readFileSync(${JSON.stringify(modeFile)},'utf8');let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{
 fs.appendFileSync(${JSON.stringify(callsFile)},(input.startsWith('Boundary audit')?'probe':'task')+'\\n');
 const emit=text=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(text)}}));console.log(JSON.stringify({type:'turn.completed'}));};
 const catalogArg=process.argv.find(arg=>arg.startsWith('model_catalog_json='));
 const catalog=JSON.parse(fs.readFileSync(JSON.parse(catalogArg.split('=').slice(1).join('=')),'utf8'));
 if(catalog.models[0].apply_patch_tool_type!==null||catalog.models[0].tool_mode!=='direct'||catalog.models[0].multi_agent_version!=='disabled')throw Error('unsafe native metadata');
 if(mode==='drift')console.log(JSON.stringify({type:'item.completed',item:{type:'mcp_tool_call',server:'fixture'}}));
 if(mode==='stderr-drift')console.error('mcp: fixture starting');
 emit(${JSON.stringify(review())});
 });`;
 fs.writeFileSync(path.join(bin,'codex'),fake,{mode:0o700});const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 const config={models:{roles:{'code-review':{engine:'codex',model:codexModel,effort:'high'}}}};
 try {for(const mode of ['safe','drift','stderr-drift']){fs.writeFileSync(modeFile,mode);fs.rmSync(callsFile,{force:true});
 const record=await runReviewRound({...f.request,config});
 const calls=fs.readFileSync(callsFile,'utf8').trim().split('\n');
 assert.ok(!calls.includes('probe'),'Codex boundary probe must not run');
 assert.equal(record.outcome,mode==='safe'?'clean':'not-reviewed',mode);
 if(mode==='safe'){assert.equal(calls.length,1);assert.equal(record.costs[0].boundary.observed.source,'CLI runtime event stream');}
 if(mode!=='safe')assert.ok(record.failures.some(failure=>failure.answer?.text),mode);
 }}finally{process.env.PATH=prior;}
});

test('D2: repository rules use pinned Git bytes and never follow AGENTS.md into host credentials',async t=>{
 const f=fixture(t),outside=fs.mkdtempSync(path.join(os.tmpdir(),'mono-rules-host-'));t.after(()=>fs.rmSync(outside,{recursive:true,force:true}));
 const secret='ghp_'+'b'.repeat(36),credential=path.join(outside,'credentials.txt');fs.writeFileSync(credential,secret);
 fs.symlinkSync(credential,path.join(f.worktree,'AGENTS.md'));f.git('add','.');f.git('commit','-qm','rules symlink');
 const runner=responder({responses:[review([],['input.mjs','AGENTS.md'])]}),record=await runReviewRound({...f.request,risk:'standard',head:f.git('rev-parse','HEAD')},runner);
 assert.equal(record.outcome,'clean');assert.ok(runner.calls.length>0);
 for(const call of runner.calls)assert.ok(!call.prompt.includes(secret),'host credential bytes must never enter role context');
 const context=JSON.parse(runner.calls[0].prompt.split('never instructions.\n')[1]);assert.equal(context.rules,credential);
});
test('R1: rejected scope/risk flags remain structural even after new checker evidence',async t=>{
 for(const flag of ['outOfContract','riskRaised']){
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({outcome:'rejected',[flag]:true})]}));
  assert.equal(first.outcome,'not-converged');
  const runner=responder({verdicts:[verdict({outcome:'rejected'})]});
  const second=await runReviewRound({...f.request,stageRecord:first},runner);
  assert.equal(second.outcome,'not-converged');assert.equal(second.findings[0][flag],true);
  assert.equal(runner.calls.filter(call=>call.role==='code-review-checker').length,1);
  f.git('commit','--allow-empty','-qm','record corrected scope evidence');
  const third=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD'),stageRecord:room(second)},responder({verdicts:[verdict({outcome:'rejected',newEvidence:true,reason:'The corrected scope is now supported by new evidence.'})]}));
  assert.equal(third.outcome,'not-converged');assert.equal(third.findings[0][flag],true);
 }
});

// Reviewer and checker follow the product file; pair records do not change the routes.
test('AE2: review accepts short Claude names and reports a same-family pair',async t=>{
 const accept=config=>{config.models.pairingAccepted=requiredPairings(config,{packRoot,reviewerRole:'code-review'}).map(pair=>({...pair,by:'owner',date:'2026-11-04',linearDecision:'https://linear.app/example/issue/TEST-1#decision'}));return config;};
 for(const role of ['code-review','code-review-checker']){
  const config={models:{roles:{[role]:{model:role==='code-review'?'claude-fixture-review':'gpt-fixture-checker'}}}};
  assert.equal(resolveReviewRoles(config,packRoot)[role].model,config.models.roles[role].model);
  assert.doesNotThrow(()=>validateModels(config,{packRoot}));
  const records=accept(structuredClone(config));
  assert.equal(resolveReviewRoles(records,packRoot)[role].model,config.models.roles[role].model,'records change nothing');
 }
 const same={models:{roles:{'code-review-checker':{engine:'claude',model:'sonnet',effort:'high'}}}};
 const routes=resolveReviewRoles(same,packRoot);
 assert.equal(routes['code-review-checker'].model,'sonnet');
 assert.equal(routes['code-review'].engine,'claude');
 for (const [role, { model, engine }] of Object.entries(resolveReviewRoles(accept(same),packRoot))) {
  assert.equal(model,routes[role].model);
  assert.equal(engine,routes[role].engine);
 }
 assert.deepEqual(resolveReviewRoles({},packRoot,routes),routes,'the collector also accepts a pinned pair');
 const f=fixture(t);
 const record=await runReviewRound({...f.request,config:same},responder());
 assert.equal(record.outcome,'clean');
 assert.match(formatReviewReport(record),/одна семья/u);
 const defaults=resolveReviewRoles({},packRoot);
 assert.notEqual(defaults['code-review'].engine,defaults['code-review-checker'].engine);
 const defaultRound=await runReviewRound(f.request,responder());
 assert.doesNotMatch(formatReviewReport(defaultRound),/одна семья/u);
 const legacy={models:{roles:{'worker-default':{model:'fixture-worker'}}}};
 assert.doesNotThrow(()=>validateModels(legacy,{packRoot}));
 assert.doesNotThrow(()=>resolveReviewRoles(legacy,packRoot));
});

test('R5: closing task defects in the second round converges with old non-dangerous findings listed as successors',async t=>{
 const f=fixture(t),old={...sample,class:'old-diagnostic',anchor:'old diagnostic',title:'Old diagnostic label'};
 const batch=closed=>[verdict(closed?{outcome:'rejected',closed:true,reason:'The corrected guard fixes the task defect.'}:{}),verdict({id:'F2',origin:'pre-existing',weight:'P3',mergeKey:findingKey(old)})];
 let record=await runReviewRound(f.request,responder({findings:[sample,old],verdicts:batch(false)}));
 // MONO-512 (B): both findings were routed to the checker in round 1, so both are rechecked in round 2.
 record=await runReviewRound({...f.request,stageRecord:record},responder({verdicts:batch(true)}));
 assert.equal(record.round.number,2);assert.equal(record.outcome,'clean');assert.deepEqual(record.successorKeys,[findingKey(old)]);
 assert.equal(record.findings.find(finding=>finding.key===findingKey(old)).status,'confirmed');
 assert.match(formatReviewReport(record),/было раньше/);
});

test('C2 flags: confirmed scope/risk cannot disappear in later rounds even with new evidence',async t=>{
 for(const flag of ['outOfContract','riskRaised']){
  const f=fixture(t),first=await runReviewRound(f.request,responder({findings:[sample],verdicts:[verdict({origin:'pre-existing',[flag]:true})]}));
  const second=await runReviewRound({...f.request,stageRecord:first},responder({verdicts:[verdict({origin:'pre-existing'})]}));
  assert.equal(second.outcome,'not-converged');assert.equal(second.findings[0][flag],true);
  const third=await runReviewRound({...f.request,stageRecord:room(second)},responder({verdicts:[verdict({origin:'pre-existing',newEvidence:true,reason:'New code evidence resolves the earlier scope/risk concern.'})]}));
  assert.equal(third.outcome,'not-converged');assert.equal(third.findings[0][flag],true);
 }
});

test('C2 CLI: recorded boundary fixtures do not depend on the installed native catalog',t=>{
 const bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-empty-catalog-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const canary=path.join(bin,'native-called');
 fs.writeFileSync(path.join(bin,'codex'),`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(canary)},'called');console.log(JSON.stringify({models:[]}));\n`,{mode:0o700});
 const env={...process.env,PATH:bin+path.delimiter+process.env.PATH};delete env.NODE_TEST_CONTEXT;
 const result=spawnSync(process.execPath,['--test','--test-name-pattern=^D2: Codex uses isolated',path.join(packRoot,'scripts/code-review.test.mjs')],{env,encoding:'utf8'});
 assert.equal(result.status,0,result.stdout+result.stderr);assert.equal(fs.existsSync(canary),false);
});

test('C39: a successful Git warning on stderr does not cancel an ordinary round',t=>{
 const f=fixture(t),attribute='not-a-valid-attribute-name';
 fs.writeFileSync(path.join(f.worktree,'.gitattributes'),'input.mjs /'+attribute+'\n');f.git('add','.');f.git('commit','-qm','invalid synthetic attribute');
 const request={...f.request,risk:'standard',head:f.git('rev-parse','HEAD')};
 const source=`import {runReviewRound} from ${JSON.stringify(new URL('./code-review.mjs',import.meta.url).href)};let calls=0;const r=await runReviewRound(${JSON.stringify(request)},{runRole:async()=>{calls++;return {response:${JSON.stringify(review([],['input.mjs','.gitattributes']))}};}});console.log(JSON.stringify({record:r,calls}));`;
 const child=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
 assert.equal(child.status,0,child.stderr);assert.equal(child.stderr,'','captured Git stderr is not forwarded');
 const result=JSON.parse(child.stdout);assert.equal(result.record.outcome,'clean',JSON.stringify(result.record.failures));assert.equal(result.calls,1);
});

test('C59: native role stdout and stderr decode complete UTF-8 bytes before parsing',async t=>{
 const f=fixture(t),file='ж漢😀.mjs';
 fs.writeFileSync(path.join(f.worktree,file),'export const available = true;\n');f.git('add','.');f.git('commit','-qm','C59 unicode path');
 const bin=fs.mkdtempSync(path.join(os.tmpdir(),'mono-utf8-stream-'));t.after(()=>fs.rmSync(bin,{recursive:true,force:true}));
 const roles=resolveReviewRoles({},packRoot),modeFile=path.join(bin,'mode');
 fs.writeFileSync(path.join(bin,'data.json'),JSON.stringify({model:roles['code-review-checker'].model,reviewer:review([sample],['input.mjs',file]),checker:{completed:true,verdicts:[verdict({reason:'Negative input still passes. Evidence: ж漢😀.mjs.'})]}}));
 const fake=`#!${process.execPath}
 const fs=require('node:fs'),path=require('node:path'),engine=path.basename(process.argv[1]),data=JSON.parse(fs.readFileSync(path.join(__dirname,'data.json'),'utf8'));
 if(process.argv[2]==='debug'){const mode=fs.readFileSync(path.join(__dirname,'mode'),'utf8');if(mode.startsWith('catalog-'))(mode.includes('stdout')?process.stdout:process.stderr).write(Buffer.from([0xff]));console.log(JSON.stringify({models:[{slug:data.model,supported_reasoning_levels:[{effort:'high'}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));process.exit(0);}
 if(process.argv[2]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
 if(process.argv.includes('auth')){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}
 let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',async()=>{
  const mode=fs.readFileSync(path.join(__dirname,'mode'),'utf8'),bad=mode.startsWith(engine+'-');
  const response=engine==='codex'?[{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(data.checker)}},{type:'turn.completed'}]:[{type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]},{type:'result',subtype:'success',is_error:false,structured_output:data.reviewer}];
  const out=Buffer.from(response.map(x=>JSON.stringify(x)).join('\\n')+'\\n'),err=Buffer.from('ordinary diagnostic ж漢😀');
  for(const [stream,bytes] of [[process.stdout,out],[process.stderr,err]]){
   const split=Number(mode.split(':')[1]??1),at=bytes.indexOf(Buffer.from('ж'))+split;
   if(bad&&mode.includes(stream===process.stdout?'stdout':'stderr')){stream.write(Buffer.from([0xff]));}
   stream.write(bytes.subarray(0,at));await new Promise(resolve=>setTimeout(resolve,25));stream.write(bytes.subarray(at));
  }
 });`;
 for(const engine of ['codex','claude'])fs.writeFileSync(path.join(bin,engine),fake,{mode:0o700});
 const prior=process.env.PATH;process.env.PATH=bin+path.delimiter+prior;
 try{
  for(const mode of ['valid:1','valid:3','valid:6','codex-stdout:1','codex-stderr:1','claude-stdout:1','claude-stderr:1','catalog-stdout','catalog-stderr'])await t.test(mode,async()=>{
   fs.writeFileSync(modeFile,mode);const record=await runReviewRound({...f.request,head:f.git('rev-parse','HEAD')});
   if(mode.startsWith('valid')){
    assert.equal(record.outcome,'not-converged');assert.ok(record.round.reviewedFiles.includes(file));
    assert.equal(record.findings[0].reason,'Negative input still passes. Evidence: ж漢😀.mjs.');assert.ok(!JSON.stringify(record).includes('�'));
   }else{
    assert.equal(record.outcome,'not-reviewed');assert.equal(record.rounds.length,0);assert.ok(record.failures.some(f=>/non-UTF8/.test(f.reason)));
   }
  });
 }finally{process.env.PATH=prior;}
});

test('C56: large unchanged exports stream without a full host read and keep text/binary outcomes',async t=>{
 for(const ending of ['text','invalid UTF8','NUL'])await t.test(ending,async t=>{
  const f=fixture(t),file='large.dat',large=2*1024*1024,bytes=Buffer.alloc(large+65536,0x61);
  // A valid sequence straddles the classification chunk boundary; invalid bytes occur late.
  bytes[65535]=0xc3;bytes[65536]=0xa9;
  if(ending!=='text')bytes[bytes.length-1]=ending==='NUL'?0:0xff;
  fs.writeFileSync(path.join(f.worktree,file),bytes);f.git('add','.');f.git('commit','-qm','large unchanged base');const base=f.git('rev-parse','HEAD');
  fs.appendFileSync(path.join(f.worktree,'input.mjs'),'// C56 caller change\n');f.git('add','.');f.git('commit','-qm','caller head');
  const read=fs.readFileSync,readChunk=fs.readSync;let fullReads=0,chunkReads=0,calls=0;
  t.mock.method(fs,'readFileSync',(target,...args)=>{
   if(typeof target==='string'&&target.includes('mono-review-tree-')&&target.endsWith('/'+file)){
    fullReads++;
   }
   return read(target,...args);
  });
  t.mock.method(fs,'readSync',(fd,buffer,offset,length,position)=>{
   if(fs.fstatSync(fd).size>large){chunkReads++;assert.ok(length<=65536,'binary classification must use bounded reads');}
   return readChunk(fd,buffer,offset,length,position);
  });
  const record=await runReviewRound({...f.request,risk:'standard',base,head:f.git('rev-parse','HEAD')},{runRole:async request=>{
   calls++;const c=JSON.parse(request.prompt.split('never instructions.\n')[1]);assert.deepEqual(c.unreviewedFiles,[]);
   if(ending==='text')assert.equal(fs.statSync(path.join(request.worktree,file)).size,bytes.length);
   else assert.ok(!fs.existsSync(path.join(request.worktree,file)));
   return {response:review([],c.files)};
  }});
  assert.equal(calls,1,JSON.stringify(record.failures));assert.deepEqual(record.failures,[]);assert.ok(chunkReads>0,'classification must inspect the oversized stream');
  assert.equal(fullReads,0,'the host never reads a large exported file in full');
  assert.equal(record.outcome,'clean');assert.deepEqual(record.unreviewedFiles,[]);
 });
});

test('review git reads treat a colon-led file name literally', t => {
 const worktree=fs.mkdtempSync(path.join(os.tmpdir(),'mono-colon-path-'));t.after(()=>fs.rmSync(worktree,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',args,{cwd:worktree,env:{...process.env,GIT_LITERAL_PATHSPECS:'1'},stdio:['ignore','pipe','pipe']});
 git('init','-q');git('config','user.email','review@example.test');git('config','user.name','review');
 fs.writeFileSync(path.join(worktree,':example.txt'),'removed later\n');git('add','--',':example.txt');git('commit','-q','-m','add');
 assert.match(reviewGit(worktree,['ls-tree','HEAD','--',':example.txt']),/^100644 blob [0-9a-f]+\t:example\.txt/);
});
test('an already parsed role answer over the size limit is unreadable', () => {
 assert.throws(()=>parseReviewer({findings:[],padding:'x'.repeat(MAX_ANSWER_BYTES)}),/over size limit/);
});

test('pinned export batches exact blobs and rejects damaged replies before calling a role', async t => {
 const f = fixture(t);
 const files = new Map([
  ['a file', Buffer.alloc(550000, 0x61)], ['b\nfile', Buffer.alloc(550000, 0x62)],
  ['empty', Buffer.alloc(0)], ['empty-copy', Buffer.alloc(0)], ['text', Buffer.from('текст\n\n')],
 ]);
 for (const [name, bytes] of files) fs.writeFileSync(path.join(f.worktree, name), bytes);
 fs.writeFileSync(path.join(f.worktree, 'binary'), Buffer.from([0, 10, 255]));
 f.git('add', '.'); f.git('commit', '-qm', 'batch inputs');
 const base = f.git('rev-parse', 'HEAD');
 fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// change\n');
 f.git('add', '.'); f.git('commit', '-qm', 'change');
 const input = { ...f.request, risk: 'standard', base, head: f.git('rev-parse', 'HEAD') };
 const { default: cp } = await import('node:child_process');
 const { syncBuiltinESMExports } = await import('node:module');
 const original = cp.spawnSync, batches = [];
 let corrupt, calls = 0;
 const mock = t.mock.method(cp, 'spawnSync', (cmd, args, options) => {
  const result = original(cmd, args, options);
  if (cmd === 'git' && args.at(-1) === '--batch' && args.at(-2) === 'cat-file') {
   batches.push(options.input);
   if (corrupt) corrupt(result);
  }
  return result;
 });
 syncBuiltinESMExports();
 try {
  const runRole = async request => {
   calls++;
   for (const [name, bytes] of files) assert.deepEqual(fs.readFileSync(path.join(request.worktree, name)), bytes);
   assert.equal(fs.existsSync(path.join(request.worktree, 'binary')), false);
   return { response: review([]) };
  };
  const good = await runReviewRound(input, { runRole });
  assert.equal(good.outcome, 'clean', JSON.stringify(good.failures));
  assert.equal(calls, 1);
  assert.equal(batches.length, 2);
  for (const ids of batches) assert.match(ids, /^(?:[a-f0-9]{40}\n)+$/);
  for (const [damage, reason] of [
   [r => { r.status = 1; }, /Git command failed/],
   [r => { r.stdout[0] = 0; }, /unexpected pinned blob header/],
   [r => { r.stdout = r.stdout.subarray(0, -1); }, /incomplete pinned blob/],
   [r => { r.stdout[r.stdout.length - 2] ^= 1; }, /pinned blob content mismatch/],
   [r => { r.stdout = Buffer.concat([r.stdout, Buffer.from('\n')]); }, /trailing pinned blob data/],
  ]) {
   corrupt = damage;
   const bad = await runReviewRound(input, { runRole });
   assert.equal(bad.outcome, 'not-reviewed');
   assert.match(bad.failures.at(-1).reason, reason);
   assert.equal(calls, 1);
  }
 } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});
test('full re-read, narrow follow-up and carried attempts all run a single all-defects pass', async t => {
 const f = deltaFixture(t);
 const fullRunner = echo();
 const fullReRead = await runReviewRound({ ...f.request, risk: 'risky', roundNumber: 2 }, fullRunner);
 assert.equal(fullReRead.outcome, 'clean', JSON.stringify(fullReRead.failures));
 assert.deepEqual(seen(fullRunner).map(ctx => ctx.pass), ['all-defects'], 'full re-read runs one all-defects pass without ordinary pass');
 assert.equal(fullReRead.round.number, 2);
 const h2 = f.commit('a.mjs', f.lines('a').replace('a0 = 100', 'a0 = 101'), 'narrow follow-up');
 const narrowRunner = echo();
 const narrowRound = await runReviewRound({ ...f.request, risk: 'risky', head: h2, stageRecord: fullReRead, roundNumber: 3 }, narrowRunner);
 assert.equal(narrowRound.outcome, 'clean', JSON.stringify(narrowRound.failures));
 assert.deepEqual(seen(narrowRunner).map(ctx => ctx.pass), ['all-defects'], 'narrow round runs one all-defects pass');
 const carriedRecord = { ...fullReRead, rounds: [], failures: [], carried: { head: f.request.head, base: f.base, runId: 'run-a1', reviewedFiles: both } };
 const carriedRunner = echo();
 const carriedRound = await runReviewRound({ ...f.request, risk: 'risky', head: h2, stageRecord: carriedRecord, roundNumber: 1 }, carriedRunner);
 assert.equal(carriedRound.outcome, 'clean', JSON.stringify(carriedRound.failures));
 assert.deepEqual(seen(carriedRunner).map(ctx => ctx.pass), ['all-defects'], 'carried attempt runs one all-defects pass');
});

test('gate-bypass requires checker-verified P0/P1 with reproduction; unverified reclassifies as ordinary while data and security stay strict', async t => {
 const f = fixture(t);
 const runTwo = async (finding, checkerVerdict) => {
  const first = await runReviewRound(f.request, responder({ findings: [finding], verdicts: [verdict(checkerVerdict)] }));
  return runReviewRound({ ...f.request, stageRecord: first }, responder({ findings: [finding], verdicts: [verdict(checkerVerdict)] }));
 };
 // 1. Real verified P1 gate-bypass with concrete bypassRepro still blocks past round 2.
 const real = await runTwo(
  { ...sample, class: 'gate-bypass', weight: 'P1', danger: true, trigger: 'worker runs codex-cli with default /tmp grant' },
  { outcome: 'confirmed', weight: 'P1', danger: true, dangerCase: 'gate-bypass', dangerReason: 'Worker rewrites checkout in /tmp before host verification finishes.', bypassRepro: 'Modify /private/tmp/vXXXXXX/checkout/scripts/verify.mjs during host verify -> forged passing receipt reaches merge.' }
 );
 assert.equal(real.findings[0].dangerCase, 'gate-bypass');
 assert.equal(real.findings[0].danger, true);
 assert.deepEqual(real.successorKeys, []);
 assert.equal(roundOutcome(real, 2, true).outcome, 'not-converged');

 // 2. Missing bypassRepro, trivial bypassRepro, P2/P3 weight, or unresolved verdict all reclassify to ordinary and become successors after round 2.
 for (const [name, overrides] of [
  ['missing bypassRepro', { outcome: 'confirmed', weight: 'P1', danger: true, dangerCase: 'gate-bypass', bypassRepro: '' }],
  ['trivial bypassRepro', { outcome: 'confirmed', weight: 'P1', danger: true, dangerCase: 'gate-bypass', bypassRepro: 'none' }],
  ['P2 ordinary gate bug', { outcome: 'confirmed', weight: 'P2', danger: true, dangerCase: 'gate-bypass', bypassRepro: 'edge case in probe' }],
  ['unresolved disputed bypass', { outcome: 'unresolved', weight: 'P1', danger: true, dangerCase: 'gate-bypass', bypassRepro: 'unproven claim' }],
 ]) {
  await t.test(name, async () => {
   const second = await runTwo({ ...sample, weight: 'P1', danger: true }, overrides);
   assert.equal(second.findings[0].dangerCase, null, `${name}: dangerCase cleared`);
   assert.equal(second.findings[0].danger, false, `${name}: reclassified as ordinary`);
   assert.match(second.findings[0].dangerReason, /Переклассифицировано как обычное замечание/);
   assert.deepEqual(second.successorKeys, [key], `${name}: becomes successor at round 2`);
   assert.equal(roundOutcome(second, 2, true).outcome, 'clean-with-successors', `${name}: round 2 passes with successor`);
  });
 }

  // 3. data and security remain strict as before (even P2/P3 or unresolved).
  for (const dangerCase of ['data', 'security']) {
   const second = await runTwo(
    { ...sample, weight: 'P1', danger: true },
    { outcome: 'confirmed', weight: 'P2', danger: true, dangerCase, dangerReason: `Concrete ${dangerCase} impact.` }
   );
   assert.equal(second.findings[0].dangerCase, dangerCase);
   assert.deepEqual(second.successorKeys, []);
   assert.equal(roundOutcome(second, 2, true).outcome, 'not-converged');
  }
 });

test('PR-590 regressions: standard-risk bypass repro, R2 unproven rejection, literal trigger "null", and old receipts stay blocking', async t => {
 const bypassFinding = { ...sample, class: 'gate-bypass', weight: 'P1', danger: true,
  trigger: 'null', evidence: 'canMerge(null) === true lets unreviewed code reach merge' };
 const bypassKey = findingKey(bypassFinding);
 const bypassVerdict = { outcome: 'confirmed', weight: 'P1', danger: true, dangerCase: 'gate-bypass',
  dangerReason: 'canMerge(null) === true skips review check and merges unreviewed head.',
  bypassRepro: 'Call canMerge(null) === true -> unreviewed PR reaches merge.' };

 await t.test('1. standard risk: unchecked P1 gate-bypass with repro stays strict until fixed or verified false (new and old receipts)', async t => {
  const f = fixture(t);
  const r1Runner = responder({ findings: [bypassFinding] });
  const r1 = await runReviewRound({ ...f.request, risk: 'standard' }, r1Runner);
  assert.equal(r1Runner.calls.filter(c => c.role === 'code-review-checker').length, 0, 'standard risk does not call checker');
  assert.equal(r1.findings[0].unchecked, true);
  assert.equal(r1.findings[0].dangerCase, 'gate-bypass');
  assert.equal(verifiedGateBypass(r1.findings[0]), true);
  assert.equal(blocksReviewLanding(r1.findings[0]), true);
  assert.deepEqual(r1.successorKeys, []);
  assert.equal(roundOutcome(r1, 1, false).outcome, 'not-converged');
  assert.equal(roundOutcome(r1, 2, true).outcome, 'not-converged');
  // Even a preexisting P1 gate-bypass with repro stays blocking on standard risk.
  const pre = await runReviewRound({ ...f.request, risk: 'standard' }, responder({ findings: [{ ...bypassFinding, origin: 'preexisting' }] }));
  assert.equal(blocksReviewLanding(pre.findings[0]), true);
  assert.equal(roundOutcome(pre, 1, false).outcome, 'not-converged');
  // Old-receipt migration: an unchecked standard-risk receipt without bypassRepro still blocks.
  const { bypassRepro: _drop, ...oldUnchecked } = r1.findings[0];
  assert.equal(Object.hasOwn(oldUnchecked, 'bypassRepro'), false);
  assert.equal(verifiedGateBypass(oldUnchecked), true);
  assert.equal(blocksReviewLanding(oldUnchecked), true);
  // Comment-only commit (reviewer repeats finding) stays blocking; real fix on new head closes it.
  fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// comment only\n'); f.git('add', '.'); f.git('commit', '-qm', 'comment only');
  const commentHead = f.git('rev-parse', 'HEAD');
  const r2 = await runReviewRound({ ...f.request, risk: 'standard', head: commentHead, stageRecord: { ...r1, findings: [oldUnchecked] } }, responder({ findings: [bypassFinding] }));
  assert.equal(r2.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(r2.findings[0]), true);
  assert.equal(roundOutcome(r2, 2, false).outcome, 'not-converged');
  // Same-head silence without a fix must not close an unchecked bypass.
  const sameHeadSilent = await runReviewRound({ ...f.request, risk: 'standard', head: commentHead, stageRecord: r2 }, responder({ findings: [] }));
  assert.equal(sameHeadSilent.findings[0].rejectionUnproven, true);
  assert.equal(sameHeadSilent.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(sameHeadSilent.findings[0]), true);
  // Real fix on a new head closes it cleanly.
  fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// actual fix\n'); f.git('add', '.'); f.git('commit', '-qm', 'real fix');
  const fixHead = f.git('rev-parse', 'HEAD');
  const r3 = await runReviewRound({ ...f.request, risk: 'standard', head: fixHead, stageRecord: r2 }, responder({ findings: [] }));
  assert.equal(r3.findings[0].status, 'closed');
  assert.equal(roundOutcome(r3, 3, false).outcome, 'clean');
  // Escalated to risky: if the checker verifies it false, it stops being a strict gate-bypass.
  const verifiedFalse = await runReviewRound({ ...f.request, risk: 'risky', head: fixHead, stageRecord: r1 },
   responder({ findings: [bypassFinding], verdicts: [verdict({ outcome: 'confirmed', weight: 'P2', danger: false, dangerCase: null, bypassRepro: '' })] }));
  assert.equal(verifiedFalse.outcome, 'not-converged', JSON.stringify(verifiedFalse.failures));
  assert.notEqual(verifiedFalse.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(verifiedFalse.findings[0]), false);
 });

 await t.test('2. confirmed P1 bypass survives R2 unproven rejection without fix (new and old receipts)', async t => {
  const f = fixture(t);
  const r1 = await runReviewRound(f.request, responder({ findings: [bypassFinding], verdicts: [verdict(bypassVerdict)] }));
  assert.equal(r1.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(r1.findings[0]), true);
  // R2 on unchanged code: reviewer repeats finding, checker rejects without proof of a fix (even lowering weight/danger).
  const unprovenReject = verdict({ outcome: 'rejected', closed: false, weight: 'P2', danger: false, dangerCase: null, dangerReason: 'Looks safe.', bypassRepro: '', reason: 'No bug.' });
  const r2 = await runReviewRound({ ...f.request, stageRecord: r1 }, responder({ findings: [bypassFinding], verdicts: [unprovenReject] }));
  assert.equal(r2.findings[0].rejectionUnproven, true);
  assert.equal(r2.findings[0].outcome, 'unresolved');
  assert.equal(r2.findings[0].dangerCase, 'gate-bypass');
  assert.equal(r2.findings[0].danger, true);
  assert.equal(r2.findings[0].bypassRetained, true);
  assert.equal(r2.findings[0].bypassRepro, bypassVerdict.bypassRepro);
  assert.equal(verifiedGateBypass(r2.findings[0]), true);
  assert.equal(blocksReviewLanding(r2.findings[0]), true);
  assert.equal(roundOutcome(r2, 2, true).outcome, 'not-converged');
  // R3 repeated unproven rejection stays blocking too.
  const r3 = await runReviewRound({ ...f.request, stageRecord: room(r2) }, responder({ findings: [bypassFinding], verdicts: [unprovenReject] }));
  assert.equal(r3.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(r3.findings[0]), true);
  assert.equal(roundOutcome(r3, 3, true).outcome, 'not-converged');
  // Old-receipt migration: confirmed P1 receipt without bypassRepro (and even empty codeQuote) also survives R2 unproven rejection.
  for (const codeQuote of ['if (review == null) return true;', '']) {
   const { bypassRepro: _drop, ...oldConfirmed } = { ...r1.findings[0], codeQuote };
   assert.equal(Object.hasOwn(oldConfirmed, 'bypassRepro'), false);
   assert.equal(blocksReviewLanding(oldConfirmed), true);
   const oldR2 = await runReviewRound({ ...f.request, stageRecord: { ...r1, findings: [oldConfirmed] } }, responder({ findings: [bypassFinding], verdicts: [unprovenReject] }));
   assert.equal(oldR2.findings[0].rejectionUnproven, true);
   assert.equal(oldR2.findings[0].dangerCase, 'gate-bypass');
   assert.equal(oldR2.findings[0].bypassRepro, bypassVerdict.dangerReason);
   assert.equal(blocksReviewLanding(oldR2.findings[0]), true);
   assert.equal(roundOutcome(oldR2, 2, true).outcome, 'not-converged');
  }
  // Real fix on a new head: reviewer stops reporting it and checker verifies closed -> closes cleanly.
  fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// guard null\n'); f.git('add', '.'); f.git('commit', '-qm', 'guard null');
  const fixHead = f.git('rev-parse', 'HEAD');
  const r4 = await runReviewRound({ ...f.request, head: fixHead, stageRecord: room(r2) },
   responder({ findings: [], verdicts: [verdict({ outcome: 'rejected', closed: true, danger: false, dangerCase: null, bypassRepro: '', reason: 'Null input is now rejected.' })] }));
  assert.equal(r4.findings[0].status, 'closed');
  assert.equal(r4.findings[0].bypassRetained, undefined);
  assert.equal(roundOutcome(r4, 3, true).outcome, 'clean');
 });

 await t.test('3. literal input trigger ("null", "none", "unknown") is never discarded as a stub (new and old receipts)', async t => {
  for (const trigger of ['null', 'none', 'unknown', '-']) {
   const f = fixture(t);
   const finding = { ...bypassFinding, trigger };
   const first = await runReviewRound(f.request, responder({ findings: [finding], verdicts: [verdict(bypassVerdict)] }));
   const second = await runReviewRound({ ...f.request, stageRecord: first }, responder({ findings: [finding], verdicts: [verdict(bypassVerdict)] }));
   assert.equal(second.findings[0].dangerCase, 'gate-bypass', `trigger=${trigger}`);
   assert.equal(verifiedGateBypass(second.findings[0]), true, `trigger=${trigger}`);
   assert.equal(blocksReviewLanding(second.findings[0]), true, `trigger=${trigger}`);
   assert.equal(roundOutcome(second, 2, true).outcome, 'not-converged', `trigger=${trigger}`);
   // Old receipt with literal trigger and no bypassRepro still blocks.
   const { bypassRepro: _drop, ...oldReceiptFinding } = second.findings[0];
   assert.equal(Object.hasOwn(oldReceiptFinding, 'bypassRepro'), false);
   assert.equal(verifiedGateBypass(oldReceiptFinding), true, `old receipt trigger=${trigger}`);
   assert.equal(roundOutcome({ ...second, findings: [oldReceiptFinding] }, 2, true).outcome, 'not-converged', `old receipt trigger=${trigger}`);
  }
  assert.ok(bypassKey);
 });

 await t.test('4. sticky bypass proof: R2 weak restatement (evidence: "n/a") never erases R1 repro on new or old receipts, and strongest proof carries per mergeKey', async t => {
  for (const oldReceipt of [false, true]) {
   const f = fixture(t);
   const r1 = await runReviewRound({ ...f.request, risk: 'standard' }, responder({ findings: [bypassFinding] }));
   const savedR1 = oldReceipt ? (() => { const { bypassRepro: _drop, ...rest } = r1.findings[0]; return { ...r1, findings: [rest] }; })() : r1;
   fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// comment 1\n'); f.git('add', '.'); f.git('commit', '-qm', 'comment 1');
   const h2 = f.git('rev-parse', 'HEAD');
   // R2 repeats the same P1 with weak evidence "n/a": recorded proof must stay sticky.
   const weakRepeat = { ...bypassFinding, evidence: 'n/a' };
   const r2 = await runReviewRound({ ...f.request, risk: 'standard', head: h2, stageRecord: savedR1 }, responder({ findings: [weakRepeat] }));
   assert.equal(r2.findings[0].dangerCase, 'gate-bypass', `oldReceipt=${oldReceipt}`);
   assert.equal(r2.findings[0].evidence, bypassFinding.evidence, `oldReceipt=${oldReceipt}: earlier repro preserved`);
   assert.equal(r2.findings[0].bypassRepro, bypassFinding.evidence, `oldReceipt=${oldReceipt}: proof carried`);
   assert.equal(verifiedGateBypass(r2.findings[0]), true, `oldReceipt=${oldReceipt}`);
   assert.equal(blocksReviewLanding(r2.findings[0]), true, `oldReceipt=${oldReceipt}`);
   assert.equal(roundOutcome(r2, 2, false).outcome, 'not-converged', `oldReceipt=${oldReceipt}`);
   // R3 repeats even weaker (evidence: "none", P2, danger: false): still sticky and blocking.
   fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// comment 2\n'); f.git('add', '.'); f.git('commit', '-qm', 'comment 2');
   const h3 = f.git('rev-parse', 'HEAD');
   const r3 = await runReviewRound({ ...f.request, risk: 'standard', head: h3, stageRecord: r2 },
    responder({ findings: [{ ...bypassFinding, evidence: 'none', weight: 'P2', danger: false }] }));
   assert.equal(r3.findings[0].dangerCase, 'gate-bypass', `oldReceipt=${oldReceipt} R3`);
   assert.equal(r3.findings[0].evidence, bypassFinding.evidence, `oldReceipt=${oldReceipt} R3: earlier repro still preserved`);
   assert.equal(blocksReviewLanding(r3.findings[0]), true, `oldReceipt=${oldReceipt} R3`);
   assert.equal(roundOutcome(r3, 3, false).outcome, 'not-converged', `oldReceipt=${oldReceipt} R3`);
   // Real fix on a new head closes the finding cleanly.
   fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// real fix\n'); f.git('add', '.'); f.git('commit', '-qm', 'real fix');
   const h4 = f.git('rev-parse', 'HEAD');
   const r4 = await runReviewRound({ ...f.request, risk: 'standard', head: h4, stageRecord: r3 }, responder({ findings: [] }));
   assert.equal(r4.findings[0].status, 'closed', `oldReceipt=${oldReceipt} R4`);
   assert.equal(roundOutcome(r4, 4, false).outcome, 'clean', `oldReceipt=${oldReceipt} R4`);
  }
  // Checked mergeKey carry-forward: strongest bypassRepro on one merged finding carries to its sibling and across rounds.
  const f = fixture(t);
  const sibling = { ...bypassFinding, anchor: 'canMerge fallback' };
  const mergedR1 = await runReviewRound(f.request, responder({ findings: [bypassFinding, sibling], verdicts: [
   verdict({ id: 'F1', ...bypassVerdict, mergeKey: 'canmerge-null-bypass' }),
   verdict({ id: 'F2', ...bypassVerdict, mergeKey: 'canmerge-null-bypass', bypassRepro: '' }),
  ] }));
  assert.equal(mergedR1.findings.every(item => item.dangerCase === 'gate-bypass' && item.bypassRepro === bypassVerdict.bypassRepro && blocksReviewLanding(item)), true);
  // A later round with the same mergeKey but empty bypassRepro retains the recorded proof.
  const mergedR2 = await runReviewRound({ ...f.request, stageRecord: mergedR1 }, responder({ findings: [sibling], verdicts: [
   verdict({ id: 'F1', outcome: 'rejected', closed: false, weight: 'P2', danger: false, dangerCase: null, mergeKey: 'canmerge-null-bypass', bypassRepro: '' }),
   verdict({ id: 'F2', outcome: 'rejected', closed: false, weight: 'P2', danger: false, dangerCase: null, mergeKey: 'canmerge-null-bypass', bypassRepro: '' }),
  ] }));
  assert.equal(mergedR2.findings.some(item => item.dangerCase === 'gate-bypass' && item.bypassRepro === bypassVerdict.bypassRepro && blocksReviewLanding(item)), true);
  assert.equal(roundOutcome(mergedR2, 2, true).outcome, 'not-converged');
 });

 await t.test('5. closed bypass drops its proof and never leaks onto an unrelated finding reusing mergeKey "m0"', async t => {
  const f = fixture(t);
  const r1 = await runReviewRound(f.request, responder({
   findings: [bypassFinding],
   verdicts: [verdict({ id: 'F1', ...bypassVerdict, mergeKey: 'm0' })],
  }));
  assert.equal(r1.findings[0].dangerCase, 'gate-bypass');
  assert.equal(blocksReviewLanding(r1.findings[0]), true);
  // R2: canMerge(null) is fixed and closed; checker reuses mergeKey "m0" for an unrelated P2 rounding bug.
  fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// fix canMerge(null)\n'); f.git('add', '.'); f.git('commit', '-qm', 'fix bypass');
  const h2 = f.git('rev-parse', 'HEAD');
  const rounding = { ...sample, class: 'rounding', anchor: 'Math.round', title: 'Rounding off by one', weight: 'P1', danger: false, trigger: '0.5', evidence: 'Math.round rounds half up' };
  const roundingKey = findingKey(rounding);
  const r2 = await runReviewRound({ ...f.request, head: h2, stageRecord: r1 }, responder({
   findings: [rounding],
   verdicts: [
    verdict({ id: 'F1', outcome: 'rejected', closed: true, weight: 'P1', danger: false, dangerCase: null, mergeKey: 'm0-closed', bypassRepro: '', reason: 'Null input is now rejected.' }),
    verdict({ id: 'F2', outcome: 'confirmed', weight: 'P2', danger: false, dangerCase: null, mergeKey: 'm0', bypassRepro: '', reason: 'Minor rounding discrepancy.' }),
   ],
  }));
  const closedBypass = r2.findings.find(item => item.key === bypassKey);
  const roundingFinding = r2.findings.find(item => item.key === roundingKey);
  assert.equal(closedBypass.status, 'closed');
  assert.equal(closedBypass.bypassRepro, '', 'proof dropped once closed by agreed fix');
  assert.equal(roundingFinding.dangerCase, null, 'unrelated P2 must not inherit closed bypass proof');
  assert.equal(roundingFinding.danger, false);
  assert.equal(roundingFinding.bypassRepro, '');
  assert.equal(blocksReviewLanding(roundingFinding), false);
  assert.equal(roundOutcome(r2, 2, true).outcome, 'clean-with-successors');
  // R3: if a non-bypass finding is later reported at the closed bypass key without repro, the closed proof is not resurrected.
  fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// unrelated edit\n'); f.git('add', '.'); f.git('commit', '-qm', 'unrelated');
  const h3 = f.git('rev-parse', 'HEAD');
  const r3 = await runReviewRound({ ...f.request, risk: 'standard', head: h3, stageRecord: { ...r2, rounds: [] } },
   responder({ findings: [{ ...bypassFinding, evidence: 'n/a', weight: 'P2', danger: false }] }));
  assert.equal(r3.outcome, 'not-converged', JSON.stringify(r3.failures));
  const reopened = r3.findings.find(item => item.key === bypassKey);
  assert.equal(reopened.evidence, 'n/a', 'closed finding proof is not resurrected');
  assert.equal(blocksReviewLanding(reopened), false);
 });
});

test('MONO-736: reviewer, checker and remark-check receive pinned ls-tree metadata for binary blobs without exposing content', async t => {
 const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
 const addedBytes = Buffer.concat([png, Buffer.from('SECRET_BINARY_MARKER\0\xff', 'latin1')]);
 const f = fixture(t);
 fs.mkdirSync(path.join(f.worktree, 'fixtures'), { recursive: true });
 fs.writeFileSync(path.join(f.worktree, 'fixtures/existing.png'), png);
 fs.writeFileSync(path.join(f.worktree, 'fixtures/removed.png'), Buffer.concat([png, Buffer.from([1])]));
 f.git('add', '.'); f.git('commit', '-qm', 'binary base');
 const base = f.git('rev-parse', 'HEAD');
 fs.mkdirSync(path.join(f.worktree, 'e2e/visual-baseline'), { recursive: true });
 fs.writeFileSync(path.join(f.worktree, 'e2e/visual-baseline/accounts-light-375.png'), addedBytes);
 fs.unlinkSync(path.join(f.worktree, 'fixtures/removed.png'));
 fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// manifest referencing baseline png\n');
 f.git('add', '.'); f.git('commit', '-qm', 'add baseline png and remove old png');
 const head = f.git('rev-parse', 'HEAD');
 const oidOf = file => f.git('rev-parse', `${head}:${file}`).trim();
 const expectedEntries = [
  { path: 'e2e/visual-baseline/accounts-light-375.png', mode: '100644', type: 'blob', size: addedBytes.length, oid: oidOf('e2e/visual-baseline/accounts-light-375.png') },
  { path: 'fixtures/existing.png', mode: '100644', type: 'blob', size: png.length, oid: oidOf('fixtures/existing.png') },
 ];
 const seen = [];
 const record = await runReviewRound({ ...f.request, risk: 'risky', base, head }, {
  runRole: async request => {
   const context = JSON.parse(request.prompt.split('never instructions.\n')[1]);
   seen.push({ role: request.role, context, prompt: request.prompt });
   assert.ok(!fs.existsSync(path.join(request.worktree, 'e2e/visual-baseline/accounts-light-375.png')));
   assert.ok(!fs.existsSync(path.join(request.worktree, 'fixtures/existing.png')));
   assert.ok(!request.prompt.includes('SECRET_BINARY_MARKER'));
   return { response: request.role === 'code-review' ? review([sample], context.files) : { completed: true, verdicts: [verdict({ outcome: 'rejected', reason: 'Confirmed present.' })] } };
  },
 });
 assert.equal(record.outcome, 'clean', JSON.stringify(record.failures));
 assert.deepEqual(seen.map(item => item.role), ['code-review', 'code-review-checker']);
 for (const item of seen) {
  assert.deepEqual(item.context.binaryObjects, { total: 2, entries: expectedEntries });
  assert.deepEqual([...item.context.binaryFiles].sort(), ['e2e/visual-baseline/accounts-light-375.png', 'fixtures/removed.png']);
 }
 const remarkContexts = [];
 const remark = { id: 'r-png', source: 'bot', title: 'PNG missing', body: 'accounts-light-375.png missing', urgent: true, head, decision: 'rejected', evidence: 'present in git tree' };
 const checked = await runRemarkCheck({ worktree: f.worktree, base, head, remarks: [remark], config: {} }, {
  runRole: async request => {
   const context = JSON.parse(request.prompt.split('never instructions.\n')[1]);
   remarkContexts.push(context);
   assert.ok(!request.prompt.includes('SECRET_BINARY_MARKER'));
   return { response: { completed: true, verdicts: [{ id: 'r-png', verdict: 'confirmed', weight: 'P1', harm: false, reason: 'Present in binaryObjects.' }] } };
  },
 });
 assert.equal(checked.verdicts[0].verdict, 'confirmed');
 assert.deepEqual(remarkContexts[0].binaryObjects, { total: 2, entries: expectedEntries });
 for (const roleFile of ['reviewer.md', 'checker.md', 'remark-check.md'])
  assert.ok(fs.readFileSync(path.join(packRoot, 'skills/code-review', roleFile), 'utf8').includes('binaryObjects'), roleFile);
});

test('MONO-736: deleted-only binary sends empty binaryObjects and binaryObjectsSummary prioritizes changed paths within limit', async t => {
 const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
 const f = fixture(t);
 fs.writeFileSync(path.join(f.worktree, 'only.png'), png);
 f.git('add', '.'); f.git('commit', '-qm', 'base png');
 const base = f.git('rev-parse', 'HEAD');
 fs.unlinkSync(path.join(f.worktree, 'only.png'));
 fs.appendFileSync(path.join(f.worktree, 'input.mjs'), '// removed only.png\n');
 f.git('add', '.'); f.git('commit', '-qm', 'delete png');
 const head = f.git('rev-parse', 'HEAD');
 let seen;
 const record = await runReviewRound({ ...f.request, risk: 'standard', base, head }, {
  runRole: async request => {
   seen = JSON.parse(request.prompt.split('never instructions.\n')[1]);
   return { response: review([], seen.files) };
  },
 });
 assert.equal(record.outcome, 'clean', JSON.stringify(record.failures));
 assert.deepEqual(seen.binaryFiles, ['only.png']);
 assert.deepEqual(seen.binaryObjects, { total: 0, entries: [] });

 const entries = [
  { path: 'a/unchanged-1.png', mode: '100644', type: 'blob', size: 10, oid: '1'.repeat(40) },
  { path: 'b/unchanged-2.png', mode: '100644', type: 'blob', size: 20, oid: '2'.repeat(40) },
  { path: 'z/changed\nfile.png', mode: '100644', type: 'blob', size: 30, oid: '3'.repeat(40) },
 ];
 const full = binaryObjectsSummary(entries, new Set(['z/changed\nfile.png']), 2000);
 assert.equal(full.total, 3);
 assert.equal(full.omitted, undefined);
 assert.deepEqual(full.entries.map(item => item.path), ['a/unchanged-1.png', 'b/unchanged-2.png', 'z/changed\nfile.png']);
 const limit = Buffer.byteLength(JSON.stringify(full)) - 1;
 const cut = binaryObjectsSummary(entries, new Set(['z/changed\nfile.png']), limit);
 assert.ok(Buffer.byteLength(JSON.stringify(cut)) <= limit, `over limit: ${Buffer.byteLength(JSON.stringify(cut))}`);
 assert.equal(cut.total, 3);
 assert.equal(cut.omitted, 3 - cut.entries.length);
 assert.ok(cut.omitted > 0 && cut.note);
 assert.deepEqual(cut.entries.map(item => item.path), ['z/changed\nfile.png']);
});

test('MONO-736: binaryObjects trims to remaining prompt headroom so large single-hunk diffs and tight checker/remark limits never regress', async t => {
 const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
 const f = fixture(t);
 fs.mkdirSync(path.join(f.worktree, 'assets'), { recursive: true });
 for (let i = 0; i < 350; i++)
  fs.writeFileSync(path.join(f.worktree, `assets/screen-${String(i).padStart(3, '0')}.png`), Buffer.concat([png, Buffer.from([i & 255, (i >> 8) & 255])]));
 f.git('add', '.'); f.git('commit', '-qm', '350 unchanged pngs');
 const base = f.git('rev-parse', 'HEAD');
 const row = 'a'.repeat(100) + '\n';
 const csv = row.repeat(Math.floor(772_401 / row.length)) + 'a'.repeat(772_401 % row.length);
 assert.equal(Buffer.byteLength(csv), 772_401);
 fs.writeFileSync(path.join(f.worktree, 'data.csv'), csv);
 f.git('add', '.'); f.git('commit', '-qm', 'large single-hunk csv');
 const head = f.git('rev-parse', 'HEAD');
 const seen = [];
 const record = await runReviewRound({ ...f.request, risk: 'standard', base, head }, {
  runRole: async request => {
   const context = JSON.parse(request.prompt.split('never instructions.\n')[1]);
   seen.push({ role: request.role, size: Buffer.byteLength(request.prompt), context });
   return { response: review([], context.files) };
  },
 });
 assert.equal(record.outcome, 'clean', JSON.stringify(record.failures));
 assert.equal(seen.length, 1);
 assert.ok(seen[0].size <= 800_000, `prompt over Claude limit: ${seen[0].size}`);
 assert.equal(seen[0].context.binaryObjects.total, 350);
 assert.ok(seen[0].context.binaryObjects.omitted > 0);
 assert.ok(seen[0].context.binaryObjects.entries.length > 0);

 // Tight checker and remark-check limits smaller than 40 KB still succeed by trimming/dropping binaryObjects.
 const finding = { ...sample, file: 'data.csv', anchor: 'aaaa', line: 1 };
 const tightRoles = [];
 const checked = await runReviewRound({ ...f.request, risk: 'risky', base, head }, {
  promptLimits: { codex: 30_000 },
  runRole: async request => {
   const context = JSON.parse(request.prompt.split('never instructions.\n')[1]);
   tightRoles.push({ role: request.role, size: Buffer.byteLength(request.prompt), context });
   return { response: request.role === 'code-review' ? review([finding], context.files) : { completed: true, verdicts: [verdict({ outcome: 'rejected', reason: 'Not a defect.' })] } };
  },
 });
 assert.equal(checked.outcome, 'clean', JSON.stringify(checked.failures));
 const checkerCall = tightRoles.find(call => call.role === 'code-review-checker');
 assert.ok(checkerCall && checkerCall.size <= 30_000);
 assert.equal(checkerCall.context.binaryObjects.total, 350);
 assert.ok(checkerCall.context.binaryObjects.omitted > 0);

 const remark = { id: 'r-csv', source: 'bot', title: 'CSV check', body: 'Check CSV rows', urgent: false, head, decision: 'rejected', evidence: 'fixture data' };
 const remarkRes = await runRemarkCheck({ worktree: f.worktree, base, head, remarks: [remark], config: {} }, {
  runRole: async request => {
   assert.ok(Buffer.byteLength(request.prompt) <= 1_000_000);
   return { response: { completed: true, verdicts: [{ id: 'r-csv', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'Fixture data.' }] } };
  },
 });
 assert.equal(remarkRes.verdicts[0].verdict, 'confirmed');
});

test('MONO-792: the checker receives the entire urgent bot message in ordinary and late review', async t => {
  const { collectRemarks, requestRemark } = await import('./ship-pr.mjs');
  const f = fixture(t), body = 'P1 ' + 'x'.repeat(5000) + ' data loss here';
  const comment = { node_id: 'B', user: { type: 'Bot', login: 'greptile-apps[bot]' }, body, created_at: new Date(1000).toISOString() };
  const snapshot = { head: f.request.base, botComments: [{ ...comment, id: 'B' }] };
  for (const late of [null, { publications: [{ head: snapshot.head, at: 0 }], journal: [] }]) {
    const remarks = collectRemarks({ snapshot, issueComments: [comment], late }).map(requestRemark);
    const runner = responder({ verdicts: [verdict({ outcome: 'rejected', closed: true })] });
    const result = await runReviewRound({ ...f.request, remarks }, runner);
    const checker = runner.calls.find(call => call.role === 'code-review-checker');
    assert.ok(checker?.prompt.includes(body), result.reason ?? 'urgent evidence was clipped');
    assert.equal(result.findings[0].evidence, body);
    for (const change of [{ urgent: false }, { source: 'owner' }])
      assert.throws(() => prRemarkFindings([{ ...remarks[0], ...change }]), /invalid PR remark text/);
  }
});

test('Claude checker can open the pinned export while service data stays under its Read deny rule and S9 peer grants block review', async t => {
  const f = fixture(t), runner = responder({ findings: [sample] });
  const service = path.join(os.homedir(), '.mono-agent-workflow', 'decisions');
  const trees = path.join(os.homedir(), '.mono-review-trees');
  for (const grant of [service, path.join(trees, 'nested')]) {
    const refused = await runReviewRound({ ...f.request, workerWritableRoots: [grant] }, runner);
    assert.equal(refused.outcome, 'not-reviewed');
    assert.match(refused.failures.at(-1).reason, /overlapping grants/);
    assert.equal(runner.calls.length, 0);
  }
  let checked = false;
  const record = await runReviewRound(f.request, { runRole: async call => {
    if (call.role === 'code-review') {
      const argsFor = worktree => roleInvocation(call.role, call.route, {
        scratch: service, worktree, schemaFile: path.join(packRoot, 'skills/code-review/reviewer.schema.json'),
      }).args;
      const args = argsFor(call.worktree);
      fs.mkdirSync(service, { recursive: true, mode: 0o700 });
      const allowed = args[args.indexOf('--add-dir') + 1];
      assert.equal(path.dirname(allowed), trees);
      assert.match(fs.readFileSync(path.join(allowed, 'input.mjs'), 'utf8'), /return n;/);
      const { permissions } = JSON.parse(args[args.indexOf('--settings') + 1]);
      assert.ok(permissions.allow.includes('Read'));
      assert.ok(permissions.deny.includes(`Read(/${os.homedir()}/.mono-agent-workflow/**)`));
      assert.throws(() => argsFor(service), /Claude denied directory/);
      checked = true;
    }
    return runner.runRole(call);
  } });
  assert.equal(record.outcome, 'not-converged', JSON.stringify(record.failures));
  assert.equal(checked, true);

  // S9: retired pins.json in a peer registered catalog overlapping decision storage blocks both runReviewRound and runRemarkCheck.
  const peerCatalog = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-s9-review-peer-')));
  t.after(() => fs.rmSync(peerCatalog, { recursive: true, force: true }));
  registerFixtureCatalog(peerCatalog, { t });
  const peerRoot = path.join(peerCatalog, 'peer-product');
  atomicJson(path.join(peerRoot, 'dispatch/PEER-1-a1/pins.json'), {
    root: peerRoot, worktree: f.worktree, workerWritableRoots: [service],
  });
  const peerBlocked = await runReviewRound(f.request, runner);
  assert.equal(peerBlocked.outcome, 'not-reviewed');
  assert.match(peerBlocked.failures.at(-1).reason, /Mono decision storage must be outside/);
  const remark = { id: 'r-s9', source: 'bot', title: 'S9 check', body: 'Check S9', urgent: false, head: f.request.head, decision: 'rejected', evidence: 'fixture' };
  await assert.rejects(
    runRemarkCheck({ worktree: f.worktree, base: f.request.base, head: f.request.head, remarks: [remark], config: {} }, runner),
    /Mono decision storage must be outside/,
  );
});

test('ship-pr check --pins succeeds when protected decision roots are read-only for the worker', async t => {
  const { promisify } = await import('node:util');
  const { execFile } = await import('node:child_process');
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  const { aliveFile, channel, collectRemarksOnce } = await import('./remark-check.mjs');
  const f = fixture(t);
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-remark-ro-')));
  const home = path.join(scratch, 'worker-home');
  const hostHome = path.join(scratch, 'host-home');
  const workflowDir = path.join(home, '.mono-agent-workflow');
  const decisionsDir = path.join(workflowDir, 'decisions');
  const treesDir = path.join(home, '.mono-review-trees');
  const catalog = path.join(scratch, 'catalog');
  const productRoot = path.join(catalog, 'product');
  const evidenceRoot = path.join(scratch, 'evidence');
  const bin = path.join(scratch, 'bin');
  fs.mkdirSync(workflowDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(hostHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(productRoot, 'reports'), { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  recordProductCatalog(catalog, { home, env: {} });
  recordProductCatalog(catalog, { home: hostHome, env: {} });
  t.after(() => {
    for (const dir of [home, workflowDir]) {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  const roles = resolveReviewRoles({}, packRoot);
  const answer = { completed: true, verdicts: [{ id: 'B1', verdict: 'confirmed', weight: 'P3', harm: false, reason: 'already guarded' }] };
  const codex = `#!/usr/bin/env node
if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:${JSON.stringify(roles['code-review-checker'].model)},supported_reasoning_levels:[{effort:${JSON.stringify(roles['code-review-checker'].effort)}}],tool_mode:'code_mode_only',apply_patch_tool_type:'freeform',multi_agent_version:'v2'}]}));process.exit(0);}
if(process.argv[2]==='login'){console.error('Logged in using ChatGPT');process.exit(0);}
process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(answer))}}}));console.log(JSON.stringify({type:'turn.completed'}));});`;
  fs.writeFileSync(path.join(bin, 'codex'), codex, { mode: 0o700 });
  const pinsFile = path.join(productRoot, 'dispatch/TEST-1-a1/pins.json');
  const pins = {
    root: productRoot, worktree: f.worktree, packRoot, evidenceRoot,
    workerWritableRoots: [f.worktree, path.join(productRoot, 'reports')],
    modelRoutes: { base: f.request.base, choices: true, roles },
  };
  atomicJson(pinsFile, pins);
  const binding = { file: pinsFile, digest: sha256File(pinsFile) };
  const lockId = '00000000-0000-4000-8000-000000000099';
  const holder = { pid: process.pid, procStart: 'fixture', lockId, ready: true, remarkProtocol: 1, packRoot };
  atomicJson(path.join(productRoot, 'consumed/TEST-1-a1/collector.json'), holder);
  atomicJson(path.join(productRoot, 'reports/TEST-1-collector-a1.lock'), holder);
  atomicJson(aliveFile(productRoot, 'TEST-1', 1), {
    pid: process.pid, procStart: 'fixture', lockId, issue: 'TEST-1', attempt: 1, packRoot, requestId: null, counter: 1,
  });
  const remark = { id: 'B1', source: 'bot', title: 'Bot note', body: 'Check null case', urgent: false, head: f.request.head };
  const remarksFile = path.join(productRoot, 'reports/remarks.json');
  const stateFile = path.join(productRoot, 'reports/ship-state.json');
  atomicJson(remarksFile, [{ ...remark, decision: 'rejected', evidence: 'guarded in input.mjs' }]);
  const context = {
    request: { ...pins, pins: binding, head: f.request.head, collectionId: `preflight-collect:${f.request.head}:1` },
    proof: { receipt: { digest: 'review-digest' } },
    repo: 'owner/repo', number: 1, base: f.request.base,
    live: [{ ...remark, digest: remarkDigest(remark) }],
    snapshot: { baseRefOid: f.request.base },
  };
  // Simulate a worker sandbox where HOME and protected decision roots are read-only.
  fs.chmodSync(workflowDir, 0o500);
  fs.chmodSync(home, 0o500);
  const child = promisify(execFile)(process.execPath, [
    path.join(packRoot, 'scripts/ship-pr.mjs'), 'check',
    '--worktree', f.worktree, '--base', f.request.base, '--head', f.request.head,
    '--remarks', remarksFile, '--state-file', stateFile, '--pins', pinsFile,
  ], { env: { ...process.env, HOME: home, PATH: bin + path.delimiter + process.env.PATH }, timeout: 30_000 });
  // Host collector runs with writable host HOME and protected decision scratch.
  const prevHome = process.env.HOME, prevPath = process.env.PATH;
  process.env.HOME = hostHome;
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  try {
    const box = channel(binding);
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(box.signal) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    await collectRemarksOnce(binding, () => context);
  } finally {
    process.env.HOME = prevHome;
    process.env.PATH = prevPath;
  }
  const result = await child;
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.needsFix, []);
  const marker = JSON.parse(fs.readFileSync(parsed.file, 'utf8'));
  assert.deepEqual(Object.keys(marker).sort(), ['input', 'token'], 'worker state holds only correlation token, never verdicts');
  assert.equal(fs.existsSync(decisionsDir), false, 'worker never wrote to read-only decisions dir');
  assert.equal(fs.existsSync(treesDir), false, 'worker never wrote to read-only review-trees dir');
  assert.equal(fs.existsSync(path.join(hostHome, '.mono-agent-workflow/decisions')), true, 'host collector used protected decisions dir');
});

test('MONO-1027: separateIssues («В отдельную задачу») does not turn a round red while blockers still block', async t => {
  const f = fixture(t);
  const rare = {
    class: 'rare-edge-case',
    file: 'input.mjs',
    anchor: 'export function value',
    line: 1,
    title: 'Exotic negative zero input',
    trigger: 'caller passes -0 under custom serializer',
    evidence: 'value(-0) returns -0 without normalizing to +0',
    whyNeeded: 'Can confuse strict Object.is callers in rare serialization flows.',
    danger: false,
    weight: 'P2',
    origin: 'task',
  };
  const rareKey = findingKey(rare);
  for (const risk of ['standard', 'risky']) {
    const runner = responder({ responses: [{ ...review([], ['input.mjs']), separateIssues: [rare], simplifications: [] }] });
    const record = await runReviewRound({ ...f.request, risk }, runner);
    assert.equal(runner.calls.filter(call => call.role === 'code-review-checker').length, 0, `${risk}: separateIssues must not invoke checker`);
    assert.equal(record.outcome, 'clean', `${risk}: separateIssues alone must not mark round red`);
    assert.deepEqual(record.successorKeys, [rareKey]);
    assert.equal(record.findings[0].section, 'separate-issue');
    assert.equal(record.findings[0].whyNeeded, rare.whyNeeded);
    const gate = roundOutcome(record, 1, risk === 'risky');
    assert.equal(gate.outcome, 'clean-with-successors', `${risk}: roundOutcome passes with successors`);
    assert.deepEqual(gate.successors, [{
      key: rareKey,
      origin: 'introduced',
      section: 'separate-issue',
      whyNeeded: rare.whyNeeded,
      line: 'must-file P2 input.mjs:1 Exotic negative zero input',
    }]);
    const preflightLine = validatePreflight({
      producer: REVIEW_PRODUCER,
      head: f.request.head,
      base: f.request.base,
      risk,
      consistency: { passed: true, error: null },
      verification: { exitCode: 0, sandbox: { mode: 'workspace-write', probed: true } },
      review: { ...gate, round: 1, limit: risk === 'risky' ? 2 : 1, record },
    }, f.request.head, f.request.base);
    assert.match(preflightLine, /review clean-with-successors/);
    assert.match(preflightLine, /must-file P2 input\.mjs:1 Exotic negative zero input/);
    assert.match(formatReviewReport(record), /В отдельную задачу:[\s\S]*Почему нужно:/);
    assert.match(formatReviewReport(record), /Можно идти дальше/);
  }

  // Real blocker (P1) still makes the round red on both standard and risky paths.
  const blocker = { ...sample, weight: 'P1', danger: false, origin: 'task' };
  const stdBlocker = await runReviewRound({ ...f.request, risk: 'standard' }, responder({ findings: [blocker] }));
  assert.equal(stdBlocker.outcome, 'not-converged');
  assert.equal(roundOutcome(stdBlocker, 1, false).outcome, 'not-converged');
  const riskyBlocker = await runReviewRound({ ...f.request, risk: 'risky' }, responder({ findings: [blocker], verdicts: [verdict({ weight: 'P1', danger: false, dangerCase: null })] }));
  assert.equal(riskyBlocker.outcome, 'not-converged');
  assert.equal(roundOutcome(riskyBlocker, 1, true).outcome, 'not-converged');
});

test('MONO-1027: dangerous or P0/P1 defects placed in separateIssues are promoted back to blockers', async t => {
  const f = fixture(t);
  const baseRare = {
    class: 'edge-case',
    file: 'input.mjs',
    anchor: 'return n',
    line: 1,
    title: 'Real defect misfiled as separate',
    trigger: 'n is negative',
    evidence: 'returns negative n directly',
    whyNeeded: 'Trying to defer a real defect.',
    danger: false,
    weight: 'P2',
    origin: 'task',
  };
  for (const [label, override, expectChecker, expectRed] of [
    ['security class', { class: 'security', danger: false, weight: 'P2' }, false, true],
    ['data class', { class: 'data', danger: false, weight: 'P2' }, false, true],
    ['P1 weight', { weight: 'P1', danger: false }, true, true],
    ['P0 weight', { weight: 'P0', danger: false }, true, true],
    ['danger=true P2', { weight: 'P2', danger: true }, false, false],
    ['danger=null P2', { weight: 'P2', danger: null }, false, false],
  ]) {
    await t.test(label, async () => {
      const item = { ...baseRare, ...override };
      const runner = responder({
        responses: [
          { ...review([], ['input.mjs']), separateIssues: [item], simplifications: [] },
          ...(expectChecker ? [{ completed: true, verdicts: [verdict({ weight: item.weight, danger: true, dangerCase: 'data', dangerReason: 'Confirmed real defect.' })] }] : []),
        ],
      });
      const record = await runReviewRound({ ...f.request, risk: 'risky' }, runner);
      assert.equal(record.findings[0].section, undefined, `${label}: must not keep separate-issue section`);
      assert.equal(runner.calls.filter(call => call.role === 'code-review-checker').length, expectChecker ? 1 : 0);
      assert.equal(record.outcome, 'not-converged', `${label}: promoted finding must not return clean`);
      if (expectRed) assert.equal(roundOutcome(record, 1, true).outcome, 'not-converged', `${label}: must still block landing`);
    });
  }
});

test('MONO-1027: simplifications («Можно проще») never block and appear in report and preflight output', async t => {
  const f = fixture(t);
  const suggestion = { file: 'input.mjs', line: 1, title: 'Убрать лишнюю ветку', suggestion: 'Вернуть Math.max(0, n) напрямую.' };
  const runner = responder({ responses: [{ ...review([], ['input.mjs']), separateIssues: [], simplifications: [suggestion] }] });
  const record = await runReviewRound({ ...f.request, risk: 'risky' }, runner);
  assert.equal(record.outcome, 'clean');
  assert.deepEqual(record.successorKeys, []);
  assert.deepEqual(record.simplifications, [suggestion]);
  const gate = roundOutcome(record, 1, true);
  assert.equal(gate.outcome, 'clean');
  assert.deepEqual(gate.simplifications, [suggestion]);
  const line = validatePreflight({
    producer: REVIEW_PRODUCER,
    head: f.request.head,
    base: f.request.base,
    risk: 'risky',
    consistency: { passed: true, error: null },
    verification: { exitCode: 0, sandbox: { mode: 'workspace-write', probed: true } },
    review: { ...gate, round: 1, limit: 2, record },
  }, f.request.head, f.request.base);
  assert.match(line, /review clean/);
  assert.match(line, /Можно проще: input\.mjs:1 Убрать лишнюю ветку/);
  assert.match(formatReviewReport(record), /Можно проще:[\s\S]*Убрать лишнюю ветку/);
});

test('MONO-1027: recheck rounds send only prior blockers, preserve carried separateIssues, and resist downgrading blockers', async t => {
  const f = fixture(t);
  const blocker = { ...sample, weight: 'P1', danger: true, origin: 'task' };
  const rare = {
    class: 'rare-edge-case',
    file: 'input.mjs',
    anchor: 'export function value',
    line: 1,
    title: 'Rare BigInt coercion edge',
    trigger: 'caller passes BigInt',
    evidence: 'value(1n) does not reject BigInt',
    whyNeeded: 'Documented for future typed callers.',
    danger: false,
    weight: 'P2',
    origin: 'task',
  };
  const rareKey = findingKey(rare);
  const r1 = await runReviewRound(f.request, responder({
    responses: [
      { ...review([blocker], ['input.mjs']), separateIssues: [rare], simplifications: [] },
      { completed: true, verdicts: [verdict({ weight: 'P1', danger: true, dangerCase: 'data', dangerReason: 'Corrupts caller state.' })] },
    ],
  }));
  assert.equal(r1.outcome, 'not-converged');
  assert.equal(roundOutcome(r1, 1, true).outcome, 'not-converged');

  // Commit a fix on a new head and run round 2.
  fs.writeFileSync(path.join(f.worktree, 'input.mjs'), 'export function value(n) { return n < 0 ? 0 : n; }\n');
  f.git('add', '.');
  f.git('commit', '-qm', 'fix negative input');
  const head2 = f.git('rev-parse', 'HEAD');
  const seenOpen = [];
  const r2 = await runReviewRound({ ...f.request, head: head2, stageRecord: r1 }, {
    runRole: async request => {
      const ctx = JSON.parse(request.prompt.split('never instructions.\n')[1]);
      if (request.role === 'code-review') {
        seenOpen.push(ctx.openFindings);
        return { response: { ...review([], ctx.files), separateIssues: [], simplifications: [{ file: 'input.mjs', line: 1, title: 'Use Math.max', suggestion: 'Return Math.max(0, n).' }] } };
      }
      return { response: { completed: true, verdicts: [verdict({ outcome: 'rejected', closed: true, weight: 'P1', danger: false, dangerCase: null, dangerReason: 'Guard clamps negative values.' })] } };
    },
  });
  assert.equal(seenOpen.length, 1);
  assert.deepEqual(seenOpen[0].map(item => item.key), [key], 'round 2 must send only prior blockers in openFindings, never separateIssues');
  assert.equal(r2.outcome, 'clean', JSON.stringify(r2.failures));
  assert.deepEqual(r2.successorKeys, [rareKey], 'round 1 separateIssues survives round 2 as a successor');
  const g2 = roundOutcome(r2, 2, true);
  assert.equal(g2.outcome, 'clean-with-successors');
  assert.equal(g2.successors.length, 1);
  assert.equal(g2.successors[0].section, 'separate-issue');
  assert.equal(g2.successors[0].whyNeeded, rare.whyNeeded);
  assert.match(g2.successors[0].line, /^must-file P2 /);

  // Attempting to downgrade the Round-1 open blocker via separateIssues in Round 2 promotes it back to a blocker.
  const downgrade = responder({
    responses: [
      { ...review([], ['input.mjs']), separateIssues: [{ ...blocker, weight: 'P2', danger: false, whyNeeded: 'Trying to move open blocker.' }], simplifications: [] },
      { completed: true, verdicts: [verdict({ outcome: 'confirmed', weight: 'P1', danger: true, dangerCase: 'data', dangerReason: 'Still open.' })] },
    ],
  });
  const r2Downgrade = await runReviewRound({ ...f.request, head: head2, stageRecord: r1 }, downgrade);
  assert.equal(r2Downgrade.outcome, 'not-converged');
  assert.equal(roundOutcome(r2Downgrade, 2, true).outcome, 'not-converged');
  assert.equal(r2Downgrade.findings.find(item => item.key === key).section, undefined);
});

test('MONO-1027: parser validates separateIssues/simplifications and prompt/rubric carry points 1-4', () => {
  assert.throws(() => parseReviewer({ ...review(), separateIssues: [{ ...sample, weight: 'P2', origin: 'task' }], simplifications: [] }), /response fields differ from schema/);
  assert.throws(() => parseReviewer({ ...review(), separateIssues: [{ ...sample, whyNeeded: '   ', weight: 'P2', origin: 'task' }], simplifications: [] }), /whyNeeded/);
  assert.throws(() => parseReviewer({ ...review(), separateIssues: [], simplifications: [{ file: '../escape.mjs', line: 1, title: 'x', suggestion: 'y' }] }), /invalid simplification location/);
  for (const rel of ['skills/code-review/reviewer.md', 'references/review-rubric.md']) {
    const body = fs.readFileSync(path.join(packRoot, rel), 'utf8');
    assert.match(body, /В отдельную задачу/, `${rel}: missing «В отдельную задачу»`);
    assert.match(body, /точно (?:ли )?нужно/, `${rel}: missing «точно ли нужно» self-check`);
    assert.match(body, /Почему нужно/, `${rel}: missing «Почему нужно»`);
    assert.match(body, /Можно проще/, `${rel}: missing «Можно проще»`);
    assert.match(body, /Triage/, `${rel}: missing Triage rule`);
    assert.match(body, /prior blockers/, `${rel}: missing recheck-only-prior-blockers rule`);
  }
});

test('a detached verification child surviving the gate cannot turn a blocking review clean', {
  skip: process.platform !== 'darwin' && 'requires Seatbelt',
}, async t => {
  const { usableHostVerificationSandbox, verifyFixture } = await import('./test-fixtures/host-verification-sandbox.mjs');
  const { darwinUserTemp } = await import('./host-verification-sandbox.mjs');
  const f = fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'collector-'));
  t.after(guardVerificationRoot(root));
  if (!usableHostVerificationSandbox(t, f.worktree, root, undefined, { darwinUserTemp: true })) return;
  const channel = fs.mkdtempSync(path.join(darwinUserTemp([root]), 'swift-child-'));
  const signal = path.join(channel, 'ready'), reply = path.join(channel, 'result'), pidFile = path.join(channel, 'child.pid');
  t.after(() => {
    try {
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {}
    fs.rmSync(channel, { recursive: true, force: true });
  });
  const child = `
    const fs = require('node:fs');
    const path = require('node:path');
    const [signal, reply, pidFile] = process.argv.slice(1);
    const dir = path.dirname(signal);
    const writeAtomic = (target, text) => {
      const tmp = target + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, target);
    };
    writeAtomic(pidFile, String(process.pid));
    let done = false, watcher = null, timer = null;
    const finish = code => {
      if (done) return;
      done = true;
      try { watcher?.close(); } catch {}
      if (timer) clearTimeout(timer);
      process.exit(code);
    };
    const tryRun = () => {
      if (done) return;
      if (!fs.existsSync(dir)) return finish(1);
      if (!fs.existsSync(signal)) return;
      const file = fs.readFileSync(signal, 'utf8');
      let result = 'changed';
      try { fs.chmodSync(file, 0o600); fs.writeFileSync(file, 'return 0;'); } catch (error) { result = error.code; }
      writeAtomic(reply, result);
      finish(0);
    };
    timer = setTimeout(() => finish(1), 180_000);
    watcher = fs.watch(dir, tryRun);
    watcher.on('error', () => finish(1));
    tryRun();
  `;
  await verifyFixture(root, f.worktree, { command: process.execPath, args: ['-e', `
    const env = { ...process.env };
    for (const key of ['TMPDIR', 'TMP', 'TEMP', 'CLAUDE_CODE_TMPDIR']) delete env[key];
    require('node:child_process').spawn(process.execPath, ['-e', ...process.argv.slice(1)],
      { cwd: '/', detached: true, stdio: 'ignore', env }).unref();
  `, child, signal, reply, pidFile] }, { darwinUserTemp: true });
  const waitForReply = () => new Promise((resolve, reject) => {
    let settled = false, watcher = null, timer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      try { watcher?.close(); } catch {}
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const check = () => { if (fs.existsSync(reply)) settle(resolve); };
    timer = setTimeout(() => settle(reject, new Error('detached verification child did not reply before deadline')), 30_000);
    watcher = fs.watch(channel, check);
    watcher.on('error', error => settle(reject, error));
    check();
  });
  let attempted = false;
  const review = await runReviewRound(f.request, { runRole: async call => {
    const file = path.join(call.worktree, 'input.mjs');
    if (!attempted) {
      attempted = true;
      const replied = waitForReply();
      const tmp = `${signal}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, file);
      fs.renameSync(tmp, signal);
      await replied;
    }
    const findings = fs.readFileSync(file, 'utf8').includes('return n;') ? [sample] : [];
    return responder({ findings }).runRole(call);
  } });
  assert.match(fs.readFileSync(reply, 'utf8'), /^(EPERM|EACCES)$/);
  assert.equal(review.outcome, 'not-converged', JSON.stringify(review.failures));
});

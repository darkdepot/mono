import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { before, after, test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { standalone, startDeployCli } from './test-fixtures/cli-worker.mjs';
import { fileURLToPath } from 'node:url';
import { runDeploy, performIntent, afterShip } from './deploy.mjs';
import { affected, validateDeployConfig, ciVerificationTargetRefusal } from './deploy-config.mjs';
import { composeBody, collectRemarks, requestRemark } from './ship-pr.mjs';
import { digest, readJson, withLock } from './runtime.mjs';
import { pinLegacyQaFixtureReports } from './test-fixtures/qa-publication.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo, writeVideoTools } from './fixtures/qa-publication.mjs';
import { prepareQa } from './orchestrator/qa.mjs';
import { openQaPass, publishPassFile, settlePass } from './qa-progress.mjs';
import { confirmQaPublication, formatQaPublication } from './qa-publication.mjs';
import { packDefaults } from './settings.mjs';
import { prRemarkFindings } from './code-review.mjs';
import { evaluateShip, lateShipSnapshot, readShipSnapshot } from './gate.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { greenShipHistory, recordGreenShip, lateRemarks, replyBody, replyJournalFile, verifiesLateFix } from './late-pr-remarks.mjs';
import { publishLateReply } from './pr-publications.mjs';
import { openHostRun, settleHostRun } from './review-rounds.mjs';
import { sha256File, retiredShip } from './orchestrator/command-state.mjs';
import { checkMode } from './orchestrator/retire.mjs';
import { publishPhase } from './delivery-state.mjs';
import { releaseVerificationFile } from './pack-release.mjs';

const H = 'a'.repeat(40), M = 'b'.repeat(40), F = 'c'.repeat(40), FM = 'd'.repeat(40), OLD = 'e'.repeat(40);
const T = Date.parse('2026-11-15T10:00:00Z');
const vercelFixture = name => JSON.parse(fs.readFileSync(new URL(`./fixtures/vercel/${name}.json`, import.meta.url))).response;
const threadsFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-pr-replies/attempt-2/session-out/07-threads-after.json', import.meta.url)));
const web = { kind: 'vercel', paths: ['src/**'], domain: 'probe.vercel.app', team: 'team_probe', check: 'node health.mjs' };
const cert = (head, issue = 'MONO-423') => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/1`;
const connection = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
let cli;
before(async () => { cli = await startDeployCli(); });
after(async () => { await cli?.close(); });

function fixture(t, targets = [web], { legacyQa = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-deploy-test-'));
  const file = path.join(root, 'fake.json'), config = path.join(root, 'config.json');
  cli.register(file);
  const baseline = { ...vercelFixture('06-domain-read-before-rollback'), id: 'old', url: 'old.vercel.app', projectId: 'prj_probe', meta: { githubCommitSha: OLD }, gitSource: { sha: OLD } };
  const fresh = { ...vercelFixture('11-new-deploy-ready-staged'), id: 'new', url: 'new.vercel.app', projectId: 'prj_probe', readySubstate: 'PROMOTED', createdAt: T, meta: { githubCommitSha: M }, gitSource: { sha: M } };
  const project = { ...vercelFixture('05-project-before-rollback'), id: 'prj_probe', name: 'probe', link: { repoId: 123, productionBranch: 'main' }, latestDeployments: [], targets: { production: baseline } };
  const initial = { clock: T, head: H, merge: M, merged: false, files: [{ filename: 'src/a.js', patch: '+hello' }], comments: [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${H}`, created_at: new Date(T - 1000).toISOString() }], reviewComments: [], reviews: [], checks: [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { commit: { oid: H } } }], threads: [], domain: baseline, deployments: { old: baseline, new: fresh }, project, main: M, comparisons: {}, commitConfigs: { [M]: {}, [F]: {}, [FM]: {}, [OLD]: {} }, calls: [], health: 0, local: { copyCommit: OLD, processCommit: OLD, startedAt: T - 10000, installing: false, restoring: false }, saved: OLD };
  fs.writeFileSync(file, JSON.stringify(initial));
  fs.writeFileSync(config, JSON.stringify({ projectName: 'Проба', deploy: { targets }, qa: { mode: 'terminal', install: [], start: 'true', ready: { command: 'true', identity: 'copy' }, data: { source: 'synthetic', description: 'fixture' }, forbiddenActions: ['no real writes'], beforeMerge: false } }));
  for (const name of ['gh', 'vercel']) { fs.writeFileSync(path.join(root, name), cli.script); fs.chmodSync(path.join(root, name), 0o755); }
  fs.writeFileSync(path.join(root, 'health.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p));s.calls.push(['health',...process.argv.slice(2)]);const code=s.rejectHealthArgs&&process.argv.length>2?1:(s.healthByCommit?.[s.local.processCommit]??s.health);if(s.localAfterHealth)s.local=s.localAfterHealth;fs.writeFileSync(p,JSON.stringify(s));process.exit(code);`);
  fs.writeFileSync(path.join(root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else if(!s.localUnknown){if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
  const env = { PATH: process.env.PATH, MONO_DEPLOY_FIXTURE: process.env.MONO_DEPLOY_FIXTURE };
  process.env.PATH = root + path.delimiter + env.PATH; process.env.MONO_DEPLOY_FIXTURE = file;
  t.after(() => { for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value; fs.rmSync(root, { recursive: true, force: true }); });
  const read = () => JSON.parse(fs.readFileSync(file));
  const mutate = fn => { const state = read(); fn(state); fs.writeFileSync(file, JSON.stringify(state)); };
  const request = { root, worktree: root, config, repo: 'test/product', issue: 'MONO-423', head: H, certificate: cert(H) };
  const runFile = head => path.join(root, 'landing/deploy', `${head??request.head}.json`);
  const savedRun = () => JSON.parse(fs.readFileSync(runFile()));
  const editRun = fn => { const r=savedRun();fn(r);fs.writeFileSync(runFile(),JSON.stringify(r)); };
  const call = (command, extra={}) => {
    if (legacyQa && ['merge', 'outcome'].includes(command)) pinLegacyQaFixtureReports(root);
    return runDeploy(command, {...request,target:0,...extra}, { now: () => read().clock, sleep: async ms => mutate(s => {s.clock += ms;}) });
  };
  const prove = async () => { await call('merge'); mutate(s=>{s.domain=s.deployments.new;s.project.latestDeployments=[s.deployments.new];}); return call('prove'); };
  const check = (kind,result='green',id='new',surface='browser',attempt=1,extra={}) => call('check',{kind,result,id,surface,attempt,url:surface==='domain'?'https://probe.vercel.app':`https://${id}.vercel.app`,...extra});
  const badNew = async () => { mutate(s=>s.healthByCommit={}); mutate(s=>s.health=1); await prove(); mutate(s=>s.health=0); for (const attempt of [1,2]) await check('quick','red','new','browser',attempt); await check('quick','green','old'); };
  const rbFile=()=>path.join(root,'landing/rollback',`${digest(targets[0]).slice(0,16)}.json`);
  const repair = async () => {
    await badNew(); await call('rollback',{repairIssue:'MONO-424'}); await call('outcome');
    request.head=F;request.issue='MONO-424';request.certificate=cert(F,'MONO-424');
    mutate(s=>{s.head=F;s.merge=FM;s.main=FM;s.merged=false;s.checks[0].checkSuite.commit.oid=F;s.comments=[{user:{login:'owner'},body:`<!-- mono:ship --> ${F}`,created_at:new Date(s.clock).toISOString()}];s.deployments.fix={...s.deployments.new,id:'fix',url:'fix.vercel.app',meta:{githubCommitSha:FM},gitSource:{sha:FM},readySubstate:'STAGED'};s.project.latestDeployments=[s.deployments.fix];});
    await call('merge',{fix:'MONO-424'}); await call('prove');
  };
  return {root,file,config,request,read,mutate,call,prove,check,badNew,repair,savedRun,editRun,rbFile};
}

test('paths select root files, nested files, renamed previous paths and exclude sibling prefixes', () => {
  assert.equal(affected(web,['src/a/b.js']),true);assert.equal(affected(web,['src-other/a']),false);
  assert.equal(affected({paths:['**/*.js']},['a.js']),true);assert.equal(affected({paths:['*.json']},['a/package.json']),false);
});
for(const [name,change,pattern] of [
  ['foreign head',s=>s.head=F,/head changed/],['pending check',s=>s.checks[0].status='IN_PROGRESS',/checks/],['red check',s=>s.checks[0].conclusion='FAILURE',/checks/],['unresolved thread',s=>s.threads=[{id:'thread',isResolved:false,comments:[]}],/unresolved/],['remark after Ship',s=>s.comments.push({body:'fix this',created_at:new Date(T+1).toISOString()}),/new remarks/],['edited remark after Ship',s=>s.comments.push({body:'fix this',created_at:new Date(T-9000).toISOString(),updated_at:new Date(T+1).toISOString()}),/new remarks/],['blocked merge state',s=>s.mergeState='BLOCKED',/merge state/]
]) test(`merge refuses ${name} without calling merge`, async t=>{ const f=fixture(t);f.mutate(change);await assert.rejects(f.call('merge'),pattern);assert.equal(f.read().calls.some(c=>c[1]==='pr'&&c[2]==='merge'),false); });
test('merge invokes exact squash head gate, ignores empty commit statuses, and resumes already merged PR',async t=>{
 const f=fixture(t);await f.call('merge');await f.call('merge');assert.equal(f.read().calls.filter(c=>c[1]==='pr'&&c[2]==='merge').length,1);assert.deepEqual(f.read().calls.find(c=>c[1]==='pr'&&c[2]==='merge'),['gh','pr','merge','1','--repo','test/product','--squash','--match-head-commit',H]);assert.equal(f.savedRun().targets[0].baseline.id,'old');
});
test('latest Ship marker on this head admits resolved replies and ignores earlier remarks',async t=>{
 const f=fixture(t);f.mutate(s=>{s.comments=[{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:new Date(T-3000).toISOString()},{body:'earlier',created_at:new Date(T-2000).toISOString()},{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:new Date(T-1000).toISOString()}];s.threads=[{id:'x',isResolved:true,comments:[{id:'reply'}]}];s.reviewComments=[{node_id:'reply',body:'fixed',updated_at:new Date(T+100).toISOString()}];});await f.call('merge');
});
const registerRisk = (root, issue, risk = 'risky', extra = {}) => {
  const file = path.join(root, 'workers.json');
  let workers = {};
  try { workers = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!workers || typeof workers !== 'object' || Array.isArray(workers)) workers = {};
  workers[issue] = { issue, ...(risk === null ? {} : { risk }), ...extra };
  fs.writeFileSync(file, JSON.stringify(workers));
};
test('invalid deploy block refuses; QA beforeMerge without proof refuses',async t=>{
 const f=fixture(t);const cfg=JSON.parse(fs.readFileSync(f.config));for(const bad of [null,{},{targets:[]},{targets:[{kind:'vercel'}]}]){cfg.deploy=bad;fs.writeFileSync(f.config,JSON.stringify(cfg));await assert.rejects(f.call('merge'),/deploy:/);}assert.equal(f.read().calls.length,0);cfg.deploy={targets:[web]};cfg.qa.beforeMerge=true;fs.writeFileSync(f.config,JSON.stringify(cfg));registerRisk(f.root,'MONO-423','risky');assert.match((await f.call('merge')).reason,/QA:/);
});
test('night waits without merge on drop migration',async t=>{
 const f=fixture(t);f.mutate(s=>s.files=[{filename:'migrations/one.sql',patch:'+DROP TABLE users;'}]);
 const r=await f.call('merge',{afk:true,browserReady:{id:'old',at:T}});assert.equal(r.state,'waiting-morning');assert.equal(f.read().merged,false);
});
for(const scenario of ['no browser','stale browser','different browser deployment'])test(`MONO-1165 C: night merges web target without waiting for browser: ${scenario}`,async t=>{
 const f=fixture(t);
 const mark=scenario==='stale browser'?{id:'old',at:T-600001}:scenario==='different browser deployment'?{id:'new',at:T}:{id:'old',at:T};
 const r=await f.call('merge',{afk:true,...(scenario==='no browser'?{}:{browserReady:mark})});assert.equal(r.state,'merged');assert.equal(f.read().merged,true);
});
test('night ignores legacy browserReady and merges; transient project flag settles, persistent mismatch refuses',async t=>{
 const f=fixture(t);f.mutate(s=>s.flagSequence=[false,false,true]);const r=await f.call('merge',{afk:true,browserReady:{id:'old',at:T}});assert.equal(r.state,'merged');assert.equal(f.read().merged,true);
});
test('persistent Vercel rollback mismatch blocks merge after bounded 30s',async t=>{
 const f=fixture(t);f.mutate(s=>s.project.autoAssignCustomDomains=false);await assert.rejects(f.call('merge'),/disagree/);assert.equal(f.read().merged,false);assert.equal(f.read().clock,T+30000);
});
test('proof uses alias version; unreadable domain outcome contains no deployment claim',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>s.unread=true);const p=await f.call('prove');assert.equal(p.versionProven,false);const out=await f.call('outcome');assert.equal(out.targets[0].versionProven,false);assert.doesNotMatch(out.targets[0].reason,/выкатили/);assert.equal(out.projectUpdateAllowed,false);
});
test('AE2 missing build repeats exactly once with numeric repoId; old alias after deadline fails',async t=>{
 const f=fixture(t);await f.call('merge');const r=await f.call('prove');assert.equal(r.outcome,'выкатка упала, прод на старой версии');assert.equal(f.read().calls.filter(c=>c[0]==='vercel'&&c.includes('POST')).length,1);assert.deepEqual(f.read().retryBody,{name:'probe',project:'prj_probe',target:'production',gitSource:{type:'github',repoId:123,ref:'main',sha:M}});assert.equal((await f.call('outcome')).outcome,r.outcome);
});
test('new main changes inside paths prevent retry over new work; outside paths permit repeat',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.main=F;s.comparisons[`${M}...${F}`]={status:'ahead',files:[{filename:'src/new.js'}]};});assert.equal((await f.call('prove')).state,'stopped');assert.equal(f.read().calls.filter(c=>c.includes('POST')).length,0);
});
test('proof accepts descendant deployment but never an unrelated commit',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.domain={...s.deployments.new,meta:{githubCommitSha:F}};s.comparisons[`${M}...${F}`]={status:'ahead',files:[{filename:'stamp'}]};});assert.equal((await f.call('prove')).state,'proven');
});
test('AE1 old browser failure never triggers rollback; known breakage gets followup',async t=>{
 const f=fixture(t);await f.prove();f.mutate(s=>s.health=1);await f.call('prove');await f.check('quick','red','new','browser',1);await f.check('quick','red','new','browser',2);await f.check('quick','red','old');await assert.rejects(f.call('rollback'),/red twice/);await f.check('scenario');const out=await f.call('outcome');assert.match(out.targets[0].reason,/известная/);assert.ok(out.followups.length);assert.equal(f.read().calls.some(c=>c[1]==='rollback'),false);
});
test('S19 explicit U5 exception retains domain red, follows up discrepancy, forbids verified outcome',async t=>{
 const f=fixture(t);f.mutate(s=>s.health=1);await f.prove();await f.check('quick');await f.check('scenario');const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/по домену красная, по адресу сборки зелёная/);assert.ok(f.savedRun().targets[0].checks.some(c=>c.surface==='domain'&&c.result==='red'));assert.equal(out.followups[0].kind,'discrepancy');
});
test('browser unavailable leaves run open, refuses unprovoked rollback and return, Stop gives truthful action and resumes same check',async t=>{
 const f=fixture(t);await f.prove();const r=await f.check('quick','unavailable','old','browser',1,{reason:'no signed-in browser',who:'owner'});assert.equal(r.outcome,null);assert.match(r.lines[1],/Сделал: проверить новую сборку/);await assert.rejects(f.call('rollback'),/red twice/);assert.equal((await f.call('outcome')).open,true);assert.equal(f.savedRun().closedAt,undefined);f.mutate(s=>s.clock++);await f.check('quick','green','old');assert.equal(f.savedRun().stop,undefined);
});
test('rollback requires red twice on own URL, uses saved baseline, records rollback and health',async t=>{
 const f=fixture(t);await f.badNew();f.mutate(s=>{s.project.lastRollbackTarget='wrong';});const r=await f.call('rollback',{repairIssue:'MONO-424'});assert.equal(r.outcome,'откатили');assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).rollback.id,'old');assert.equal(f.read().domain.id,'old');assert.equal((await f.call('outcome')).outcome,'откатили');
});
test('AE3 repair STAGED is checked before promote, waits production check then archives rollback',async t=>{
 const f=fixture(t);await f.repair();await assert.rejects(f.call('return'),/own URL/);await f.check('quick','green','fix');await f.check('scenario','green','fix');assert.equal((await f.call('return')).state,'awaiting-prod-check');assert.ok(fs.existsSync(f.rbFile()));await assert.rejects(f.call('return'),/awaits production/);await f.check('scenario','green','fix','domain');assert.equal((await f.call('return')).state,'returned');assert.equal(fs.existsSync(f.rbFile()),false);assert.ok(fs.readdirSync(path.join(f.root,'landing/rollback/archive')).length);assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('AE3 one red after promote cancels return without repeating check; further return stays stopped',async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');await f.call('return');await f.check('scenario','red','fix','domain');const r=await f.call('return');assert.equal(r.state,'stopped');assert.equal(f.read().domain.id,'old');assert.equal((await f.call('return')).state,'stopped');assert.equal(f.read().calls.filter(c=>c[1]==='promote').length,1);
});
test('different repair head is never merged',async t=>{
 const f=fixture(t);await f.repair();f.request.head='f'.repeat(40);f.request.certificate=cert(f.request.head,'MONO-424');f.mutate(s=>{s.head=f.request.head;s.merged=false;});await assert.rejects(f.call('merge',{fix:'MONO-424'}),/another deploy run|another PR\/head/);
});
test('AE4 unavailable scenario names checker; multiple targets worst first; no affected target closes without outcome',async t=>{
 const f=fixture(t,[web,{kind:'none',paths:['src/**'],reason:'мобильное Deploy пока не смотрит'},{kind:'pack'}]);await f.prove();await f.check('quick');await f.check('scenario','unavailable','new','browser',1,{reason:'needs live call',who:'owner before 2026-11-16',browserAvailable:true});const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.targets.find(t=>t.target===0).reason,/owner/);assert.equal(r.targets.at(-1).outcome,'влито, ждёт выпуска');
});
test('PR without targets closes with no outcome or project update',async t=>{
 const f=fixture(t);f.mutate(s=>s.files=[{filename:'docs/a.md'}]);await f.call('merge');const r=await f.call('outcome');assert.equal(r.outcome,null);assert.equal(r.noTargets,true);assert.equal(r.projectUpdateAllowed,false);assert.ok(f.savedRun().closedAt);
});
test('manual pack PR without registry attempt never invokes landing-drain record',async t=>{
 const f=fixture(t,[{kind:'pack'}]);await f.call('merge');const r=await f.call('outcome');assert.equal(r.outcome,'влито, ждёт выпуска');assert.equal(f.read().calls.some(c=>c.includes('record')),false);
});
for(const verb of ['repeat','rollback','promote','install','restore'])for(const fact of ['occurred','not-executed','unknown'])test(`U7 pending ${verb}: ${fact}`,async()=>{
 let time=T,executed=0,saved=0;const state={intents:{x:{action:verb,target:'destination',at:T}}};let happened=fact==='occurred';
 const execute=async()=>{executed++;happened=true;};const observe=async()=>happened?{state:'occurred',value:{confirmed:true}}:{state:fact};
 const call=()=>performIntent({state,key:'x',action:verb,target:'destination',persist:()=>saved++,observe,execute,now:()=>time,sleep:async ms=>time+=ms,deadline:T+40000});
 if(fact==='unknown')await assert.rejects(call(),/Stop without repeating/);else assert.deepEqual(await call(),{confirmed:true});assert.equal(executed,fact==='not-executed'?1:0);assert.ok(saved||fact==='unknown');
});
test('local install proves running process; red health restores; repair installs and archives rollback',async t=>{
 const local={kind:'local',command:'node local.mjs',check:'node health.mjs'};const f=fixture(t,[local]);await f.call('merge');f.mutate(s=>s.healthByCommit={[M]:1,[OLD]:0});assert.equal((await f.call('local',{repairIssue:'MONO-424'})).outcome,'откатили');assert.equal(f.read().local.processCommit,OLD);await f.call('outcome');
 f.request.head=F;f.request.issue='MONO-424';f.request.certificate=cert(F,'MONO-424');f.mutate(s=>{s.head=F;s.merge=FM;s.main=FM;s.merged=false;s.health=0;s.checks[0].checkSuite.commit.oid=F;s.comments=[{user:{login:'owner'},body:`<!-- mono:ship --> ${F}`,created_at:new Date(s.clock).toISOString()}];});await f.call('merge',{fix:'MONO-424'});assert.equal((await f.call('local')).state,'awaiting-local-scenario');assert.equal(fs.existsSync(f.rbFile()),true);await f.check('scenario','green',FM,'local');assert.equal((await f.call('local')).state,'proven');assert.equal(f.read().local.processCommit,FM);assert.equal(fs.existsSync(f.rbFile()),false);
});

test('landing red tip requires explicit corrective authorization and still checks merge SHA',async t=>{
 const f=fixture(t,[{kind:'pack'}]);const cfg=JSON.parse(fs.readFileSync(f.config));cfg.landing={validation:{check:'validate',timeoutSec:1}};fs.writeFileSync(f.config,JSON.stringify(cfg));f.mutate(s=>s.landingRed=true);await assert.rejects(f.call('merge'),/landing tip is red/);assert.equal(f.read().merged,false);const guard=path.join(f.root,'landing/guard',`${M}.json`),record=JSON.parse(fs.readFileSync(guard));record.corrective={issue:'MONO-423',reason:'repair',redSha:M};fs.writeFileSync(guard,JSON.stringify(record));assert.equal((await f.call('merge')).state,'waiting-validation');assert.equal(f.read().merged,true);assert.equal((await f.call('outcome')).outcome,null);assert.equal(f.read().calls.some(c=>c.includes('record')),false);f.mutate(s=>s.landingRed=false);await f.call('merge');assert.equal((await f.call('outcome')).outcome,'влито, ждёт выпуска');
});
test('status contexts must succeed, old-head checks refuse, finished neutral/skipped are accepted',async t=>{
 const f=fixture(t);f.mutate(s=>s.checks.push({__typename:'StatusContext',context:'legacy',state:'PENDING'}));await assert.rejects(f.call('merge'),/checks/);f.mutate(s=>{s.checks[1].state='SUCCESS';s.checks[0].checkSuite.commit.oid=F;});await assert.rejects(f.call('merge'),/checks/);f.mutate(s=>{s.checks[0].checkSuite.commit.oid=H;s.checks[0].conclusion='NEUTRAL';});await f.call('merge');
});
test('new attempt cannot enter product on rollback without recorded repair',async t=>{
 const f=fixture(t);await f.badNew();await f.call('rollback',{repairIssue:'MONO-424'});await f.call('outcome');f.request.head=F;f.request.certificate=cert(F);f.mutate(s=>{s.head=F;s.merged=false;});await assert.rejects(f.call('merge'),/product on rollback/);
});
test('repair absence after one repeat stops until morning on rollback',async t=>{
 const f=fixture(t);await f.repair();f.editRun(run=>{delete run.targets[0].proof;});f.mutate(s=>{s.project.latestDeployments=[];});const r=await f.call('prove');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);assert.equal(f.read().domain.id,'old');assert.ok(fs.existsSync(f.rbFile()));assert.equal(f.read().calls.filter(c=>c.includes('POST')).length,1);
});
test('return refuses unavailable own-url check and keeps repair open',async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','unavailable','fix','browser',1,{reason:'browser disconnected',who:'owner'});const r=await f.call('return');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);assert.match(r.lines[1],/сборку починки/);assert.equal(f.read().calls.some(c=>c[1]==='promote'),false);assert.equal(f.savedRun().closedAt,undefined);
});
for(const fact of ['occurred','not-executed','unknown'])test(`U7 real fake Vercel repeat: ${fact==='not-executed'?'summary absence stays unknown':fact}`,async t=>{
 const f=fixture(t);await f.call('merge');f.editRun(run=>{run.intents[`${run.targets[0].key}:retry`]={action:'repeat',target:M,at:T-20000};});
 if(fact!=='not-executed')f.mutate(s=>{s.project.latestDeployments=[{...s.deployments.new,readyState:fact==='unknown'?'BUILDING':'READY'}];s.deployments.new.readyState=fact==='unknown'?'BUILDING':'READY';if(fact==='occurred')s.domain=s.deployments.new;});
 const r=await f.call('prove');assert.equal(f.read().calls.filter(c=>c.includes('POST')).length,0);assert.equal(r.state,fact==='occurred'?'proven':'stopped');
});
for(const fact of ['occurred','unknown'])test(`U7 web rollback interrupted ${fact} never repeats without positive non-execution proof`,async t=>{
 const f=fixture(t);await f.badNew();f.editRun(run=>{run.intents[`${run.targets[0].key}:rollback`]={action:'rollback',target:'old',at:T};});f.mutate(s=>{if(fact==='occurred'){s.domain=s.deployments.old;s.project.autoAssignCustomDomains=false;}});const r=await f.call('rollback',{repairIssue:'MONO-424'});assert.equal(r.state,fact==='occurred'?'rolled-back':'stopped');assert.equal(f.read().calls.filter(c=>c[1]==='rollback').length,0);
});
for(const fact of ['occurred','not-executed','unknown'])test(`U7 actual local pending install ${fact}`,async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');f.editRun(run=>{run.targets[0].baseline={...f.read().local,id:OLD};run.intents[`${run.targets[0].key}:install`]={action:'install',target:M,at:T};});f.mutate(s=>{if(fact==='occurred')s.local={copyCommit:M,processCommit:M,startedAt:T,installing:false,restoring:false};if(fact==='unknown'){s.local.installing=true;s.localUnknown=true;}});const r=await f.call('local');assert.equal(r.state,fact==='unknown'?'stopped':'proven');assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='install').length,fact==='not-executed'?1:0);
});
for(const installed of ['installed','rolled-back','waiting','stopped'])test(`pack result ${installed} translates without inventing outcome`,async t=>{
 const f=fixture(t,[{kind:'pack'}]);await f.call('merge',{packRelease:true});f.mutate(s=>s.tags={'v0.2.0':M});const r=await f.call('outcome',{packResult:{outcome:installed,places:[{place:'test-profile',verified:true,expected:'0.2.0',actual:'0.2.0'}],holders:installed==='waiting'?[{pid:123,reason:'active'}]:[]}});assert.equal(r.outcome,installed==='installed'?'выкатили и проверили':installed==='rolled-back'?'откатили':null);assert.equal(!!f.savedRun().closedAt,!['waiting','stopped'].includes(installed));
});
test('CLI request surface returns JSON and does not merge when block is invalid', t=>{
 const f=fixture(t);fs.writeFileSync(f.config,JSON.stringify({projectName:'test',deploy:{}}));const input=path.join(f.root,'request.json');fs.writeFileSync(input,JSON.stringify(f.request));const result=spawnSync(process.execPath,['scripts/deploy.mjs','merge','--request',input],{encoding:'utf8'});assert.equal(result.status,1);assert.match(result.stderr,/deploy:/);assert.equal(f.read().calls.length,0);
});
for(const fact of ['occurred','not-executed','unknown'])test(`U7 actual local pending restore ${fact}`,async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');
 const before={copyCommit:M,processCommit:M,startedAt:T,installing:false,restoring:false};
 f.editRun(run=>{const target=run.targets[0];target.baseline={...f.read().local,id:OLD};target.proof={...before,id:M};target.restoreFrom=before;run.intents[`${target.key}:restore`]={action:'restore',target:OLD,at:T};});
 f.mutate(s=>{s.local=fact==='occurred'?{...before,copyCommit:OLD,processCommit:OLD}:before;if(fact==='unknown'){s.local.restoring=true;s.localUnknown=true;}});
 const r=await f.call('local',{repairIssue:'MONO-424'});assert.equal(r.state,fact==='unknown'?'stopped':'rolled-back');assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='restore').length,fact==='not-executed'?1:0);assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='install').length,0);
});
test('one browser failure never authorizes rollback',async t=>{
 const f=fixture(t);f.mutate(s=>s.health=1);await f.prove();f.mutate(s=>s.health=0);await f.check('quick','red','new');await f.check('quick','green','old');await assert.rejects(f.call('rollback'),/red twice/);assert.equal(f.read().calls.some(c=>c[1]==='rollback'),false);
});
test('new local files with old running process do not prove installation',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');f.editRun(run=>{run.targets[0].baseline={...f.read().local,id:OLD};run.intents[`${run.targets[0].key}:install`]={action:'install',target:M,at:T};});f.mutate(s=>{s.local.copyCommit=M;s.local.startedAt=T;s.localUnknown=true;});const r=await f.call('local');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='install').length,0);
});
test('fixtures preserve recorded GitHub resolved thread and published COMMENTED review shapes',()=>{
 const thread=threadsFixture.data.repository.pullRequest.reviewThreads.nodes[0];const review=JSON.parse(fs.readFileSync(new URL('./fixtures/claude-pr-replies/attempt-2/session-out/04-review-state.json',import.meta.url)));
 const comment={node_id:String(thread.comments.nodes[1].databaseId),body:'reply',updated_at:new Date(T+2000).toISOString()};
 const snapshot={viewer:'owner',reviews:[review],threads:[{id:thread.id,isResolved:thread.isResolved,comments:thread.comments.nodes.map(c=>({id:String(c.databaseId)}))}]};
 assert.equal(afterShip({snapshot,issueComments:[{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:new Date(T).toISOString()}],reviewComments:[comment],pr:{}},H).length,0);
 snapshot.threads[0].isResolved=false;assert.throws(()=>afterShip({snapshot,issueComments:[{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:new Date(T).toISOString()}],reviewComments:[comment],pr:{}},H),/unresolved/);
});
test('repair cannot close as deployed before domain return and production checks',async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');assert.equal((await f.call('outcome')).open,true);await f.call('return');await f.check('scenario','green','fix','domain');await f.call('return');assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('outcome waits for a scenario result or explicit unavailable reason and checker',async t=>{
 const f=fixture(t);await f.prove();await assert.rejects(f.call('outcome'),/scenario result/);assert.equal(f.savedRun().closedAt,undefined);await f.check('quick');await f.check('scenario','unavailable','new','browser',1,{reason:'real data requires owner',who:'owner by 2026-11-16',browserAvailable:true});assert.equal((await f.call('outcome')).outcome,'выкатили, не проверено');
});
test('unaffected documentation PR cannot bypass a product rollback',async t=>{
 const f=fixture(t);await f.badNew();await f.call('rollback',{repairIssue:'MONO-424'});await f.call('outcome');f.request.head=F;f.request.certificate=cert(F);f.mutate(s=>{s.head=F;s.merged=false;s.files=[{filename:'docs/a.md'}];});await assert.rejects(f.call('merge'),/product on rollback/);
});

// Regression cases from the first admitted review round.
test('review: normal browser scenario and quick check complete proven web delivery',async t=>{
 const f=fixture(t);await f.prove();await f.check('quick');await f.check('scenario');assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('review: an installed old pack release cannot prove the current merge',async t=>{
 const f=fixture(t,[{kind:'pack'}]);await f.call('merge',{packRelease:true});await assert.rejects(f.call('outcome',{packResult:{outcome:'installed',sha:OLD,tag:'v0.1.0',places:[{verified:true,expected:'0.1.0',actual:'0.1.0'}]}}),/contain|merge|release/);assert.equal(f.savedRun().closedAt,undefined);
});
test('review: fix parameter cannot impersonate the recorded repair Issue',async t=>{
 const f=fixture(t);await f.badNew();await f.call('rollback',{repairIssue:'MONO-424'});await f.call('outcome');f.request.issue='MONO-425';f.request.head=F;f.request.certificate=cert(F,'MONO-425');f.mutate(s=>{s.head=F;s.merge=FM;s.main=FM;s.merged=false;s.checks[0].checkSuite.commit.oid=F;s.comments=[{user:{login:'owner'},body:`<!-- mono:ship --> ${F}`,created_at:new Date(s.clock).toISOString()}];});await assert.rejects(f.call('merge',{fix:'MONO-424'}),/recorded repair|repair Issue/);
});
test('review: repair Issue can be bound after rollback and closed original run',async t=>{
 const f=fixture(t);await f.badNew();await f.call('rollback');await f.call('outcome');assert.equal((await f.call('rollback',{repairIssue:'MONO-424'})).state,'repair-bound');assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).issue,'MONO-424');assert.equal(f.read().calls.filter(c=>c[1]==='rollback').length,1);
});
test('review: production return has no second scenario attempt to hide red',async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');await f.call('return');await f.check('scenario','red','fix','domain');await assert.rejects(f.check('scenario','green','fix','domain',2),/no repeat/);assert.equal((await f.call('return')).state,'stopped');assert.equal(f.read().domain.id,'old');
});
test('review: Ship boundary includes marked PR body and marked review replies',()=>{
 const at=offset=>new Date(T+offset).toISOString();const snapshot={viewer:'owner',reviews:[],threads:[]};
 assert.deepEqual(afterShip({snapshot,issueComments:[],reviewComments:[],pr:{user:{login:'owner'},body:composeBody({author:'Ship body',head:H,publishedAt:at(0)}),updated_at:at(10)}},H),[]);
 const comments=[{body:'old remark',created_at:at(-10)},{body:'new remark',created_at:at(10)}];
 assert.equal(afterShip({snapshot,issueComments:comments,reviewComments:[],pr:{user:{login:'owner'},body:composeBody({author:'Ship body',head:H,publishedAt:at(0)}),updated_at:at(10)}},H).length,1);
 assert.deepEqual(afterShip({snapshot,issueComments:[{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:at(-100)},comments[0]],reviewComments:[{user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,updated_at:at(0)}],pr:{}},H),[]);
});
test('review: successful proof clears stale stop and failure',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.main=F;s.comparisons[`${M}...${F}`]={status:'ahead',files:[{filename:'src/new.js'}]};});assert.equal((await f.call('prove')).state,'stopped');f.editRun(r=>r.targets[0].failed=true);f.mutate(s=>s.domain=s.deployments.new);await f.call('prove');await f.check('quick');await f.check('scenario');assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('review: renamed main path prevents replaying old code',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.main=F;s.comparisons[`${M}...${F}`]={status:'ahead',files:[{filename:'archive/a.js',previous_filename:'src/a.js'}]};});assert.equal((await f.call('prove')).state,'stopped');assert.equal(f.read().calls.filter(c=>c.includes('POST')).length,0);
});
test('review: unreadable domain invalidates old proof for project update',async t=>{
 const f=fixture(t);await f.prove();f.mutate(s=>s.unread=true);await f.call('prove');const r=await f.call('outcome');assert.equal(r.targets[0].versionProven,false);assert.equal(r.projectUpdateAllowed,false);
});
test('review: discrepancy still requires a task scenario or explicit unavailable result',async t=>{
 const f=fixture(t);f.mutate(s=>s.health=1);await f.prove();await f.check('quick');await assert.rejects(f.call('outcome'),/scenario/);assert.equal(f.savedRun().closedAt,undefined);
});
test('review: STAGED repair is not described as production in browser Stop',async t=>{
 const f=fixture(t);await f.repair();const r=await f.check('quick','unavailable','fix','browser',1,{reason:'browser lost',who:'owner'});assert.match(r.lines[1],/прод сейчас на прошлой версии/);
});
test('review: local scenario repeated red restores the saved running version',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');await f.call('local');for(const attempt of [1,2])await f.check('scenario','red',M,'local',attempt);assert.equal((await f.call('local',{repairIssue:'MONO-424'})).state,'rolled-back');assert.equal(f.read().local.processCommit,OLD);
});
test('review: unavailable real-data scenario with available browser is unverified, not a missing-browser Stop',async t=>{
 const f=fixture(t);await f.prove();await f.check('quick');await f.check('scenario','unavailable','new','browser',1,{reason:'real data needs owner',who:'owner by 2026-11-16',browserAvailable:true});assert.equal((await f.call('outcome')).outcome,'выкатили, не проверено');
});
test('review: two affected web targets accept two fresh browser marks',async t=>{
 const f=fixture(t,[web,{...web,domain:'second.vercel.app'}]);f.mutate(s=>{s.secondDomain={...s.domain,id:'old2',url:'old2.vercel.app'};s.deployments.old2=s.secondDomain;});assert.equal((await f.call('merge',{afk:true,browserReady:[{target:0,id:'old',at:T},{target:1,id:'old2',at:T}]})).state,'merged');
});
test('review: local target also waits for landing validation of its exact merge commit',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);const c=JSON.parse(fs.readFileSync(f.config));c.landing={validation:{check:'validate',timeoutSec:1}};fs.writeFileSync(f.config,JSON.stringify(c));await f.call('merge');assert.ok(f.savedRun().landing);assert.ok(f.read().calls.some(call=>call.some(arg=>arg.includes(`/commits/${M}/check-runs`))));
});
test('review: local repair retains rollback until its scenario and restores on repeated red',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');f.mutate(s=>s.healthByCommit={[M]:1,[OLD]:0});await f.call('local',{repairIssue:'MONO-424'});await f.call('outcome');f.request.head=F;f.request.issue='MONO-424';f.request.certificate=cert(F,'MONO-424');f.mutate(s=>{s.head=F;s.merge=FM;s.main=FM;s.merged=false;s.checks[0].checkSuite.commit.oid=F;s.comments=[{user:{login:'owner'},body:`<!-- mono:ship --> ${F}`,created_at:new Date(s.clock).toISOString()}];});await f.call('merge',{fix:'MONO-424'});assert.equal((await f.call('local')).state,'awaiting-local-scenario');assert.ok(fs.existsSync(f.rbFile()));await f.check('scenario','red',FM,'local',1);assert.equal((await f.call('local')).state,'awaiting-local-scenario-repeat');await f.check('scenario','red',FM,'local',2);assert.equal((await f.call('local')).state,'stopped');assert.equal(f.read().local.processCommit,OLD);assert.ok(fs.existsSync(f.rbFile()));
});
test('U4 literal: missing original build permits immediate one repeat',async t=>{
 const f=fixture(t);await f.call('merge');await f.call('prove');const run=f.savedRun();assert.equal(run.intents[`${run.targets[0].key}:retry`].at,run.mergedAt);
});
test('local check contract: health command does not receive an empty deployment URL',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);f.mutate(s=>s.rejectHealthArgs=true);await f.call('merge');assert.equal((await f.call('local')).state,'proven');
});
test('review: red domain task scenario remains unverified when own URL turns green',async t=>{
 const f=fixture(t);await f.prove();await f.check('scenario','red','new','domain');await f.check('quick');await f.check('scenario');const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.equal(r.followups[0].kind,'discrepancy');assert.ok(f.savedRun().targets[0].checks.some(c=>c.surface==='domain'&&c.kind==='scenario'&&c.result==='red'));
});

test('round3: a domain-only scenario cannot claim verified web delivery',async t=>{
 const f=fixture(t);await f.prove();await f.check('scenario','green','new','domain');await assert.rejects(f.call('outcome'),/own URL|browser/);assert.equal(f.savedRun().closedAt,undefined);
});
test('round3: failed merge validation blocks local install before any command',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);const c=JSON.parse(fs.readFileSync(f.config));c.landing={validation:{check:'validate',timeoutSec:1}};fs.writeFileSync(f.config,JSON.stringify(c));await f.call('merge');f.mutate(s=>s.landingRed=true);await f.call('merge');const count=f.read().calls.filter(call=>call[0]==='local').length;assert.equal((await f.call('local')).state,'waiting-validation');assert.equal(f.read().calls.filter(call=>call[0]==='local').length,count);
});
test('round3: restored browser with unavailable owner data clears only browser Stop',async t=>{
 const f=fixture(t);await f.prove();await f.check('quick');await f.check('scenario','unavailable','new','browser',1,{reason:'browser absent',who:'owner'});await f.check('scenario','unavailable','new','browser',1,{reason:'owner data needed',who:'owner by tomorrow',browserAvailable:true});assert.equal(f.savedRun().stop,undefined);assert.equal((await f.call('outcome')).outcome,'выкатили, не проверено');
});
test('round3: PR activity timestamp cannot hide comments after actual Ship body publication',()=>{
 const at=n=>new Date(T+n).toISOString();const data={snapshot:{viewer:'owner',reviews:[],threads:[]},issueComments:[{body:'new owner concern',created_at:at(100)}],reviewComments:[],pr:{user:{login:'owner'},body:`<!-- mono:ship -->\n<!-- mono:ship body head=${H} published=${at(0)} -->\nbody\n<!-- /mono:ship body -->`,updated_at:at(100)}};
 assert.equal(afterShip(data,H).length,1);data.issueComments[0]={body:'edited concern',created_at:at(-100),updated_at:at(100)};assert.equal(afterShip(data,H).length,1);
});
test('MONO-1165 C: AFK web merge proceeds after slow GitHub reads without waiting for browser readiness',async t=>{
 const f=fixture(t);f.mutate(s=>s.advanceOnSnapshot=true);const r=await f.call('merge',{afk:true,browserReady:{id:'old',at:T}});assert.equal(r.state,'merged');assert.equal(f.read().merged,true);
});

for (const state of ['missing', 'null', 'no-code', 'red', 'other-sha']) test(`attempt2: ${state} landing result cannot authorize delivery`, async t => {
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);
 const cfg=JSON.parse(fs.readFileSync(f.config));cfg.landing={validation:{check:'validate',timeoutSec:1}};fs.writeFileSync(f.config,JSON.stringify(cfg));
 await f.call('merge');
 f.editRun(run=>{if(state==='missing')delete run.landing;else if(state==='null')run.landing=null;else if(state==='no-code')run.landing={sha:M};else run.landing={code:state==='red'?1:0,sha:state==='other-sha'?OLD:M};});
 const before=f.read().calls.length;
 for(const command of ['local','prove','return','outcome']){
  const r=await f.call(command);assert.equal(r.state,'waiting-validation');assert.equal(r.outcome,null);assert.equal(r.open,true);assert.match(r.reason,/landing.*merge/i);assert.doesNotMatch(JSON.stringify(r),/выкатили/);
 }
 assert.equal(f.read().calls.length,before);assert.equal(f.savedRun().closedAt,undefined);
 await f.call('merge');assert.equal(f.savedRun().landing.sha,M);assert.equal(f.savedRun().landing.code,0);
 assert.equal((await f.call('local')).state,'proven');assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='install').length,1);
});
for(const unavailable of ['quick','scenario'])test(`attempt2: known failure cannot hide unavailable browser ${unavailable}`,async t=>{
 const f=fixture(t);await f.prove();
 const known=unavailable==='quick'?'scenario':'quick';
 await f.check(known,'red');await f.check(known,'red','old');
 await f.check(unavailable,'unavailable','new','browser',1,{reason:'owner data unavailable',who:'owner by tomorrow',browserAvailable:true});
 const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.targets[0].reason,/известная/);assert.match(r.targets[0].reason,/owner data unavailable/);assert.match(r.targets[0].reason,/owner by tomorrow/);assert.ok(r.followups.length);
});
test('attempt2: known failure on one target cannot hide unavailable browser check on another',async t=>{
 const f=fixture(t,[web,{...web,domain:'second.vercel.app'}]);f.mutate(s=>s.secondDomain=s.domain);await f.prove();f.mutate(s=>s.secondDomain=s.deployments.new);await f.call('prove',{target:1});
 await f.check('quick');await f.check('scenario','red');await f.check('scenario','red','old');
 await f.check('scenario','green','new','browser',1,{target:1});await f.check('quick','unavailable','new','browser',1,{target:1,reason:'second target needs owner',who:'owner by tomorrow',browserAvailable:true});
 const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.equal(r.targets[0].target,1);assert.match(r.targets[0].reason,/second target needs owner/);assert.equal(r.targets[1].outcome,'выкатили и проверили');assert.match(r.targets[1].reason,/известная/);
});
test('attempt2: known red domain check cannot hide its unavailable browser comparison',async t=>{
 const f=fixture(t);f.mutate(s=>s.health=1);await f.prove();await f.check('quick','red','old');await f.check('scenario');
 await f.check('quick','unavailable','new','browser',1,{reason:'comparison needs owner',who:'owner by tomorrow',browserAvailable:true});
 const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.targets[0].reason,/comparison needs owner/);assert.match(r.targets[0].reason,/owner by tomorrow/);
});

test('round1-a2: fresh rollback refuses a different live build before any action',async t=>{
 const f=fixture(t);await f.badNew();f.mutate(s=>s.domain={...s.deployments.new,id:'unrelated'});const r=await f.call('rollback');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);assert.match(r.reason,/production.*changed/i);assert.equal(f.read().calls.some(c=>c[1]==='rollback'),false);assert.equal(fs.existsSync(f.rbFile()),false);
});
for(const kind of ['web','local'])test(`round1-a2: outcome refuses stale ${kind} version proof`,async t=>{
 const f=fixture(t,kind==='web'?[web]:[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);
 if(kind==='web'){await f.prove();await f.check('quick');await f.check('scenario');f.mutate(s=>s.domain=s.deployments.old);}
 else{await f.call('merge');await f.call('local');await f.call('check',{kind:'scenario',result:'green',id:M,surface:'local',attempt:1});f.mutate(s=>s.local.processCommit=OLD);}
 await assert.rejects(f.call('outcome'),/current.*version|production.*changed/i);assert.equal(f.savedRun().closedAt,undefined);
});
for(const files of [null,Array.from({length:300},(_,i)=>({filename:`docs/${i}.md`}))])test(`round1-a2: incomplete compare ${files?'at cap':'missing files'} cannot authorize repeat`,async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.main=F;s.comparisons[`${M}...${F}`]={status:'ahead',...(files?{files}:{})};});const r=await f.call('prove');assert.equal(r.state,'stopped');assert.match(r.reason,/comparison.*incomplete/i);assert.equal(f.read().calls.some(c=>c.includes('POST')),false);
});
test('round1-a2: repeated build still building cannot hide original now on domain',async t=>{
 const f=fixture(t);await f.call('merge');f.mutate(s=>{s.repeatState='BUILDING';s.originalOnDomain=true;});const r=await f.call('prove');assert.equal(r.state,'proven');assert.equal(r.id,'new');assert.ok(f.read().clock<T+600000);assert.equal(f.read().calls.filter(c=>c.includes('POST')).length,1);
});
test('round1-a2: review body edited after Ship is blocked with GraphQL update time',async t=>{
 const f=fixture(t);f.mutate(s=>s.reviewBodies=[{id:'review',body:'new concern',commit:{oid:H},submittedAt:new Date(T-5000).toISOString(),updatedAt:new Date(T+1).toISOString()}]);await assert.rejects(f.call('merge'),/new remarks/);assert.equal(f.read().merged,false);
});
for(const discrepancy of [false,true])test(`round1-a2: ${discrepancy?'discrepancy':'normal'} outcome preserves every unavailable reason and checker`,async t=>{
 const f=fixture(t);if(discrepancy)f.mutate(s=>s.health=1);await f.prove();await f.check('quick',discrepancy?'green':'unavailable','new','browser',1,{reason:'quick needs owner',who:'quick checker tomorrow',browserAvailable:true});await f.check('scenario','unavailable','new','browser',1,{reason:'scenario needs owner',who:'scenario checker tomorrow',browserAvailable:true});const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.targets[0].reason,/scenario needs owner/);assert.match(r.targets[0].reason,/scenario checker tomorrow/);if(!discrepancy){assert.match(r.targets[0].reason,/quick needs owner/);assert.match(r.targets[0].reason,/quick checker tomorrow/);}
});
test('round1-a2: team slug is rejected before external calls',async t=>{
 const f=fixture(t,[{...web,team:'darkdepot'}]);await assert.rejects(f.call('merge'),/team.*ID/i);assert.equal(f.read().calls.length,0);
});
test('round1-a2: installed pack belongs to separate release run, ordinary closed run stays awaiting release',async t=>{
 const f=fixture(t,[{kind:'pack'}]);await f.call('merge');assert.equal((await f.call('outcome')).outcome,'влито, ждёт выпуска');assert.equal((await f.call('outcome',{packResult:{outcome:'installed',places:[]}})).outcome,'влито, ждёт выпуска');
});
test('round1-a2: review update on second page blocks merge; missing update time fails closed',async t=>{
 const f=fixture(t);f.mutate(s=>s.reviewPages=[{nodes:[],pageInfo:{hasNextPage:true,endCursor:'next'}},connection([{id:'review2',body:'edited concern',updatedAt:new Date(T+1).toISOString(),submittedAt:new Date(T-5000).toISOString(),commit:{oid:H}}])]);await assert.rejects(f.call('merge'),/new remarks/);assert.equal(f.read().merged,false);assert.equal(f.read().calls.filter(c=>c.includes('after=next')).length,1);
 f.mutate(s=>{delete s.reviewPages;s.reviewBodies=[{id:'review',body:'unknown edit time',submittedAt:new Date(T-5000).toISOString()}];});await assert.rejects(f.call('merge'),/updatedAt missing/);assert.equal(f.read().merged,false);
});
test('round1-a2: failed live domain read at outcome cannot reuse prior green proof',async t=>{
 const f=fixture(t);await f.prove();await f.check('quick');await f.check('scenario');f.mutate(s=>s.unread=true);const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.equal(r.targets[0].versionProven,false);assert.equal(r.projectUpdateAllowed,false);assert.match(r.targets[0].reason,/На проде подтвердить не смог/);
});
for(const fact of ['unknown','occurred'])test(`round2-a2: pending repeat observes ${fact} after touched main changes`,async t=>{
 const f=fixture(t);await f.call('merge');f.editRun(run=>run.intents[`${run.targets[0].key}:retry`]={action:'repeat',target:M,at:T});f.mutate(s=>{s.main=F;s.comparisons[`${M}...${F}`]={status:'ahead',files:[{filename:'src/a.js'}]};s.clock=T+600001;if(fact==='occurred'){s.domain=s.deployments.new;s.project.latestDeployments=[s.deployments.new];}});
 const r=await f.call('prove');assert.equal(r.state,fact==='unknown'?'stopped':'proven');assert.equal(f.read().calls.some(c=>c.includes('POST')),false);assert.equal(f.savedRun().closedAt,undefined);if(fact==='unknown'){assert.equal(r.outcome,null);assert.equal(f.savedRun().targets[0].failed,undefined);}else assert.ok(Object.values(f.savedRun().intents)[0].result);
});
for(const state of ['changed','unreadable'])test(`round2-a2: failed outcome refuses ${state} production`,async t=>{
 const f=fixture(t);await f.call('merge');assert.equal((await f.call('prove')).state,'failed');f.mutate(s=>{if(state==='changed')s.domain=s.deployments.new;else s.unread=true;});if(state==='changed'){await assert.rejects(f.call('outcome'),/current production version/);assert.equal(f.savedRun().closedAt,undefined);}else{const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.equal(r.targets[0].versionProven,false);assert.match(r.targets[0].reason,/На проде подтвердить не смог/);assert.equal(r.projectUpdateAllowed,false);}
});
for(const state of ['changed','unreadable'])test(`round2-a2: rollback outcome refuses ${state} production`,async t=>{
 const f=fixture(t);await f.badNew();await f.call('rollback',{repairIssue:'MONO-424'});f.mutate(s=>{if(state==='changed')s.domain=s.deployments.new;else s.unread=true;});if(state==='changed'){await assert.rejects(f.call('outcome'),/current production version/);assert.equal(f.savedRun().closedAt,undefined);}else{const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.equal(r.targets[0].versionProven,false);assert.match(r.targets[0].reason,/На проде подтвердить не смог/);assert.equal(r.projectUpdateAllowed,false);}
});
test('round2-a2: local rollback outcome requires the restored process still running',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');f.mutate(s=>s.healthByCommit={[M]:1,[OLD]:0});assert.equal((await f.call('local')).state,'rolled-back');f.mutate(s=>s.local.processCommit=M);await assert.rejects(f.call('outcome'),/current local version/);assert.equal(f.savedRun().closedAt,undefined);
});
test('round2-a2: failed outcome records the freshly confirmed old build without new-version proof',async t=>{
 const f=fixture(t);await f.call('merge');await f.call('prove');const r=await f.call('outcome');assert.equal(r.outcome,'выкатка упала, прод на старой версии');assert.equal(r.targets[0].proof,'old');assert.equal(r.targets[0].versionProven,false);
});

for(const result of ['green','red'])test(`F7: awaiting-prod resumes missing ${result} quick without another promote`,async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');
 assert.equal((await f.call('return')).state,'awaiting-prod-check');
 f.editRun(run=>{run.targets[0].checks=run.targets[0].checks.filter(check=>!(check.id==='fix'&&check.surface==='domain'));});
 const rb=JSON.parse(fs.readFileSync(f.rbFile()));assert.equal(rb.phase,'awaiting-prod');
 assert.equal((await f.call('outcome')).outcome,null);assert.equal(f.savedRun().closedAt,undefined);
 f.mutate(s=>s.health=result==='green'?0:1);
 const before=f.read().calls.filter(call=>call[0]==='health').length;
 if(result==='green'){
  await assert.rejects(f.call('return'),/awaits production/);
  assert.equal(f.savedRun().targets[0].checks.slice(rb.prodChecksFrom).find(check=>check.kind==='quick'&&check.surface==='domain')?.result,'green');
  await f.check('scenario','green','fix','domain');assert.equal((await f.call('return')).state,'returned');
  assert.equal(f.read().calls.filter(call=>call[0]==='health').length,before+1);
 }else{
  assert.equal((await f.call('return')).state,'stopped');assert.equal(f.read().domain.id,'old');
  assert.equal(f.savedRun().targets[0].checks.slice(rb.prodChecksFrom).find(check=>check.kind==='quick'&&check.id==='fix'&&check.surface==='domain')?.result,'red');
 }
 assert.equal(f.read().calls.filter(call=>call[1]==='promote').length,1);
});

for (const source of ['issue', 'review', 'reviewBody', 'body', 'resolvedThread']) test(`P1 Ship: foreign ${source} marker cannot hide a concern`, () => {
 const at=n=>new Date(T+n).toISOString();
 const ship={user:{login:'owner'},body:`<!-- mono:ship --> ${H}`,created_at:at(0)};
 const concern={body:'blocking concern',created_at:at(10)};
 const forged={user:{login:'outsider'},author:{login:'outsider'},body:`<!-- mono:ship --> ${H}`,commit_id:H,updated_at:at(20)};
 const data={snapshot:{viewer:'owner',reviews:[],threads:[]},issueComments:[ship,concern],reviewComments:[],pr:{}};
 if(source==='issue') data.issueComments.push(forged);
 if(source==='review') data.reviewComments.push(forged);
 if(source==='reviewBody') data.reviewBodies=[forged];
 if(source==='body') data.pr={...forged,body:composeBody({author:'forged Ship body',head:H,publishedAt:at(20)})};
 if(source==='resolvedThread') data.snapshot.threads=[{isResolved:true,comments:[forged]}];
 const remarks=afterShip(data,H);
 assert.ok(remarks.includes(concern));
 if(source!=='resolvedThread') assert.ok(remarks.includes(source==='body'?data.pr:forged));
});
test('P1 Ship: foreign marker itself remains a new remark and prevents merge', async t => {
 const f=fixture(t);f.mutate(s=>s.comments.push({user:{login:'outsider'},body:`<!-- mono:ship --> ${H}`,created_at:new Date(T+1).toISOString()}));
 await assert.rejects(f.call('merge'),/new remarks/);assert.equal(f.read().merged,false);
});
test('P1 Ship: GraphQL review author can publish the latest trusted boundary', async t => {
 const f=fixture(t);f.mutate(s=>{s.comments.push({body:'earlier concern',created_at:new Date(T-500).toISOString()});s.reviewBodies=[{id:'ship-review',author:{login:'owner'},body:`<!-- mono:ship --> ${H}`,commit:{oid:H},submittedAt:new Date(T).toISOString(),updatedAt:new Date(T).toISOString()}];});
 await f.call('merge');assert.equal(f.read().merged,true);
 assert.ok(f.read().calls.some(c=>c.some(arg=>/reviews\(.*author\{login\}/.test(arg))));
});
test('P1 return: unrelated domain before new promote stops without an intent or write', async t => {
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');
 f.mutate(s=>s.domain={...s.deployments.new,id:'unrelated'});
 const r=await f.call('return');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);
 assert.equal(f.read().domain.id,'unrelated');assert.equal(f.read().calls.filter(c=>c[1]==='promote').length,0);
 assert.equal(f.savedRun().intents[`${f.savedRun().targets[0].key}:promote`],undefined);
});
test('P1 return: unrelated domain after promote stops before new cancellation', async t => {
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');
 await f.call('return');await f.check('scenario','red','fix','domain');
 f.mutate(s=>s.domain={...s.deployments.new,id:'unrelated'});
 const r=await f.call('return');assert.equal(r.state,'stopped');assert.equal(r.outcome,null);
 assert.equal(f.read().domain.id,'unrelated');assert.equal(f.read().calls.filter(c=>c[1]==='rollback').length,1);
 assert.equal(f.savedRun().intents[`${f.savedRun().targets[0].key}:cancel-return`],undefined);
});
for(const action of ['promote','cancel-return'])for(const occurred of [true,false])test(`P1 return: recorded ${action} ${occurred?'completed':'unknown'} is observed without replay`,async t=>{
 const f=fixture(t);await f.repair();await f.check('quick','green','fix');await f.check('scenario','green','fix');
 if(action==='cancel-return'){await f.call('return');await f.check('scenario','red','fix','domain');}
 f.editRun(run=>{run.intents[`${run.targets[0].key}:${action}`]={action:action==='promote'?'promote':'rollback',target:action==='promote'?'fix':'old',at:T};});
 f.mutate(s=>{s.domain=occurred?s.deployments[action==='promote'?'fix':'old']:{...s.deployments.new,id:'unrelated'};s.project.autoAssignCustomDomains=action==='promote';});
 const before=f.read().calls.filter(c=>['promote','rollback'].includes(c[1])).length;
 const r=await f.call('return');assert.equal(r.state,occurred&&action==='promote'?'awaiting-prod-check':'stopped');
 assert.equal(f.read().calls.filter(c=>['promote','rollback'].includes(c[1])).length,before);
 assert.equal(!!f.savedRun().intents[`${f.savedRun().targets[0].key}:${action}`].result,occurred);
});

for(const patch of [undefined,null,''])test(`a3-r2 F4/F8: missing migration patch ${String(patch)} holds AFK merge`,async t=>{
 const f=fixture(t);f.mutate(s=>s.files=[{filename:'db/migrations/001.sql',patch}]);
 const result=await f.call('merge',{afk:true,browserReady:{id:'old',at:T}});
 assert.equal(result.state,'waiting-morning');assert.match(result.reason,/migration/i);
 assert.equal(f.read().calls.some(c=>c[1]==='pr'&&c[2]==='merge'),false);
});
for(const failure of ['truncated','unreadable','invalid'])test(`a3-r2 F5: ${failure} PR file list considers all targets and refuses merge`,async t=>{
 const targets=[{...web,paths:['web/**']},{kind:'none',paths:['mobile/**'],reason:'mobile unverified'},{kind:'local',paths:['desktop/**'],command:'node local.mjs',check:'node health.mjs'}];
 const f=fixture(t,targets);f.mutate(s=>{s.files=[{filename:'docs/readme.md',patch:'+doc'}];if(failure==='truncated')s.changedFiles=3001;if(failure==='unreadable')s.filesError=true;if(failure==='invalid')s.files=[{patch:'+unknown path'}];});
 const result=await f.call('merge');assert.equal(result.state,'blocked');assert.equal(result.outcome,null);
 assert.deepEqual(result.targets,[0,1,2]);assert.match(result.reason,/file list.*(incomplete|unavailable)/i);assert.ok(result.lines.some(line=>line.includes(result.reason)));
 assert.equal(f.read().calls.some(c=>c[1]==='pr'&&c[2]==='merge'),false);
 assert.equal(f.read().calls.some(c=>c[0]==='vercel'||c[0]==='local'),false);
});
for(const change of ['restart','new-build'])test(`a3-r2 F10: local ${change} needs a fresh scenario and accepts new attempt one`,async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');await f.call('local');await f.check('scenario','green',M,'local');
 const next=change==='restart'?M:F;f.mutate(s=>{s.clock++;s.local={...s.local,copyCommit:next,processCommit:next,startedAt:s.clock};if(next!==M)s.comparisons[`${M}...${next}`]={status:'ahead',files:[]};});
 await assert.rejects(f.call('outcome'),/current local version/);await f.call('local');
 await assert.rejects(f.call('outcome'),/scenario/);assert.equal(f.savedRun().closedAt,undefined);
 assert.ok(f.savedRun().targets[0].checks.some(c=>c.kind==='scenario'&&c.id===M&&c.result==='green'));
 await f.check('scenario','green',next,'local',1);assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
 assert.equal(f.read().calls.filter(c=>c[0]==='local'&&c[1]==='install').length,1);
});
test('a3-r2 F10: rerunning local for the same process retains its scenario',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');await f.call('local');await f.check('scenario','green',M,'local');await f.call('local');assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('a3-r2 F10: old red attempt cannot combine with one red on restarted process',async t=>{
 const f=fixture(t,[{kind:'local',command:'node local.mjs',check:'node health.mjs'}]);await f.call('merge');await f.call('local');await f.check('scenario','red',M,'local',2);
 f.mutate(s=>{s.clock++;s.local.startedAt=s.clock;});await f.call('local');await f.check('scenario','red',M,'local',1);
 assert.equal((await f.call('local')).state,'awaiting-local-scenario-repeat');assert.equal(f.read().calls.some(c=>c[0]==='local'&&c[1]==='restore'),false);
});


for (const outcome of ['ответил', 'молчал', 'нет']) test(`Ship certificate ${outcome} waives a pending bot check and keeps its late remarks open`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.request.certificate += `\nБот: ${outcome}`;
  f.mutate(s => {
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } });
    s.comments.push({ user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'P1: late finding', created_at: new Date(T + 1).toISOString() });
  });
  await assert.rejects(f.call('merge'), /new remarks after Ship/);
  f.mutate(s => { s.comments.pop(); });
  await f.call('merge'); assert.equal(f.read().merged, true);
});
for (const scenario of ['late bot', 'red CI', 'pending CI', 'owner', 'CI remark']) test(`Ship bot policy keeps ${scenario} blocked where required`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.mutate(s => {
    if (scenario === 'red CI') s.checks[0].conclusion = 'FAILURE';
    if (scenario === 'pending CI') s.checks[0].status = 'IN_PROGRESS';
    if (['late bot', 'owner', 'CI remark'].includes(scenario)) s.comments.push({ user: { login: scenario === 'late bot' ? 'greptile-apps[bot]' : scenario === 'owner' ? 'owner' : 'github-actions[bot]', type: scenario === 'owner' ? 'User' : 'Bot' }, body: 'fix the broken path', created_at: new Date(T + 1).toISOString() });
  });
  await assert.rejects(f.call('merge'), /checks|new remarks/);
  assert.equal(f.read().merged, false);
});


test('new bot certificate never waives branch-required bot checks', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: молчал';
  f.mutate(s => {
    s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Greptile Review' }] } }];
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } });
  });
  await assert.rejects(f.call('merge'), /checks/); assert.equal(f.read().merged, false);
});
for (const ownerReply of [false, true]) test(`late bot thread holds manual Deploy with or without an owner reply: ${ownerReply}`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: ответил';
  f.mutate(s => {
    s.threads = [{ id: 'late-thread', isResolved: false, comments: [{ id: 'bot-comment', author: { login: 'greptile-apps[bot]' }, body: 'P1: late thread', publishedAt: new Date(T + 1).toISOString() }] }];
    s.reviewComments = [{ node_id: 'bot-comment', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'P1: late thread', created_at: new Date(T + 1).toISOString() }];
    if (ownerReply) s.reviewComments.push({ node_id: 'owner-comment', user: { login: 'owner' }, body: 'please fix this', created_at: new Date(T + 2).toISOString() });
  });
  await assert.rejects(f.call('merge'), /new remarks/);
  assert.equal(f.read().merged, false);
});

test('GitHub snapshot retains CI automation for disposition while distinguishing review bots', async t => {
  const f = fixture(t);
  f.mutate(s => s.comments.push(
    { node_id: 'CI', user: { login: 'github-actions[bot]', type: 'Bot' }, body: 'CI warning', created_at: new Date(T).toISOString() },
    { node_id: 'BOT', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'Review complete', created_at: new Date(T).toISOString() }
  ));
  const { readShipSnapshot } = await import('./gate.mjs');
  const snapshot = readShipSnapshot('test/product', 1);
  assert.equal(snapshot.botComments.find(comment => comment.id === 'CI').reviewBot, false);
  assert.equal(snapshot.botComments.find(comment => comment.id === 'BOT').reviewBot, true);
});

for (const login of ['vercel[bot]', 'buildkite[bot]', 'codecov[bot]']) test(`new certificate still blocks CI app remarks: ${login}`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: молчал';
  f.mutate(s => s.comments.push({ user: { login, type: 'Bot' }, body: 'CI failed', created_at: new Date(T + 1).toISOString() }));
  await assert.rejects(f.call('merge'), /new remarks/); assert.equal(f.read().merged, false);
});
for (const outcome of ['ответил', 'молчал', 'нет']) test(`new certificate permits UNSTABLE caused only by excluded bot: ${outcome}`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += `\nБот: ${outcome}`;
  f.mutate(s => { s.mergeState = 'UNSTABLE'; s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', checkSuite: { commit: { oid: H } } }); });
  await f.call('merge'); assert.equal(f.read().merged, true);
});
test('UNSTABLE without an excluded bot remains blocked', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: молчал';
  f.mutate(s => s.mergeState = 'UNSTABLE');
  await assert.rejects(f.call('merge'), /merge state/); assert.equal(f.read().merged, false);
});

test('GitHub first entry reads earlier commit checks and a pre-CI review comment', async t => {
  const f = fixture(t); f.mutate(s => {
    s.headStartedAt = new Date(T - 5000).toISOString();
    s.checks[0].completedAt = new Date(T - 1000).toISOString();
    s.commitHistory = [{ sha: F }, { sha: H }];
    s.historicalChecks = { [F]: [{ ...s.checks[0], completedAt: new Date(T - 3000).toISOString(), checkSuite: { commit: { oid: F } } }] };
    s.comments.push({ node_id: 'early', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'Reviewed', created_at: new Date(T - 4000).toISOString() });
  });
  const { readShipSnapshot } = await import('./gate.mjs');
  const snapshot = readShipSnapshot('test/product', 1, Infinity, T - 9000);
  assert.equal(snapshot.ciHistory.length, 1);
  assert.equal(snapshot.botComments.length, 1);
});

test('a waived custom review check does not waive its late comment', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: молчал';
  const config = JSON.parse(fs.readFileSync(f.config)); config.orchestration = { ship: { botChecks: ['Custom Review'] } }; fs.writeFileSync(f.config, JSON.stringify(config));
  f.mutate(s => {
    s.checks.push({ __typename: 'CheckRun', name: 'Custom Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { app: { slug: 'custom-review' }, commit: { oid: H } } });
    s.comments.push({ user: { login: 'custom-review[bot]', type: 'Bot' }, body: 'P1: late review', created_at: new Date(T + 1).toISOString() });
  });
  await assert.rejects(f.call('merge'), /new remarks after Ship/);
  assert.equal(f.read().merged, false);
});

test('a waived custom review status does not waive its late comment', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: молчал';
  const config = JSON.parse(fs.readFileSync(f.config)); config.orchestration = { ship: { botChecks: ['Custom Review'] } }; fs.writeFileSync(f.config, JSON.stringify(config));
  f.mutate(s => {
    s.checks.push({ __typename: 'StatusContext', context: 'Custom Review', state: 'PENDING', createdAt: new Date(T - 1000).toISOString(), creator: { __typename: 'Bot', login: 'custom-review' } });
    s.comments.push({ user: { login: 'custom-review[bot]', type: 'Bot' }, body: 'P1: late review', created_at: new Date(T + 1).toISOString() });
  });
  await assert.rejects(f.call('merge'), /new remarks after Ship/);
  assert.equal(f.read().merged, false);
});

test('manual Deploy blocks a late known review bot with an empty configured bot list', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: нет';
  const config = JSON.parse(fs.readFileSync(f.config)); config.orchestration = { ship: { botChecks: [] } }; fs.writeFileSync(f.config, JSON.stringify(config));
  f.mutate(s => s.comments.push({ user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'late review', created_at: new Date(T + 1).toISOString() }));
  await assert.rejects(f.call('merge'), /new remarks after Ship/);
  assert.equal(f.read().merged, false);
});

test('Deploy accepts Бот: нет from a product with Greptile mode none', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.request.certificate += '\nБот: нет';
  const config = readJson(f.config);
  config.orchestration = { ship: { greptile: { mode: 'none' } } };
  fs.writeFileSync(f.config, JSON.stringify(config));
  f.mutate(s => s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', checkSuite: { commit: { oid: H } } }));
  await f.call('merge');
  assert.equal(f.read().merged, true);
});

const guarded = (f, timeoutSec = 3600) => { const c = JSON.parse(fs.readFileSync(f.config)); c.landing = { validation: { check: 'validate', timeoutSec } }; fs.writeFileSync(f.config, JSON.stringify(c)); };
test('merge waits for the main check inside one call, outside deploy.lock', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); guarded(f); f.mutate(s => s.landingPending = 3); const pauses = [];
  const r = await runDeploy('merge', { ...f.request, target: 0 }, { now: () => f.read().clock, sleep: async ms => { assert.equal(fs.existsSync(path.join(f.root, 'deploy.lock')), false); pauses.push(ms); f.mutate(s => { s.clock += ms; }); } });
  assert.equal(r.state, 'merged'); assert.deepEqual(pauses, [3_000, 3_000, 3_000]); assert.equal(f.savedRun().landing.code, 0);
});
test('merge stops waiting after 4 minutes with waiting-validation and the repeat continues', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); guarded(f); f.mutate(s => s.landingPending = 200);
  const r = await f.call('merge'); assert.equal(r.state, 'waiting-validation'); assert.match(r.reason, /ещё идёт, повтори merge/); assert.ok(f.read().clock - T <= 240_000 && f.read().clock - T >= 180_000);
  f.mutate(s => s.landingPending = 0); assert.equal((await f.call('merge')).state, 'merged'); assert.equal(f.read().calls.filter(c => c[1] === 'pr' && c[2] === 'merge').length, 1);
});
test('repeated call without a run state change writes no ledger line', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); const lines = () => fs.readFileSync(path.join(f.root, 'ledger.md'), 'utf8').split('\n').filter(line => line.includes(' DEPLOY ')).length;
  await f.call('merge'); const first = lines(); assert.ok(first >= 1); await f.call('merge'); await f.call('merge'); assert.equal(lines(), first);
});
test('identical unverified reasons are shown once', async t => {
  const f = fixture(t); await f.prove(); for (const kind of ['quick', 'scenario']) await f.check(kind, 'unavailable', 'new', 'browser', 1, { reason: 'нужны живые данные', who: 'владелец', browserAvailable: true });
  const r = await f.call('outcome'); assert.equal(r.targets[0].reason.split('нужны живые данные').length, 2);
});
for (const error of ['spawnSync vercel ETIMEDOUT', 'Error: No existing credentials found. Please run `vercel login`', 'Error: Not authorized (403)']) test(`Vercel logout or timeout names the login: ${error}`, async t => {
  const f = fixture(t); f.mutate(s => s.vercelError = error); await assert.rejects(f.call('merge'), /Vercel CLI не вошёл в аккаунт или не отвечает: войди \(`vercel login`\) и повтори/); assert.equal(f.read().merged, false);
});
test('new local restore refuses when the installed version changed after before', async t => {
  const f = fixture(t, [{ kind: 'local', command: 'node local.mjs', check: 'node health.mjs' }]); await f.call('merge');
  f.mutate(s => { s.health = 1; s.localAfterHealth = { copyCommit: F, processCommit: F, startedAt: T, installing: false, restoring: false }; });
  const r = await f.call('local'); assert.equal(r.state, 'stopped'); assert.match(r.reason, /локальная версия изменилась; откат не делаю/); assert.equal(f.read().calls.some(c => c[0] === 'local' && c[1] === 'restore'), false);
});
test('a waiter never overwrites a newer persisted main check result', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); guarded(f); f.mutate(s => s.landingPending = 2); let first = true;
  const r = await runDeploy('merge', { ...f.request, target: 0 }, { now: () => f.read().clock, sleep: async ms => { if (first) { first = false; f.editRun(run => { run.landing = { ...run.landing, code: 1, outcome: 'stop', reason: 'newer red' }; }); } f.mutate(s => { s.clock += ms; }); } });
  assert.equal(r.state, 'waiting-validation'); assert.equal(r.landing.reason, 'newer red'); assert.equal(f.savedRun().landing.reason, 'newer red');
});
test('slow main check reads still end the merge call within 4 minutes', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); guarded(f); f.mutate(s => { s.landingPending = 200; s.checkDelay = 5_000; });
  const r = await f.call('merge'); assert.equal(r.state, 'waiting-validation'); assert.ok(f.read().clock - T <= 240_000, `${f.read().clock - T}`);
});
test('ledger records a prove that becomes unverified and its recovery on the same build', async t => {
  const f = fixture(t); const lines = () => fs.readFileSync(path.join(f.root, 'ledger.md'), 'utf8').split('\n').filter(line => line.includes(' DEPLOY ')).length;
  await f.prove(); const proven = lines(); f.mutate(s => s.unread = true); assert.equal((await f.call('prove')).state, 'unverified'); assert.equal(lines(), proven + 1);
  f.mutate(s => s.unread = false); assert.equal((await f.call('prove')).state, 'proven'); assert.equal(f.savedRun().targets[0].proof.id, 'new'); assert.equal(lines(), proven + 2);
});
for (const mutation of ['rollback', 'promote', 'POST']) test(`Vercel logout during ${mutation} keeps the login guidance in the Stop without replay`, async t => {
  const f = fixture(t); const fail = () => f.mutate(s => { s.vercelError = 'spawnSync vercel ETIMEDOUT'; s.vercelErrorOn = mutation; }); let r;
  if (mutation === 'rollback') { await f.badNew(); fail(); r = await f.call('rollback', { repairIssue: 'MONO-424' }); }
  else if (mutation === 'promote') { await f.repair(); await f.check('quick', 'green', 'fix'); await f.check('scenario', 'green', 'fix'); fail(); r = await f.call('return'); }
  else { await f.call('merge'); fail(); r = await f.call('prove'); }
  assert.equal(r.state, 'stopped'); assert.match(r.reason, /did not confirm.*Vercel CLI не вошёл в аккаунт.*Stop without repeating/); assert.equal(f.read().calls.filter(c => c[0] === 'vercel' && c.includes(mutation)).length, 1);
});

// MONO-474: no block merges unverified; login-walled own URL; none target with observed version.
const noBlock = f => { const cfg=JSON.parse(fs.readFileSync(f.config));delete cfg.deploy;fs.writeFileSync(f.config,JSON.stringify(cfg)); };
test('no deploy block merges after the same gates and closes unverified without proof or update',async t=>{
 const f=fixture(t);noBlock(f);const m=await f.call('merge');assert.equal(m.state,'merged');assert.deepEqual(m.targets,[]);assert.equal(f.read().calls.filter(c=>c[1]==='pr'&&c[2]==='merge').length,1);
 const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.reason,/нет настроек выкатки/);assert.equal(r.noDeployBlock,true);assert.equal(r.noTargets,false);assert.equal(r.projectUpdateAllowed,false);assert.deepEqual(r.targets,[]);assert.equal(f.read().calls.some(c=>c[0]==='vercel'),false);assert.ok(f.savedRun().closedAt);
});
for(const [name,change,pattern] of [['red check',s=>s.checks[0].conclusion='FAILURE',/checks/],['remark after Ship',s=>s.comments.push({body:'fix this',created_at:new Date(T+1).toISOString()}),/new remarks/],['foreign head',s=>s.head=F,/head changed/]])test(`no deploy block still refuses ${name}`,async t=>{
 const f=fixture(t);noBlock(f);f.mutate(change);await assert.rejects(f.call('merge'),pattern);assert.equal(f.read().calls.some(c=>c[1]==='pr'&&c[2]==='merge'),false);
});
test('no deploy block still honours QA beforeMerge',async t=>{
 const f=fixture(t);const cfg=JSON.parse(fs.readFileSync(f.config));delete cfg.deploy;cfg.qa.beforeMerge=true;fs.writeFileSync(f.config,JSON.stringify(cfg));registerRisk(f.root,'MONO-423','risky');assert.match((await f.call('merge')).reason,/QA:/);assert.equal(f.read().merged,false);
});
const walledBrowser = (f,kind='quick') => f.check(kind,'unavailable','new','browser',1,{reason:'Cloudflare Access login on own URL',who:'owner',blockedBy:'auth'});
test('login-walled own URL with green production quick and scenario is verified with a note',async t=>{
 const f=fixture(t);await f.prove();const r=await walledBrowser(f);assert.equal(r.state,'recorded');assert.equal(f.savedRun().stop,undefined);await f.check('scenario','green','new','domain');
 const out=await f.call('outcome');assert.equal(out.outcome,'выкатили и проверили');assert.match(out.targets[0].note,/адрес сборки закрыт входом/);assert.equal(out.targets[0].versionProven,true);assert.equal(out.projectUpdateAllowed,true);
});
test('login-walled own URL without green production scenario stays unverified with reason and checker',async t=>{
 const f=fixture(t);await f.prove();await walledBrowser(f);await walledBrowser(f,'scenario');const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/Cloudflare Access.*проверит owner/);assert.equal(out.targets[0].note,undefined);
});
test('login-walled own URL with red production scenario never verifies',async t=>{
 const f=fixture(t);await f.prove();await walledBrowser(f);await f.check('scenario','red','new','domain');const out=await f.call('outcome');assert.equal(out.state,'stopped');assert.equal(out.outcome,null);assert.equal(f.savedRun().closedAt,undefined);
});
test('login-walled own URL with red production quick stops without outcome; rollback rules unchanged; prove again recovers',async t=>{
 const f=fixture(t);f.mutate(s=>s.health=1);await f.prove();await walledBrowser(f);await f.check('scenario','green','new','domain');const out=await f.call('outcome');assert.equal(out.state,'stopped');assert.equal(out.outcome,null);assert.match(out.reason,/закрыт входом/);await assert.rejects(f.call('rollback'),/red twice/);assert.equal(f.read().calls.some(c=>c[1]==='rollback'),false);
 f.mutate(s=>s.health=0);assert.equal((await f.call('prove')).state,'proven');assert.equal(f.savedRun().stop,undefined);assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
});
test('earlier red own-URL check is not erased by a later login-wall record',async t=>{
 const f=fixture(t);await f.prove();await f.check('quick','red');await f.check('quick','unavailable','new','browser',2,{reason:'Cloudflare Access login',who:'owner',blockedBy:'auth'});await f.check('scenario','green','new','domain');const out=await f.call('outcome').catch(e=>({error:e.message}));assert.notEqual(out.outcome,'выкатили и проверили');
});
test('login-walled quick plus red own-URL scenario or other unavailable reason does not take the production path',async t=>{
 const f=fixture(t);await f.prove();await walledBrowser(f);await f.check('scenario','red');await f.check('scenario','green','new','domain');await assert.rejects(f.call('outcome'),/red check unresolved/);
 const g=fixture(t);await g.prove();await walledBrowser(g);await g.check('scenario','unavailable','new','browser',1,{reason:'needs real data',who:'owner',browserAvailable:true});await g.check('scenario','green','new','domain');assert.equal((await g.call('outcome')).outcome,'выкатили, не проверено');
});
test('login-walled own URL with unavailable production scenario closes unverified without another own-URL check',async t=>{
 const f=fixture(t);await f.prove();await walledBrowser(f);await f.check('scenario','unavailable','new','domain',1,{reason:'needs real customer data',who:'owner by 2026-11-25'});const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/Cloudflare Access.*проверит owner/);assert.match(out.targets[0].reason,/real customer data; проверит owner by 2026-11-25/);assert.ok(f.savedRun().closedAt);
});
test('only browser quick behind login, production scenario missing, closes unverified with reason and checker',async t=>{
 const f=fixture(t);await f.prove();await walledBrowser(f);const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/Cloudflare Access login on own URL; проверит owner/);assert.ok(f.savedRun().closedAt);
});
test('none target unavailable scenario keeps reason and checker',async t=>{
 const f=fixture(t,[none]);await f.call('merge');await noneCheck(f,{observed:M,reason:'needs a phone',who:'owner by 2026-11-25'},'unavailable');const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/недоступен: needs a phone; проверит owner by 2026-11-25/);
});
test('blockedBy auth is accepted only on an unavailable own-URL browser check',async t=>{
 const f=fixture(t);await f.prove();await assert.rejects(f.check('quick','green','new','browser',1,{blockedBy:'auth'}),/blockedBy/);await assert.rejects(f.check('scenario','unavailable','new','domain',1,{reason:'x',who:'owner',blockedBy:'auth'}),/blockedBy/);await assert.rejects(f.check('quick','unavailable','new','browser',1,{reason:'x',who:'owner',blockedBy:'vpn'}),/blockedBy/);
});
const none={kind:'none',paths:['src/**'],reason:'мобильное Deploy пока не смотрит'};
const noneCheck=(f,extra,result='green',id=M)=>f.call('check',{kind:'scenario',result,id,surface:'none',attempt:1,url:'app',...extra});
test('none target with green scenario observing the merge commit is verified',async t=>{
 const f=fixture(t,[none]);await f.call('merge');assert.equal((await noneCheck(f,{observed:M})).state,'recorded');const out=await f.call('outcome');assert.equal(out.outcome,'выкатили и проверили');assert.equal(out.targets[0].versionProven,true);assert.equal(out.targets[0].proof,M);assert.equal(out.projectUpdateAllowed,true);
});
test('none outcome before check answers with a hint and a later check still verifies',async t=>{
 const f=fixture(t,[none]);await f.call('merge');const early=await f.call('outcome');assert.equal(early.outcome,'выкатили, не проверено');assert.match(early.hint,/check/);
 assert.equal((await noneCheck(f,{observed:M})).state,'recorded');const out=await f.call('outcome');assert.equal(out.outcome,'выкатили и проверили');assert.equal(out.hint,undefined);assert.equal(out.targets[0].versionProven,true);
});
test('MONO-1334: two none targets keep hinting until every none target is checked and late check refuses',async t=>{
 const none2={kind:'none',paths:['src/**'],reason:'второе мобильное Deploy пока не смотрит'};
 const f=fixture(t,[none,none2]);await f.call('merge');
 const early0=await f.call('outcome');assert.equal(early0.outcome,'выкатили, не проверено');assert.match(early0.hint,/check/);assert.equal(f.savedRun().autoClosed,true);
 assert.equal((await noneCheck(f,{target:0,observed:M})).state,'recorded');
 const early1=await f.call('outcome');assert.equal(early1.outcome,'выкатили, не проверено');assert.match(early1.hint,/check/);assert.match(early1.hint,/1/);assert.equal(f.savedRun().autoClosed,true);
 assert.equal((await noneCheck(f,{target:1,observed:M})).state,'recorded');
 const out=await f.call('outcome');assert.equal(out.outcome,'выкатили и проверили');assert.equal(out.hint,undefined);assert.equal(f.savedRun().autoClosed,undefined);
 assert.deepEqual(out.targets.map(r=>[r.target,r.outcome,r.versionProven]),[[0,'выкатили и проверили',true],[1,'выкатили и проверили',true]]);
 await assert.rejects(noneCheck(f,{target:1,attempt:2,observed:M}),/итог зафиксирован.*не записана/);
 assert.equal(f.savedRun().targets[1].checks.length,1);
});
test('MONO-1334: mixed targets with none preserve behavior and refuse late check after closeout',async t=>{
 // pack + none (ordinary auto-closed PR): hints until none check, then finalizes pack waiting + none verified.
 {
  const f=fixture(t,[{kind:'pack'},none]);await f.call('merge');
  const early=await f.call('outcome');assert.equal(early.outcome,'выкатили, не проверено');assert.match(early.hint,/check/);
  assert.equal((await noneCheck(f,{target:1,observed:M})).state,'recorded');
  const out=await f.call('outcome');assert.equal(out.outcome,'влито, ждёт выпуска');assert.equal(out.hint,undefined);
  assert.equal(out.targets.find(r=>r.target===0).outcome,'влито, ждёт выпуска');
  assert.equal(out.targets.find(r=>r.target===1).outcome,'выкатили и проверили');
  await assert.rejects(noneCheck(f,{target:1,attempt:2,observed:M}),/итог зафиксирован.*не записана/);
 }
 // vercel + none (not auto-closed): outcome closes without none check, and late none check refuses clearly.
 {
  const f=fixture(t,[web,none]);await f.prove();await f.check('quick');await f.check('scenario');
  const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.equal(out.hint,undefined);
  assert.equal(out.targets.find(r=>r.target===0).outcome,'выкатили и проверили');
  assert.equal(out.targets.find(r=>r.target===1).outcome,'выкатили, не проверено');
  await assert.rejects(noneCheck(f,{target:1,observed:M}),/итог зафиксирован.*не записана/);
  assert.equal(f.savedRun().targets[1].checks.length,0);
 }
 // vercel + none with none check before outcome: both targets verified.
 {
  const f=fixture(t,[web,none]);await f.prove();await f.check('quick');await f.check('scenario');
  assert.equal((await noneCheck(f,{target:1,observed:M})).state,'recorded');
  const out=await f.call('outcome');assert.equal(out.outcome,'выкатили и проверили');assert.equal(out.hint,undefined);
  assert.deepEqual(out.targets.map(r=>r.versionProven),[true,true]);
 }
});
test('none target with stated release verifies only when its tag contains the merge',async t=>{
 const f=fixture(t,[none]);await f.call('merge');f.mutate(s=>s.tags={'v1.2.0':M});await noneCheck(f,{observed:'1.2.0',release:'1.2.0'});assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
 const g=fixture(t,[none]);await g.call('merge');g.mutate(s=>s.tags={'v1.2.0':OLD});await noneCheck(g,{observed:'1.2.0',release:'1.2.0'});const out=await g.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.equal(out.targets[0].versionProven,false);
});
test('none release verifies through an annotated tag but never through a same-named branch',async t=>{
 const f=fixture(t,[none]);await f.call('merge');f.mutate(s=>{s.tags={'v1.2.0':{tag:'t1'}};s.tagObjects={t1:M};});await noneCheck(f,{observed:'1.2.0',release:'1.2.0'});assert.equal((await f.call('outcome')).outcome,'выкатили и проверили');
 const g=fixture(t,[none]);await g.call('merge');g.mutate(s=>{s.branches={'v1.2.0':M};});await noneCheck(g,{observed:'1.2.0',release:'1.2.0'});const out=await g.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.equal(out.targets[0].versionProven,false);assert.equal(g.read().calls.some(c=>c.some(a=>String(a).includes('/commits/v'))),false);
});
for(const [name,extra,result,pattern] of [['other observed version',{observed:OLD},'green',/не подтверждена/],['observed differs from release',{observed:'1.2.1',release:'1.2.0'},'green',/не подтверждена/],['red scenario',{observed:M,reason:'crash on open'},'red',/красный: crash/]])test(`none target stays unverified: ${name}`,async t=>{
 const f=fixture(t,[none]);await f.call('merge');f.mutate(s=>s.tags={'v1.2.0':M});await noneCheck(f,extra,result);const out=await f.call('outcome');assert.equal(out.outcome,'выкатили, не проверено');assert.match(out.targets[0].reason,/мобильное Deploy/);assert.match(out.targets[0].reason,pattern);assert.equal(out.projectUpdateAllowed,false);
});
test('none checks need observed version, merge id and a none target',async t=>{
 const f=fixture(t,[none]);await f.call('merge');await assert.rejects(noneCheck(f,{}),/observed/);await assert.rejects(noneCheck(f,{observed:M},'green',OLD),/not in run/);await assert.rejects(noneCheck(f,{observed:M,release:'latest'}),/release/);await assert.rejects(f.call('check',{kind:'quick',result:'green',id:M,surface:'none',attempt:1,observed:M}),/model observations/);
 const g=fixture(t);await g.prove();await assert.rejects(noneCheck(g,{observed:M}),/mismatches target/);
});

// MONO-520: QA before merge runs first; a refusal leaves no run and no repair binding, gate.json keeps the lists.
function qaGate(f, issue, head, { green = false } = {}) {
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg));
  registerRisk(f.root, issue, 'risky');
  const data = JSON.parse(fs.readFileSync(new URL('./fixtures/qa-kinds/ae4.json', import.meta.url)));
  const dir = path.join(f.root, 'qa', issue, head);
  const abs = rel => { const file = path.join(dir, rel); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'evidence'); return file; };
  const expected = { scope: 'task', issue, head, base: OLD, kind: 'behavior', mode: 'ship', recipeSource: 'config', evidenceRoot: dir,
    ...data.expected };
  const qaCert = { scope: 'task', issue, head, base: OLD, mode: 'ship', recipeSource: 'config', gateEligible: true, kind: 'behavior', ...data.certificate };
  for (const item of qaCert.items) {
    item.evidence = item.evidence.map(abs);
    if (green && ['V-BALANCE', 'A-TOPUP'].includes(item.id)) { item.outcome = 'passed'; delete item.reason; item.evidence = [abs(`${item.id}.cast`)]; }
  }
  if (green) qaCert.verdict = 'passed';
  fs.writeFileSync(path.join(dir, 'task-expected.json'), JSON.stringify(expected));
  fs.writeFileSync(path.join(dir, 'task-report.json'), JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(qaCert) }));
  fs.writeFileSync(path.join(f.root, 'qa/state.json'), JSON.stringify({ tasks: { [issue]: { head, project: null } }, projects: {} }));
  return path.join(dir, 'gate.json');
}
const runFiles = f => fs.existsSync(path.join(f.root, 'landing/deploy')) ? fs.readdirSync(path.join(f.root, 'landing/deploy')).filter(name => name.endsWith('.json')) : [];

test('MONO-650 manual publication and attachment removal agree in QA preparation and Deploy', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };
  const deploy = fixture(t, [web, local], { legacyQa: false });
  const f = writeQaFixtureInputs({ root: deploy.root, issue: deploy.request.issue, head: H, base: OLD });
  const config = readJson(deploy.config);
  config.qa = f.config.qa; atomicJson(deploy.config, config);
  const tools = writeVideoTools(path.join(deploy.root, 'video-tools'));
  const cli = (action, ...flags) => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), ...action.split(' '),
    '--root', f.root, '--issue', f.issue, '--head', f.head, ...flags], { encoding: 'utf8',
    env: { ...process.env, PATH: tools + path.delimiter + process.env.PATH } });
  const { model, effort } = packDefaults().models.roles.qa.claude;
  const opened = cli('open', '--config', deploy.config, '--family', 'claude', '--model', model, '--effort', effort, '--main-video', f.mainVideo);
  assert.equal(opened.status, 0, opened.stderr);
  const run = JSON.parse(opened.stdout);
  writeFixtureVideo(f.mainVideo);
  const file = path.join(f.root, 'report-input.json');
  atomicJson(file, fixtureReport(f, run));
  const saved = cli('publish', '--part', 'report', '--file', file);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(fs.readFileSync(JSON.parse(saved.stdout).file), fs.readFileSync(file));
  const settled = cli('progress settle', '--config', deploy.config, '--ship-report', f.shipReport);
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(JSON.parse(settled.stdout).action, 'closed');
  const prepare = () => prepareQa({ ...f });
  const pendingPrep = prepare();
  assert.equal(pendingPrep.state, 'passed');
  assert.match(pendingPrep.publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  // Missing main video file still refuses both prepare and merge.
  const videoBytes = fs.readFileSync(f.mainVideo);
  fs.unlinkSync(f.mainVideo);
  assert.throws(prepare, /не опубликовано/);
  const blockedNoVideo = await deploy.call('merge');
  assert.equal(blockedNoVideo.state, 'blocked');
  assert.match(blockedNoVideo.reason, /не опубликовано/);
  assert.deepEqual(runFiles(deploy), []);
  fs.writeFileSync(f.mainVideo, videoBytes);
  const formatted = cli('publication-body', '--launch-id', run.launch.id);
  assert.equal(formatted.status, 0, formatted.stderr);
  const body = path.join(f.root, 'comment-readback.md'), downloaded = path.join(f.root, 'download.mp4');
  fs.writeFileSync(body, formatted.stdout); fs.copyFileSync(f.mainVideo, downloaded);
  const confirm = (...flags) => cli('confirm-publication', '--launch-id', run.launch.id, '--comment-id', 'comment-id', '--body-file', body, ...flags);
  const attachment = ['--attachment-id', 'file-from-readback', '--downloaded-file', downloaded];
  const confirmed = confirm(...attachment);
  assert.equal(confirmed.status, 0, confirmed.stderr);
  assert.equal(prepare().state, 'passed');
  assert.equal(prepare().publicationPending, undefined);
  const removed = confirm();
  assert.equal(removed.status, 1);
  assert.match(removed.stderr, /не опубликовано.*attachment is missing/);
  assert.match(prepare().publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  assert.equal(confirm(...attachment).status, 0);
  assert.equal((await deploy.call('merge')).state, 'merged');
  assert.equal(confirm().status, 1);
  // Publication debt alone does not block prove, local, or outcome; missing main video still does.
  fs.unlinkSync(f.mainVideo);
  for (const action of ['prove', 'outcome']) {
    const refused = await deploy.call(action);
    assert.equal(refused.state, 'blocked');
    assert.match(refused.reason, /не опубликовано/);
  }
  const refusedInstall = await deploy.call('local', { target: 1 });
  assert.match(refusedInstall.reason, /не опубликовано/);
  assert.equal(deploy.read().calls.some(call => call[0] === 'local' && call[1] === 'install'), false);
  fs.writeFileSync(f.mainVideo, videoBytes);
  assert.equal(confirm(...attachment).status, 0);
  assert.notEqual((await deploy.call('prove')).state, 'blocked');
  assert.equal((await deploy.call('local', { target: 1 })).state, 'proven');
});

function releasePublication(deploy, issue = deploy.request.issue, head = deploy.request.head) {
  const f = writeQaFixtureInputs({ root: deploy.root, issue, head, base: OLD, kind: 'no-behavior' });
  const config = readJson(deploy.config);
  config.qa = { ...f.config.qa, beforeMerge: true };
  atomicJson(deploy.config, config);
  const opened = openQaPass({ ...f, family: 'claude', model: 'fixture', effort: 'high', mainVideo: null, videoOmissionReason: 'Comments only' });
  publishPassFile({ ...f, part: 'report', value: fixtureReport(f, opened) });
  const bodyFile = path.join(f.dir, 'comment-readback.md');
  const input = { ...f, launchId: opened.launch.id, commentId: 'comment-id', bodyFile };
  const confirm = () => {
    fs.writeFileSync(bodyFile, formatQaPublication(input));
    confirmQaPublication(input);
  };
  const withdraw = () => {
    fs.writeFileSync(bodyFile, 'The published report is missing');
    assert.throws(() => confirmQaPublication(input), /не опубликовано/);
  };
  confirm();
  return { confirm, withdraw };
}

const localRelease = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

test('MONO-650 rechecks publication before replaying a local install confirmed not executed', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  const publication = releasePublication(f);
  assert.equal((await f.call('merge')).state, 'merged');
  f.mutate(s => { s.localUnknown = true; });
  assert.equal((await f.call('local')).state, 'stopped');
  publication.withdraw();
  f.mutate(s => { s.localUnknown = false; });
  const refused = await f.call('local');
  assert.equal(refused.state, 'blocked');
  assert.match(refused.reason, /не опубликовано/);
  const run = f.savedRun();
  assert.equal(run.intents[`${run.targets[0].key}:install`].replayed, undefined);
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
  publication.confirm();
  assert.equal((await f.call('local')).state, 'proven');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 2);
});

for (const action of ['local', 'prove']) {
  test(`MONO-650 legacy run without QA admission requires publication before a new ${action} write`, async t => {
    const f = fixture(t, [action === 'local' ? localRelease : web], { legacyQa: false });
    const publication = releasePublication(f);
    assert.equal((await f.call('merge')).state, 'merged');
    f.editRun(run => { delete run.qaAdmission; });
    publication.withdraw();
    const calls = () => f.read().calls.filter(c => action === 'local' ? c[0] === 'local' && c[1] === 'install' : c[0] === 'vercel' && c.includes('POST'));
    const refused = await f.call(action);
    assert.equal(refused.state, 'blocked');
    assert.match(refused.reason, /не опубликовано/);
    assert.deepEqual(calls(), []);
    assert.deepEqual(f.savedRun().intents, {});
    publication.confirm();
    if (action === 'prove') f.mutate(s => { s.repeatDomain = true; });
    assert.equal((await f.call(action)).state, 'proven');
    assert.equal(calls().length, 1);
  });
}

test('MONO-650 legacy run observes a completed install without admission and allows local restore', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  const publication = releasePublication(f);
  assert.equal((await f.call('merge')).state, 'merged');
  f.editRun(run => {
    delete run.qaAdmission;
    const target = run.targets[0];
    target.baseline = f.read().local;
    run.intents[`${target.key}:install`] = { action: 'install', target: M, at: T };
  });
  publication.withdraw();
  f.mutate(s => {
    s.local = { copyCommit: M, processCommit: M, startedAt: T, installing: false, restoring: false };
    s.healthByCommit = { [M]: 1, [OLD]: 0 };
  });
  assert.equal((await f.call('local')).state, 'rolled-back');
  const writes = f.read().calls.filter(c => c[0] === 'local' && c[1] !== 'status');
  assert.deepEqual(writes, [['local', 'restore', OLD]]);
  assert.equal(f.read().local.processCommit, OLD);
  assert.equal((await f.call('outcome')).outcome, 'откатили');
});

test('MONO-650 release holds the QA state and task mutexes through the install command', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  releasePublication(f);
  assert.equal((await f.call('merge')).state, 'merged');
  const probes = [
    { kind: 'state-write', root: f.root, source: path.join(f.root, 'qa/state.json'), target: path.join(f.root, 'state-probe.json') },
    { kind: 'task-try', root: f.root, issue: f.request.issue },
  ];
  // Ask another host process to take each mutex while the install is executing.
  fs.appendFileSync(path.join(f.root, 'local.mjs'), `
import { spawnSync, execFileSync } from 'node:child_process';
if (verb === 'install') {
  s.releaseProbes = ${JSON.stringify(probes)}.map(probe =>
    spawnSync(process.execPath, [${JSON.stringify(probeScript)}, JSON.stringify(probe)], { encoding: 'utf8' }).status);
  fs.writeFileSync(p, JSON.stringify(s));
}
`);
  assert.equal((await f.call('local')).state, 'proven');
  assert.deepEqual(f.read().releaseProbes, [1, 1]);
});

test('MONO-650 recovery of an already merged run reads the repaired QA state before release', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  const publication = releasePublication(f);
  const stateFile = path.join(f.root, 'qa/state.json'), good = readJson(stateFile);
  atomicJson(stateFile, { tasks: {}, projects: {} });
  publication.withdraw();
  f.mutate(s => { s.merged = true; });
  assert.equal((await f.call('merge')).state, 'merged');
  assert.match((await f.call('local')).reason, /current task\/head missing/);
  atomicJson(stateFile, { ...readJson(stateFile), ...good });
  assert.match((await f.call('local')).reason, /не опубликовано/);
  publication.confirm();
  assert.equal((await f.call('local')).state, 'proven');
});

test('MONO-650 Vercel rollback stays available and first promote rechecks the repair publication', async t => {
  const f = fixture(t, [web], { legacyQa: false });
  const original = releasePublication(f);
  await f.badNew();
  original.withdraw();
  assert.equal((await f.call('rollback', { repairIssue: 'MONO-424' })).state, 'rolled-back');
  assert.equal((await f.call('outcome')).outcome, 'откатили');
  // Prepare the actual repair with the same production rollback record.
  f.request.head = F; f.request.issue = 'MONO-424'; f.request.certificate = cert(F, f.request.issue);
  f.mutate(s => {
    s.head = F; s.merge = FM; s.main = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
    s.deployments.fix = { ...s.deployments.new, id: 'fix', url: 'fix.vercel.app', meta: { githubCommitSha: FM }, readySubstate: 'STAGED' };
    s.project.latestDeployments = [s.deployments.fix];
  });
  const repair = releasePublication(f);
  assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
  assert.equal((await f.call('prove')).state, 'repair-ready');
  await f.check('quick', 'green', 'fix');
  await f.check('scenario', 'green', 'fix');
  repair.withdraw();
  const refused = await f.call('return');
  assert.equal(refused.state, 'blocked');
  assert.match(refused.reason, /не опубликовано/);
  assert.equal(f.read().domain.id, 'old');
  assert.equal(f.read().calls.some(c => c[0] === 'vercel' && c[1] === 'promote'), false);
  repair.confirm();
  f.mutate(s => { s.health = 1; });
  assert.equal((await f.call('return')).state, 'awaiting-prod-check');
  assert.equal(f.read().domain.id, 'fix');
  repair.withdraw();
  f.mutate(s => { s.health = 0; });
  assert.match((await f.call('return')).reason, /return canceled/);
  assert.equal(f.read().domain.id, 'old');
});

test('MONO-650 Deploy requires publication after a late certificate', async t => {
  const deploy = fixture(t, [web], { legacyQa: false });
  const f = writeQaFixtureInputs({ root: deploy.root, issue: deploy.request.issue, head: H, base: OLD, kind: 'no-behavior' });
  const config = readJson(deploy.config); config.qa = f.config.qa; atomicJson(deploy.config, config);
  const reportFile = path.join(f.dir, 'task-report.json');
  const report = fixtureReport(f);
  atomicJson(reportFile, { verdict: 'passed' });
  const prepare = () => prepareQa(f);
  atomicJson(reportFile, report);
  assert.throws(prepare, /не опубликовано/);
  assert.match((await deploy.call('merge')).reason, /не опубликовано/);
  const { openQaPass, publishPassFile } = await import('./qa-progress.mjs');
  const { confirmQaPublication, formatQaPublication } = await import('./qa-publication.mjs');
  const retry = openQaPass({ ...f, family: 'claude', model: 'fixture', effort: 'high', mainVideo: null, videoOmissionReason: 'Comments only' });
  publishPassFile({ ...f, part: 'report', value: fixtureReport(f, retry) });
  const bodyFile = path.join(f.root, 'comment-readback.md');
  fs.writeFileSync(bodyFile, formatQaPublication({ ...f, launchId: retry.launch.id }));
  confirmQaPublication({ ...f, launchId: retry.launch.id, commentId: 'comment-id', bodyFile });
  assert.equal(prepare().state, 'passed');
  assert.equal((await deploy.call('merge')).state, 'merged');
});

test('MONO-520 QA refusal returns blocked without a run file; gate.json and the outcome carry the four lists', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H);
  const r = await f.call('merge');
  assert.equal(r.state, 'blocked'); assert.equal(r.qa, 'failed'); assert.match(r.lines[0], /тестировщик держит/);
  assert.deepEqual(r.lists.holding.map(row => row.item).sort(), ['A-TOPUP', 'V-BALANCE']);
  assert.deepEqual(JSON.parse(fs.readFileSync(gate)).lists.standGap.map(row => row.item), ['L-EMPTY']);
  assert.deepEqual(runFiles(f), []); assert.equal(f.read().merged, false);
  assert.equal(f.read().calls.some(c => c[0] === 'vercel'), false, 'no production baseline read before QA');
  qaGate(f, 'MONO-423', H, { green: true });
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(gate));
  assert.equal(saved.state, 'passed'); assert.deepEqual(saved.lists.holding, []);
  await f.call('prove');
  const out = await f.call('outcome');
  assert.equal(out.qa.state, 'passed');
  assert.deepEqual(Object.keys(out.qa.lists), ['passed', 'holding', 'polish', 'standGap', 'separate']);
  assert.deepEqual(out.qa.lists.standGap.map(row => row.item), ['L-EMPTY']);
});
test('MONO-522 the polish task merged by PR: look in taskCriteria holds; the outcome names the polish task', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true });
  const stateFile = path.join(f.root, 'qa/state.json'), expectedFile = path.join(path.dirname(gate), 'task-expected.json');
  fs.writeFileSync(stateFile, JSON.stringify({ tasks: { 'MONO-423': { head: H, project: null, polish: true } }, projects: {} }));
  // The polish pass needs every look as a task criterion.
  const r = await f.call('merge');
  assert.equal(r.state, 'blocked'); assert.match(r.reason, /look item L-EMPTY must be in taskCriteria/);
  const expected = JSON.parse(fs.readFileSync(expectedFile)); expected.taskCriteria.push('L-EMPTY');
  fs.writeFileSync(expectedFile, JSON.stringify(expected));
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(gate)).polish, 'issue');
  await f.call('prove');
  const out = await f.call('outcome');
  assert.deepEqual([out.qa.polish, out.qa.closing], ['issue', undefined]);
  // A stand gap still out of reach stays in the report: the task merged with it.
  assert.deepEqual(out.qa.lists.standGap.map(row => row.item), ['L-EMPTY']);
});
test('MONO-522 the project polish task merged by PR: the outcome carries the owner line for the project close', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }), dir = path.dirname(gate);
  const expectedFile = path.join(dir, 'task-expected.json'), expected = JSON.parse(fs.readFileSync(expectedFile));
  expected.taskCriteria.push('L-EMPTY'); fs.writeFileSync(expectedFile, JSON.stringify(expected));
  const before = 'c'.repeat(40), build = [{ issue: 'MONO-400', head: before }, { issue: 'MONO-423', head: H }];
  fs.writeFileSync(path.join(f.root, 'qa/state.json'), JSON.stringify({ tasks: { 'MONO-423': { head: H, project: 'p' }, 'MONO-400': { head: before, project: 'p' } },
    projects: { p: { issues: [{ issue: 'MONO-400', head: before, statusType: 'completed', mergedAt: '2026-12-01T00:00:00Z', labels: [] },
      { issue: 'MONO-423', head: H, statusType: 'started', mergedAt: null, labels: ['Доводка'] }] } } }));
  const proof = path.join(dir, 'r1.cast'); fs.writeFileSync(proof, 'evidence');
  const items = [{ id: 'R1', source: 'requirement', expectation: 'Whole project flow works' }];
  const project = { scope: 'project', project: 'p', issue: 'MONO-423', head: H, base: OLD, kind: 'behavior', mode: 'ship', recipeSource: 'config',
    evidenceRoot: dir, build, expectedItems: items, taskCriteria: [] };
  fs.writeFileSync(path.join(dir, 'project-expected.json'), JSON.stringify(project));
  fs.writeFileSync(path.join(dir, 'project-report.json'), JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify({ ...project,
    gateEligible: true, verdict: 'passed', items: items.map(item => ({ ...item, outcome: 'passed', evidence: [proof] })) }) }));
  assert.equal((await f.call('merge')).state, 'merged');
  await f.call('prove');
  const out = await f.call('outcome');
  assert.deepEqual([out.qa.polish, out.qa.closing], ['project', 'мобильный выпуск решает владелец']);
});
test('MONO-520 waiting tester blocks merge without a run; a run merged before gate.json closes without lists', async t => {
  const f = fixture(t);
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg));
  registerRisk(f.root, 'MONO-423', 'risky');
  const r = await f.call('merge');
  assert.deepEqual([r.state, r.qa], ['blocked', 'waiting']); assert.deepEqual(runFiles(f), []);
  cfg.qa.beforeMerge = false; fs.writeFileSync(f.config, JSON.stringify(cfg));
  await f.call('merge'); await f.call('prove');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/MONO-423', H, 'gate.json'))).state, 'not-connected', 'a later unconnected merge replaces the stale gate');
  assert.equal(Object.hasOwn(await f.call('outcome'), 'qa'), false);
});
test('MONO-520 a refused repair build never binds the repair; the next build of the same PR merges', async t => {
  const f = fixture(t);
  await f.badNew(); await f.call('rollback', { repairIssue: 'MONO-424' }); await f.call('outcome');
  const toHead = head => {
    f.request.head = head; f.request.issue = 'MONO-424'; f.request.certificate = cert(head, 'MONO-424');
    f.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F); const gate = qaGate(f, 'MONO-424', F);
  const r = await f.call('merge', { fix: 'MONO-424' });
  assert.equal(r.state, 'blocked'); assert.ok(fs.existsSync(gate));
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix ?? null, null);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);
  const G = '9'.repeat(40); toHead(G); qaGate(f, 'MONO-424', G, { green: true });
  assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, G);
});

// MONO-529 (finding 6): QA is read again right before `gh pr merge`; a pass opened on this SHA after the first check
// holds the merge, and a repair head refused after green QA never binds the repair.
test('MONO-529 finding 6: a QA pass opened on the same SHA during the pre-merge reads holds the merge', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true });
  f.mutate(s => { s.writeOnSnapshot = { file: path.join(path.dirname(gate), 'task-progress.json'),
    body: JSON.stringify({ issue: 'MONO-423', head: H, scope: 'task', pass: 2, results: {}, steps: [], pauses: [{ at: '2026-11-15T10:00:00.000Z', reason: 'stand' }], closedAt: null }) }; });
  const r = await f.call('merge');
  assert.deepEqual([r.state, r.qa], ['blocked', 'waiting']); assert.match(r.reason, /task pass 2 .* is not finished/);
  assert.equal(f.read().merged, false); assert.deepEqual(runFiles(f), []);
  assert.equal(JSON.parse(fs.readFileSync(gate)).state, 'waiting', 'gate.json keeps the last check');
  assert.equal(f.read().calls.some(c => c[0] === 'gh' && c[1] === 'pr' && c[2] === 'merge'), false);
});
test('MONO-529 finding 6: a repair head refused after green QA never binds; the next head of the same PR merges', async t => {
  const f = fixture(t);
  await f.badNew(); await f.call('rollback', { repairIssue: 'MONO-424' }); await f.call('outcome');
  const toHead = head => {
    f.request.head = head; f.request.issue = 'MONO-424'; f.request.certificate = cert(head, 'MONO-424');
    f.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = head;
      s.checks[0].conclusion = 'SUCCESS'; s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F); qaGate(f, 'MONO-424', F, { green: true });
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424' }), /checks unfinished or red/);
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix ?? null, null, 'QA was green, Ship checks were not: no binding');
  // A binding left on an unmerged head of the same PR (an earlier pack bound before its checks) gives way too.
  const rb = JSON.parse(fs.readFileSync(f.rbFile())); rb.fix = { issue: 'MONO-424', pr: 1, head: F }; fs.writeFileSync(f.rbFile(), JSON.stringify(rb));
  const G = '9'.repeat(40); toHead(G); qaGate(f, 'MONO-424', G, { green: true });
  assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, G);
});
test('MONO-529 review: gh refusing the merge of a repair head leaves its run; the next head of the PR supersedes it', async t => {
  const f = fixture(t);
  await f.badNew(); await f.call('rollback', { repairIssue: 'MONO-424' }); await f.call('outcome');
  const toHead = head => {
    f.request.head = head; f.request.issue = 'MONO-424'; f.request.certificate = cert(head, 'MONO-424');
    f.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F); qaGate(f, 'MONO-424', F, { green: true });
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424' }), /merge refused/);
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, F, 'bound right before the refused merge');
  const G = '9'.repeat(40); toHead(G); qaGate(f, 'MONO-424', G, { green: true });
  assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, G);
  const stale = JSON.parse(fs.readFileSync(path.join(f.root, 'landing/deploy', `${F}.json`)));
  assert.deepEqual([typeof stale.closedAt, stale.supersededBy, stale.merge ?? null], ['number', G, null]);
});
test('MONO-529 review 2: a superseded head that returns gets a fresh run; a next head merged outside Deploy still resumes', async t => {
  const f = fixture(t);
  await f.badNew(); await f.call('rollback', { repairIssue: 'MONO-424' }); await f.call('outcome');
  const toHead = (head, merged = false) => {
    f.request.head = head; f.request.issue = 'MONO-424'; f.request.certificate = cert(head, 'MONO-424');
    f.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = merged; s.checks[0].checkSuite.commit.oid = head; s.checks[0].conclusion = 'SUCCESS';
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F); qaGate(f, 'MONO-424', F, { green: true });
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424' }), /merge refused/);
  const G = '9'.repeat(40); toHead(G); qaGate(f, 'MONO-424', G, { green: true });
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424' }), /checks unfinished or red/);
  // The PR goes back to F: its superseded run is replaced by a fresh one and the merge reaches its outcome.
  toHead(F); qaGate(f, 'MONO-424', F, { green: true });
  const back = await f.call('merge', { fix: 'MONO-424' });
  assert.equal(back.state, 'merged', back.reason);
  const fresh = JSON.parse(fs.readFileSync(path.join(f.root, 'landing/deploy', `${F}.json`)));
  assert.deepEqual([fresh.supersededBy, fresh.closedAt ?? null, fresh.merge], [undefined, null, FM]);
  // A refused head followed by a head merged outside Deploy: the refused run gives way and the merged head resumes.
  const g = fixture(t);
  await g.badNew(); await g.call('rollback', { repairIssue: 'MONO-424' }); await g.call('outcome');
  const move = (head, merged = false) => {
    g.request.head = head; g.request.issue = 'MONO-424'; g.request.certificate = cert(head, 'MONO-424');
    g.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = merged; s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  move(F); qaGate(g, 'MONO-424', F, { green: true });
  g.mutate(s => { s.mergeFail = true; });
  await assert.rejects(g.call('merge', { fix: 'MONO-424' }), /merge refused/);
  move(G, true);
  assert.equal((await g.call('merge', { fix: 'MONO-424' })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(g.rbFile())).fix.head, G);
});
const probeScript = fileURLToPath(new URL('./fixtures/qa-mutex-probe.mjs', import.meta.url));
test('MONO-529 review: the task mutex is held from the last QA check through gh pr merge', async t => {
  const f = fixture(t); qaGate(f, 'MONO-423', H, { green: true });
  f.mutate(s => { s.probeScript = probeScript; s.probeMutex = { kind: 'task-try', root: f.root, issue: 'MONO-423' }; });
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(f.read().probe, 'held');
});
// Greptile P1 on #401: the late gate and the choice of locks use one snapshot of qa/state.json read under the state
// mutex; a host refresh of the state (here: adding a project task while the merge runs) cannot land before the merge.
test('MONO-529 Greptile: a host state write injected during the merge waits for it; the gate reads the snapshot it locked', async t => {
  const f = fixture(t); qaGate(f, 'MONO-423', H, { green: true });
  const stateFile = path.join(f.root, 'qa/state.json'), changed = path.join(f.root, 'changed-state.json');
  fs.writeFileSync(changed, JSON.stringify({ tasks: { 'MONO-423': { head: H, project: 'p' }, 'MONO-500': { head: OLD, project: 'p' } },
    projects: { p: { issues: [{ issue: 'MONO-423', head: H, statusType: 'started', mergedAt: null, labels: [] },
      { issue: 'MONO-500', head: OLD, statusType: 'started', mergedAt: null, labels: [] }] } } }));
  f.mutate(s => { s.probeScript = probeScript; s.probeMutex = { kind: 'state-write', root: f.root, source: changed, target: stateFile }; });
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(f.read().probe, 'held', 'the injected state write was refused while Deploy held the state');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile)).tasks), ['MONO-423'], 'the state the gate read is the state at merge');
  // After the merge the host writes the state through the same lock.
  // The merge advanced the revision: a refresh read before it (revision 0) is stale, a fresh one lands.
  const write = expect => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'state-write', '--root', f.root, '--file', changed, '--expect', expect], { encoding: 'utf8' });
  assert.equal(write('0').status, 2);
  const cli = write('1');
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(stateFile)).tasks), ['MONO-423', 'MONO-500']);
});

// MONO-529 (finding 10): a PR Deploy first sees already merged still records the gate.json of its head, and an ungated
// merge of a connected product records one too, so the polish input never reads a missing source as empty.
test('MONO-529 finding 10: gate.json for a PR merged before Deploy saw it and for an ungated merge', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true });
  f.mutate(s => { s.merged = true; });
  assert.equal(fs.existsSync(gate), false);
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(gate));
  assert.deepEqual([saved.state, saved.lists.standGap.map(row => row.item)], ['passed', ['L-EMPTY']]);
  assert.equal(f.read().calls.some(c => c[0] === 'gh' && c[1] === 'pr' && c[2] === 'merge'), false, 'nothing merged again');
  // beforeMerge:false: the merge is not gated, gate.json says so.
  const g = fixture(t);
  assert.equal((await g.call('merge')).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(g.root, 'qa/MONO-423', H, 'gate.json'))).state, 'not-connected');
});

// MONO-529 review round 1 (Codex): a backfill written before the host had QA state is unfinished; the next merge call
// on the merged PR reads QA again and records the finished gate.
test('MONO-529 review: an unfinished backfilled gate.json of a merged PR is read again', async t => {
  const f = fixture(t);
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg));
  registerRisk(f.root, 'MONO-423', 'risky');
  f.mutate(s => { s.merged = true; });
  assert.equal((await f.call('merge')).state, 'merged');
  const file = path.join(f.root, 'qa/MONO-423', H, 'gate.json');
  assert.equal(JSON.parse(fs.readFileSync(file)).state, 'waiting');
  qaGate(f, 'MONO-423', H, { green: true });
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([saved.state, saved.lists.standGap.map(row => row.item)], ['passed', ['L-EMPTY']]);
});

// MONO-529 review round 2 (Codex): a gate.json written before a merge Deploy never confirmed is provisional; a gate
// recorded after the closeout still reaches the outcome; an ungated merge keeps the lists of a pass that ran and never
// stops on an unwritable qa/.
test('MONO-529 review 2: provisional gate is read again, late gate reaches the closed outcome, ungated lists and read-only qa/', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true });
  const file = gate;
  // A passed record of an earlier check whose merge Deploy never confirmed (gh refused; merged elsewhere later).
  fs.writeFileSync(file, JSON.stringify({ issue: 'MONO-423', head: H, state: 'passed', closesProject: true, lists: { passed: [], holding: [], polish: [], standGap: [], separate: [] } }));
  f.mutate(s => { s.merged = true; });
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([saved.closesProject, saved.lists.standGap.map(row => row.item)], [undefined, ['L-EMPTY']], 'read again, not trusted');
  // The closed outcome picks up a gate.json recorded after it.
  await f.call('prove'); fs.rmSync(file);
  const out = await f.call('outcome'); assert.equal(Object.hasOwn(out, 'qa'), false);
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.deepEqual((await f.call('outcome')).qa.lists.standGap.map(row => row.item), ['L-EMPTY']);
  // beforeMerge:false: a pass that ran on the head still gives its lists; a read-only qa/ never stops the merge.
  const g = fixture(t), ungated = qaGate(g, 'MONO-423', H, { green: true });
  const cfg = JSON.parse(fs.readFileSync(g.config)); cfg.qa.beforeMerge = false; fs.writeFileSync(g.config, JSON.stringify(cfg));
  assert.equal((await g.call('merge')).state, 'merged');
  const recorded = JSON.parse(fs.readFileSync(ungated));
  assert.deepEqual([recorded.state, recorded.lists.standGap.map(row => row.item)], ['not-connected', ['L-EMPTY']]);
  const h = fixture(t), dir = path.join(h.root, 'qa/MONO-423', H);
  fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'gate.json'), '{}'); fs.chmodSync(dir, 0o500);
  try { assert.equal((await h.call('merge')).state, 'merged'); } finally { fs.chmodSync(dir, 0o700); }
});

// MONO-529 Greptile: an ungated record is read again on every merge call, so a tester pass run on request after the
// merge still brings its lists (stand gaps for the polish task).
test('MONO-529 Greptile: a later on-request pass reaches the gate.json of an ungated merge', async t => {
  const f = fixture(t);
  assert.equal((await f.call('merge')).state, 'merged');
  const file = path.join(f.root, 'qa/MONO-423', H, 'gate.json');
  const first = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([first.state, first.lists?.standGap ?? []], ['not-connected', []], 'no pass yet: nothing to carry');
  qaGate(f, 'MONO-423', H, { green: true });
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = false; fs.writeFileSync(f.config, JSON.stringify(cfg));
  assert.equal((await f.call('merge')).state, 'merged');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).lists.standGap.map(row => row.item), ['L-EMPTY']);
});

// MONO-529 review 3 (P1 7): the decision to merge without the tester and the outcome of the pass that ran are kept apart.
// A finished pass brings standGap and separate to the outcome; an open pass at merge is not a finished source; no pass
// saved is an explicit, finished, empty outcome.
test('MONO-529 review 3: an ungated merge keeps the tester outcome apart; an open pass is not finished', async t => {
  const ungated = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = false; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }); ungated(f);
  const report = path.join(path.dirname(gate), 'task-report.json');
  const cert = JSON.parse(JSON.parse(fs.readFileSync(report)).certificate.replace(/^mono-qa certificate\n/, ''));
  cert.bugs = [{ id: 'S1', class: 'successor', why: 'copy', summary: 'label typo' }];
  fs.writeFileSync(report, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(gate));
  assert.deepEqual([saved.state, saved.tester.state, saved.tester.finished], ['not-connected', 'passed', true]);
  await f.call('prove');
  const out = await f.call('outcome');
  assert.deepEqual([out.qa.state, out.qa.tester, out.qa.lists.standGap.map(row => row.item), out.qa.lists.separate.map(row => row.bug)],
    ['not-connected', 'passed', ['L-EMPTY'], ['S1']]);
  // A retry of the pass is open at merge: the record is not a finished source and the outcome carries no lists.
  const g = fixture(t), open = qaGate(g, 'MONO-423', H, { green: true }); ungated(g);
  const dir = path.dirname(open);
  fs.writeFileSync(path.join(dir, 'task-progress.json'), JSON.stringify({ issue: 'MONO-423', head: H, scope: 'task', pass: 2, closedAt: null, results: {}, steps: [], pauses: [], resumes: [] }));
  assert.equal((await g.call('merge')).state, 'merged');
  const waiting = JSON.parse(fs.readFileSync(open));
  assert.deepEqual([waiting.state, waiting.tester.state, waiting.tester.finished], ['not-connected', 'waiting', false]);
  await g.call('prove');
  assert.equal(Object.hasOwn(await g.call('outcome'), 'qa'), false);
  // No pass saved on the head: finished, with nothing to carry.
  const h = fixture(t);
  fs.mkdirSync(path.join(h.root, 'qa'), { recursive: true });
  const stateFile = path.join(h.root, 'qa/state.json'), copy = path.join(h.root, 'copy.json');
  fs.writeFileSync(stateFile, JSON.stringify({ tasks: { 'MONO-423': { head: H, project: null } }, projects: {} }));
  fs.copyFileSync(stateFile, copy);
  // The ungated merge holds the state mutex (close-polish never sees main move under it) and advances the revision.
  h.mutate(s => { s.probeScript = probeScript; s.probeMutex = { kind: 'state-write', root: h.root, source: copy, target: stateFile }; });
  assert.equal((await h.call('merge')).state, 'merged');
  assert.equal(h.read().probe, 'held');
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).revision, 1, 'a refresh read before the merge is now stale');
  const none = JSON.parse(fs.readFileSync(path.join(h.root, 'qa/MONO-423', H, 'gate.json')));
  assert.deepEqual([none.state, none.tester?.state, none.tester?.finished], ['not-connected', 'none', true]);
  // Closed with nothing to carry, then an on-request pass finishes: the closed outcome brings its lists.
  await h.call('prove'); assert.deepEqual((await h.call('outcome')).qa?.lists?.standGap ?? [], []);
  qaGate(h, 'MONO-423', H, { green: true }); ungated(h);
  assert.equal((await h.call('merge')).state, 'merged');
  assert.deepEqual((await h.call('outcome')).qa.lists.standGap.map(row => row.item), ['L-EMPTY']);
});

// MONO-542: a managed Issue (key in attempts.json) with a registered attempt whose Ship is green on `head`.
const retireScript = fileURLToPath(new URL('./orchestrator/retire.mjs', import.meta.url));
function manage(f, attempt, { head = H, certificate = cert(head), ship = true, observed = true, publishedAt = new Date().toISOString(), publish = false } = {}) {
  const issue = f.request.issue, identity = { packVersion: 'fixture', surfaceRevision: 4 };
  const worktree = path.join(f.root, 'worktree'); fs.mkdirSync(worktree, { recursive: true });
  const entry = { issue, attempt, stage: 'mono-deliver', worktree, pid: null, spawned_at: '2020-01-01T00:00:00Z', ...identity };
  const reports = path.join(f.root, 'reports');
  for (const name of fs.existsSync(reports) ? fs.readdirSync(reports).filter(name => /-phase-\w+\.json$/u.test(name)) : []) fs.rmSync(path.join(reports, name));
  if (ship) {
    const history = greenShipHistory({ root: f.root, worktree, issue, attempt, repo: f.request.repo, pr: 1 });
    const base = { ...identity, issue, attempt, stage: 'mono-deliver', sequence: history.length + 1, kind: 'phase', head, publishedAt };
    const writable_roots = publish ? [worktree, reports] : [f.root];
    const capsule = phase => ({ phase, head, decisions: [], writable_roots });
    for (const phase of ['code', 'preflight']) atomicJson(path.join(reports, `${issue}-phase-${phase}.json`), { ...base, phase, capsule: capsule(phase) });
    const report = { ...base, phase: 'ship', status: 'green', certificate, capsule: capsule('ship') };
    const file = path.join(reports, `${issue}-phase-ship.json`);
    if (publish) publishPhase(report, file);
    else atomicJson(file, report);
    if (observed) recordGreenShip({ root: f.root, worktree }, report);
  }
  const workers = path.join(f.root, 'workers.json'), attempts = path.join(f.root, 'attempts.json');
  atomicJson(workers, { ...(fs.existsSync(workers) ? readJson(workers) : {}), [issue]: entry });
  atomicJson(attempts, { ...(fs.existsSync(attempts) ? readJson(attempts) : {}), [issue]: attempt });
  return entry;
}
const retire = (f, attempt, mode, more = []) => spawnSync(process.execPath, [retireScript, '--root', f.root, '--issue', f.request.issue, '--attempt', String(attempt), '--mode', mode,
  ...(mode === 'closeout' ? ['--closeout', 'https://linear.app/example/issue/MONO-423#comment-x'] : []), ...more], { encoding: 'utf8', env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: '0' } });
const merges = f => f.read().calls.filter(c => c[1] === 'pr' && c[2] === 'merge').length;

test('AE3 managed Issue: no workerAttempt, a retired attempt and a foreign certificate never merge; a2 with its own Ship merges', async t => {
  const f = fixture(t), botCert = `${cert(H)}\nБот: молчал`;
  manage(f, 1, { certificate: botCert });
  await assert.rejects(f.call('merge', { certificate: botCert }), /workerAttempt .*required; PR stays open/);
  // Retire a1 before any merge, then a2 starts on the same PR and commit and has not passed Ship yet.
  const retired = retire(f, 1, 'retry');
  assert.equal(retired.status, 0, retired.stdout + retired.stderr);
  manage(f, 2, { ship: false });
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate: botCert }), /attempt 1 is retired; PR stays open/);
  await assert.rejects(f.call('merge', { workerAttempt: 2 }), /no confirmed green Ship of attempt 2/);
  assert.equal(merges(f), 0); assert.equal(f.read().merged, false);
  assert.equal(readJson(path.join(f.root, 'workers.json'))['MONO-423'].attempt, 2, 'a2 keeps working');
  // a2 passes Ship on the same PR and commit: a1's retired request and foreign PR refuse, a2 merges.
  manage(f, 2);
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate: botCert }), /attempt 1 is retired/);
  await assert.rejects(f.call('merge', { workerAttempt: 2, pr: 999, certificate: undefined }), /PR differs from the confirmed Ship of attempt 2/);
  await assert.rejects(f.call('merge', { workerAttempt: 3 }), /not the registered attempt 2/);
  const fold = core => `PR готов к вливанию. От владельца ничего не нужно.\n\n>>> **Для агента**\n\`\`\`text\n${core}\n\`\`\`\n>>>`;
  assert.equal((await f.call('merge', { workerAttempt: 2, certificate: fold(cert(H)) })).state, 'merged');
  assert.equal(merges(f), 1);
  // A repeat after the merge (waiting-validation, backfill) is not gated.
  assert.equal((await f.call('merge')).state, 'merged');
});

test('MONO-559 legacy folded Ship record still resolves PR: #N and merges', async t => {
  const f = fixture(t), lead = 'PR готов к вливанию. От владельца ничего не нужно.\n\n>>> **Для агента**\n```text\n';
  const folded = `${lead}${cert(H)}\n\`\`\`\n>>>`;
  manage(f, 1, { certificate: folded });
  assert.equal((await f.call('merge', { workerAttempt: 1, certificate: cert(H) })).state, 'merged');
  assert.equal(merges(f), 1);
});

test('AE3 a first attempt registered while the merge gates run is checked again right before the merge', async t => {
  const f = fixture(t);
  // The fake GitHub snapshot read (after the early check) registers the Issue in attempts.json.
  f.mutate(s => { s.writeOnSnapshot = { file: path.join(f.root, 'attempts.json'), body: JSON.stringify({ 'MONO-423': 1 }) }; });
  await assert.rejects(f.call('merge'), /workerAttempt .*required; PR stays open/);
  assert.equal(merges(f), 0); assert.equal(f.read().merged, false);
});

test('AE3 an unfinished retire plan refuses the merge; retry and merge serialize in both orders', async t => {
  const f = fixture(t);
  manage(f, 1);
  const plan = path.join(f.root, 'consumed/MONO-423-a1/retire-plan.json');
  atomicJson(plan, { issue: 'MONO-423', attempt: 1 });
  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /unfinished retire plan; PR stays open/);
  fs.rmSync(plan);
  // Merge first: retry then refuses and the entry stays.
  await f.call('merge', { workerAttempt: 1 });
  const refused = retire(f, 1, 'retry');
  assert.equal(refused.status, 2); assert.match(refused.stdout, /снятие не завершено: retry: deploy run a{40} is merged/);
  assert.equal(readJson(path.join(f.root, 'workers.json'))['MONO-423'].attempt, 1);
  // Retry first: the merge of that attempt then refuses.
  const g = fixture(t);
  manage(g, 1);
  assert.equal(retire(g, 1, 'retry').status, 0);
  await assert.rejects(g.call('merge', { workerAttempt: 1 }), /attempt 1 is retired/);
  assert.equal(g.read().merged, false);
});

test('AE4 retry refuses an open or merged deploy run; a superseded unmerged run does not count', async t => {
  const f = fixture(t);
  manage(f, 1);
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /merge refused/);
  let r = retire(f, 1, 'retry');
  assert.equal(r.status, 2); assert.match(r.stdout, /retry: deploy run a{40} is open/);
  // A new head on the same PR supersedes the unmerged run; its own merge stops before any run file (red check).
  manage(f, 1, { head: F });
  f.request.head = F; f.request.certificate = cert(F);
  f.mutate(s => { s.head = F; s.checks[0].conclusion = 'FAILURE'; s.checks[0].checkSuite.commit.oid = F; });
  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /checks/);
  assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).supersededBy, F);
  assert.ok(!fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)));
  r = retire(f, 1, 'retry');
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /a1 retired \(retry\)/);
});

test('AE4 closeout: only the closed run of the confirmed Ship head, with --closeout; a closed run without targets passes', async t => {
  const f = fixture(t);
  manage(f, 1);
  f.mutate(s => { s.files = [{ filename: 'docs/a.md' }]; });
  await f.call('merge', { workerAttempt: 1 });
  let r = retire(f, 1, 'closeout');
  assert.equal(r.status, 2); assert.match(r.stdout, /not closed with an outcome/);
  const noLink = spawnSync(process.execPath, [retireScript, '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--mode', 'closeout'], { encoding: 'utf8', env: { ...process.env, MONO_HOUSEKEEP_BACKGROUND: '0' } });
  assert.equal(noLink.status, 1);
  assert.equal((await f.call('outcome')).noTargets, true);
  r = retire(f, 1, 'closeout');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const receipt = readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json'));
  assert.equal(receipt.deployHead, H); assert.equal(receipt.links.closeout, 'https://linear.app/example/issue/MONO-423#comment-x');
  assert.ok(receipt.deployRun.closedAt);
});

const deployCliScript = fileURLToPath(new URL('./deploy.mjs', import.meta.url));
const extractHintCommands = stdout => [...stdout.matchAll(/`([^`]+)`/gu)].map(match => match[1]);
const runHintCommand = (f, command) => spawnSync('/bin/sh', ['-c', command], {
  encoding: 'utf8',
  env: { ...process.env, PATH: `${f.root}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` },
});

test('MONO-603 direct merge outside mono:deploy with matching Ship head: retire hints ready backfill commands, backfill succeeds, closeout retires cleanly', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const entry = manage(f, 1);
  const workersFile = path.join(f.root, 'workers.json');
  atomicJson(workersFile, { ...readJson(workersFile), 'MONO-423': { ...entry, config: f.config } });
  f.mutate(s => { s.merged = true; s.head = H; s.merge = M; });

  const refused = retire(f, 1, 'closeout');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /the deploy run of the Ship head a{40} is absent/u);
  assert.match(refused.stdout, /нет записи выкладки для коммита Ship/u);
  assert.doesNotMatch(refused.stdout, /<config-file>|<owner\/repo>/u);
  const commands = extractHintCommands(refused.stdout);
  assert.equal(commands.length, 2, `expected merge + outcome commands in: ${refused.stdout}`);
  assert.match(commands[0], /deploy\.mjs merge .*--already-merged$/u);
  assert.match(commands[1], /deploy\.mjs outcome /u);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${H}.json`)), false);
  assert.equal(readJson(workersFile)['MONO-423']?.attempt, 1);

  const merged = runHintCommand(f, commands[0]);
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  assert.equal(JSON.parse(merged.stdout).state, 'merged');
  assert.equal(JSON.parse(merged.stdout).merge, M);
  assert.equal(merges(f), 0, 'backfill must never call gh pr merge');
  assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).merge, M);

  const closed = runHintCommand(f, commands[1]);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const outcome = JSON.parse(closed.stdout);
  assert.equal(outcome.state, 'closed');
  assert.equal(outcome.outcome, 'влито, ждёт выпуска');

  const done = retire(f, 1, 'closeout');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /a1 retired \(closeout\)/u);
  const receipt = readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json'));
  assert.equal(receipt.deployHead, H);
  assert.equal(receipt.deployRun.merge, M);
  assert.ok(receipt.deployRun.closedAt);
  assert.equal(readJson(workersFile)['MONO-423'], undefined);
});

test('MONO-603 direct merge with different head than Ship certificate: deploy refuses with reason and writes no deploy run', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const entry = manage(f, 1);
  const workersFile = path.join(f.root, 'workers.json');
  atomicJson(workersFile, { ...readJson(workersFile), 'MONO-423': { ...entry, config: f.config } });
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; });

  const refused = retire(f, 1, 'closeout');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  const [mergeCmd, outcomeCmd] = extractHintCommands(refused.stdout);
  assert.ok(mergeCmd && outcomeCmd);

  const badMerge = runHintCommand(f, mergeCmd);
  assert.equal(badMerge.status, 1, badMerge.stdout + badMerge.stderr);
  assert.match(badMerge.stderr, new RegExp(`head changed: merged PR #1 has head ${F}, Ship certificate has ${H}`, 'u'));
  assert.equal(merges(f), 0);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${H}.json`)), false);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);

  const badOutcome = runHintCommand(f, outcomeCmd);
  assert.equal(badOutcome.status, 1);
  assert.match(badOutcome.stderr, /merged run required/u);

  const stillRefused = retire(f, 1, 'closeout');
  assert.equal(stillRefused.status, 2);
  assert.equal(readJson(workersFile)['MONO-423']?.attempt, 1);
});

test('MONO-603 backfill guards: open PR never merges, missing --already-merged refuses, unclosed run hints outcome only, legacy config placeholder and config mismatch guard', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const entry = manage(f, 1);
  const workersFile = path.join(f.root, 'workers.json');
  const runCli = args => spawnSync(process.execPath, [deployCliScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
  });

  // Legacy entry without entry.config: hint shows --config placeholder, passing --config works.
  let r = retire(f, 1, 'closeout');
  assert.equal(r.status, 2);
  assert.match(r.stdout, /--config <config-file>/u);

  // Merge without --already-merged refuses before touching GitHub.
  let res = runCli(['merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--config', f.config]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /requires --already-merged/u);
  assert.equal(f.read().calls.length, 0);

  // --already-merged on an open PR refuses without merging or writing a run.
  res = runCli(['merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--config', f.config, '--already-merged']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /PR #1 is not merged yet/u);
  assert.equal(merges(f), 0);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${H}.json`)), false);

  // --already-merged is rejected on outcome.
  res = runCli(['outcome', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--config', f.config, '--already-merged']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--already-merged is valid only with merge/u);

  // Recorded entry.config refuses a conflicting --config override.
  atomicJson(workersFile, { ...readJson(workersFile), 'MONO-423': { ...entry, config: f.config } });
  const otherConfig = path.join(f.root, 'other-config.json');
  fs.writeFileSync(otherConfig, fs.readFileSync(f.config, 'utf8'));
  res = runCli(['merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--config', otherConfig, '--already-merged']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /differs from recorded attempt config/u);

  // Merged-but-unclosed run: retire hints only outcome, and running it unlocks closeout.
  // Ordinary pack merge closes immediately; simulate a legacy merged-but-unclosed run to verify the outcome-only hint.
  f.mutate(s => { s.merged = true; s.head = H; s.merge = M; });
  res = runCli(['merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--already-merged']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(JSON.parse(res.stdout).closed, true);
  f.editRun(run => { delete run.closedAt; delete run.outcome; });
  r = retire(f, 1, 'closeout');
  assert.equal(r.status, 2);
  assert.match(r.stdout, /not closed with an outcome/u);
  const outcomeOnly = extractHintCommands(r.stdout);
  assert.equal(outcomeOnly.length, 1);
  assert.match(outcomeOnly[0], /deploy\.mjs outcome /u);
  assert.doesNotMatch(outcomeOnly[0], /--already-merged/u);
  const closed = runHintCommand(f, outcomeOnly[0]);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  assert.equal(retire(f, 1, 'closeout').status, 0);

  // Retired attempt refuses backfill.
  res = runCli(['merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--already-merged']);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /attempt 1 is retired/u);
});

test('MONO-603 checkMode + deploy.mjs CLI end-to-end (including space in root path, head mismatch, and unclosed run)', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const spacedRoot = path.join(f.root, 'state root');
  fs.mkdirSync(spacedRoot, { recursive: true });
  const spaced = { ...f, root: spacedRoot, request: { ...f.request, root: spacedRoot } };
  const entry = manage(spaced, 1);
  const workersFile = path.join(spacedRoot, 'workers.json');
  const updatedEntry = { ...entry, config: f.config };
  atomicJson(workersFile, { ...readJson(workersFile), 'MONO-423': updatedEntry });

  // 1. Direct merge with different head -> checkMode hints ready commands, deploy refuses with reason and writes no run.
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; });
  const closeoutOpts = { root: spacedRoot, issue: 'MONO-423', attempt: 1, mode: 'closeout', closeout: 'https://linear.app/example/issue/MONO-423#comment-x', repair: null };
  let hintError;
  assert.throws(() => checkMode(closeoutOpts, updatedEntry), error => { hintError = error.message; return true; });
  assert.match(hintError, /the deploy run of the Ship head a{40} is absent/u);
  assert.match(hintError, /нет записи выкладки для коммита Ship/u);
  const [mergeCmd, outcomeCmd] = extractHintCommands(hintError);
  assert.ok(mergeCmd.includes(`'${spacedRoot}'`), `expected quoted spaced root in: ${mergeCmd}`);
  assert.doesNotMatch(mergeCmd, /<config-file>|<owner\/repo>/u);

  const badMerge = runHintCommand(f, mergeCmd);
  assert.equal(badMerge.status, 1, badMerge.stdout + badMerge.stderr);
  assert.match(badMerge.stderr, new RegExp(`head changed: merged PR #1 has head ${F}, Ship certificate has ${H}`, 'u'));
  assert.equal(merges(f), 0);
  assert.equal(fs.existsSync(path.join(spacedRoot, 'landing/deploy', `${H}.json`)), false);
  assert.equal(fs.existsSync(path.join(spacedRoot, 'landing/deploy', `${F}.json`)), false);

  // 2. Open PR -> --already-merged refuses without calling gh pr merge or creating a run.
  f.mutate(s => { s.merged = false; s.head = H; });
  const openMerge = runHintCommand(f, mergeCmd);
  assert.equal(openMerge.status, 1, openMerge.stdout + openMerge.stderr);
  assert.match(openMerge.stderr, /PR #1 is not merged yet/u);
  assert.equal(merges(f), 0);
  assert.equal(fs.existsSync(path.join(spacedRoot, 'landing/deploy', `${H}.json`)), false);

  // 3. Direct merge with matching Ship head -> hinted merge records and closes ordinary pack run; legacy unclosed run still hints outcome only.
  f.mutate(s => { s.merged = true; s.head = H; s.merge = M; });
  const goodMerge = runHintCommand(f, mergeCmd);
  assert.equal(goodMerge.status, 0, goodMerge.stdout + goodMerge.stderr);
  assert.equal(JSON.parse(goodMerge.stdout).state, 'merged');
  assert.equal(JSON.parse(goodMerge.stdout).closed, true);
  assert.equal(merges(f), 0);
  assert.equal(checkMode(closeoutOpts, updatedEntry).head, H);

  const spacedRunFile = path.join(spacedRoot, 'landing/deploy', `${H}.json`);
  const reopenedRun = readJson(spacedRunFile);
  delete reopenedRun.closedAt; delete reopenedRun.outcome;
  atomicJson(spacedRunFile, reopenedRun);

  let unclosedError;
  assert.throws(() => checkMode(closeoutOpts, updatedEntry), error => { unclosedError = error.message; return true; });
  assert.match(unclosedError, /not closed with an outcome/u);
  const outcomeOnly = extractHintCommands(unclosedError);
  assert.equal(outcomeOnly.length, 1);
  assert.equal(outcomeOnly[0], outcomeCmd);

  const closed = runHintCommand(f, outcomeOnly[0]);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  assert.equal(JSON.parse(closed.stdout).outcome, 'влито, ждёт выпуска');

  const verdict = checkMode(closeoutOpts, updatedEntry);
  assert.equal(verdict.head, H);
  assert.equal(verdict.run.merge, M);
  assert.equal(verdict.run.outcome, 'влито, ждёт выпуска');
  assert.ok(verdict.run.closedAt);

  // 4. Conflicting --config and missing --already-merged refuse cleanly.
  const runCli = args => spawnSync(process.execPath, [deployCliScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
  });
  const missingFlag = runCli(['merge', '--root', spacedRoot, '--issue', 'MONO-423', '--attempt', '1']);
  assert.equal(missingFlag.status, 1);
  assert.match(missingFlag.stderr, /requires --already-merged/u);

  const otherConfig = path.join(f.root, 'other-config.json');
  fs.writeFileSync(otherConfig, fs.readFileSync(f.config, 'utf8'));
  const wrongConfig = runCli(['merge', '--root', spacedRoot, '--issue', 'MONO-423', '--attempt', '1', '--config', otherConfig, '--already-merged']);
  assert.equal(wrongConfig.status, 1);
  assert.match(wrongConfig.stderr, /differs from recorded attempt config/u);

  const wrongRepo = runCli(['merge', '--root', spacedRoot, '--issue', 'MONO-423', '--attempt', '1', '--repo', 'other/repo', '--already-merged']);
  assert.equal(wrongRepo.status, 1);
  assert.match(wrongRepo.stderr, /differs from recorded attempt repo/u);
});

test('MONO-603 round-1 regressions: pins.shipRepo mismatch, foreign PR run on same head, and release=true pack run cannot close without packResult', async t => {
  // 1. pins.shipRepo points to upstream/product while Ship certificate names test/product -> both checkMode and deploy CLI refuse.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    const entry = manage(f, 1);
    const pinsFile = path.join(f.root, 'dispatch/MONO-423-a1/pins.json');
    atomicJson(pinsFile, { shipRepo: 'upstream/product', release: false });
    const updatedEntry = { ...entry, config: f.config, pins: { file: pinsFile, digest: sha256File(pinsFile) } };
    atomicJson(path.join(f.root, 'workers.json'), { 'MONO-423': updatedEntry });
    f.mutate(s => { s.merged = true; s.head = H; s.merge = M; });

    const closeoutOpts = { root: f.root, issue: 'MONO-423', attempt: 1, mode: 'closeout', closeout: 'https://linear.app/example/issue/MONO-423#comment-x', repair: null };
    assert.throws(() => checkMode(closeoutOpts, updatedEntry), /ship report repository mismatch/u);
    const res = spawnSync(process.execPath, [deployCliScript, 'merge', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1', '--already-merged'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /ship report repository mismatch/u);
    assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${H}.json`)), false);
  }

  // 2. Ship certificate is for open PR #1, while an unclosed deploy run exists for PR #2 with the same SHA and Issue ->
  //    checkMode refuses without hinting outcome, and deploy outcome refuses without closing PR #2.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    const entry = manage(f, 1);
    const updatedEntry = { ...entry, config: f.config };
    atomicJson(path.join(f.root, 'workers.json'), { 'MONO-423': updatedEntry });
    const pr2Cert = cert(H).replace('/pull/1', '/pull/2');
    f.mutate(s => { s.prs = { 1: { head: H, merged: false, merge: M }, 2: { head: H, merged: true, merge: M } }; });
    await f.call('merge', { certificate: pr2Cert, packRelease: true });
    const runPath = path.join(f.root, 'landing/deploy', `${H}.json`);
    assert.equal(readJson(runPath).pr, 2);
    assert.equal(readJson(runPath).closedAt, undefined);

    const closeoutOpts = { root: f.root, issue: 'MONO-423', attempt: 1, mode: 'closeout', closeout: 'https://linear.app/example/issue/MONO-423#comment-x', repair: null };
    let mismatchMsg = '';
    assert.throws(() => checkMode(closeoutOpts, updatedEntry), error => { mismatchMsg = error.message; return true; });
    assert.match(mismatchMsg, /belongs to test\/product PR #2, not Ship certificate test\/product PR #1/u);
    assert.equal(extractHintCommands(mismatchMsg).length, 0, 'must not hint outcome for a foreign PR run');

    const res = spawnSync(process.execPath, [deployCliScript, 'outcome', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /run belongs to another PR \(#2, Ship (?:report|certificate) is PR #1\)/u);
    assert.equal(readJson(runPath).closedAt, undefined, 'PR #2 run must remain unclosed');
  }

  // 3. Release attempt (release=true) whose Workbench check stopped stays open: checkMode must not hint bare outcome,
  //    and bare deploy outcome without packResult must stay stopped and never close as «влито, ждёт выпуска».
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    atomicJson(f.config, { ...readJson(f.config), projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
    const entry = manage(f, 1);
    const pinsFile = path.join(f.root, 'dispatch/MONO-423-a1/pins.json');
    atomicJson(pinsFile, { shipRepo: 'test/product', release: true });
    const updatedEntry = { ...entry, config: f.config, pins: { file: pinsFile, digest: sha256File(pinsFile) } };
    atomicJson(path.join(f.root, 'workers.json'), { 'MONO-423': updatedEntry });
    f.mutate(s => { s.merged = true; s.head = H; s.merge = M; s.tags = { 'v0.2.0': M }; });

    await f.call('merge', { workerAttempt: 1 });
    const places = ['.claude', '.claude-second', '.codex'].map(place => ({ place, expected: '0.2.0', actual: '0.2.0', verified: true }));
    const stoppedWb = await f.call('outcome', { packResult: { outcome: 'installed', places } });
    assert.equal(stoppedWb.state, 'stopped');
    assert.equal(f.savedRun().closedAt, undefined);

    const closeoutOpts = { root: f.root, issue: 'MONO-423', attempt: 1, mode: 'closeout', closeout: 'https://linear.app/example/issue/MONO-423#comment-x', repair: null };
    let releaseMsg = '';
    assert.throws(() => checkMode(closeoutOpts, updatedEntry), error => { releaseMsg = error.message; return true; });
    assert.match(releaseMsg, /релизного PR/u);
    assert.doesNotMatch(releaseMsg, /deploy\.mjs outcome --root/u, 'must not hint bare attempt outcome for release=true');

    const bareOutcome = spawnSync(process.execPath, [deployCliScript, 'outcome', '--root', f.root, '--issue', 'MONO-423', '--attempt', '1'], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(bareOutcome.status, 0, bareOutcome.stdout + bareOutcome.stderr);
    const parsed = JSON.parse(bareOutcome.stdout);
    assert.equal(parsed.state, 'stopped');
    assert.equal(parsed.open, true);
    assert.equal(parsed.outcome, null);
    assert.equal(f.savedRun().closedAt, undefined, 'release run must not close without packResult');

    // Even if a release run was manually closed as «влито, ждёт выпуска», checkMode still refuses closeout.
    f.editRun(run => { run.closedAt = Date.now(); run.outcome = { outcome: 'влито, ждёт выпуска', targets: [{ target: 0, outcome: 'влито, ждёт выпуска' }] }; });
    assert.throws(() => checkMode(closeoutOpts, updatedEntry), /cannot close out with «влито, ждёт выпуска»/u);

    // Multi-target legacy release run (pack + none): top-level «выкатили, не проверено» must not hide pack's «влито, ждёт выпуска».
    f.editRun(run => {
      run.targets = [
        { key: 'pack0', index: 0, recipe: { kind: 'pack' }, checks: [] },
        { key: 'none1', index: 1, recipe: { kind: 'none', paths: ['src/**'], reason: 'manual' }, checks: [] },
      ];
      run.outcome = {
        outcome: 'выкатили, не проверено',
        targets: [
          { target: 1, outcome: 'выкатили, не проверено' },
          { target: 0, outcome: 'влито, ждёт выпуска' },
        ],
      };
    });
    assert.throws(() => checkMode(closeoutOpts, updatedEntry), /pack release target 0 .*cannot close out with «влито, ждёт выпуска»/u);

    // Once the pack target itself is verified installed, closeout passes even if a sibling none target is unverified.
    f.editRun(run => {
      run.outcome.targets = [
        { target: 1, outcome: 'выкатили, не проверено' },
        { target: 0, outcome: 'выкатили и проверили' },
      ];
    });
    assert.equal(checkMode(closeoutOpts, updatedEntry).head, H);
  }
});

test('AE4 rolled back web target: no outcome refuses, closeout needs --repair matching the rollback record, record kept; no record refuses', async t => {
  const f = fixture(t);
  manage(f, 1);
  // badNew with the attempt number on the merge: a red new build, rollback with a repair Issue.
  f.mutate(s => { s.healthByCommit = {}; s.health = 1; });
  await f.call('merge', { workerAttempt: 1 });
  f.mutate(s => { s.domain = s.deployments.new; s.project.latestDeployments = [s.deployments.new]; });
  await f.call('prove'); f.mutate(s => { s.health = 0; });
  for (const attempt of [1, 2]) await f.check('quick', 'red', 'new', 'browser', attempt);
  await f.check('quick', 'green', 'old');
  await f.call('rollback', { repairIssue: 'MONO-424' });
  let r = retire(f, 1, 'closeout', ['--repair', 'MONO-424']);
  assert.equal(r.status, 2); assert.match(r.stdout, /not closed with an outcome/);
  assert.equal((await f.call('outcome')).outcome, 'откатили');
  const record = f.rbFile(), before = fs.readFileSync(record, 'utf8');
  r = retire(f, 1, 'closeout');
  assert.equal(r.status, 2); assert.match(r.stdout, /--repair <KEY> of the repair Issue required/);
  r = retire(f, 1, 'closeout', ['--repair', 'MONO-999']);
  assert.equal(r.status, 2); assert.match(r.stdout, /names repair MONO-424, not MONO-999/);
  const away = `${record}.away`; fs.renameSync(record, away);
  r = retire(f, 1, 'closeout', ['--repair', 'MONO-424']);
  assert.equal(r.status, 2); assert.match(r.stdout, /no rollback record of target 0/);
  fs.renameSync(away, record);
  r = retire(f, 1, 'closeout', ['--repair', 'MONO-424']);
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /repair MONO-424/);
  assert.equal(readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json')).repair, 'MONO-424');
  assert.equal(fs.readFileSync(record, 'utf8'), before, 'the rollback record is untouched while the repair is open');
});

test('AE4 rolled back pack release: closeout refuses without --repair and retires with it; no rollback record needed', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  manage(f, 1);
  await f.call('merge', { workerAttempt: 1, packRelease: true });
  const out = await f.call('outcome', { packResult: { outcome: 'rolled-back', places: [{ place: 'test-profile', verified: true, expected: '0.2.0', actual: '0.1.0' }] } });
  assert.equal(out.outcome, 'откатили');
  assert.ok(!fs.existsSync(path.join(f.root, 'landing/rollback')));
  let r = retire(f, 1, 'closeout');
  assert.equal(r.status, 2); assert.match(r.stdout, /--repair/);
  r = retire(f, 1, 'closeout', ['--repair', 'MONO-424']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json')).rolledBack.map(row => row.kind), ['pack']);
});

// MONO-529 review 3 (P1 1): only a confirmed merge advances qa/state.json, and it always does. A failed write of the
// state (one rename refused) does not report the merge and keeps the run from closing; the next merge call advances
// it. A lost merge answer is repaired by the call through the already merged PR. A merge command that answered but
// never merged writes no mergedAt.
test('MONO-529 review 3: a confirmed merge advances the state revision on every path, an unconfirmed one never', async t => {
  const stateFile = f => path.join(f.root, 'qa/state.json'), state = f => JSON.parse(fs.readFileSync(stateFile(f)));
  // Write failure: one refused rename of qa/state.json.
  const f = fixture(t); qaGate(f, 'MONO-423', H, { green: true });
  let refuse = 1; const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (refuse && String(to).endsWith(path.join('qa', 'state.json'))) { refuse--; throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' }); } return rename(from, to); });
  await assert.rejects(f.call('merge'), /merge confirmed, qa\/state.json not advanced \(EIO/);
  assert.deepEqual([f.read().merged, state(f).revision], [true, undefined]);
  await assert.rejects(f.call('outcome'), /merge not recorded in qa\/state.json; repeat merge/);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(state(f).revision, 1);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(state(f).revision, 1, 'advanced once per merge');
  // Lost merge answer: the PR merged, gh failed; the retry through the merged PR advances the state.
  const g = fixture(t); qaGate(g, 'MONO-423', H, { green: true });
  g.mutate(s => { s.mergeLost = true; });
  await assert.rejects(g.call('merge'), /connection reset/);
  assert.deepEqual([g.read().merged, state(g).revision], [true, undefined]);
  assert.equal((await g.call('merge')).state, 'merged');
  assert.equal(state(g).revision, 1);
  // A merge command that answered without merging: no mergedAt and no revision until GitHub confirms the merge.
  const h = fixture(t); fs.mkdirSync(path.join(h.root, 'qa'), { recursive: true });
  fs.writeFileSync(stateFile(h), JSON.stringify({ tasks: { 'MONO-423': { head: H, project: 'p' } },
    projects: { p: { issues: [{ issue: 'MONO-423', head: H, statusType: 'started', mergedAt: null, labels: [] }] } } }));
  h.mutate(s => { s.mergeNoop = true; });
  await assert.rejects(h.call('merge'), /merge not confirmed/);
  assert.deepEqual([state(h).projects.p.issues[0].mergedAt, state(h).revision], [null, undefined]);
  h.mutate(s => { s.merged = true; });
  assert.equal((await h.call('merge')).state, 'merged');
  assert.deepEqual([state(h).projects.p.issues[0].mergedAt, state(h).revision], [new Date(T).toISOString(), 1]);
});

// MONO-529 review 3 (P1 7, old path): with `beforeMerge: false` the closeout gets the rows of each finished pass. A green
// task pass with a successor reaches the outcome while the project pass of the same build has no report yet.
test('MONO-529 review 3: an ungated outcome keeps the finished task rows while the project pass waits', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }), dir = path.dirname(gate);
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = false; fs.writeFileSync(f.config, JSON.stringify(cfg));
  const report = path.join(dir, 'task-report.json');
  const qaCert = JSON.parse(JSON.parse(fs.readFileSync(report)).certificate.replace(/^mono-qa certificate\n/, ''));
  qaCert.bugs = [{ id: 'S1', class: 'successor', why: 'copy', summary: 'label typo' }];
  fs.writeFileSync(report, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(qaCert) }));
  // This task is the project's last build; its project pass is saved but not reported.
  fs.writeFileSync(path.join(f.root, 'qa/state.json'), JSON.stringify({ tasks: { 'MONO-423': { head: H, project: 'p' }, 'MONO-500': { head: OLD, project: 'p' } },
    projects: { p: { issues: [{ issue: 'MONO-423', head: H, statusType: 'started', mergedAt: null, labels: [] },
      { issue: 'MONO-500', head: OLD, statusType: 'completed', mergedAt: '2026-11-01T00:00:00Z', labels: [] }] } } }));
  fs.writeFileSync(path.join(dir, 'project-expected.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(dir, 'task-expected.json'))), scope: 'project' }));
  assert.equal((await f.call('merge')).state, 'merged');
  const saved = JSON.parse(fs.readFileSync(gate));
  assert.deepEqual([saved.tester.state, saved.tester.finished, saved.tester.scopes],
    ['waiting', false, { task: { state: 'passed', finished: true }, project: { state: 'waiting', finished: false } }]);
  await f.call('prove');
  const out = await f.call('outcome');
  assert.deepEqual([out.qa.tester, out.qa.scopes, out.qa.lists.separate.map(row => `${row.scope}:${row.bug}`), out.qa.lists.standGap.map(row => row.item)],
    ['waiting', { task: 'passed', project: 'waiting' }, ['task:S1'], ['L-EMPTY']]);
});

// MONO-529 review 3 round 1 (Codex, P1): a gated merge whose state write failed keeps its run open, and its owed
// advance (run qaRevision null) holds every later gated merge on that root until its own merge call is repeated.
// MONO-529 review 4: only a gated merge owes it; an ungated one never does (see «owes no state advance»).
test('MONO-529 review 3: an owed state advance of a gated merge holds the next gated merge', async t => {
  const f = fixture(t), state = () => JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json')));
  qaGate(f, 'MONO-423', H, { green: true });
  let refuse = 1; const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (refuse && String(to).endsWith(path.join('qa', 'state.json'))) { refuse--; throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' }); } return rename(from, to); });
  await assert.rejects(f.call('merge'), /qa\/state.json not advanced/);
  assert.equal(f.savedRun().qaRevision, null);
  // The next task is gated and green, but the earlier merge is not in qa/state.json yet.
  const toHead = (head, issue, merged) => {
    f.request.head = head; f.request.issue = issue; f.request.certificate = cert(head, issue);
    f.mutate(s => { s.head = head; s.merged = merged; s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F, 'MONO-424', false); qaGate(f, 'MONO-424', F, { green: true });
  const held = await f.call('merge');
  assert.deepEqual([held.state, f.read().merged], ['blocked', false]);
  assert.match(held.reason, /merge of MONO-423 \(a{40}\) is not recorded in qa\/state.json; repeat its deploy merge/);
  // Repeating the earlier merge call records it and lets its run close; the gated merge then goes ahead.
  const revision = state().revision ?? 0;
  toHead(H, 'MONO-423', true);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(state().revision, revision + 1);
  await f.call('prove'); assert.equal((await f.call('outcome')).state, 'closed');
  toHead(F, 'MONO-424', false);
  assert.equal((await f.call('merge')).state, 'merged');
});

// MONO-529 review 3 round 2 (Codex): repaying an owed state advance is all a repeated merge call of a recorded merge
// does, so a rollback since (only its repair Issue may merge) never blocks it; a recipe removed after a lost merge answer
// still lets the retry advance an existing state; an invalid gated recipe keeps its structured refusal.
test('MONO-529 review 3: an owed advance is repaid past a rollback, without a recipe, and an invalid recipe still refuses as before', async t => {
  const f = fixture(t), state = g => JSON.parse(fs.readFileSync(path.join(g.root, 'qa/state.json')));
  qaGate(f, 'MONO-423', H, { green: true });
  let refuse = 1; const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (refuse && String(to).endsWith(path.join('qa', 'state.json'))) { refuse--; throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' }); } return rename(from, to); });
  // A gated merge owes the advance; the new build is bad and production is rolled back before the debt is repaid.
  f.mutate(s => { s.healthByCommit = {}; s.health = 1; });
  await assert.rejects(f.call('merge'), /qa\/state.json not advanced/); assert.equal(f.savedRun().qaRevision, null);
  f.mutate(s => { s.domain = s.deployments.new; s.project.latestDeployments = [s.deployments.new]; }); await f.call('prove'); f.mutate(s => { s.health = 0; });
  for (const attempt of [1, 2]) await f.check('quick', 'red', 'new', 'browser', attempt);
  await f.check('quick', 'green', 'old');
  await f.call('rollback', { repairIssue: 'MONO-424' });
  await assert.rejects(f.call('outcome'), /merge not recorded in qa\/state.json; repeat merge/);
  assert.equal((await f.call('merge')).state, 'merged', 'the rollback does not block repaying the debt');
  assert.deepEqual([typeof f.savedRun().qaRevision, state(f).revision], ['number', 1]);
  // Lost merge answer, then the QA recipe is removed: the existing state is still advanced.
  const g = fixture(t); qaGate(g, 'MONO-423', H, { green: true });
  g.mutate(s => { s.mergeLost = true; });
  await assert.rejects(g.call('merge'), /connection reset/);
  const cfg = JSON.parse(fs.readFileSync(g.config)); delete cfg.qa; fs.writeFileSync(g.config, JSON.stringify(cfg));
  assert.equal((await g.call('merge')).state, 'merged');
  assert.equal(state(g).revision, 1);
  // A gated product with an invalid recipe gets the blocked answer it got before.
  const h = fixture(t); const bad = JSON.parse(fs.readFileSync(h.config)); bad.qa.beforeMerge = true; delete bad.qa.start; fs.writeFileSync(h.config, JSON.stringify(bad));
  const refused = await h.call('merge');
  assert.deepEqual([refused.state, refused.qa], ['blocked', 'failed']); assert.match(refused.reason, /start is required/);
});

// MONO-529 Greptile on #405: repaying an owed state advance skips the QA and rollback checks but still does the landing
// work of the merge (the main check here), before it answers merged.
test('MONO-529 Greptile: repaying an owed advance still runs the landing check', async t => {
  const f = fixture(t, [{ kind: 'pack' }]); qaGate(f, 'MONO-423', H, { green: true });
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.landing = { validation: { check: 'validate', timeoutSec: 1 } }; fs.writeFileSync(f.config, JSON.stringify(cfg));
  let refuse = 1; const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (refuse && String(to).endsWith(path.join('qa', 'state.json'))) { refuse--; throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' }); } return rename(from, to); });
  await assert.rejects(f.call('merge'), /qa\/state.json not advanced/);
  assert.deepEqual([f.read().merged, f.savedRun().qaRevision, f.savedRun().landing ?? null], [true, null, null]);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(typeof f.savedRun().qaRevision, 'number');
  assert.equal(f.savedRun().landing.sha, M, 'the main check of the merge commit ran on the repaying call');
});

// MONO-529 Greptile on #405: GitHub's merge fact and the state advance come before the state mutex is released, so a
// host state write tried while Deploy confirms the merge waits and cannot land a snapshot older than the advance.
test('MONO-529 Greptile: the merge is confirmed and the state advanced under the state mutex', async t => {
  const f = fixture(t); qaGate(f, 'MONO-423', H, { green: true });
  const stateFile = path.join(f.root, 'qa/state.json'), stale = path.join(f.root, 'stale.json');
  fs.copyFileSync(stateFile, stale);
  f.mutate(s => { s.probeScript = probeScript; s.probeOnConfirm = { kind: 'state-write', root: f.root, source: stale, target: stateFile }; });
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(f.read().confirmProbe, 'held', 'the state write tried during the confirmation was refused');
  assert.equal(JSON.parse(fs.readFileSync(stateFile)).revision, 1);
});

// MONO-529 review 4: helpers for a project build whose final task is MONO-423 and whose earlier task MONO-500 merged.
const ungatedConfig = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = false; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
const qaCertOf = file => JSON.parse(JSON.parse(fs.readFileSync(file)).certificate.replace(/^mono-qa certificate\n/, ''));
const writeCert = (file, value) => fs.writeFileSync(file, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(value) }));
function projectBuild(f, gate) {
  const dir = path.dirname(gate), build = [{ issue: 'MONO-423', head: H }, { issue: 'MONO-500', head: OLD }];
  fs.writeFileSync(path.join(f.root, 'qa/state.json'), JSON.stringify({
    tasks: { 'MONO-423': { head: H, project: 'p' }, 'MONO-500': { head: OLD, project: 'p' } },
    projects: { p: { issues: [{ issue: 'MONO-423', head: H, statusType: 'started', mergedAt: null, labels: [] },
      { issue: 'MONO-500', head: OLD, statusType: 'completed', mergedAt: '2026-11-01T00:00:00Z', labels: [] }] } } }));
  const expected = { ...JSON.parse(fs.readFileSync(path.join(dir, 'task-expected.json'))), scope: 'project', project: 'p', build };
  fs.writeFileSync(path.join(dir, 'project-expected.json'), JSON.stringify(expected));
  writeCert(path.join(dir, 'project-report.json'), { ...qaCertOf(path.join(dir, 'task-report.json')), scope: 'project', project: 'p', build,
    bugs: [{ id: 'B2', class: 'successor', why: 'copy', summary: 'project label typo' }] });
}
// A later refresh adds an unmerged task to the project: MONO-423 is no longer its final build.
const addIssue = f => {
  const file = path.join(f.root, 'qa/state.json'), state = JSON.parse(fs.readFileSync(file));
  state.projects.p.issues.push({ issue: 'MONO-501', head: F, statusType: 'started', mergedAt: null, labels: [] });
  state.tasks['MONO-501'] = { head: F, project: 'p' };
  const copy = path.join(f.root, 'refresh.json'); fs.writeFileSync(copy, JSON.stringify(state));
  const cli = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'state-write', '--root', f.root, '--file', copy, '--expect', String(state.revision ?? 0)], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
};
const separateOf = rows => rows.map(row => `${row.scope}:${row.bug}`).sort();

// MONO-529 review 4 (P1 2): a repeated merge never reclassifies a merged head's gate.json: a project successor of the
// confirmed record stays after a refresh made the head task-only, ungated and after a lost merge answer alike.
test('MONO-529 review 4: a merge retry keeps the finished rows of the confirmed gate.json', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }); ungatedConfig(f); projectBuild(f, gate);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.deepEqual(separateOf(JSON.parse(fs.readFileSync(gate)).lists.separate), ['project:B2']);
  addIssue(f);
  assert.equal((await f.call('merge')).state, 'merged');
  const kept = JSON.parse(fs.readFileSync(gate));
  assert.deepEqual([separateOf(kept.lists.separate), kept.tester.scopes.project.finished], [['project:B2'], true]);
  await f.call('prove');
  assert.deepEqual(separateOf((await f.call('outcome')).qa.lists.separate), ['project:B2']);
  // Gated: GitHub merged, the CLI lost the answer; a refresh lands before the retry.
  const g = fixture(t), gated = qaGate(g, 'MONO-423', H, { green: true }); projectBuild(g, gated);
  g.mutate(s => { s.mergeLost = true; });
  await assert.rejects(g.call('merge'), /connection reset/);
  assert.deepEqual(separateOf(JSON.parse(fs.readFileSync(gated)).lists.separate), ['project:B2']);
  addIssue(g);
  assert.equal((await g.call('merge')).state, 'merged');
  const after = JSON.parse(fs.readFileSync(gated));
  assert.deepEqual([after.state, separateOf(after.lists.separate)], ['passed', ['project:B2']]);
  await g.call('prove');
  assert.deepEqual(separateOf((await g.call('outcome')).qa.lists.separate), ['project:B2']);
});

// MONO-529 review 4 (P1 2): a report published between an ungated merge and its outcome reaches the outcome by itself.
test('MONO-529 review 4: outcome picks up a report published after an ungated merge', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }); ungatedConfig(f);
  const report = path.join(path.dirname(gate), 'task-report.json'), qaCert = qaCertOf(report);
  qaCert.bugs = [{ id: 'S1', class: 'successor', why: 'copy', summary: 'label typo' }];
  fs.rmSync(report);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(gate)).tester.state, 'waiting');
  writeCert(report, qaCert);
  await f.call('prove');
  const out = await f.call('outcome');
  assert.deepEqual([out.qa.tester, separateOf(out.qa.lists.separate)], ['passed', ['task:S1']]);
});

// MONO-529 review 4 (P1 3): a product without the tester or without the merge gate owes no state advance: an unwritable
// qa/ (no SQLite mutex, no state write) neither keeps its run open nor blocks the next PR, as in 0.58.
test('MONO-529 review 4: a disconnected or ungated product owes no state advance', async t => {
  for (const variant of ['no-recipe', 'ungated']) {
    const f = fixture(t), qa = path.join(f.root, 'qa');
    fs.mkdirSync(qa, { recursive: true });
    fs.writeFileSync(path.join(qa, 'state.json'), JSON.stringify({ tasks: { 'MONO-423': { head: H, project: null } }, projects: {} }));
    if (variant === 'no-recipe') { const cfg = JSON.parse(fs.readFileSync(f.config)); delete cfg.qa; fs.writeFileSync(f.config, JSON.stringify(cfg)); }
    fs.chmodSync(qa, 0o500);
    try {
      assert.equal((await f.call('merge')).state, 'merged', variant);
      assert.equal(f.savedRun().qaRevision, undefined, variant);
      assert.equal((await f.call('merge')).state, 'merged', variant);
      await f.call('prove');
      assert.equal((await f.call('outcome')).state, 'closed', variant);
      // The next PR is not held by the earlier run.
      f.request.head = F; f.request.issue = 'MONO-424'; f.request.certificate = cert(F, 'MONO-424');
      f.mutate(s => { s.head = F; s.merge = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = F;
        s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }]; });
      assert.equal((await f.call('merge')).state, 'merged', variant);
    } finally { fs.chmodSync(qa, 0o700); }
  }
});

// MONO-529 review 4 (P1 4): repaying an owed state advance accepts the recorded merge after the deploy block changed.
test('MONO-529 review 4: an owed advance is repaid after a change of the deploy block', async t => {
  const f = fixture(t); qaGate(f, 'MONO-423', H, { green: true });
  let refuse = 1; const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { if (refuse && String(to).endsWith(path.join('qa', 'state.json'))) { refuse--; throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' }); } return rename(from, to); });
  await assert.rejects(f.call('merge'), /qa\/state.json not advanced/);
  assert.equal(f.savedRun().qaRevision, null);
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.deploy.targets[0].paths = ['src/**', 'lib/**']; fs.writeFileSync(f.config, JSON.stringify(cfg));
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(typeof f.savedRun().qaRevision, 'number');
  // Every other command of the run still refuses the changed block.
  await assert.rejects(f.call('prove'), /run\/config identity changed/);
});

// MONO-529 review 4 (Codex on part 5): the outcome reads a late project report on the host state of the merge, so a
// refresh that later added a task to the project does not hide its successor; a gate.json that cannot be read is never
// replaced by a retry.
test('MONO-529 review 4: a late project report reaches the outcome after a refresh; an unreadable gate.json stays', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }); ungatedConfig(f); projectBuild(f, gate);
  const report = path.join(path.dirname(gate), 'project-report.json'), saved = fs.readFileSync(report);
  fs.rmSync(report);
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(gate)).tester.scopes.project.state, 'waiting');
  fs.writeFileSync(report, saved); addIssue(f);
  await f.call('prove');
  assert.deepEqual(separateOf((await f.call('outcome')).qa.lists.separate), ['project:B2']);
  const g = fixture(t), other = qaGate(g, 'MONO-423', H, { green: true }); ungatedConfig(g); projectBuild(g, other);
  assert.equal((await g.call('merge')).state, 'merged');
  const before = fs.readFileSync(other, 'utf8'); fs.writeFileSync(other, before.slice(0, 10));
  addIssue(g);
  assert.equal((await g.call('merge')).state, 'merged');
  assert.equal(fs.readFileSync(other, 'utf8'), before.slice(0, 10), 'the unreadable record is left for the host to repair');
});

// Greptile on #407: with both reports still missing at the merge, a refresh and a repeated merge keep the host state
// of the merge as the basis, so the late project report still reaches the outcome.
test('MONO-529 review 4: a repeated merge before any report keeps the merge basis for the late project report', async t => {
  const f = fixture(t), gate = qaGate(f, 'MONO-423', H, { green: true }); ungatedConfig(f); projectBuild(f, gate);
  const dir = path.dirname(gate), files = ['task-report.json', 'project-report.json'].map(name => path.join(dir, name));
  const saved = files.map(file => fs.readFileSync(file)); files.forEach(file => fs.rmSync(file));
  assert.equal((await f.call('merge')).state, 'merged');
  addIssue(f);
  assert.equal((await f.call('merge')).state, 'merged');
  files.forEach((file, index) => fs.writeFileSync(file, saved[index]));
  await f.call('prove');
  assert.deepEqual(separateOf((await f.call('outcome')).qa.lists.separate), ['project:B2']);
});

// MONO-532: the settings lock every settings write takes is held from the last settings read through `gh pr merge`,
// so a recipe or switch written meanwhile waits for the merge; the result carries the tester line.
test('MONO-532: a settings write waits while the tester settings are read and the PR merges', async t => {
  const f = fixture(t);
  const main = path.join(f.root, 'product', '.agents', 'mono-workflow.config.json'), lock = path.join(path.dirname(main), 'mono-workflow.settings.lock');
  fs.mkdirSync(path.dirname(main), { recursive: true });
  const config = JSON.parse(fs.readFileSync(f.config)); config.qa.beforeMerge = false;
  fs.writeFileSync(main, JSON.stringify(config));
  const probe = path.join(f.root, 'settings-lock-probe.cjs');
  fs.writeFileSync(probe, "const fs=require('node:fs');const {file}=JSON.parse(process.argv[2]);try{fs.closeSync(fs.openSync(file,'wx'));fs.unlinkSync(file);}catch{process.exit(1);}");
  f.mutate(s => { s.probeScript = probe; s.probeMutex = { file: lock }; });
  const result = await f.call('merge', { config: main });
  assert.equal(result.state, 'merged');
  assert.equal(result.tester, 'тестировщик по запросу');
  assert.equal(f.read().probe, 'held');
  assert.equal(fs.existsSync(lock), false, 'released after the merge');
});

test('Deploy waives a red Greptile app security check with an unchanged bot certificate', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.request.certificate += '\nБот: нет\nВызовов Greptile: 0, причины в PR\nПростой Greptile: не звали';
  f.mutate(s => {
    s.mergeState = 'UNSTABLE';
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Security Review', status: 'COMPLETED', conclusion: 'FAILURE',
      checkSuite: { commit: { oid: H }, app: { slug: 'greptile-apps' } } });
  });
  await f.call('merge');
  assert.equal(f.read().merged, true);
});

const pr437 = readJson(new URL('./fixtures/pr437-late-greptile.json', import.meta.url));
const lateAt = Date.parse(pr437.created_at);
const isoLate = ms => new Date(lateAt + ms).toISOString();
const latePublication = (head = H, offset = -1_000) => ({ head, at: lateAt + offset });
const lateOwner = { ...pr437, id: 2, node_id: 'owner-comment', body: 'Please fix this', user: { login: 'owner', id: 1, type: 'User' } };
const lateGuest = { ...lateOwner, node_id: 'guest-comment', user: { login: 'guest', id: 2, type: 'User' } };

function addReply(data, journal, comment, kind, { head, at = 1_000, save = true } = {}) {
  const reply = { id: comment.node_id, textDigest: digest(comment.body), kind, ...(head ? { head } : {}) };
  const body = replyBody({ ...reply, reason: 'Решение по замечанию.' });
  const published = { node_id: `reply-${data.issueComments.length}`, user: lateOwner.user, body, created_at: isoLate(at) };
  data.issueComments.push(published);
  if (save) journal.push({ reply, onHead: H, commentId: published.node_id, authorId: 1, at: Date.parse(published.created_at), publicationDigest: digest(body) });
  return published;
}

test('MONO-673: a bot remark arriving during the main check prevents merge and names its GitHub id', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  manage(f, 1, { publishedAt: isoLate(-1_000) });
  f.mutate(s => { s.onLandingCheck = { state: { reviewComments: [pr437] } }; });

  await assert.rejects(f.call('merge', { workerAttempt: 1 }), new RegExp(`new remarks after Ship: ${pr437.node_id}`));
  assert.equal(merges(f), 0);
  assert.deepEqual(runFiles(f), [], 'a refused merge must not reserve the deploy queue');
});

test('MONO-673: an owner thread opened during the main check blocks a managed merge', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  manage(f, 1, { publishedAt: isoLate(1_000) });
  const comment = { id: lateOwner.node_id, author: lateOwner.user, body: lateOwner.body, publishedAt: lateOwner.created_at };
  f.mutate(s => { s.onLandingCheck = { state: { threads: [{ id: 'owner-thread', isResolved: false, comments: [comment] }] } }; });

  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /unresolved review thread/);
  assert.equal(merges(f), 0);
});

test('MONO-673: a manual Ship also rechecks after the main check', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  f.mutate(s => { s.onLandingCheck = { state: { reviewComments: [pr437] } }; });

  await assert.rejects(f.call('merge'), new RegExp(`new remarks after Ship: ${pr437.node_id}`));
  assert.equal(merges(f), 0);
});

test('MONO-673: a bot remark and its journaled safe reply can arrive together before merge', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  manage(f, 1, { publishedAt: isoLate(-1_000) });
  const binding = { root: f.root, issue: f.request.issue, attempt: 1, repo: f.request.repo, pr: 1 };
  const replies = [], data = { issueComments: [] };
  const comment = addReply(data, replies, pr437, 'safe');
  f.mutate(s => { s.onLandingCheck = { state: { reviewComments: [pr437], comments: [...s.comments, comment], finalReadProbe: true },
    journal: { file: replyJournalFile(binding), value: { ...binding, replies } } }; });

  assert.equal((await f.call('merge', { workerAttempt: 1 })).state, 'merged');
  const { calls, finalReadLocked } = f.read();
  const main = calls.findIndex(call => call.some(arg => arg.includes(`/commits/${M}/check-runs`)));
  const merge = calls.findIndex(call => call[1] === 'pr' && call[2] === 'merge');
  const remarks = calls.flatMap((call, i) => call.includes('repos/test/product/pulls/1/comments') ? [i] : []);
  assert.equal(remarks.length, 1);
  assert.ok(main < remarks[0] && remarks[0] < merge);
  assert.equal(finalReadLocked, false);
});

test('MONO-673: a failed final read waits with the GitHub reason and can retry the same head', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  manage(f, 1, { publishedAt: isoLate(-1_000) });
  f.mutate(s => { s.onLandingCheck = { state: { reviewCommentsError: 'gh: connection reset' } }; });

  const result = await f.call('merge', { workerAttempt: 1 });
  assert.equal(result.state, 'waiting-remarks');
  assert.match(result.lines[0], /final PR remarks read failed:.*connection reset/s);
  assert.equal(merges(f), 0);
  assert.deepEqual(runFiles(f), []);
  f.mutate(s => { delete s.reviewCommentsError; });
  assert.equal((await f.call('merge', { workerAttempt: 1 })).state, 'merged');
  assert.equal(merges(f), 1);
});

test('MONO-1165 C: AFK web merge proceeds even if legacy browserReady ages during final read', async t => {
  const f = fixture(t);
  guarded(f);
  f.mutate(s => { s.onLandingCheck = { state: { advanceOnSnapshot: 2_000 } }; });

  const result = await f.call('merge', { afk: true, browserReady: { id: 'old', at: T - 599_000 } });
  assert.equal(result.state, 'merged');
  assert.equal(merges(f), 1);
});

function lateFixture(comment = pr437) {
  const data = { snapshot: { viewer: 'owner', head: H, reviews: [], threads: [], botComments: [] },
    pr: { user: lateOwner.user }, issueComments: [], reviewComments: [structuredClone(comment)] };
  const journal = [], publications = [latePublication()];
  const hasWrite = name => name === 'owner';
  const result = (receipt, forShip = false) => lateRemarks(data, { publications, journal, hasWrite, forShip,
    fixed: remark => verifiesLateFix(receipt, remark, data.snapshot.head) });
  const open = receipt => result(receipt).remarks.filter(row => !row.closed).map(row => row.id);
  return { data, journal, publications, hasWrite, result, open,
    reply: (kind, options) => addReply(data, journal, data.reviewComments[0] ?? data.issueComments[0], kind, options) };
}

test('MONO-623: the real PR #437 remark and an unjournaled reply both hold; an edit reopens only the named remark', () => {
  const f = lateFixture(), id = pr437.node_id;
  f.data.snapshot.threads = [{ id: 'thread', isResolved: false, comments: [{ id, body: pr437.body }] }];
  assert.deepEqual(f.open(), [id]);
  const fake = f.reply('safe', { save: false });
  assert.deepEqual(new Set(f.open()), new Set([id, fake.node_id]));
  f.data.issueComments.length = 0;
  f.reply('safe');
  assert.deepEqual(f.open(), []);
  f.data.reviewComments.push({ ...pr437, node_id: 'second', in_reply_to_id: pr437.id });
  assert.deepEqual(f.open(), ['second']);
  f.publications.push(latePublication(H, 2_000));
  f.data.reviewComments[0].body += '\nP1: additional evidence';
  f.data.reviewComments[0].updated_at = isoLate(3_000);
  assert.deepEqual(f.open(), [id, 'second']);
  f.reply('safe', { at: 4_000 });
  assert.deepEqual(f.open(), ['second']);
  f.data.reviewComments[1].created_at = f.data.reviewComments[1].updated_at = isoLate(-2_000);
  assert.deepEqual(f.open(), []);
  f.data.reviewComments[1].updated_at = isoLate(5_000);
  assert.deepEqual(f.open(), ['second']);
});

for (const author of [pr437, lateOwner, lateGuest]) test(`MONO-623: danger from ${author.user.login} only clears on the named, reviewed green head`, () => {
  const f = lateFixture(author), id = author.node_id, source = author === lateOwner ? 'owner' : 'bot';
  f.reply('dangerous');
  f.reply('safe', { at: 2_000 });
  f.publications.push(latePublication(H, 3_000));
  assert.deepEqual(f.open(), [id], 'danger is sticky even after Ship ran again and a safe reply appears');
  f.data.snapshot.head = F;
  f.publications.push(latePublication(F, 4_000));
  const prRemark = { id, source, file: '(pr)', line: 1, title: 'Fix', body: author.body, urgent: true, head: H };
  const [{ key }] = prRemarkFindings([prRemark]);
  const receipt = { head: F, recordedAt: isoLate(3_500), prRemarks: [prRemark], review: { round: 3, outcome: 'clean-with-successors', taskChanges: [{ text: `Исправить замечание ${id}.` }],
    record: { rounds: [{ head: F, number: 3, findingKeys: [key] }], findings: [{ key, status: 'closed', firstSeenHead: H, lastCheckedHead: F, unchecked: false },
      { key: 'leftover', dangerCase: 'readiness', status: 'confirmed' }] } } };
  assert.deepEqual(f.open(receipt), [id], 'a completed unrelated Ship cannot remove a dangerous remark');
  f.reply('fixed', { head: F, at: 5_000 });
  assert.deepEqual(f.open({ ...receipt, review: { ...receipt.review, taskChanges: [{ text: `Unrelated ${id}-other` }] } }), [id]);
  const blocked = structuredClone(receipt);
  blocked.review.outcome = 'not-converged';
  assert.deepEqual(f.open(blocked), [id]);
  const cappedWithSecurity = structuredClone(receipt);
  cappedWithSecurity.review.record.findings[1].dangerCase = 'security';
  assert.deepEqual(f.open(cappedWithSecurity), []);
  assert.deepEqual(f.open(receipt), []);
  f.data.snapshot.head = 'f'.repeat(40);
  f.publications.push(latePublication(f.data.snapshot.head, 6_000));
  assert.deepEqual(f.open(receipt), [id]);
});

test('MONO-623: late owner thread and top-level feedback survive closure and another Ship until the reply and subsequent publication', () => {
  const f = lateFixture(lateOwner), id = lateOwner.node_id;
  f.data.snapshot.threads.push({ id: 'owner-thread', isResolved: true, comments: [{ id, body: lateOwner.body }] });
  assert.deepEqual(f.open(), [id]);
  f.data.issueComments.push(f.data.reviewComments.pop());
  f.publications.push(latePublication(H, 500));
  f.data.snapshot.head = F;
  f.publications.push(latePublication(F, 750));
  assert.deepEqual(f.open(), [id]);
  f.reply('safe');
  assert.deepEqual(f.open(), [id], 'Ship publication must follow the reply');
  assert.deepEqual(collectRemarks({ ...f.data, late: { publications: f.publications, hasWrite: f.hasWrite } }), [],
    'repeat Ship sees the annotated non-dangerous owner reply, never the reply itself');
  assert.deepEqual(lateShipSnapshot(f.data.snapshot, f.data, { publications: f.publications, hasWrite: f.hasWrite }).lateOwners, []);
  f.publications.push(latePublication(F, 2_000));
  assert.deepEqual(f.open(), []);
  f.data.issueComments[0].created_at = f.data.issueComments[0].updated_at = isoLate(-2_000);
  assert.deepEqual(f.open(), [], 'an early owner comment is not a deploy remark');
  f.data.issueComments[0].updated_at = isoLate(3_000);
  assert.deepEqual(f.open(), [id]);
  const guest = lateFixture(lateGuest);
  assert.deepEqual(guest.open(), [lateGuest.node_id]);
  guest.reply('safe');
  assert.deepEqual(guest.open(), [], 'a writer without repository write permissions follows the bot rule');
});

test('MONO-623: Ship drops a thread containing only its replies after a late remark is filtered or deleted', () => {
  const f = lateFixture();
  const reply = { id: 'ship-inline', author: { login: 'owner' }, body: '<!-- mono:ship --> Addressed', publishedAt: isoLate(1_000) };
  const thread = { id: 'late-thread', isResolved: true,
    comments: [{ id: pr437.node_id, author: pr437.user, body: pr437.body, publishedAt: pr437.created_at }, reply] };
  f.data.snapshot.threads.push(thread);
  const ship = () => lateShipSnapshot(f.data.snapshot, f.data, { publications: f.publications, hasWrite: f.hasWrite });
  assert.deepEqual(ship().threads, []);
  f.data.reviewComments = [];
  thread.comments.shift();
  assert.deepEqual(ship().threads, []);
});

test('MONO-623: managed Deploy blocks the original PR #437 comment even with the bot response on the green certificate', async t => {
  const f = fixture(t);
  const certificate = `${cert(H)}\nБот: ответил`;
  manage(f, 1, { certificate, publishedAt: isoLate(-1_000) });
  const reportFile = path.join(f.root, 'reports', `${f.request.issue}-phase-ship.json`);
  atomicJson(reportFile, { ...readJson(reportFile), publishedAt: isoLate(10_000) });
  f.mutate(s => { s.reviewComments = [pr437]; });
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate }), new RegExp(`new remarks after Ship: ${pr437.node_id}.*pr-publications`));
  const binding = { root: f.root, issue: f.request.issue, attempt: 1, repo: f.request.repo, pr: 1 };
  const data = { issueComments: [] }, journal = [];
  addReply(data, journal, pr437, 'safe');
  f.mutate(s => { s.comments.push(...data.issueComments); });
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate }), /new remarks after Ship/);
  atomicJson(replyJournalFile(binding), { ...binding, replies: journal });
  await f.call('merge', { workerAttempt: 1, certificate });
  assert.equal(merges(f), 1);
});

test('MONO-623: Deploy needs the host publication and blocks a re-opened early owner thread', async t => {
  const f = fixture(t);
  const entry = manage(f, 1, { observed: false, publishedAt: isoLate(1000) });
  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /green Ship publication unconfirmed/);
  recordGreenShip({ root: f.root, worktree: entry.worktree }, readJson(path.join(f.root, 'reports', `${entry.issue}-phase-ship.json`)));
  f.mutate(s => { s.threads = [{ id: 'reopened', isResolved: false,
    comments: [{ id: lateOwner.node_id, author: lateOwner.user, body: lateOwner.body, publishedAt: lateOwner.created_at }] }]; });
  await assert.rejects(f.call('merge', { workerAttempt: 1 }), /unresolved review thread/);
  f.mutate(s => { s.threads[0].isResolved = true; });
  await f.call('merge', { workerAttempt: 1 });
  assert.equal(merges(f), 1);
});

test('MONO-623: the Ship observer waits for host verification of another attempt', t => {
  const f = fixture(t), entry = manage(f, 1, { observed: false });
  const report = readJson(path.join(f.root, 'reports', `${entry.issue}-phase-ship.json`));
  const evidenceRoot = path.join(f.root, 'evidence');
  const otherPins = path.join(f.root, 'dispatch', 'MONO-999-a1', 'pins.json');
  atomicJson(otherPins, { evidenceRoot });
  const collectionId = `preflight-collect:${F}:1`;
  const record = () => recordGreenShip({ root: f.root, worktree: entry.worktree }, report);
  const publications = () => greenShipHistory({ ...entry, root: f.root, repo: f.request.repo, pr: 1 });
  openHostRun(evidenceRoot, collectionId, otherPins);
  assert.throws(record, /host verification/);
  assert.deepEqual(publications(), []);
  assert.equal(settleHostRun(evidenceRoot, collectionId, otherPins).touched, null);
  record();
  const first = publications();
  openHostRun(evidenceRoot, collectionId, otherPins);
  assert.throws(() => recordGreenShip({ root: f.root, worktree: entry.worktree },
    { ...report, sequence: report.sequence + 1 }), /host verification/);
  assert.equal(settleHostRun(evidenceRoot, collectionId, otherPins).touched, null);
  assert.equal(first.length, 1);
  assert.deepEqual(publications(), first);
});

test('MONO-676: watcher delivers deferred Ship with its original boundary and Deploy holds the late bot remark', async t => {
  const f = fixture(t), issue = f.request.issue, certificate = `${cert(H)}\nБот: ответил`;
  const other = 'MONO-999', evidenceRoot = path.join(f.root, 'evidence');
  const otherPins = path.join(f.root, 'dispatch', `${other}-a1`, 'pins.json');
  atomicJson(otherPins, { evidenceRoot });
  const collectionId = `preflight-collect:${F}:1`;
  const log = path.join(f.root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, JSON.stringify({ type: 'thread.started', thread_id: 'fixture' }) + '\n');
  openHostRun(evidenceRoot, collectionId, otherPins);
  // Keep the earlier phase publications ordered before Ship, even on a coarse clock.
  const entry = manage(f, 1, { certificate, observed: false, publish: true, publishedAt: new Date(T).toISOString() });
  const pins = path.join(f.root, 'dispatch', `${issue}-a1`, 'pins.json');
  atomicJson(pins, {
    root: f.root, worktree: entry.worktree, packVersion: entry.packVersion, surfaceRevision: entry.surfaceRevision,
    baseRef: 'origin/main', workerWritableRoots: [entry.worktree, path.join(f.root, 'reports')],
  });
  atomicJson(path.join(f.root, 'workers.json'), {
    [issue]: { ...entry, transport: 'codex-cli', log, pid: process.pid, thread_id: 'fixture', pins: { file: pins, digest: sha256File(pins) } },
    [other]: { attempt: 1, transport: 'fallback', pins: { file: otherPins, digest: sha256File(otherPins) } },
  });
  const shipFile = path.join(f.root, 'reports', `${issue}-phase-ship.json`);
  const published = readJson(shipFile);
  atomicJson(path.join(f.root, 'reports', `${issue}-mono-deliver.json`), published);
  const binding = { root: f.root, issue, attempt: 1, repo: f.request.repo, pr: 1 };
  const publications = () => greenShipHistory({ ...binding, worktree: entry.worktree });
  const watch = () => {
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('./watch-workers.mjs', import.meta.url)), '--root', f.root, '--once',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout;
  };
  const greenEvent = new RegExp(`EVENT:(?:report|green) ${issue}`);
  const pending = watch();
  assert.deepEqual(publications(), []);
  assert.doesNotMatch(pending, greenEvent, 'a final report must not trigger Deploy before its history is recorded');
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate }), /green Ship publication unconfirmed/);

  const at = Date.parse(published.publishedAt), remarkTime = new Date(at + 1).toISOString();
  const remark = { ...pr437, created_at: remarkTime, updated_at: remarkTime };
  f.mutate(s => { s.clock = at + 2; s.reviewComments = [remark]; });
  const settlement = settleHostRun(evidenceRoot, collectionId, otherPins);
  assert.equal(settlement.touched, null);
  assert.equal(settlement.pending, false);
  const settled = watch();
  assert.match(settled, new RegExp(`EVENT:report ${issue}`));
  assert.match(settled, new RegExp(`EVENT:green ${issue}`));
  assert.deepEqual(publications(), [{ head: H, at, repo: binding.repo, pr: binding.pr, sequence: 1 }]);
  publishPhase({ ...published, sequence: 2 }, shipFile);
  watch();
  assert.deepEqual(publications().map(item => item.at), [at, Date.parse(readJson(shipFile).publishedAt)]);
  assert.ok(Date.parse(readJson(shipFile).publishedAt) > Date.parse(remarkTime));
  const merge = () => f.call('merge', { workerAttempt: 1, certificate });
  await assert.rejects(merge(), new RegExp(`new remarks after Ship: ${remark.node_id}.*pr-publications`));
  assert.equal(merges(f), 0);
  const reply = spawnSync(process.execPath, [
    fileURLToPath(new URL('./pr-publications.mjs', import.meta.url)), 'reply',
    '--root', f.root, '--issue', issue, '--attempt', '1', '--repo', binding.repo, '--pr', '1',
    '--remark', remark.node_id, '--class', 'safe', '--reason', 'Замечание проверено.',
  ], { encoding: 'utf8' });
  assert.equal(reply.status, 0, reply.stderr);
  assert.deepEqual(readJson(replyJournalFile(binding)).replies, [JSON.parse(reply.stdout)]);
  await merge();
  assert.equal(merges(f), 1);
});

test('MONO-623: the reply command classifies a late owner remark after repeat Ship parks', t => {
  const f = fixture(t), entry = manage(f, 1, { publishedAt: isoLate(-1_000) });
  const pinsFile = path.join(f.root, 'dispatch', `${entry.issue}-a1`, 'pins.json');
  atomicJson(pinsFile, { baseRef: 'origin/main' });
  atomicJson(path.join(f.root, 'workers.json'), { [entry.issue]: {
    ...entry, pins: { file: pinsFile, digest: sha256File(pinsFile) }
  } });
  const reportFile = path.join(f.root, 'reports', `${entry.issue}-phase-ship.json`);
  const { certificate, ...green } = readJson(reportFile);
  atomicJson(reportFile, { ...green, status: 'parked', sequence: green.sequence + 1 });
  const remark = { ...lateOwner, created_at: isoLate(0), updated_at: isoLate(0) };
  f.mutate(s => { s.clock = Date.parse(isoLate(2_000)); s.comments.push(remark); });
  const binding = { root: f.root, issue: entry.issue, attempt: 1, repo: f.request.repo, pr: 1 };
  const reply = (kind, ...extra) => spawnSync(process.execPath, [
    fileURLToPath(new URL('./pr-publications.mjs', import.meta.url)), 'reply',
    '--root', binding.root, '--issue', binding.issue, '--attempt', '1', '--repo', binding.repo, '--pr', '1',
    '--remark', remark.node_id, '--class', kind, '--reason', 'Проверен комментарий владельца.', ...extra
  ], { encoding: 'utf8' });
  const safe = reply('safe');
  assert.equal(safe.status, 0, safe.stderr);
  const result = JSON.parse(safe.stdout);
  assert.equal(result.reply.id, remark.node_id);
  assert.deepEqual(readJson(replyJournalFile(binding)).replies, [result]);
  assert.equal(f.read().comments.filter(comment => comment.node_id === result.commentId).length, 1);
  const fixed = reply('fixed', '--head', F);
  assert.equal(fixed.status, 1);
  assert.match(fixed.stderr, /not green for this attempt/);
});

for (const scenario of ['403 rejection', 'delayed read-back', 'missing after 502', 'legacy pending', 'death before send marker',
  'gh spawn refusal', 'edited remark', 'deleted remark'])
test('MONO-677: reply recovery after ' + scenario, t => {
  const f = fixture(t), entry = manage(f, 1, { publishedAt: isoLate(-1_000) });
  const pinsFile = path.join(f.root, 'dispatch', entry.issue + '-a1', 'pins.json');
  atomicJson(pinsFile, { baseRef: 'origin/main' });
  atomicJson(path.join(f.root, 'workers.json'), { [entry.issue]: { ...entry, pins: { file: pinsFile, digest: sha256File(pinsFile) } } });
  const remark = { ...lateOwner, created_at: isoLate(0), updated_at: isoLate(0) };
  f.mutate(s => {
    s.clock = Date.parse(isoLate(2_000));
    s.comments.push(remark);
    if (scenario === '403 rejection') s.replyFailure = 403;
    if (scenario === 'missing after 502') s.replyFailure = 502;
  });
  const scope = { issue: entry.issue, attempt: 1, repo: f.request.repo, pr: 1 };
  const journal = replyJournalFile({ root: f.root, ...scope });
  const reason = 'Проверен комментарий владельца.';
  const reply = (nodeArgs = [], why = reason) => spawnSync(process.execPath, [
    ...nodeArgs, fileURLToPath(new URL('./pr-publications.mjs', import.meta.url)), 'reply',
    '--root', f.root, '--issue', scope.issue, '--attempt', '1', '--repo', scope.repo, '--pr', '1',
    '--remark', remark.node_id, '--class', 'safe', '--reason', why
  ], { encoding: 'utf8' });
  const posts = () => f.read().calls.filter(call => call.includes('POST'));
  const marked = () => f.read().comments.filter(comment => comment.body.includes('mono:ship-reply publication='));
  const readJournal = () => readJson(journal);
  const remarkChanged = ['edited remark', 'deleted remark'].includes(scenario);
  if (scenario === 'legacy pending') {
    atomicJson(journal, { ...scope, replies: [], pending: {
      reply: { id: remark.node_id, textDigest: digest(remark.body), kind: 'safe' }, onHead: H,
      reason, token: 'legacy-token', authorId: 1
    } });
  } else if (scenario === 'death before send marker') {
    // Model each CLI as its own process group, including on sandboxed test runners.
    fs.writeFileSync(path.join(f.root, 'ps'), [
      '#!' + process.execPath,
      'const pid = process.ppid, start = "Mon Jan 1 00:00:00 2024";',
      'console.log(process.argv.includes("-axo") ? pid + " 1 " + pid + " S " + process.getuid() + " " + start : start);'
    ].join('\n') + '\n', { mode: 0o755 });
    const hook = path.join(f.root, 'crash.mjs');
    fs.writeFileSync(hook, [
      "import fs from 'node:fs';",
      'const rename = fs.renameSync, journal = ' + JSON.stringify(journal) + ';',
      'fs.renameSync = (src, dest) => {',
      '  if (dest === journal && fs.existsSync(journal)) process.kill(process.pid, "SIGKILL");',
      '  rename(src, dest);',
      '};'
    ].join('\n'));
    assert.equal(reply(['--import', hook]).signal, 'SIGKILL');
    assert.equal(posts().length, 0);
  } else if (scenario === 'gh spawn refusal') {
    const hook = path.join(f.root, 'spawn-refusal.mjs');
    fs.writeFileSync(hook, [
      "import childProcess from 'node:child_process';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const run = childProcess.execFileSync;',
      'childProcess.execFileSync = (file, args, options) => run(file, args,',
      '  file === "gh" && args.includes("POST") ? { ...options, env: { PATH: "/nonexistent/mono-677" } } : options);',
      'syncBuiltinESMExports();'
    ].join('\n'));
    const refused = reply(['--import', hook]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /gh could not start.*POST did not run/);
    assert.equal(posts().length, 0);
  } else if (scenario !== 'delayed read-back' && !remarkChanged) {
    const refused = reply();
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, scenario === '403 rejection' ? /GitHub rejected.*HTTP 403/ : /outcome unknown/);
    assert.equal(posts().length, 1);
    assert.equal(marked().length, 0);
  } else {
    // The server stored the comment but lost the POST response. Hide it from the first GET.
    f.mutate(s => { s.replyDelayed = true; });
    const uncertain = reply();
    assert.equal(uncertain.status, 1);
    assert.match(uncertain.stderr, /outcome unknown/);
    assert.equal(posts().length, 1);
    assert.equal(marked().length, 0);
    f.mutate(s => {
      if (scenario === 'edited remark') s.comments[0] = { ...remark, body: 'Updated concern', updated_at: isoLate(3_000) };
      if (scenario === 'deleted remark') s.comments = [];
      s.comments.push(s.delayedReply); delete s.delayedReply;
    });
  }
  const pending = readJournal().pending;
  const other = reply([], 'Другая причина.');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /different reply has a pending publication/);
  const retried = reply();
  if (scenario === 'legacy pending' || scenario === 'missing after 502') {
    assert.equal(retried.status, 1);
    assert.match(retried.stderr, /outcome unknown/);
    assert.deepEqual(readJournal(), { ...scope, replies: [], pending });
    assert.equal(posts().length, scenario === 'legacy pending' ? 0 : 1);
    assert.equal(marked().length, 0);
    return;
  }
  assert.equal(retried.status, 0, retried.stderr);
  const record = JSON.parse(retried.stdout);
  assert.deepEqual(readJournal(), { ...scope, replies: [record] });
  if (!remarkChanged) assert.deepEqual(JSON.parse(reply().stdout), record);
  assert.equal(record.reply.textDigest, digest(remark.body), 'recovery confirms the original publication');
  assert.equal(posts().length, scenario === '403 rejection' ? 2 : 1);
  assert.equal(marked().length, 1);
  assert.ok(marked()[0].body.includes('publication=' + pending.token));
  assert.equal(record.publicationDigest, digest(marked()[0].body));
});

for (const sendState of ['rejected', 'not-started', 'started']) {
  for (const change of ['edited', 'deleted']) {
    test(`MONO-692: ${sendState} reply after its remark was ${change}`, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-reply-'));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const f = lateFixture(), binding = { root, issue: 'MONO-692', attempt: 1, pr: 437, repo: 'darkdepot/mono' };
      const file = replyJournalFile(binding), reason = 'Проверено замечание.';
      const { root: _, ...scope } = binding;
      const oldReply = { id: pr437.node_id, textDigest: digest(pr437.body), kind: 'safe' };
      const before = { ...scope, replies: [], pending: { reply: oldReply, onHead: H, reason, token: 'old-token', authorId: 1, sendState } };
      atomicJson(file, before);
      const next = { ...pr437, node_id: 'next-remark' };
      f.data.reviewComments.push(next);
      const edited = { ...pr437, body: 'Updated concern', updated_at: isoLate(500) };
      const load = () => ({ ...f, grants: [path.join(root, 'reports')] });
      const json = (...args) => args[1] === 'user' ? lateOwner.user : [f.data.issueComments];
      let posts = 0;
      const post = (...args) => {
        posts++;
        f.data.issueComments.push({ node_id: 'new-reply', user: lateOwner.user, body: args.at(-1).slice('body='.length), created_at: isoLate(1_000) });
      };
      const reply = id => publishLateReply(binding, { id, kind: 'safe', reason }, { load, json, post });
      await assert.rejects(reply(next.node_id), /different reply has a pending publication/);
      f.data.reviewComments = change === 'edited' ? [edited, next] : [next];
      const target = change === 'edited' ? edited : next;
      if (sendState === 'started') {
        await assert.rejects(reply(next.node_id), /different reply has a pending publication/);
        await assert.rejects(reply(oldReply.id), /outcome unknown/);
        assert.equal(posts, 0);
        assert.deepEqual(readJson(file), before);
      } else {
        await assert.rejects(reply('absent'), /late PR remark not found/);
        assert.deepEqual(readJson(file), before);
        const record = await reply(target.node_id);
        assert.deepEqual(record.reply, { id: target.node_id, textDigest: digest(target.body), kind: 'safe' });
        assert.equal(posts, 1);
        assert.doesNotMatch(f.data.issueComments[0].body, /old-token/);
        assert.deepEqual(readJson(file), { ...scope, replies: [record] });
      }
    });
  }
}

test('MONO-623: reply publication reads GitHub back and journals the exact response even when POST loses its response', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-reply-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const f = lateFixture(), binding = { root, issue: 'MONO-623', attempt: 1, pr: 437, repo: 'darkdepot/mono' };
  const grants = [path.join(root, 'reports')];
  let receipt;
  const load = () => ({ ...f, grants, receipt });
  let posts = 0;
  const json = (...args) => {
    if (args[1] === 'user') return lateOwner.user;
    if (args.includes('POST')) {
      posts++;
      f.data.issueComments.push({ node_id: `new-reply-${posts}`, user: lateOwner.user, body: args.at(-1).slice('body='.length), created_at: isoLate(posts * 2_000) });
      throw new Error('lost connection after response');
    }
    assert.ok(args.includes('repos/darkdepot/mono/issues/437/comments'));
    return [structuredClone(f.data.issueComments)];
  };
  const input = { id: pr437.node_id, kind: 'dangerous', reason: 'Причина с проверкой.' };
  const reply = await publishLateReply(binding, input, { load, json, post: json });
  assert.equal(reply.reply.kind, 'dangerous');
  assert.deepEqual(readJson(replyJournalFile(binding)).replies, [reply]);
  assert.deepEqual(await publishLateReply(binding, input, { load, json }), reply);
  await assert.rejects(publishLateReply(binding, { ...input, kind: 'safe' }, { load, json }), /dangerous remark requires reply --class fixed/);
  assert.equal(posts, 1);

  f.data.reviewComments = [];
  f.data.snapshot.head = F;
  f.publications.push(latePublication(F, 3_000));
  const saved = readJson(replyJournalFile(binding)).replies[0];
  f.journal.push(saved);
  const [remark] = collectRemarks({ ...f.data, late: { publications: f.publications, journal: f.journal, hasWrite: f.hasWrite } }).map(requestRemark);
  assert.deepEqual([remark.id, remark.head, remark.body, remark.urgent], [input.id, H, saved.remark.body, true]);
  const [{ key }] = prRemarkFindings([remark]);
  receipt = { head: F, recordedAt: isoLate(2_500), prRemarks: [remark], review: { round: 2, outcome: 'clean',
    taskChanges: [{ text: `Исправить замечание ${input.id}.` }],
    record: { rounds: [{ head: F, number: 2, findingKeys: [key] }],
      findings: [{ key, status: 'closed', firstSeenHead: H, lastCheckedHead: F }] } } };
  assert.deepEqual(f.open(receipt), [input.id], 'deleting dangerous feedback never closes it');
  const fix = await publishLateReply(binding, { ...input, kind: 'fixed', head: F }, { load, json, post: json });
  f.journal.push(fix);
  assert.deepEqual(f.open(receipt), []);
  assert.deepEqual(f.open({ ...receipt, prRemarks: [{ ...remark, body: 'А другой текст.' }] }), [input.id]);
});

test('MONO-623: a review submitted on a new head before its Ship is early, and an edit after Ship reopens it', () => {
  const f = lateFixture();
  f.data.snapshot.head = F;
  f.data.reviewComments = [];
  f.data.reviewBodies = [{ ...lateOwner, commit_id: F, updated_at: lateOwner.created_at }];
  f.publications.push(latePublication(F, 1_000));
  assert.deepEqual(f.open(), []);
  f.data.reviewBodies[0].updated_at = isoLate(2_000);
  assert.deepEqual(f.open(), [lateOwner.node_id]);
});

test('deploy CLI fixtures preserve raw arguments, status and both output streams', t => {
  const f = fixture(t);
  if (cli !== standalone) {
    const foreign = path.join(f.root, 'foreign.json');
    fs.copyFileSync(f.file, foreign);
    const result = spawnSync(path.join(f.root, 'gh'), ['api', 'user'], {
      encoding: 'utf8', env: { ...process.env, MONO_DEPLOY_FIXTURE: foreign },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unregistered deploy fixture/);
    assert.deepEqual(JSON.parse(fs.readFileSync(foreign)).calls, []);
  }
  const args = ['api', 'user', 'Привет\n$VAR', '', ''];
  for (const { script } of [cli, standalone]) {
    const command = path.join(f.root, 'gh');
    fs.writeFileSync(command, script);
    const run = argv => spawnSync(command, argv, { encoding: 'utf8' });
    const ok = run(args);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(f.read().calls.at(-1), ['gh', ...args]);
    assert.deepEqual(JSON.parse(ok.stdout), { login: 'owner', id: 1 });
    f.mutate(state => { state.replyFailure = 403; });
    const bad = run(['api', '--include', 'repos/test/product/issues/1/comments', '-X', 'POST']);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, 'HTTP/2.0 403\r\n\r\n\n');
    assert.equal(bad.stderr, 'gh: reply failed (HTTP 403)\n');
    assert.equal(f.read().replyFailure, undefined);
  }
});

test('Mono release stays open when Plugin Updates only reports verified plugin versions without full Workbench installation', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  atomicJson(f.config, { ...readJson(f.config), projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  await f.call('merge', { packRelease: true });
  f.mutate(s => s.tags = { 'v0.2.0': M });
  const places = ['.claude', '.claude-second', '.codex'].map(place => ({ place, expected: '0.2.0', actual: '0.2.0', verified: true }));
  atomicJson(f.config, { ...readJson(f.config), projectName: 'Other' });
  const swapped = await f.call('outcome', { packResult: { outcome: 'installed', places } });
  assert.equal(swapped.state, 'stopped');
  assert.equal(f.savedRun().closedAt, undefined);
  atomicJson(f.config, { ...readJson(f.config), projectName: 'Mono Agent Workflow' });
  const result = await f.call('outcome', { packResult: { outcome: 'installed', places } });
  assert.equal(result.state, 'stopped');
  assert.match(result.reason, /Workbench/);
  assert.equal(result.open, true);
  assert.equal(f.savedRun().closedAt, undefined);
});

test('PR 591 regression 2: Deploy refuses unresolved urgent Greptile P1 thread posted before publishedAt (and after)', async t => {
  const f = fixture(t);
  const certificate = `${cert(H)}\nБот: молчал`;
  manage(f, 1, { certificate, publishedAt: isoLate(1_000) });
  // Greptile posts a P1 inline thread between Ship's last read and publishedAt (at <= boundary).
  const p1Body = '<a href=""><img alt="P1" src="https://greptile-static-assets.s3.amazonaws.com/badges/p1.svg"></a> **Data corruption on retry**';
  const p1Before = { id: 9001, node_id: 'PRRC_greptile_p1_race', user: { login: 'greptile-apps[bot]', type: 'Bot' },
    body: p1Body, created_at: isoLate(500), updated_at: isoLate(500), commit_id: H };
  f.mutate(s => {
    s.reviewComments = [p1Before];
    s.threads = [{ id: 'PRRT_greptile_p1_race', isResolved: false, comments: [
      { id: p1Before.node_id, author: { login: 'greptile-apps' }, body: p1Body, publishedAt: p1Before.created_at },
    ] }];
  });
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate }), /unresolved urgent bot review thread/);
  assert.equal(merges(f), 0, 'Deploy must never merge past an unresolved urgent Greptile P1 posted before publishedAt');

  // Same check when the P1 arrives after publishedAt (at > boundary): still refuses.
  f.mutate(s => {
    s.reviewComments[0].created_at = s.reviewComments[0].updated_at = isoLate(2_000);
    s.threads[0].comments[0].publishedAt = isoLate(2_000);
  });
  await assert.rejects(f.call('merge', { workerAttempt: 1, certificate }), new RegExp(`new remarks after Ship: ${p1Before.node_id}`));
  assert.equal(merges(f), 0);

  // Back to pre-boundary timestamp: non-urgent P2 does not falsely block, while resolving P1 allows merge.
  f.mutate(s => {
    s.reviewComments[0].created_at = s.reviewComments[0].updated_at = isoLate(500);
    s.threads[0].comments[0].publishedAt = isoLate(500);
    s.threads[0].isResolved = true;
  });
  await f.call('merge', { workerAttempt: 1, certificate });
  assert.equal(merges(f), 1);

  // Manual Deploy path with Бот: молчал also refuses an unresolved P1 bot thread posted at <= boundary.
  const m = fixture(t, [{ kind: 'pack' }]);
  m.request.certificate += '\nБот: молчал';
  m.mutate(s => {
    s.threads = [{ id: 'early-p1', isResolved: false, comments: [
      { id: 'bot-early-p1', author: { login: 'greptile-apps[bot]' }, body: 'P1: early urgent finding', publishedAt: new Date(T - 5000).toISOString() },
    ] }];
    s.reviewComments = [{ node_id: 'bot-early-p1', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'P1: early urgent finding', created_at: new Date(T - 5000).toISOString() }];
  });
  await assert.rejects(m.call('merge'), /unresolved review thread/);
  assert.equal(m.read().merged, false);
});

function setupLocalReleaseGit(f, { releaseVerification = true, command = 'node', args = ['verify-local.mjs'] } = {}) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...a) => execFileSync('git', a, { cwd: f.root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  const writeCommit = (label, extra = {}) => {
    const cfg = {
      schemaVersion: 1, projectName: 'Проба', linearTeam: 'Mono', languages: { linear: 'Russian', repo: 'English' },
      deploy: { targets: [{ kind: 'local', command: 'node local.mjs', check: 'node health.mjs' }] },
      qa: { mode: 'terminal', install: [], start: 'true', ready: { command: 'true', identity: 'copy' }, data: { source: 'synthetic', description: 'fixture' }, forbiddenActions: ['no real writes'], beforeMerge: false },
      orchestration: {
        dispatch: { verification: { command, args } },
        delivery: { releaseVerification },
      },
      ...extra,
    };
    fs.mkdirSync(path.join(f.root, '.agents'), { recursive: true });
    atomicJson(path.join(f.root, '.agents/mono-workflow.config.json'), cfg);
    atomicJson(f.config, cfg);
    fs.writeFileSync(path.join(f.root, 'app.txt'), `${label}\n`);
    git('add', '.agents/mono-workflow.config.json', 'app.txt');
    git('commit', '-qm', label);
    return { sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}') };
  };
  const base = writeCommit('old-build');
  const merged = writeCommit('merged-build');
  const later = writeCommit('later-build');
  f.mutate(s => {
    s.merge = merged.sha;
    s.main = merged.sha;
    s.local = { copyCommit: base.sha, processCommit: base.sha, startedAt: T - 10000, installing: false, restoring: false };
    s.saved = base.sha;
    s.comparisons[`${merged.sha}...${later.sha}`] = { status: 'ahead', files: [] };
  });
  const writeGreen = (c, override = {}) => {
    atomicJson(releaseVerificationFile(f.root, c.tree), {
      tree: c.tree, commit: c.sha, command, args, result: 'green', failed: [],
      startedAt: new Date(T).toISOString(), finishedAt: new Date(T + 1000).toISOString(), history: [],
      ...override,
    });
  };
  return { base, merged, later, writeGreen };
}

test('MONO-882 U5: local target blocks install without valid green record (missing, red, wrong command) and allows >600s verification before intent', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Missing record (verify fails without writing) -> recipe install never called, deploy stops.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    await f.call('merge');
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock, sleep: async ms => f.mutate(s => { s.clock += ms; }),
      verifyRelease: async () => { throw new Error('verify interrupted'); },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /verify interrupted/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().local.processCommit, g.base.sha);
  }

  // 2. Red record -> recipe install never called, deploy stops with reason.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    await f.call('merge');
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock, sleep: async ms => f.mutate(s => { s.clock += ms; }),
      verifyRelease: async () => { g.writeGreen(g.merged, { result: 'red', failed: ['macOS check'] }); return { ok: false }; },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /проверка выпуска красная/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  }

  // 3. Record of another command -> refused, recipe install never called.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged, { command: 'node', args: ['other-check.mjs'] });
    await f.call('merge');
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock, sleep: async ms => f.mutate(s => { s.clock += ms; }),
      verifyRelease: async () => ({ ok: true }),
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /команда записи .* не совпадает/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  }

  // 4. Verification longer than 600s runs before intent and does NOT expire the 600s install deadline.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    await f.call('merge');
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock, sleep: async ms => f.mutate(s => { s.clock += ms; }),
      verifyRelease: async () => {
        f.mutate(s => { s.clock += 700_000; });
        g.writeGreen(g.merged);
        return { ok: true };
      },
    });
    assert.equal(res.state, 'proven', res.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().local.processCommit, g.merged.sha);
  }
});

test('MONO-882 U5: local recipe installing later commit restores saved build without record, proceeds with green record, and outcome guards verified build', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Recipe installs later commit WITHOUT its own green record -> restores saved build and stops with reason.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    // Override local.mjs so install puts g.later.sha while restore puts the passed sha.
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /нет записи проверки выпуска/);
    assert.equal(f.read().local.processCommit, g.base.sha, 'saved build restored');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
    const out = await f.call('outcome');
    assert.equal(out.state, 'stopped');
    assert.notEqual(out.outcome, 'выкатили и проверили');
  }

  // 2. Recipe installs later commit WITH its own green record -> proceeds to proven and outcome verified.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    g.writeGreen(g.later);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'proven', res.reason);
    assert.equal(f.read().local.processCommit, g.later.sha);
    await f.check('scenario', 'green', g.later.sha, 'local');
    const out = await f.call('outcome');
    assert.equal(out.outcome, 'выкатили и проверили');
  }

  // 3. Outcome refuses «выкатили и проверили» if the record is missing at outcome time.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    await f.call('merge');
    assert.equal((await f.call('local')).state, 'proven');
    await f.check('scenario', 'green', g.merged.sha, 'local');
    fs.rmSync(releaseVerificationFile(f.root, g.merged.tree));
    const out = await f.call('outcome');
    assert.equal(out.state, 'stopped');
    assert.match(out.reason, /нет годной записи проверки выпуска/);
  }
});

test('MONO-882 review: all five local release-verification edge cases fail closed and recover cleanly', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Unfetched merge commit with old local config (releaseVerification=false) fails closed before install and never claims verified outcome.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f, { releaseVerification: false });
    const unfetchedSha = '9'.repeat(40);
    f.mutate(s => { s.merge = unfetchedSha; s.main = unfetchedSha; });
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /не удалось прочитать настройки выпуска/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().local.processCommit, g.base.sha);
    const out = await f.call('outcome');
    assert.equal(out.state, 'stopped');
    assert.notEqual(out.outcome, 'выкатили и проверили');
  }

  // 2a. After rollback of unverified later commit, binding repairIssue clears stop, closes outcome as откатили, and unblocks repair PR merge.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    assert.equal((await f.call('local')).state, 'stopped');
    assert.equal((await f.call('rollback', { repairIssue: 'MONO-424' })).state, 'repair-bound');
    const out = await f.call('outcome');
    assert.equal(out.state, 'closed');
    assert.equal(out.outcome, 'откатили');
    assert.ok(f.savedRun().closedAt);
    f.request.head = F;
    f.request.issue = 'MONO-424';
    f.request.certificate = cert(F, 'MONO-424');
    f.mutate(s => {
      s.head = F; s.merge = g.later.sha; s.main = g.later.sha; s.merged = false;
      s.checks[0].checkSuite.commit.oid = F;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
    });
    const repairMerge = await f.call('merge', { fix: 'MONO-424' });
    assert.equal(repairMerge.state, 'merged');
  }

  // 2b. After rollback of unverified later commit, adding its green record unblocks local retry and closes outcome verified.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    assert.equal((await f.call('local')).state, 'stopped');
    assert.equal(f.read().local.processCommit, g.base.sha);
    g.writeGreen(g.later);
    const retry = await f.call('local');
    assert.equal(retry.state, 'proven', retry.reason);
    assert.equal(f.read().local.processCommit, g.later.sha);
    await f.check('scenario', 'green', g.later.sha, 'local');
    const out = await f.call('outcome');
    assert.equal(out.state, 'closed');
    assert.equal(out.outcome, 'выкатили и проверили');
  }

  // 3. After successful local, a foreign launch installing an unverified later commit is never rolled back by rerunning local.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    await f.call('merge');
    assert.equal((await f.call('local')).state, 'proven');
    f.mutate(s => {
      s.clock += 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
    });
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /чужую установку не откатываю/);
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign installation preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 4. Split-brain install (recipe replaces files with unverified later commit while old process stays running) restores immediately without 600s timeout.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else if(verb==='install'){s.saved=s.local.processCommit;s.local={...s.local,copyCommit:${JSON.stringify(g.later.sha)},installing:false,restoring:false};}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    const beforeClock = f.read().clock;
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /версия файлов .* и процесса .* не совпадают/);
    assert.ok(f.read().clock - beforeClock < 600_000, 'did not wait for 600s timeout');
    assert.equal(f.read().local.copyCommit, g.base.sha, 'unverified files restored');
    assert.equal(f.read().local.processCommit, g.base.sha, 'saved process restored');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }

  // 5. Interrupted install with unverified descendant already running and merge record turned red still observes live host and restores saved build.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged, { result: 'red', failed: ['smoke'] });
    await f.call('merge');
    f.editRun(run => {
      run.targets[0].baseline = { ...f.read().local, id: g.base.sha };
      run.intents[`${run.targets[0].key}:install`] = { action: 'install', target: g.merged.sha, at: T };
    });
    f.mutate(s => {
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: T + 1000, installing: false, restoring: false };
    });
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /нет записи проверки выпуска/);
    assert.equal(f.read().local.processCommit, g.base.sha, 'unverified running descendant rolled back');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }
});

test('MONO-882 review round 2: missing .git fails closed, post-rollback foreign install never closes as rolled back, and Compare outage still restores unverified builds', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1a. Missing .git with old local config (releaseVerification=false) and commit absent from GitHub contents fails closed before install.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f, { releaseVerification: false });
    fs.rmSync(path.join(f.root, '.git'), { recursive: true, force: true });
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /без локального git/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal((await f.call('outcome')).state, 'stopped');
  }

  // 1b. Missing .git with old local config and GitHub contents showing releaseVerification=true fails closed before install,
  // under either name of the settings file and with the new one first (MONO-1253).
  for (const files of [{ 'mono-workflow': true }, { mono: true }, { mono: true, 'mono-workflow': false }]) {
    const f = fixture(t, [local]);
    f.mutate(s => {
      delete s.commitConfigs[M];
      s.contentsByRef = { [M]: Object.fromEntries(Object.entries(files).map(([name, releaseVerification]) =>
        [`.agents/${name}.config.json`, JSON.stringify({ orchestration: { delivery: { releaseVerification } } })])) };
    });
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.doesNotMatch(res.reason, /не удалось прочитать настройки/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.notEqual((await f.call('outcome')).outcome, 'выкатили и проверили');
  }

  // 2. After rollback, foreign unverified install + rerun local never overwrites rollback proof and never lets repairIssue close outcome as откатили.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    assert.equal((await f.call('local')).state, 'stopped');
    assert.equal(f.savedRun().targets[0].proof.id, g.base.sha);
    // Foreign launch installs unverified g.later.sha after rollback.
    f.mutate(s => {
      s.clock += 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
    });
    const rerun = await f.call('local');
    assert.equal(rerun.state, 'stopped');
    assert.match(rerun.reason, /локальная версия изменилась после отката/);
    assert.equal(f.savedRun().targets[0].proof.id, g.base.sha, 'rollback proof preserved');
    await assert.rejects(f.call('rollback', { repairIssue: 'MONO-424' }), /локальная версия изменилась после отката/);
    const out = await f.call('outcome');
    assert.equal(out.state, 'stopped');
    assert.notEqual(out.outcome, 'откатили');
    assert.equal(f.savedRun().closedAt, undefined);
  }

  // 3a. GitHub Compare unavailable when recipe installs unverified later commit -> immediate restore without 600s timeout.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    f.mutate(s => { s.compareError = 'HTTP 503: compare unavailable'; });
    const beforeClock = f.read().clock;
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /нет записи проверки выпуска/);
    assert.ok(f.read().clock - beforeClock < 600_000, 'did not wait for 600s timeout');
    assert.equal(f.read().local.copyCommit, g.base.sha);
    assert.equal(f.read().local.processCommit, g.base.sha);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }

  // 3b. GitHub Compare unavailable on split-brain install (unverified files, old process) -> immediate restore without 600s timeout.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else if(verb==='install'){s.saved=s.local.processCommit;s.local={...s.local,copyCommit:${JSON.stringify(g.later.sha)},installing:false,restoring:false};}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    f.mutate(s => { s.compareError = 'HTTP 503: compare unavailable'; });
    const beforeClock = f.read().clock;
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /версия файлов .* и процесса .* не совпадают/);
    assert.ok(f.read().clock - beforeClock < 600_000, 'did not wait for 600s timeout');
    assert.equal(f.read().local.copyCommit, g.base.sha);
    assert.equal(f.read().local.processCommit, g.base.sha);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }
});

test('MONO-882 review round 3: same-SHA reinstall restart confirms without timeout, and foreign build during verify or before failed install is never rolled back', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Same-SHA reinstall restart: baseline is already at desired SHA with older startedAt; install restarts with startedAt >= recorded.at -> immediately proven, no 600s timeout, no replay on retry.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    f.mutate(s => {
      s.local = { copyCommit: g.merged.sha, processCommit: g.merged.sha, startedAt: T - 10000, installing: false, restoring: false };
      s.saved = g.merged.sha;
    });
    await f.call('merge');
    const beforeClock = f.read().clock;
    const res = await f.call('local');
    assert.equal(res.state, 'proven', res.reason);
    assert.ok(f.read().clock - beforeClock < 600_000, 'same-SHA restart confirmed immediately');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    const retry = await f.call('local');
    assert.equal(retry.state, 'proven', retry.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, 'no replay on retry');
  }

  // 2a. Foreign unverified build starts during verifyRelease -> local aborts without running install or restore; foreign build stays untouched.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    await f.call('merge');
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      verifyRelease: async () => {
        f.mutate(s => {
          s.clock += 2000;
          s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
        });
        g.writeGreen(g.merged);
        return { ok: true };
      },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /локальная версия изменилась во время проверки выпуска/);
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 2b. Foreign unverified build started before intent (startedAt < recorded.at) + failed install without writing -> observe does not treat foreign build as occurred and never calls restore.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    await f.call('merge');
    f.editRun(run => {
      run.targets[0].baseline = { ...f.read().local, id: g.base.sha };
      run.intents[`${run.targets[0].key}:install`] = { action: 'install', target: g.merged.sha, at: T + 5000, error: 'install failed before writing' };
    });
    f.mutate(s => {
      s.clock = T + 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: T + 1000, installing: false, restoring: false };
    });
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build started before intent preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }
});

test('MONO-882 review round 4: failed install without writes stops immediately without polling into a foreign build, while failed partial install still restores', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Install exits non-zero without writing; if polling were to run, a foreign unverified build would start on sleep -> must stop immediately on not-executed, never sleep, never restore, and stay safe on retry.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){fs.writeFileSync(p,JSON.stringify(s));console.error('install failed before write');process.exit(1);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    let sleepCalls = 0;
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => {
        sleepCalls += 1;
        f.mutate(s => {
          s.clock += ms;
          s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
        });
      },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /did not confirm.*Stop without repeating/s);
    assert.equal(sleepCalls, 0, 'stopped immediately on not-executed without polling');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
    // Even if a foreign unverified build starts afterwards and local is retried, foreign build is never adopted or rolled back.
    f.mutate(s => {
      s.clock += 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
    });
    const retry = await f.call('local');
    assert.equal(retry.state, 'stopped');
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build preserved on retry');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 2. Install exits non-zero AFTER writing unverified files (split-brain) -> still confirms occurred and restores saved build immediately.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.saved=s.local.processCommit;s.local={...s.local,copyCommit:${JSON.stringify(g.later.sha)},installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));console.error('install crashed mid-way');process.exit(1);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /версия файлов .* и процесса .* не совпадают/);
    assert.equal(f.read().local.copyCommit, g.base.sha);
    assert.equal(f.read().local.processCommit, g.base.sha);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }
});

test('MONO-1017: failed local install never polls into or rolls back a foreign build when status is unavailable, installing, or already replaced', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };

  // 1. Install fails without writing, first post-error status is unavailable -> stops immediately without polling or rolling back a foreign unverified build (including on retry).
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){if(s.failStatusOnce){s.failStatusOnce=false;fs.writeFileSync(p,JSON.stringify(s));console.error('status unavailable');process.exit(1);}console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.failStatusOnce=true;fs.writeFileSync(p,JSON.stringify(s));console.error('install failed before write');process.exit(1);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    let sleepCalls = 0;
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => {
        sleepCalls += 1;
        f.mutate(s => {
          s.clock += ms;
          s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
        });
      },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /чужую установку не откатываю/);
    assert.equal(sleepCalls, 0, 'must stop immediately when status is unavailable after failed install');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);

    // Foreign unverified build completes later -> retrying local must neither replay install nor restore foreign build.
    f.mutate(s => {
      s.clock += 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
    });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleepCalls += 1; f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(retry.state, 'stopped');
    assert.match(retry.reason, /чужую установку не откатываю/);
    assert.equal(sleepCalls, 0, 'retry must also stop immediately without polling');
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
    assert.equal((await f.call('outcome')).state, 'stopped');
  }

  // 2. Install fails without writing, first post-error status reports installing=true (concurrent foreign install) -> stops immediately without polling or rolling back the foreign build (including on retry).
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.local={...s.local,installing:true};fs.writeFileSync(p,JSON.stringify(s));console.error('install lock busy');process.exit(1);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    let sleepCalls = 0;
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => {
        sleepCalls += 1;
        f.mutate(s => {
          s.clock += ms;
          s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
        });
      },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /installing=true.*чужую установку не откатываю/);
    assert.equal(sleepCalls, 0, 'must stop immediately when status shows installing=true after failed install');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);

    // Concurrent foreign build finishes -> retry must preserve it and never call restore.
    f.mutate(s => {
      s.clock += 5000;
      s.local = { copyCommit: g.later.sha, processCommit: g.later.sha, startedAt: s.clock, installing: false, restoring: false };
    });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleepCalls += 1; f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(retry.state, 'stopped');
    assert.match(retry.reason, /чужую установку не откатываю/);
    assert.equal(sleepCalls, 0);
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 3. Install fails without writing while a concurrent foreign unverified build already completed (copyCommit === processCommit === g.later.sha, startedAt >= intent.at) -> stops without restoring.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.local={copyCommit:${JSON.stringify(g.later.sha)},processCommit:${JSON.stringify(g.later.sha)},startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));console.error('install failed while foreign finished');process.exit(1);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    const res = await f.call('local');
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /чужую установку не откатываю/);
    assert.equal(f.read().local.processCommit, g.later.sha, 'foreign build preserved');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 4. Transient status outage after failed install followed by untouched baseline -> retry replays install once cleanly (clearing stale error/ownership flags) and succeeds.
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f);
    g.writeGreen(g.merged);
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){if(s.failStatusOnce){s.failStatusOnce=false;fs.writeFileSync(p,JSON.stringify(s));console.error('status timeout');process.exit(1);}console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'&&!s.failedOnce){s.failedOnce=true;s.failStatusOnce=true;fs.writeFileSync(p,JSON.stringify(s));console.error('transient install error');process.exit(1);}else{if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`);
    await f.call('merge');
    const first = await f.call('local');
    assert.equal(first.state, 'stopped');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    const second = await f.call('local');
    assert.equal(second.state, 'proven', second.reason);
    assert.equal(f.read().local.processCommit, g.merged.sha);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 2);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 5. Verified descendant already running -> local marks run superseded without reinstalling; fresh install onto a descendant confirms immediately via follows without sleeping.
  for (const releaseVerification of [true, false]) {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f, { releaseVerification });
    if (releaseVerification) {
      g.writeGreen(g.merged);
      g.writeGreen(g.later);
    }
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    let sleepCalls = 0;
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleepCalls += 1; f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(res.state, 'proven', res.reason);
    assert.equal(sleepCalls, 0, `descendant install (releaseVerification=${releaseVerification}) must confirm immediately`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    const retry = await f.call('local');
    assert.equal(retry.state, 'proven', retry.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, 'retry must not replay install');
  }

  // 6. GitHub Compare 503 during descendant install with releaseVerification=false stays unknown (never returns not-executed or replays install on retry).
  {
    const f = fixture(t, [local]);
    const g = setupLocalReleaseGit(f, { releaseVerification: false });
    f.mutate(s => {
      s.compareError = 'HTTP 503: compare unavailable';
    });
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{const target=verb==='install'?${JSON.stringify(g.later.sha)}:sha;if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:target,processCommit:target,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));`);
    await f.call('merge');
    const first = await f.call('local');
    assert.equal(first.state, 'stopped');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    const retry = await f.call('local');
    assert.equal(retry.state, 'stopped');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, 'Compare error must stay unknown and never replay install');
  }
});

test('MONO-977: deploy merge and outcome carry Размер: sizeLine from host receipt and from PR files fallback', async t => {
  // 1. Managed Issue with host review receipt -> merge & outcome carry exact receipt size & sizeLine.
  const f = fixture(t, [{ kind: 'pack' }]);
  const certificate = cert(H);
  manage(f, 1, { certificate });
  const evidenceRoot = path.join(f.root, 'evidence');
  const pinsFile = path.join(f.root, 'dispatch', 'MONO-423-a1', 'pins.json');
  atomicJson(pinsFile, { evidenceRoot, base: OLD, sizeForecast: 'M' });
  const reg = readJson(path.join(f.root, 'workers.json'));
  const { sha256File } = await import('./orchestrator/command-state.mjs');
  reg['MONO-423'].pins = { file: pinsFile, digest: sha256File(pinsFile) };
  atomicJson(path.join(f.root, 'workers.json'), reg);
  const receiptSize = {
    lines: 640, testLines: 262, testShare: 41, files: 14,
    excluded: { files: 1, lines: 120, lock: 1, snapshot: 0, generated: 0, binary: 0 },
    taskChanges: 0, forecast: 'M', actual: 'L', reasons: [], oversized: false,
  };
  atomicJson(path.join(evidenceRoot, `${H}.json`), { receipt: { head: H, size: receiptSize } });

  const merged = await f.call('merge', { workerAttempt: 1, certificate });
  assert.equal(merged.state, 'merged');
  assert.equal(merged.sizeLine, 'Размер: прогноз M, факт 640 строк (тесты 41%), L');
  assert.deepEqual(merged.size, receiptSize);
  const out = await f.call('outcome');
  assert.equal(out.sizeLine, 'Размер: прогноз M, факт 640 строк (тесты 41%), L');
  assert.deepEqual(out.size, receiptSize);

  // 2. Manual PR without receipt/worktree -> PR files fallback applies the same exclusions and test share.
  const m = fixture(t, [{ kind: 'pack' }]);
  m.mutate(s => {
    s.files = [
      { filename: 'src/app.js', additions: 300, deletions: 78, status: 'modified', patch: '@@' },
      { filename: 'tests/app.test.js', additions: 262, deletions: 0, status: 'added', patch: '@@' },
      { filename: 'package-lock.json', additions: 5000, deletions: 0, status: 'modified', patch: '@@' },
    ];
  });
  const mergedManual = await m.call('merge');
  assert.equal(mergedManual.sizeLine, 'Размер: прогноза нет, факт 640 строк (тесты 41%), L');
  assert.equal(mergedManual.size.excluded.lock, 1);
  const outManual = await m.call('outcome');
  assert.equal(outManual.sizeLine, 'Размер: прогноза нет, факт 640 строк (тесты 41%), L');

  // 3. Manual PR fallback respects linguist-generated from GitHub .gitattributes:
  //    - POSIX classes such as [[:digit:]] work on head files (1001-line generated file -> XS);
  //    - removed files read .gitattributes from merge_base_commit.sha even if current main already deleted the rule.
  const FORK = 'f'.repeat(40);
  const g = fixture(t, [{ kind: 'pack' }]);
  g.mutate(s => {
    s.comparisons[`main...${H}`] = { status: 'ahead', merge_base_commit: { sha: FORK }, files: [] };
    s.contentsByRef = {
      [H]: { '.gitattributes': 'gen-[[:digit:]].ts linguist-generated\n' },
      main: {},
      [FORK]: { '.gitattributes': 'old.gen.js linguist-generated=true\n' },
    };
    s.files = [
      { filename: 'gen-4.ts', additions: 1001, deletions: 0, status: 'added', patch: '@@' },
      { filename: 'old.gen.js', additions: 0, deletions: 1001, status: 'removed', patch: '@@' },
      { filename: '.gitattributes', additions: 0, deletions: 1, status: 'removed', patch: '@@' },
    ];
  });
  const mergedGenerated = await g.call('merge');
  assert.equal(mergedGenerated.size.lines, 1);
  assert.equal(mergedGenerated.size.files, 1);
  assert.equal(mergedGenerated.size.actual, 'XS');
  assert.equal(mergedGenerated.size.excluded.generated, 2);
  assert.deepEqual(mergedGenerated.size.reasons, []);
  assert.equal(mergedGenerated.sizeLine, 'Размер: прогноза нет, факт 1 строк (тесты 0%), XS');
  const outGenerated = await g.call('outcome');
  assert.equal(outGenerated.sizeLine, 'Размер: прогноза нет, факт 1 строк (тесты 0%), XS');
});

const certPr = (head, issue, pr) => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/${pr}`;
const landingGuardScript = path.resolve('scripts/orchestrator/landing-guard.mjs');
function authorizeCorrective(root, issue, redSha, reason = 'repair red main') {
  const res = spawnSync(process.execPath, [landingGuardScript, 'corrective', '--issue', issue, '--red-sha', redSha, '--reason', reason, '--root', root], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
}

test('MONO-777: corrective merge passes open red run, closes predecessor after green main, and unblocks next ordinary merge', async t => {
  const CH = '1'.repeat(40), CM = '2'.repeat(40);
  const f = fixture(t, [{ kind: 'pack' }]);
  const cfg = JSON.parse(fs.readFileSync(f.config));
  cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  f.mutate(s => {
    s.main = OLD;
    s.advanceMainOnMerge = true;
    s.landingBySha = { [OLD]: 'green', [M]: 'red', [FM]: 'pending', [CM]: 'green' };
    s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
    s.prs = {
      1: { head: H, merge: M, merged: false },
      2: { head: F, merge: FM, merged: false },
      3: { head: CH, merge: CM, merged: false },
    };
  });
  const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
  const reqC = { issue: 'MONO-425', head: CH, certificate: certPr(CH, 'MONO-425', 3) };
  const setActive = (prNum, head, merge) => f.mutate(s => {
    s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
    s.checks[0].checkSuite.commit.oid = head;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });

  // 1. Task A merges to M; main check on M fails -> run A stays open in waiting-validation.
  setActive(1, H, M);
  const mergedA = await f.call('merge', reqA);
  assert.equal(mergedA.state, 'waiting-validation');
  assert.equal(f.read().main, M);
  assert.equal((await f.call('outcome', reqA)).state, 'waiting-validation');

  // 2. Ordinary Task C without corrective authorization is refused; nothing merges.
  setActive(3, CH, CM);
  await assert.rejects(f.call('merge', reqC), /landing tip is red; corrective authorization required/);
  assert.equal(f.read().prs[3].merged, false);

  // 3. Record corrective authorization for Task B on red SHA M via landing-guard.mjs.
  authorizeCorrective(f.root, 'MONO-424', M, 'fix red main from MONO-423');
  // Task C (not the authorized issue) is still refused.
  await assert.rejects(f.call('merge', reqC), /landing tip is red; corrective authorization required/);
  assert.equal(f.read().prs[3].merged, false);

  // 4. Task B merges to FM; while FM is pending, run A still cannot close.
  setActive(2, F, FM);
  f.mutate(s => { s.checkDelay = 120_000; });
  const mergedB1 = await f.call('merge', reqB);
  f.mutate(s => { s.checkDelay = 0; });
  assert.equal(mergedB1.state, 'waiting-validation');
  assert.equal(f.read().prs[2].merged, true);
  assert.equal(f.read().main, FM);
  assert.equal((await f.call('outcome', reqA)).state, 'waiting-validation');

  // 5. FM turns green while M stays red forever; repeating B merge succeeds and B closes.
  f.mutate(s => { s.landingBySha[FM] = 'green'; });
  const mergedB2 = await f.call('merge', reqB);
  assert.equal(mergedB2.state, 'merged');
  const outB = await f.call('outcome', reqB);
  assert.equal(outB.state, 'closed');
  assert.equal(outB.outcome, 'влито, ждёт выпуска');

  // 6. MONO-1103: no global openOthers lock — once main FM is green, Task C can merge independently even while run A is still open.
  // 7. Task A resumes merge (fast, no 8-min wait on red M) and closes via corrective B.
  setActive(1, H, M);
  const clockBeforeA = f.read().clock;
  const mergedA2 = await f.call('merge', reqA);
  assert.equal(mergedA2.state, 'merged');
  assert.deepEqual(mergedA2.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });
  assert.equal(f.read().clock, clockBeforeA);
  const outA = await f.call('outcome', reqA);
  assert.equal(outA.state, 'closed');
  assert.equal(outA.outcome, 'влито, ждёт выпуска');
  assert.deepEqual(outA.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });

  // 8. Ordinary Task C merges and closes immediately on merge.
  setActive(3, CH, CM);
  const mergedC = await f.call('merge', reqC);
  assert.equal(mergedC.state, 'merged');
  assert.equal(mergedC.closed, true);
  assert.equal((await f.call('outcome', reqC)).state, 'closed');
});

test('MONO-777: local target uses green corrective commit without downgrading and guards concurrent target runs', async t => {
  const f = fixture(t, [{ kind: 'local', command: 'node local.mjs', check: 'node health.mjs' }]);
  const cfg = JSON.parse(fs.readFileSync(f.config));
  cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  f.mutate(s => {
    s.main = OLD;
    s.advanceMainOnMerge = true;
    s.landingBySha = { [OLD]: 'green', [M]: 'red', [FM]: 'green' };
    s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
    s.prs = {
      1: { head: H, merge: M, merged: false },
      2: { head: F, merge: FM, merged: false },
    };
  });
  const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
  const setActive = (prNum, head, merge) => f.mutate(s => {
    s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
    s.checks[0].checkSuite.commit.oid = head;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });

  setActive(1, H, M);
  assert.equal((await f.call('merge', reqA)).state, 'waiting-validation');
  authorizeCorrective(f.root, 'MONO-424', M);

  setActive(2, F, FM);
  assert.equal((await f.call('merge', reqB)).state, 'merged');

  // B installs FM and closes.
  assert.equal((await f.call('local', reqB)).state, 'proven');
  await f.call('check', { ...reqB, kind: 'scenario', result: 'green', id: FM, surface: 'local', attempt: 1, url: '' });
  assert.equal((await f.call('outcome', reqB)).outcome, 'выкатили и проверили');

  // A now installs/proves green FM (never broken M) and closes with correctedBy.
  assert.equal((await f.call('local', reqA)).state, 'proven');
  assert.equal(f.read().local.processCommit, FM);
  assert.equal(f.read().calls.some(c => c[0] === 'local' && c[1] === 'install' && c[2] === M), false);
  await f.call('check', { ...reqA, kind: 'scenario', result: 'green', id: FM, surface: 'local', attempt: 1, url: '' });
  const outA = await f.call('outcome', reqA);
  assert.equal(outA.state, 'closed');
  assert.equal(outA.outcome, 'выкатили и проверили');
  assert.deepEqual(outA.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });
});

test('MONO-777: corrective merge refuses green/pending tip, validated open run, diverged history; handles A->B->C chain and mergeLost recovery', async t => {
  const CH = '1'.repeat(40), CM = '2'.repeat(40);
  // 1. Pending tip still blocks without green validation; green tip merges cleanly without global openOthers serialization.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    const cfg = JSON.parse(fs.readFileSync(f.config));
    cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
    fs.writeFileSync(f.config, JSON.stringify(cfg));
    f.mutate(s => {
      s.main = OLD; s.advanceMainOnMerge = true;
      s.landingBySha = { [OLD]: 'green', [M]: 'red', [FM]: 'green' };
      s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
    });
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    await f.call('merge', reqA);
    authorizeCorrective(f.root, 'MONO-424', M);
    f.mutate(s => {
      s.landingBySha[M] = 'pending'; s.head = F; s.merge = FM; s.merged = false;
      s.checks[0].checkSuite.commit.oid = F;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock - 1000).toISOString() }];
    });
    await assert.rejects(f.call('merge', reqB), /landing tip validation unfinished/);
    assert.equal(f.read().prs[2].merged, false);
    // Once M turns green, B merges without global openOthers blocking.
    f.mutate(s => { s.landingBySha[M] = 'green'; });
    assert.equal((await f.call('merge', reqB)).state, 'merged');
    assert.equal(f.read().prs[2].merged, true);
  }

  // 2. Two-step chain A (red M) -> B (red FM, mergeLost recovery) -> C (green CM); diverged history blocks closure.
  const f = fixture(t, [{ kind: 'pack' }]);
  const cfg = JSON.parse(fs.readFileSync(f.config));
  cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  f.mutate(s => {
    s.main = OLD; s.advanceMainOnMerge = true;
    s.landingBySha = { [OLD]: 'green', [M]: 'red', [FM]: 'red', [CM]: 'green' };
    s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
    s.comparisons[`${FM}...${CM}`] = { status: 'ahead', files: [] };
    s.prs = {
      1: { head: H, merge: M, merged: false },
      2: { head: F, merge: FM, merged: false },
      3: { head: CH, merge: CM, merged: false },
    };
  });
  const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
  const reqC = { issue: 'MONO-425', head: CH, certificate: certPr(CH, 'MONO-425', 3) };
  const setActive = (prNum, head, merge) => f.mutate(s => {
    s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
    s.checks[0].checkSuite.commit.oid = head;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });

  setActive(1, H, M);
  assert.equal((await f.call('merge', reqA)).state, 'waiting-validation');
  authorizeCorrective(f.root, 'MONO-424', M);

  // B hits mergeLost (connection reset after GitHub merged), then retries merge cleanly.
  setActive(2, F, FM);
  f.mutate(s => { s.mergeLost = true; });
  await assert.rejects(f.call('merge', reqB), /connection reset/);
  assert.equal(f.read().prs[2].merged, true);
  assert.equal((await f.call('merge', reqB)).state, 'waiting-validation');
  // While FM is still red, A cannot close.
  assert.equal((await f.call('outcome', reqA)).state, 'waiting-validation');

  // Authorize C for red FM; C merges CM (green).
  authorizeCorrective(f.root, 'MONO-425', FM);
  setActive(3, CH, CM);
  assert.equal((await f.call('merge', reqC)).state, 'merged');
  assert.equal((await f.call('outcome', reqC)).state, 'closed');

  // If history diverged (M not ancestor of FM), A stays waiting-validation.
  f.mutate(s => { s.comparisons[`${M}...${FM}`] = { status: 'diverged', files: [] }; });
  assert.equal((await f.call('outcome', reqA)).state, 'waiting-validation');
  f.mutate(s => { s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] }; });

  // Both B and A now close via green CM.
  const outB = await f.call('outcome', reqB);
  assert.equal(outB.state, 'closed');
  assert.deepEqual(outB.correctedBy, { issue: 'MONO-425', head: CH, pr: 3, merge: CM });
  const outA = await f.call('outcome', reqA);
  assert.equal(outA.state, 'closed');
  assert.deepEqual(outA.correctedBy, { issue: 'MONO-425', head: CH, pr: 3, merge: CM });
});

test('MONO-777 review: rerun-green never downgrades local, A->B->C shared local closes LIFO, and rollback repair unblocks open predecessor', async t => {
  const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };
  const CH = '1'.repeat(40), CM = '2'.repeat(40), DH = '3'.repeat(40), DM = '4'.repeat(40);
  const setup = (prs, landingBySha, comparisons) => {
    const f = fixture(t, [local]);
    const cfg = JSON.parse(fs.readFileSync(f.config));
    cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
    fs.writeFileSync(f.config, JSON.stringify(cfg));
    f.mutate(s => {
      s.main = OLD;
      s.advanceMainOnMerge = true;
      s.landingBySha = landingBySha;
      Object.assign(s.comparisons, comparisons);
      Object.assign(s.commitConfigs, { [CM]: {}, [DM]: {} });
      s.prs = prs;
    });
    const setActive = (prNum, head, merge) => f.mutate(s => {
      s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
      s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
    });
    return { f, setActive };
  };

  // 1. A red, B fixes and installs FM, then M rerun turns green -> A still uses FM and never downgrades to M.
  {
    const { f, setActive } = setup(
      { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } },
      { [OLD]: 'green', [M]: 'red', [FM]: 'green' },
      { [`${M}...${FM}`]: { status: 'ahead', files: [] } },
    );
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    setActive(1, H, M);
    assert.equal((await f.call('merge', reqA)).state, 'waiting-validation');
    authorizeCorrective(f.root, 'MONO-424', M);
    setActive(2, F, FM);
    assert.equal((await f.call('merge', reqB)).state, 'merged');
    assert.equal((await f.call('local', reqB)).state, 'proven');
    await f.call('check', { ...reqB, kind: 'scenario', result: 'green', id: FM, surface: 'local', attempt: 1, url: '' });
    assert.equal((await f.call('outcome', reqB)).outcome, 'выкатили и проверили');
    const installsBeforeA = f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length;

    // Rerun turns M green; resuming A must keep corrective FM and never downgrade the host to M.
    f.mutate(s => { s.landingBySha[M] = 'green'; });
    setActive(1, H, M);
    const resA = await f.call('merge', reqA);
    assert.equal(resA.state, 'merged');
    assert.deepEqual(resA.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });
    assert.equal((await f.call('local', reqA)).state, 'proven');
    assert.equal(f.read().local.processCommit, FM);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, installsBeforeA);
    await f.call('check', { ...reqA, kind: 'scenario', result: 'green', id: FM, surface: 'local', attempt: 1, url: '' });
    const outA = await f.call('outcome', reqA);
    assert.equal(outA.state, 'closed');
    assert.equal(outA.outcome, 'выкатили и проверили');
    assert.deepEqual(outA.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });
  }

  // 2. A and B both red, C green and closed on shared local target -> B closes over predecessor A (LIFO), then A closes.
  {
    const { f, setActive } = setup(
      { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false }, 3: { head: CH, merge: CM, merged: false } },
      { [OLD]: 'green', [M]: 'red', [FM]: 'red', [CM]: 'green' },
      { [`${M}...${FM}`]: { status: 'ahead', files: [] }, [`${FM}...${CM}`]: { status: 'ahead', files: [] }, [`${M}...${CM}`]: { status: 'ahead', files: [] } },
    );
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    const reqC = { issue: 'MONO-425', head: CH, certificate: certPr(CH, 'MONO-425', 3) };
    setActive(1, H, M);
    assert.equal((await f.call('merge', reqA)).state, 'waiting-validation');
    authorizeCorrective(f.root, 'MONO-424', M);
    setActive(2, F, FM);
    assert.equal((await f.call('merge', reqB)).state, 'waiting-validation');
    authorizeCorrective(f.root, 'MONO-425', FM);
    setActive(3, CH, CM);
    assert.equal((await f.call('merge', reqC)).state, 'merged');
    assert.equal((await f.call('local', reqC)).state, 'proven');
    await f.call('check', { ...reqC, kind: 'scenario', result: 'green', id: CM, surface: 'local', attempt: 1, url: '' });
    assert.equal((await f.call('outcome', reqC)).outcome, 'выкатили и проверили');

    // Once C closes, B and A both prove CM without downgrading and close cleanly.
    assert.equal((await f.call('local', reqB)).state, 'proven');
    assert.equal(f.read().local.processCommit, CM);
    await f.call('check', { ...reqB, kind: 'scenario', result: 'green', id: CM, surface: 'local', attempt: 1, url: '' });
    const outB = await f.call('outcome', reqB);
    assert.equal(outB.state, 'closed');
    assert.equal(outB.outcome, 'выкатили и проверили');
    assert.deepEqual(outB.correctedBy, { issue: 'MONO-425', head: CH, pr: 3, merge: CM });

    // Now A proves CM and closes cleanly.
    assert.equal((await f.call('local', reqA)).state, 'proven');
    assert.equal(f.read().local.processCommit, CM);
    await f.call('check', { ...reqA, kind: 'scenario', result: 'green', id: CM, surface: 'local', attempt: 1, url: '' });
    const outA = await f.call('outcome', reqA);
    assert.equal(outA.state, 'closed');
    assert.equal(outA.outcome, 'выкатили и проверили');
    assert.deepEqual(outA.correctedBy, { issue: 'MONO-425', head: CH, pr: 3, merge: CM });
  }

  // 3. B fixes red A, fails health and rolls back -> A stays blocked on rollback, repair PR merges over open A, restores service, and A then closes on the repaired commit without downgrading.
  {
    const { f, setActive } = setup(
      {
        1: { head: H, merge: M, merged: false },
        2: { head: F, merge: FM, merged: false },
        3: { head: CH, merge: CM, merged: false },
        4: { head: DH, merge: DM, merged: false },
      },
      { [OLD]: 'green', [M]: 'red', [FM]: 'green', [CM]: 'green', [DM]: 'green' },
      { [`${M}...${FM}`]: { status: 'ahead', files: [] }, [`${FM}...${CM}`]: { status: 'ahead', files: [] }, [`${M}...${CM}`]: { status: 'ahead', files: [] } },
    );
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    const reqR = { issue: 'MONO-425', head: CH, certificate: certPr(CH, 'MONO-425', 3) };
    const reqD = { issue: 'MONO-426', head: DH, certificate: certPr(DH, 'MONO-426', 4) };

    setActive(1, H, M);
    assert.equal((await f.call('merge', reqA)).state, 'waiting-validation');
    authorizeCorrective(f.root, 'MONO-424', M);

    setActive(2, F, FM);
    assert.equal((await f.call('merge', reqB)).state, 'merged');
    f.mutate(s => { s.healthByCommit = { [FM]: 1, [OLD]: 0, [CM]: 0 }; });
    assert.equal((await f.call('local', { ...reqB, repairIssue: 'MONO-425' })).outcome, 'откатили');
    assert.equal(f.read().local.processCommit, OLD);
    assert.equal((await f.call('outcome', reqB)).outcome, 'откатили');
    assert.equal(fs.existsSync(f.rbFile()), true);

    // Predecessor A cannot install while target is on rollback, and an unrelated PR D cannot merge.
    await assert.rejects(f.call('local', reqA), /product on rollback/);
    setActive(4, DH, DM);
    await assert.rejects(f.call('merge', reqD), /product on rollback; only recorded repair Issue allowed/);

    // Authorized rollback repair PR R merges over open predecessor A, installs CM, archives rollback, and closes.
    setActive(3, CH, CM);
    assert.equal((await f.call('merge', { ...reqR, fix: 'MONO-425' })).state, 'merged');
    await assert.rejects(f.call('local', reqA), /product on rollback/);
    assert.equal((await f.call('local', reqR)).state, 'awaiting-local-scenario');
    await f.call('check', { ...reqR, kind: 'scenario', result: 'green', id: CM, surface: 'local', attempt: 1, url: '' });
    assert.equal((await f.call('local', reqR)).state, 'proven');
    assert.equal(fs.existsSync(f.rbFile()), false);
    assert.equal((await f.call('outcome', reqR)).outcome, 'выкатили и проверили');

    // Now predecessor A resumes: if GitHub Compare fails (HTTP 503), local A stops without installing broken FM over CM.
    const installsBeforeA = f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length;
    setActive(1, H, M);
    assert.equal((await f.call('merge', reqA)).state, 'merged');
    f.mutate(s => { s.comparisons[`${FM}...${CM}`] = { error: 'HTTP 503: compare unavailable' }; });
    const stoppedA = await f.call('local', reqA);
    assert.equal(stoppedA.state, 'stopped');
    assert.match(stoppedA.reason, /HTTP 503/);
    assert.equal(f.read().local.processCommit, CM);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, installsBeforeA);
    // Once Compare recovers, local A clears the stop and proves CM without downgrading to FM or M.
    f.mutate(s => { s.comparisons[`${FM}...${CM}`] = { status: 'ahead', files: [] }; });
    assert.equal((await f.call('local', reqA)).state, 'proven');
    assert.equal(f.read().local.processCommit, CM);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, installsBeforeA);
    await f.call('check', { ...reqA, kind: 'scenario', result: 'green', id: CM, surface: 'local', attempt: 1, url: '' });
    const outA = await f.call('outcome', reqA);
    assert.equal(outA.state, 'closed');
    assert.equal(outA.outcome, 'выкатили и проверили');
    assert.deepEqual(outA.correctedBy, { issue: 'MONO-424', head: F, pr: 2, merge: FM });
  }
});

test('MONO-634: Deploy waives red Greptile app check per check even when another app shares its name', async t => {
  const name = 'Greptile Security Review';
  const greptileRed = { __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'greptile-apps' }, commit: { oid: H } } };
  const actionsGreen = { __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' }, commit: { oid: H } } };
  const actionsRed = { ...actionsGreen, conclusion: 'FAILURE' };
  const actionsPending = { ...actionsGreen, status: 'IN_PROGRESS', conclusion: null };
  const actionsOldHead = { ...actionsGreen, checkSuite: { app: { slug: 'github-actions' }, commit: { oid: F } } };

  // 1. Red Greptile check + green GitHub Actions check with the same name -> Deploy merges on UNSTABLE (matching Ship).
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push(greptileRed, actionsGreen);
    });
    await f.call('merge');
    assert.equal(f.read().merged, true);
  }

  // 2. Non-Greptile same-named check that is red, pending, or from an old head still blocks Deploy.
  for (const [label, badActions] of [['red', actionsRed], ['pending', actionsPending], ['old head', actionsOldHead]]) {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push(greptileRed, badActions);
    });
    await assert.rejects(f.call('merge'), /checks unfinished or red/, `non-Greptile ${label} must block`);
    assert.equal(f.read().merged, false);
  }

  // 3. Required rule on the colliding name: red Greptile + green GitHub Actions merges, while red GitHub Actions blocks even if listed in botChecks.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: name }] } }];
      s.checks.push(greptileRed, actionsGreen);
    });
    await f.call('merge');
    assert.equal(f.read().merged, true);
  }
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    const config = readJson(f.config);
    config.orchestration = { ship: { botChecks: [name] } };
    fs.writeFileSync(f.config, JSON.stringify(config));
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: name }] } }];
      s.checks.push(greptileRed, actionsRed);
    });
    await assert.rejects(f.call('merge'), /checks unfinished or red/);
    assert.equal(f.read().merged, false);
  }

  // 4. StatusContext with the same name: green StatusContext merges, red StatusContext blocks.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push(greptileRed, { __typename: 'StatusContext', context: name, state: 'SUCCESS', createdAt: new Date(T - 1000).toISOString() });
    });
    await f.call('merge');
    assert.equal(f.read().merged, true);
  }
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.request.certificate += '\nБот: нет';
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push(greptileRed, { __typename: 'StatusContext', context: name, state: 'FAILURE', createdAt: new Date(T - 1000).toISOString() });
    });
    await assert.rejects(f.call('merge'), /checks unfinished or red/);
    assert.equal(f.read().merged, false);
  }

  // 5. Green Greptile never excuses an unrelated UNSTABLE.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push({ ...greptileRed, conclusion: 'SUCCESS' }, actionsGreen);
    });
    await assert.rejects(f.call('merge'), /merge state is not clean/);
    assert.equal(f.read().merged, false);
  }
});

test('MONO-792: a deleted dangerous bot reply survives in full and stays open after a failed collection', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-long-late-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const body = 'P1\n' + 'x'.repeat(5010) + ' data loss';
  const f = lateFixture({ ...pr437, body }), id = pr437.node_id;
  const binding = { root, issue: 'MONO-792', attempt: 1, pr: 437, repo: 'darkdepot/mono' };
  const load = () => ({ ...f, grants: [path.join(root, 'reports')], receipt: null });
  const json = (...args) => args[1] === 'user' ? lateOwner.user : [f.data.issueComments];
  const post = (...args) => f.data.issueComments.push({ node_id: 'posted', user: lateOwner.user,
    body: args.at(-1).slice('body='.length), created_at: isoLate(2000) });
  await publishLateReply(binding, { id, kind: 'dangerous', reason: 'Риск потери данных.' }, { load, json, post });
  const [saved] = readJson(replyJournalFile(binding)).replies;
  assert.equal(saved.remark.body.length, body.length);
  f.journal.push(saved);
  f.data.reviewComments = [];
  f.data.snapshot.head = F;
  f.publications.push(latePublication(F, 3000));
  const [remark] = collectRemarks({ ...f.data, late: f }).map(requestRemark);
  assert.equal(remark.body, body);
  assert.deepEqual(f.open(null), [id]);
  await assert.rejects(publishLateReply(binding, { id, kind: 'fixed', head: F, reason: 'Правка.' }, { load, json, post }), /fix requires green Ship/);
});

test('MONO-792: classified dangerous late bot remarks preserve sealed onHead over later collector observation and keep full >4000 P2 text through fixed/Deploy', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-792-classified-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binding = { root, issue: 'MONO-792', attempt: 1, pr: 437, repo: 'darkdepot/mono' };

  // 1. Late P1 Greptile issue comment registered dangerous on H, fixed & verified on F;
  //    collector first observes the comment on F (observedHeads=[F]), must NOT overwrite sealed onHead=H.
  {
    const p1 = { node_id: 'IC_p1_late', user: { login: 'greptile-apps[bot]', type: 'Bot' },
      body: 'P1\nData loss on late path', created_at: isoLate(1500), updated_at: isoLate(1500) };
    const f = lateFixture();
    f.data.reviewComments = [];
    f.data.issueComments = [p1];
    f.data.snapshot.botComments = [{ id: p1.node_id, body: p1.body, user: p1.user, createdAt: p1.created_at, updatedAt: p1.updated_at }];
    let currentReceipt = null;
    const load = () => ({ ...f, grants: [path.join(root, 'reports')], receipt: currentReceipt });
    const json = (...args) => args[1] === 'user' ? lateOwner.user : [f.data.issueComments];
    let replyAt = 2000;
    const post = (...args) => f.data.issueComments.push({ node_id: 'posted-p1-' + f.data.issueComments.length, user: lateOwner.user,
      body: args.at(-1).slice('body='.length), created_at: isoLate(replyAt += 1000) });
    const dangerReply = await publishLateReply(binding, { id: p1.node_id, kind: 'dangerous', reason: 'Опасно.' }, { load, json, post });
    assert.equal(dangerReply.onHead, H);
    f.journal.push(dangerReply);

    // Move PR to F and simulate collector observing IC_p1_late for the FIRST time on F.
    f.data.snapshot.head = F;
    f.data.snapshot.botComments[0].head = F;
    f.data.snapshot.botComments[0].observedHeads = [F];
    f.publications.push(latePublication(F, 3000));
    const [remark] = collectRemarks({ ...f.data, late: f }).map(requestRemark);
    assert.equal(remark.head, H, 'sealed classified.onHead must win over later first collector observation on F');
    const [{ key }] = prRemarkFindings([remark]);
    currentReceipt = { head: F, recordedAt: isoLate(2500), prRemarks: [remark], review: { round: 2, outcome: 'clean',
      taskChanges: [{ text: `Исправить замечание ${p1.node_id}.` }],
      record: { rounds: [{ head: F, number: 2, findingKeys: [key] }],
        findings: [{ key, status: 'closed', unchecked: false, firstSeenHead: H, lastCheckedHead: F }] } } };
    const fixReply = await publishLateReply(binding, { id: p1.node_id, kind: 'fixed', head: F, reason: 'Исправлено.' }, { load, json, post });
    f.journal.push(fixReply);
    assert.deepEqual(f.open(currentReceipt), [], 'Deploy must see the classified late P1 remark as closed on F');

    // 1b. If Greptile edits that P1 on F (new textDigest), observed.head=F must win over old sealed onHead=H:
    //     fixed on F is rejected and Deploy keeps the edited remark open until fixed on a later head G.
    const editedBody = 'P1\nNew data loss introduced on F';
    f.data.issueComments[0] = { ...p1, body: editedBody, updated_at: isoLate(3500) };
    f.data.snapshot.botComments[0] = {
      id: p1.node_id, body: editedBody, user: p1.user, createdAt: p1.created_at, updatedAt: isoLate(3500),
      head: F, observedHeads: [F],
    };
    const [editedRemark] = collectRemarks({ ...f.data, late: f }).map(requestRemark);
    assert.equal(editedRemark.head, F, 'edited dangerous comment must use new observation head F, not stale onHead H');
    const forgedOnF = { ...editedRemark, head: H };
    const [{ key: editedKey }] = prRemarkFindings([forgedOnF]);
    currentReceipt = { head: F, recordedAt: isoLate(3600), prRemarks: [forgedOnF], review: { round: 3, outcome: 'clean',
      taskChanges: [{ text: `Исправить замечание ${p1.node_id}.` }],
      record: { rounds: [{ head: F, number: 3, findingKeys: [editedKey] }],
        findings: [{ key: editedKey, status: 'closed', unchecked: false, firstSeenHead: H, lastCheckedHead: F }] } } };
    await assert.rejects(
      publishLateReply(binding, { id: p1.node_id, kind: 'fixed', head: F, reason: 'Исправлено.' }, { load, json, post }),
      /fix requires green Ship/,
      'fixed on F must be rejected when P1 text was edited on F',
    );
    assert.deepEqual(f.open(currentReceipt), [p1.node_id], 'Deploy must keep the P1 edited on F open');

    const G = '4'.repeat(40);
    f.data.snapshot.head = G;
    f.data.snapshot.botComments[0].observedHeads = [F, G];
    f.publications.push(latePublication(G, 4000));
    const [editedOnG] = collectRemarks({ ...f.data, late: f }).map(requestRemark);
    assert.equal(editedOnG.head, F);
    const [{ key: editedGKey }] = prRemarkFindings([editedOnG]);
    currentReceipt = { head: G, recordedAt: isoLate(4100), prRemarks: [editedOnG], review: { round: 4, outcome: 'clean',
      taskChanges: [{ text: `Исправить замечание ${p1.node_id}.` }],
      record: { rounds: [{ head: G, number: 4, findingKeys: [editedGKey] }],
        findings: [{ key: editedGKey, status: 'closed', unchecked: false, firstSeenHead: F, lastCheckedHead: G }] } } };
    const fixOnG = await publishLateReply(binding, { id: p1.node_id, kind: 'fixed', head: G, reason: 'Исправлено на G.' }, { load, json, post });
    f.journal.push(fixOnG);
    assert.deepEqual(f.open(currentReceipt), [], 'Deploy closes the edited P1 once fixed and verified on later head G');
  }

  // 2. Live P2 bot comment > 4000 chars marked dangerous keeps full unclipped text in verifiesLateFix (fixed + Deploy).
  {
    const binding2 = { root, issue: 'MONO-793', attempt: 1, pr: 438, repo: 'darkdepot/mono' };
    const longP2 = 'P2\n' + 'z'.repeat(5010) + ' subtle data risk';
    const p2Comment = { ...pr437, node_id: 'RC_long_p2', body: longP2 };
    const f = lateFixture(p2Comment);
    let currentReceipt = null;
    const load = () => ({ ...f, grants: [path.join(root, 'reports')], receipt: currentReceipt });
    const json = (...args) => args[1] === 'user' ? lateOwner.user : [f.data.issueComments];
    const post = (...args) => f.data.issueComments.push({ node_id: 'posted-p2-' + f.data.issueComments.length, user: lateOwner.user,
      body: args.at(-1).slice('body='.length), created_at: isoLate(2000 + f.data.issueComments.length * 100) });
    const dangerReply = await publishLateReply(binding2, { id: p2Comment.node_id, kind: 'dangerous', reason: 'Реальный риск данных.' }, { load, json, post });
    f.journal.push(dangerReply);
    f.data.snapshot.head = F;
    f.publications.push(latePublication(F, 3000));
    const [remark] = collectRemarks({ ...f.data, late: f }).map(requestRemark);
    assert.equal(remark.body, longP2, 'checker receives full unclipped >4000 P2 text once classified dangerous');
    assert.equal(remark.urgent, true);
    const [{ key }] = prRemarkFindings([remark]);
    currentReceipt = { head: F, recordedAt: isoLate(2500), prRemarks: [remark], review: { round: 2, outcome: 'clean',
      taskChanges: [{ text: `Исправить замечание ${p2Comment.node_id}.` }],
      record: { rounds: [{ head: F, number: 2, findingKeys: [key] }],
        findings: [{ key, status: 'closed', unchecked: false, firstSeenHead: H, lastCheckedHead: F }] } } };
    const fixReply = await publishLateReply(binding2, { id: p2Comment.node_id, kind: 'fixed', head: F, reason: 'Исправлено.' }, { load, json, post });
    f.journal.push(fixReply);
    assert.deepEqual(f.open(currentReceipt), [], 'Deploy must close live >4000 P2 dangerous remark after verified fix');
  }
});

test('MONO-1085: green PR with red optional bot (Devin Review) and no certificate passes Ship -> watcher -> Deploy', async t => {
  const runFlow = async ({ requiredRules = [], extraChecks = [] } = {}) => {
    const f = fixture(t, [{ kind: 'pack' }]);
    const issue = f.request.issue;
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      if (requiredRules.length) s.requiredRules = requiredRules;
      s.checks.push(
        { __typename: 'CheckRun', name: 'Devin Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } },
        ...extraChecks,
      );
    });

    // 1. Ship evaluates the live PR snapshot and builds the new prReport (no certificate, no binding.bot).
    const snapshot = readShipSnapshot(f.request.repo, 1);
    assert.equal(evaluateShip(snapshot, null, { botChecks: ['Greptile Review'] }), 'all ship conditions satisfied');
    const prReport = shipReportFromPr({ repo: f.request.repo, number: 1, issue, head: H, snapshot });
    assert.equal(prReport.pr, 1);
    assert.equal(prReport.head, H);

    // 2. Worker publishes code + green Ship phase report (no certificate, no preflight) and watcher confirms it.
    const identity = { packVersion: 'fixture', surfaceRevision: 4 };
    const worktree = path.join(f.root, 'worktree');
    const reports = path.join(f.root, 'reports');
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(reports, { recursive: true });
    const log = path.join(f.root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, JSON.stringify({ type: 'thread.started', thread_id: 'fixture' }) + '\n');
    const pins = path.join(f.root, 'dispatch', `${issue}-a1`, 'pins.json');
    atomicJson(pins, {
      root: f.root, worktree, ...identity,
      baseRef: 'origin/main', workerWritableRoots: [worktree, reports],
    });
    const entry = {
      issue, attempt: 1, stage: 'mono-deliver', transport: 'codex-cli',
      worktree, log, pid: process.pid, thread_id: 'fixture',
      spawned_at: '2020-01-01T00:00:00Z', ...identity,
      pins: { file: pins, digest: sha256File(pins) },
    };
    atomicJson(path.join(f.root, 'workers.json'), { [issue]: entry });
    atomicJson(path.join(f.root, 'attempts.json'), { [issue]: 1 });
    atomicJson(path.join(f.root, 'control.json'), { state: 'active' });
    const writable_roots = [worktree, reports];
    publishPhase({
      ...identity, issue, attempt: 1, stage: 'mono-deliver', phase: 'code', sequence: 1, kind: 'phase', head: H,
      capsule: { phase: 'code', head: H, decisions: [], writable_roots },
    }, path.join(reports, `${issue}-phase-code.json`), f.root);
    const shipFile = path.join(reports, `${issue}-phase-ship.json`);
    const published = publishPhase({
      ...identity, issue, attempt: 1, stage: 'mono-deliver', phase: 'ship', sequence: 2, kind: 'phase',
      status: 'green', head: H, pr: 1, prReport,
      capsule: { phase: 'ship', head: H, decisions: [], writable_roots },
    }, shipFile, f.root);
    assert.equal(published.certificate, undefined);
    atomicJson(path.join(reports, `${issue}-mono-deliver.json`), published);

    const watchResult = spawnSync(process.execPath, [
      fileURLToPath(new URL('./watch-workers.mjs', import.meta.url)), '--root', f.root, '--once',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(watchResult.error);
    assert.equal(watchResult.status, 0, watchResult.stdout + watchResult.stderr);
    assert.doesNotMatch(watchResult.stderr, /green Ship publication unconfirmed/, watchResult.stderr);
    assert.match(watchResult.stdout, new RegExp(`EVENT:phase ${issue}`));
    assert.match(watchResult.stdout, new RegExp(`EVENT:green ${issue}`));
    const history = greenShipHistory({ root: f.root, issue, attempt: 1, repo: f.request.repo, pr: 1, worktree });
    assert.equal(history.length, 1);
    assert.equal(history[0].head, H);
    assert.equal(history[0].pr, 1);

    // 3. Deploy merges on the new prReport without certificate even though UNSTABLE is caused by optional red checks.
    const merged = await f.call('merge', { workerAttempt: 1, certificate: undefined, pr: 1, prReport });
    assert.equal(merged.state, 'merged');
    assert.equal(f.read().merged, true);
    assert.equal(merges(f), 1);
    return { f, prReport };
  };

  // Case A: no branch-protection rulesets, red optional Devin Review + green validate.
  await runFlow();

  // Case B: required check `validate` passes; both optional Devin Review and optional non-bot check are red.
  await runFlow({
    requiredRules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate' }] } }],
    extraChecks: [{ __typename: 'CheckRun', name: 'optional-lint', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } }],
  });

  // Case C: required check `validate` itself is red -> Deploy still refuses without merging.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    f.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate' }] } }];
      s.checks[0].conclusion = 'FAILURE';
      s.checks.push({ __typename: 'CheckRun', name: 'Devin Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } });
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), /checks unfinished or red/);
    assert.equal(f.read().merged, false);
  }
});

test('MONO-1103: concurrent merges proceed while another deploy run is open and launch.lock is held, with single pre-merge GitHub reads', async t => {
  const f = fixture(t, [web]);
  f.mutate(s => {
    s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
  });
  const req1 = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const req2 = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };

  // PR #1 merges and stays open (waiting for Vercel prove).
  const res1 = await f.call('merge', req1);
  assert.equal(res1.state, 'merged');
  assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).closedAt, undefined);

  // Actively hold launch.lock; PR #2 must not touch launch.lock or block on open PR #1.
  const launchLock = path.join(f.root, 'launch.lock');
  fs.writeFileSync(launchLock, JSON.stringify({ pid: process.pid, holder: 'external' }));
  f.mutate(s => {
    s.head = F; s.merge = FM; s.merged = false; s.calls = [];
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });
  const res2 = await f.call('merge', req2);
  assert.equal(res2.state, 'merged');
  assert.equal(f.read().prs[2].merged, true);
  assert.equal(JSON.parse(fs.readFileSync(launchLock, 'utf8')).holder, 'external', 'deploy merge must not take or remove launch.lock');
  const calls2 = f.read().calls.filter(c => c[0] === 'gh');
  const snapshotReads = calls2.filter(c => c.some(a => String(a).includes('statusCheckRollup'))).length;
  const remarksReads = calls2.filter(c => c.includes('repos/test/product/pulls/2/comments')).length;
  assert.equal(snapshotReads, 1, 'pre-merge readShipSnapshot runs once, not twice');
  assert.equal(remarksReads, 1, 'pre-merge readPrPublications runs once, not twice');
});

test('MONO-1103: kind none and ordinary pack close immediately on merge and skip duplicate main landingCheck on identical PR CI tree', async t => {
  const TREE1 = '1'.repeat(40), TREE2 = '2'.repeat(40);

  // 1. Ordinary pack PR with landing.validation + matching PR CI tree skips post-merge main check and closes immediately;
  //    immediately following PR #2 also skips pre-merge tip check on M while M push CI is still pending.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    guarded(f, 600);
    f.mutate(s => {
      s.main = OLD; s.advanceMainOnMerge = true;
      s.landingBySha = { [OLD]: 'green', [M]: 'pending', [FM]: 'pending' };
      s.commitTrees = { [H]: TREE1, [M]: TREE1, [F]: TREE2, [FM]: TREE2 };
      s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
    });
    const req1 = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const req2 = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };

    const merged1 = await f.call('merge', req1);
    assert.equal(merged1.state, 'merged');
    assert.equal(merged1.closed, true);
    assert.equal(merged1.outcome, 'влито, ждёт выпуска');
    assert.equal(f.read().clock, T, 'no 4-minute poll wait when PR CI verified the identical tree');
    const run1 = readJson(path.join(f.root, 'landing/deploy', `${H}.json`));
    assert.ok(run1.closedAt);
    assert.equal(run1.landing.code, 0);
    assert.equal(run1.landing.verifiedByPrCi, true);
    assert.equal(run1.landing.tree, TREE1);
    assert.equal(f.read().calls.some(c => c.some(a => String(a).includes(`/commits/${M}/check-runs`))), false,
      'duplicate post-merge check-runs read on M is skipped');

    // PR #2 merges while M push CI is still pending on GitHub: tip M is re-read (pending, not red) and PR-CI verification is reused without blocking.
    f.mutate(s => {
      s.head = F; s.merge = FM; s.merged = false; s.calls = [];
      s.checks[0].checkSuite.commit.oid = F;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock - 1000).toISOString() }];
    });
    const merged2 = await f.call('merge', req2);
    assert.equal(merged2.state, 'merged');
    assert.equal(merged2.closed, true);
    assert.equal(merged2.outcome, 'влито, ждёт выпуска');
    assert.equal(f.read().calls.some(c => c.some(a => String(a).includes(`/commits/${FM}/check-runs`))), false,
      'post-merge check-runs on identical-tree FM is skipped');
  }

  // 2. When merge commit tree differs from PR head tree, deploy still runs landingCheck on main.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    guarded(f, 600);
    f.mutate(s => {
      s.main = OLD; s.advanceMainOnMerge = true;
      s.landingBySha = { [OLD]: 'green', [M]: 'green' };
      s.commitTrees = { [H]: TREE1, [M]: TREE2 };
    });
    const merged = await f.call('merge');
    assert.equal(merged.state, 'merged');
    assert.equal(merged.closed, true);
    assert.equal(f.savedRun().landing.verifiedByPrCi, undefined);
    assert.equal(f.read().calls.some(c => c.some(a => String(a).includes(`/commits/${M}/check-runs`))), true,
      'different merge tree still triggers post-merge landingCheck');
  }

  // 3. Kind none closes immediately on merge and allows closeout retirement without a separate outcome call.
  {
    const f = fixture(t, [none]);
    manage(f, 1);
    const merged = await f.call('merge', { workerAttempt: 1 });
    assert.equal(merged.state, 'merged');
    assert.equal(merged.closed, true);
    assert.equal(merged.outcome, 'выкатили, не проверено');
    assert.ok(f.savedRun().closedAt);
    const retired = retire(f, 1, 'closeout');
    assert.equal(retired.status, 0, retired.stdout + retired.stderr);
  }
});

test('MONO-1103 Astra blocker 1: late local A or prove A does not downgrade over newer installed/proven descendant B', async t => {
  // 1a. Local: A and B both merged, B installs FM first; late `local A` marks A superseded by FM and never runs install M.
  {
    const local = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [local]);
    f.mutate(s => {
      s.main = OLD; s.advanceMainOnMerge = true;
      s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
      s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
    });
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    const setActive = (prNum, head, merge) => f.mutate(s => {
      s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
      s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
    });

    setActive(1, H, M);
    assert.equal((await f.call('merge', reqA)).state, 'merged');
    setActive(2, F, FM);
    assert.equal((await f.call('merge', reqB)).state, 'merged');

    assert.equal((await f.call('local', reqB)).state, 'proven');
    assert.equal(f.read().local.processCommit, FM);
    const installsAfterB = f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length;
    assert.equal(installsAfterB, 1);

    // Late `local A` must NOT reinstall older M; marks A superseded by FM.
    const resA = await f.call('local', reqA);
    assert.equal(resA.state, 'proven');
    assert.equal(resA.supersededBy, FM);
    assert.equal(f.read().local.processCommit, FM, 'host stays on newer descendant FM');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, installsAfterB, 'must not call install for older A');
    assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).targets[0].supersededBy, FM);
  }

  // 1b. Web prove: B already proved descendant FM; late `prove A` marks A superseded by FM without POST retry.
  {
    const f = fixture(t, [web]);
    f.mutate(s => {
      s.main = OLD; s.advanceMainOnMerge = true;
      s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
      s.deployments.depB = { ...s.deployments.new, id: 'depB', url: 'depb.vercel.app', meta: { githubCommitSha: FM }, gitSource: { sha: FM } };
      s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
    });
    const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
    const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
    const setActive = (prNum, head, merge) => f.mutate(s => {
      s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
      s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
    });

    setActive(1, H, M);
    await f.call('merge', reqA);
    setActive(2, F, FM);
    await f.call('merge', reqB);
    f.mutate(s => { s.domain = s.deployments.depB; s.project.latestDeployments = [s.deployments.depB]; });
    assert.equal((await f.call('prove', reqB)).state, 'proven');

    const resA = await f.call('prove', reqA);
    assert.equal(resA.state, 'proven');
    assert.equal(resA.supersededBy, FM);
    assert.equal(f.read().calls.filter(c => c[0] === 'vercel' && c.includes('POST')).length, 0);
  }
});

test('MONO-1103 Astra blocker 2: rollback acts only on its own live commit and never overwrites another run rollback record', async t => {
  const f = fixture(t, [web]);
  f.mutate(s => {
    s.main = OLD; s.advanceMainOnMerge = true;
    s.comparisons[`${M}...${FM}`] = { status: 'ahead', files: [] };
    s.deployments.depA = { ...s.deployments.new, id: 'depA', url: 'depa.vercel.app', meta: { githubCommitSha: M }, gitSource: { sha: M } };
    s.deployments.depB = { ...s.deployments.new, id: 'depB', url: 'depb.vercel.app', meta: { githubCommitSha: FM }, gitSource: { sha: FM } };
    s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
  });
  const reqA = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const reqB = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };
  const setActive = (prNum, head, merge) => f.mutate(s => {
    s.head = head; s.merge = merge; s.merged = s.prs[prNum].merged;
    s.checks[0].checkSuite.commit.oid = head;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });

  // A merges and proves depA (baseline: old).
  setActive(1, H, M);
  await f.call('merge', reqA);
  f.mutate(s => { s.domain = s.deployments.depA; s.project.latestDeployments = [s.deployments.depA]; });
  await f.call('prove', reqA);
  // Record red checks on depA as if A had also seen failures before B landed.
  f.mutate(s => { s.health = 1; });
  await f.call('prove', reqA);
  f.mutate(s => { s.health = 0; });
  await f.call('check', { ...reqA, kind: 'quick', result: 'red', id: 'depA', surface: 'browser', attempt: 1, url: 'https://depa.vercel.app' });
  await f.call('check', { ...reqA, kind: 'quick', result: 'red', id: 'depA', surface: 'browser', attempt: 2, url: 'https://depa.vercel.app' });
  await f.call('check', { ...reqA, kind: 'quick', result: 'green', id: 'old', surface: 'browser', attempt: 1, url: 'https://old.vercel.app' });

  // B merges (baseline: depA), proves depB, fails checks, and rolls back B -> depA with repair Issue MONO-999.
  setActive(2, F, FM);
  await f.call('merge', reqB);
  f.mutate(s => { s.domain = s.deployments.depB; s.project.latestDeployments = [s.deployments.depB]; s.health = 1; });
  await f.call('prove', reqB);
  f.mutate(s => { s.health = 0; });
  await f.call('check', { ...reqB, kind: 'quick', result: 'red', id: 'depB', surface: 'browser', attempt: 1, url: 'https://depb.vercel.app' });
  await f.call('check', { ...reqB, kind: 'quick', result: 'red', id: 'depB', surface: 'browser', attempt: 2, url: 'https://depb.vercel.app' });
  await f.call('check', { ...reqB, kind: 'quick', result: 'green', id: 'depA', surface: 'browser', attempt: 1, url: 'https://depa.vercel.app' });
  const rbB = await f.call('rollback', { ...reqB, repairIssue: 'MONO-999' });
  assert.equal(rbB.outcome, 'откатили');
  assert.equal(f.read().domain.id, 'depA');
  const rbBefore = readJson(f.rbFile());
  assert.equal(rbBefore.head, F);
  assert.equal(rbBefore.issue, 'MONO-999');

  // Now run A tries to roll back depA -> old: must refuse without rolling back or overwriting B's rollback record.
  const rollbacksBefore = f.read().calls.filter(c => c[0] === 'vercel' && c[1] === 'rollback').length;
  await assert.rejects(f.call('rollback', { ...reqA, repairIssue: 'MONO-888' }), /rollback record belongs to another run/);
  assert.equal(f.read().domain.id, 'depA', 'production stays on depA');
  assert.equal(f.read().calls.filter(c => c[0] === 'vercel' && c[1] === 'rollback').length, rollbacksBefore);
  assert.deepEqual(readJson(f.rbFile()), rbBefore, 'B rollback record and repair Issue must remain intact');

  // Also verify rollback refuses when live commit differs from the run's own commit (e.g. A superseded by B on depB).
  fs.unlinkSync(f.rbFile());
  f.mutate(s => { s.domain = s.deployments.depB; });
  f.editRun(r => { r.targets[0].proof = f.read().deployments.depB; });
  await f.call('check', { ...reqA, kind: 'scenario', result: 'red', id: 'depB', surface: 'browser', attempt: 1, url: 'https://depb.vercel.app' });
  await f.call('check', { ...reqA, kind: 'scenario', result: 'red', id: 'depB', surface: 'browser', attempt: 2, url: 'https://depb.vercel.app' });
  await f.call('check', { ...reqA, kind: 'scenario', result: 'green', id: 'old', surface: 'browser', attempt: 1, url: 'https://old.vercel.app' });
  const stoppedForeign = await f.call('rollback', reqA);
  assert.equal(stoppedForeign.state, 'stopped');
  assert.match(stoppedForeign.reason, /production version changed; refuse rollback/);
  assert.equal(f.read().domain.id, 'depB');
});

test('MONO-1103 Astra blocker 3: stale green validate from a failed merge attempt is never reused on retry when validate turns red or skipped', async t => {
  const TREE1 = '1'.repeat(40);
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f, 600);
  f.mutate(s => {
    s.main = OLD; s.advanceMainOnMerge = true;
    s.landingBySha = { [OLD]: 'green', [M]: 'red' };
    s.commitTrees = { [H]: TREE1, [M]: TREE1 };
    s.mergeFail = true;
  });

  // Attempt 1: validate is green, gh pr merge fails -> run saved on disk must NOT retain stale prValidationCheck.
  await assert.rejects(f.call('merge'), /merge refused/);
  assert.equal(f.read().merged, false);
  assert.equal(f.savedRun().prValidationCheck, undefined);

  // Case 3a: On retry validate is red -> merge itself refuses without reusing attempt 1's green validate.
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  await assert.rejects(f.call('merge'), /checks unfinished or red/);
  assert.equal(f.read().merged, false);

  // Case 3b: On retry validate concludes NEUTRAL (passes PR check gate, not SUCCESS) -> merge succeeds but MUST run landingCheck on M (not verifiedByPrCi!).
  f.mutate(s => { s.checks[0].conclusion = 'NEUTRAL'; });
  const res = await f.call('merge');
  assert.equal(res.state, 'waiting-validation', 'must not reuse stale green validate for verifiedByPrCi');
  assert.equal(f.savedRun().landing.verifiedByPrCi, undefined);
  assert.equal(f.savedRun().landing.code, 1);
});

test('MONO-1103 Astra blocker 4: red CI rerun on main invalidates cached main verification even after prior green landing', async t => {
  const TREE1 = '1'.repeat(40), TREE2 = '2'.repeat(40), TREE3 = '3'.repeat(40);
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f, 600);
  f.mutate(s => {
    s.main = OLD; s.advanceMainOnMerge = true;
    s.landingBySha = { [OLD]: 'green', [M]: 'green', [FM]: 'green' };
    // Different PR and main trees on PR #1 so M is verified by main CI (not verifiedByPrCi).
    s.commitTrees = { [H]: TREE1, [M]: TREE2, [F]: TREE3, [FM]: TREE3 };
    s.prs = { 1: { head: H, merge: M, merged: false }, 2: { head: F, merge: FM, merged: false } };
  });
  const req1 = { issue: 'MONO-423', head: H, certificate: certPr(H, 'MONO-423', 1) };
  const req2 = { issue: 'MONO-424', head: F, certificate: certPr(F, 'MONO-424', 2) };

  const merged1 = await f.call('merge', req1);
  assert.equal(merged1.state, 'merged');
  assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).landing.code, 0);

  // A CI rerun on main commit M goes RED after PR #1 closed.
  f.mutate(s => {
    s.landingBySha[M] = 'red';
    s.head = F; s.merge = FM; s.merged = false;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock - 1000).toISOString() }];
  });

  // PR #2 MUST re-read live check-runs on M and refuse to merge over the red rerun!
  await assert.rejects(f.call('merge', req2), /landing tip is red; corrective authorization required/);
  assert.equal(f.read().prs[2].merged, false);
});

test('MONO-1103 Astra blocker 5: manual release with targets pack+none stays open on explicit packRelease and waiting packResult', async t => {
  // 5a. Merged without packRelease, then outcome called with packRelease:true + waiting packResult -> reopens and stays open.
  {
    const f = fixture(t, [{ kind: 'pack' }, none]);
    const merged = await f.call('merge');
    assert.equal(merged.state, 'merged');
    assert.equal(merged.closed, true);
    const out = await f.call('outcome', {
      packRelease: true,
      packResult: { outcome: 'waiting', places: [{ place: 'p', verified: false, expected: '1.0.0', actual: '0.9.0' }], holders: [{ pid: 123, reason: 'active' }] },
    });
    assert.equal(out.state, 'waiting');
    assert.equal(out.open, true);
    assert.equal(out.outcome, null);
    assert.equal(f.savedRun().closedAt, undefined, 'manual pack+none release with waiting packResult must stay open');
  }

  // 5b. Merged with explicit packRelease:true on pack+none -> never auto-closes on merge, and bare outcome stops without closing.
  {
    const f = fixture(t, [{ kind: 'pack' }, none]);
    const merged = await f.call('merge', { packRelease: true });
    assert.equal(merged.state, 'merged');
    assert.equal(merged.closed, undefined);
    assert.equal(f.savedRun().closedAt, undefined, 'explicit packRelease must not auto-close on merge');
    const bare = await f.call('outcome');
    assert.equal(bare.state, 'stopped');
    assert.equal(bare.open, true);
    assert.equal(f.savedRun().closedAt, undefined);
  }
});

test('MONO-1132 full merge -> local -> outcome chain passes under QA gate without manual Ship certificate and rejects tampered qaAdmission', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  releasePublication(f);
  const expectedFile = path.join(f.root, 'qa', f.request.issue, f.request.head, 'task-expected.json');
  const savedExpected = readJson(expectedFile);
  delete savedExpected.shipCertificate;
  savedExpected.ship = { issue: f.request.issue, head: f.request.head, pr: 1, repo: f.request.repo };
  fs.writeFileSync(expectedFile, JSON.stringify(savedExpected, null, 2));

  // Merge using PR-based Ship report (no manual certificate).
  const merged = await f.call('merge', {
    certificate: undefined,
    pr: 1,
    prReport: { repo: f.request.repo, pr: 1, head: f.request.head, issue: f.request.issue },
  });
  assert.equal(merged.state, 'merged');
  const savedRun = f.savedRun();
  assert.deepEqual(savedRun.qaAdmission.ship, { issue: f.request.issue, head: f.request.head, pr: 1, repo: f.request.repo });
  assert.equal(savedRun.qaAdmission.shipCertificate, undefined);

  // Tampering saved qaAdmission to foreign PR or foreign repo blocks post-merge release admission.
  f.editRun(run => { run.qaAdmission.ship = { ...run.qaAdmission.ship, pr: 99 }; });
  const badPr = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(badPr.state, 'blocked');
  assert.match(badPr.reason, /PR number mismatch/);
  f.editRun(run => { run.qaAdmission.ship = { ...run.qaAdmission.ship, pr: 1, repo: 'other/repo' }; });
  const badRepo = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(badRepo.state, 'blocked');
  assert.match(badRepo.reason, /repository mismatch/);

  // Restoring canonical qaAdmission lets post-merge local -> outcome succeed without certificate or pr in request.
  f.editRun(run => { run.qaAdmission.ship = { issue: f.request.issue, head: f.request.head, pr: 1, repo: f.request.repo }; });
  const local = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(local.state, 'proven');
  assert.equal((await f.call('check', { certificate: undefined, pr: undefined, kind: 'scenario', result: 'green', id: M, surface: 'local', attempt: 1 })).state, 'recorded');
  const out = await f.call('outcome', { certificate: undefined, pr: undefined });
  assert.equal(out.outcome, 'выкатили и проверили');
});

test('MONO-1132 round 2: open 0.80.0 deploy finishes local -> outcome with mixed-case repo, preserves original spelling, and rejects foreign PR URL', async t => {
  const f = fixture(t, [localRelease], { legacyQa: false });
  releasePublication(f);
  f.request.repo = 'Test/Product';
  const legacyCert = cert(f.request.head, f.request.issue); // lowercase https://github.com/test/product/pull/1
  const expectedFile = path.join(f.root, 'qa', f.request.issue, f.request.head, 'task-expected.json');
  const savedExpected = readJson(expectedFile);
  savedExpected.shipCertificate = legacyCert;
  fs.writeFileSync(expectedFile, JSON.stringify(savedExpected, null, 2));

  // Merge under mixed-case repo against lowercase certificate URL; original spelling 'Test/Product' is preserved.
  const merged = await f.call('merge', { certificate: legacyCert });
  assert.equal(merged.state, 'merged');
  assert.equal(f.savedRun().repo, 'Test/Product');
  assert.equal(f.savedRun().qaAdmission.ship.repo, 'Test/Product');

  // Simulate an open 0.80.0 deploy run on disk (only qaAdmission.shipCertificate in lowercase, no qaAdmission.ship).
  f.editRun(run => {
    delete run.qaAdmission.ship;
    run.qaAdmission.shipCertificate = legacyCert;
  });

  // Foreign repo or foreign PR specified as PR URL in qaAdmission is blocked.
  f.editRun(run => {
    run.qaAdmission = {
      ship: { issue: f.request.issue, head: f.request.head, pr: 'https://github.com/other/product/pull/1' },
      state: run.qaAdmission.state,
    };
  });
  const badUrlRepo = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(badUrlRepo.state, 'blocked');
  assert.match(badUrlRepo.reason, /repository mismatch/);

  f.editRun(run => {
    run.qaAdmission = {
      ship: { issue: f.request.issue, head: f.request.head, pr: 'https://github.com/test/product/pull/99' },
      state: run.qaAdmission.state,
    };
  });
  const badUrlPr = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(badUrlPr.state, 'blocked');
  assert.match(badUrlPr.reason, /PR number mismatch/);

  // Restore open 0.80.0 qaAdmission (shipCertificate only, lowercase URL) -> local -> check -> outcome succeeds and preserves 'Test/Product'.
  f.editRun(run => {
    run.qaAdmission = { shipCertificate: legacyCert, state: run.qaAdmission.state };
  });
  const local = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(local.state, 'proven');
  assert.equal((await f.call('check', { certificate: undefined, pr: undefined, kind: 'scenario', result: 'green', id: M, surface: 'local', attempt: 1 })).state, 'recorded');
  const out = await f.call('outcome', { certificate: undefined, pr: undefined });
  assert.equal(out.outcome, 'выкатили и проверили');
  assert.equal(f.savedRun().repo, 'Test/Product', 'original repository spelling preserved in deploy run');
});

test('MONO-1150: rollback without browser succeeds when domain quick check is red twice in a row', async t => {
  const f = fixture(t);
  f.mutate(s => { s.health = 1; });
  await f.prove();
  await f.call('prove');
  await f.check('quick', 'unavailable', 'new', 'browser', 1, { reason: 'no signed-in browser', who: 'owner' });

  f.mutate(s => { s.health = 0; });
  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'rolled-back');
  assert.equal(rb.outcome, 'откатили');
  assert.equal(rb.rollbackHelped, true);
  assert.ok(Array.isArray(rb.lines) && rb.lines.length >= 2);
  assert.doesNotMatch(rb.lines.join('\n'), /браузер/i, 'successful rollback without browser must not ask for a browser');
  assert.equal(f.read().domain.id, 'old');
  assert.equal(f.read().calls.filter(c => c[1] === 'rollback').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).rollback.id, 'old');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).issue, 'MONO-424');
  assert.equal(f.savedRun().stop, undefined);

  const out = await f.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.outcome, 'откатили');
  assert.ok(out.followups.some(item => /Прод на откате/.test(item.reason)));

  // Also works directly after two consecutive red domain checks without recording browser unavailable.
  const g = fixture(t);
  g.mutate(s => { s.health = 1; });
  await g.prove();
  await g.call('prove');
  g.mutate(s => { s.health = 0; });
  const rb2 = await g.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb2.state, 'rolled-back');
  assert.equal(rb2.outcome, 'откатили');
  assert.equal(g.read().domain.id, 'old');
});

test('MONO-1150: rollback without browser reports honestly when domain stays red and does not bounce between builds', async t => {
  const f = fixture(t);
  f.mutate(s => { s.health = 1; });
  await f.prove();
  await f.call('prove');

  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'stopped');
  assert.equal(rb.outcome, null);
  assert.equal(rb.open, true);
  assert.equal(rb.rollbackHelped, false);
  assert.match(rb.lines.join('\n'), /откат.*не помог/i);
  assert.match(rb.lines.join('\n'), /не прыга/i);
  assert.doesNotMatch(rb.lines.join('\n'), /браузер/i, 'unhelpful rollback must not ask for a browser');
  assert.equal(f.read().domain.id, 'old', 'production stays on previous build without bouncing back');
  assert.equal(f.read().calls.filter(c => c[1] === 'rollback').length, 1);
  assert.equal(f.read().calls.filter(c => c[1] === 'promote').length, 0);
  assert.ok(fs.existsSync(f.rbFile()), 'rollback file stays recorded so unrelated PRs cannot deploy over broken prod');

  // Calling rollback again or outcome does not replay rollback or bounce between builds.
  const rbAgain = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rbAgain.state, 'stopped');
  assert.equal(f.read().domain.id, 'old');
  assert.equal(f.read().calls.filter(c => c[1] === 'rollback').length, 1);
  assert.equal(f.read().calls.filter(c => c[1] === 'promote').length, 0);

  const out = await f.call('outcome');
  assert.equal(out.state, 'stopped');
  assert.equal(out.open, true);
  assert.match(out.lines.join('\n'), /откат.*не помог/i);
  assert.doesNotMatch(out.lines.join('\n'), /браузер/i);
});

test('MONO-1150: single red domain check never triggers rollback without browser, and return without browser still stops', async t => {
  const f = fixture(t);
  f.mutate(s => { s.health = 1; });
  await f.prove();
  await assert.rejects(f.call('rollback'), /red twice/);
  assert.equal(f.read().calls.some(c => c[1] === 'rollback'), false);

  // Even with browser unavailable recorded, one red check still refuses rollback.
  await f.check('quick', 'unavailable', 'new', 'browser', 1, { reason: 'no browser', who: 'owner' });
  await assert.rejects(f.call('rollback'), /red twice/);
  assert.equal(f.read().calls.some(c => c[1] === 'rollback'), false);

  // Non-consecutive reds (red -> green -> red) do not trigger rollback either.
  f.mutate(s => { s.health = 0; });
  await f.call('prove');
  f.mutate(s => { s.health = 1; });
  await f.call('prove');
  await assert.rejects(f.call('rollback'), /red twice/);
  assert.equal(f.read().calls.some(c => c[1] === 'rollback'), false);

  // return without browser stays stopped while production remains on the previous version.
  const r = fixture(t);
  await r.repair();
  const miss = await r.check('quick', 'unavailable', 'fix', 'browser', 1, { reason: 'no signed-in browser', who: 'owner' });
  assert.equal(miss.state, 'stopped');
  assert.match(miss.lines[1], /сборку починки.*прод сейчас на прошлой версии/);
  assert.match(miss.lines[2], /дай браузер со входом Vercel/);
  const ret = await r.call('return');
  assert.equal(ret.state, 'stopped');
  assert.equal(r.read().domain.id, 'old');
  assert.equal(r.read().calls.filter(c => c[1] === 'promote').length, 0);
});

test('MONO-1150 review 1: non-consecutive domain reds separated by another deployment green never trigger rollback', async t => {
  const f = fixture(t);
  f.mutate(s => {
    s.health = 1;
    s.deployments.other = { ...s.deployments.new, id: 'other', url: 'other.vercel.app', meta: { githubCommitSha: F }, gitSource: { sha: F } };
    s.comparisons[`${M}...${F}`] = { status: 'ahead', files: [] };
  });
  await f.prove(); // new: red
  f.mutate(s => { s.health = 0; s.domain = s.deployments.other; });
  await f.call('prove'); // other: green
  f.mutate(s => { s.health = 1; s.domain = s.deployments.new; });
  await f.call('prove'); // new: red (not consecutive with first new red!)
  await assert.rejects(f.call('rollback'), /red twice/);
  assert.equal(f.read().calls.some(c => c[1] === 'rollback'), false);
});

test('MONO-1150 review 2: available browser (browserAvailable or blockedBy auth) never uses no-browser domain rollback', async t => {
  for (const [label, extra] of [
    ['browserAvailable: true', { reason: 'real data requires owner', who: 'owner', browserAvailable: true }],
    ['blockedBy: auth', { reason: 'Cloudflare Access login wall', who: 'owner', blockedBy: 'auth' }],
  ]) {
    await t.test(label, async t => {
      const f = fixture(t);
      f.mutate(s => { s.health = 1; });
      await f.prove();
      await f.call('prove');
      await f.check('quick', 'unavailable', 'new', 'browser', 1, extra);
      await assert.rejects(f.call('rollback'), /red twice/);
      assert.equal(f.read().calls.some(c => c[1] === 'rollback'), false);
    });
  }
});

test('MONO-1150 review 3: repeating original rollback after repair merge+prove preserves bound fix, deployment and phase', async t => {
  const f = fixture(t);
  f.mutate(s => { s.health = 1; });
  await f.prove();
  await f.call('prove');
  const firstRb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(firstRb.state, 'stopped');
  assert.equal(firstRb.rollbackHelped, false);

  // Bind and prove repair MONO-424 on the recorded rollback.
  const repairReq = { issue: 'MONO-424', head: F, certificate: cert(F, 'MONO-424') };
  f.mutate(s => {
    s.head = F;
    s.merge = FM;
    s.main = FM;
    s.merged = false;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
    s.deployments.fix = { ...s.deployments.new, id: 'fix', url: 'fix.vercel.app', meta: { githubCommitSha: FM }, gitSource: { sha: FM }, readySubstate: 'STAGED' };
    s.project.latestDeployments = [s.deployments.fix];
  });
  await f.call('merge', { ...repairReq, fix: 'MONO-424' });
  await f.call('prove', repairReq);
  const beforeRepeat = JSON.parse(fs.readFileSync(f.rbFile()));
  assert.equal(beforeRepeat.fix.head, F);
  assert.equal(beforeRepeat.deployment.id, 'fix');

  // Repeat original rollback on MONO-423 (without repairIssue): must not mutate rollback record and must return stopped without writing stop.
  const repeat = await f.call('rollback');
  assert.equal(repeat.state, 'stopped');
  assert.match(repeat.reason, /починка уже привязана/);
  const afterRepeat = JSON.parse(fs.readFileSync(f.rbFile()));
  assert.deepEqual(afterRepeat.fix, beforeRepeat.fix);
  assert.deepEqual(afterRepeat.deployment, beforeRepeat.deployment);
  assert.equal(afterRepeat.issue, 'MONO-424');
  assert.equal(afterRepeat.phase, beforeRepeat.phase);

  // Repair return proceeds normally because fix and deployment were preserved.
  f.mutate(s => { s.health = 0; });
  await f.check('quick', 'green', 'fix', 'browser', 1, repairReq);
  await f.check('scenario', 'green', 'fix', 'browser', 1, repairReq);
  const ret = await f.call('return', repairReq);
  assert.equal(ret.state, 'awaiting-prod-check');
});

test('MONO-1150 review 5: repeating original rollback during awaiting-prod leaves run/record untouched so return and outcome finish', async t => {
  const f = fixture(t);
  await f.badNew();
  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'rolled-back');
  // Original deploy run stays open; repair merges, proves, and promotes to production (awaiting-prod).
  const repairReq = { issue: 'MONO-424', head: F, certificate: cert(F, 'MONO-424') };
  f.mutate(s => {
    s.head = F;
    s.merge = FM;
    s.main = FM;
    s.merged = false;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
    s.deployments.fix = { ...s.deployments.new, id: 'fix', url: 'fix.vercel.app', meta: { githubCommitSha: FM }, gitSource: { sha: FM }, readySubstate: 'STAGED' };
    s.project.latestDeployments = [s.deployments.fix];
  });
  await f.call('merge', { ...repairReq, fix: 'MONO-424' });
  await f.call('prove', repairReq);
  await f.check('quick', 'green', 'fix', 'browser', 1, repairReq);
  await f.check('scenario', 'green', 'fix', 'browser', 1, repairReq);
  assert.equal((await f.call('return', repairReq)).state, 'awaiting-prod-check');
  assert.equal(f.read().domain.id, 'fix');
  const rbBefore = JSON.parse(fs.readFileSync(f.rbFile()));
  assert.equal(rbBefore.phase, 'awaiting-prod');

  // Repeating original rollback must not claim prod is on old, must not call Vercel rollback again, must not write run.stop, and must leave rollback file intact.
  const callsBefore = f.read().calls.length;
  const repeat = await f.call('rollback');
  assert.equal(repeat.state, 'stopped');
  assert.match(repeat.reason, /починка уже привязана/);
  assert.doesNotMatch(repeat.lines.join('\n'), /Прод на прошлой версии/i);
  assert.equal(f.read().calls.length, callsBefore, 'early stopped reply must not invoke Vercel rollback');
  assert.equal(f.savedRun().stop, undefined, 'early stopped reply must not write stop into deploy run');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.rbFile())), rbBefore);
  assert.equal(f.read().domain.id, 'fix');

  // Repair return and outcome complete cleanly to verified production delivery.
  await f.check('scenario', 'green', 'fix', 'domain', 1, repairReq);
  assert.equal((await f.call('return', repairReq)).state, 'returned');
  assert.equal(fs.existsSync(f.rbFile()), false);
  const out = await f.call('outcome', repairReq);
  assert.equal(out.state, 'closed');
  assert.equal(out.outcome, 'выкатили и проверили');
});

test('MONO-1150 review 4: scenario-only browser rollback reports scenario failure instead of domain quick check', async t => {
  const f = fixture(t);
  await f.prove(); // domain quick check is green
  await f.check('quick', 'green', 'new', 'browser', 1);
  await f.check('scenario', 'red', 'new', 'browser', 1);
  await f.check('scenario', 'red', 'new', 'browser', 2);
  await f.check('scenario', 'green', 'old', 'browser', 1);
  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'rolled-back');
  assert.match(rb.lines[0], /сценарий задачи в браузере/i);
  assert.doesNotMatch(rb.lines[0], /быстрая проверка домена/i);
});

test('MONO-1165 A: pending main landing check gives distinct unfinished error instead of red tip', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const cfg = JSON.parse(fs.readFileSync(f.config));
  cfg.landing = { validation: { check: 'validate', timeoutSec: 1800 } };
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  f.mutate(s => { s.main = OLD; s.landingBySha = { [OLD]: 'pending', [M]: 'green' }; });

  await assert.rejects(f.call('merge'), error => {
    assert.match(error.message, /landing tip validation unfinished/);
    assert.doesNotMatch(error.message, /landing tip is red/);
    return true;
  });
  assert.equal(f.read().merged, false);

  f.mutate(s => { s.landingBySha[OLD] = 'red'; });
  await assert.rejects(f.call('merge'), /landing tip is red; corrective authorization required/);
  assert.equal(f.read().merged, false);

  f.mutate(s => { s.landingBySha[OLD] = 'green'; });
  const merged = await f.call('merge');
  assert.equal(merged.state, 'merged');
  assert.equal(f.read().merged, true);
});

test('MONO-1165 E: already-merged PR with merge build on domain rolls back to previous READY production build and falls back when none exists', async t => {
  const f = fixture(t);
  f.mutate(s => {
    const older = { ...s.deployments.old, id: 'older', url: 'older.vercel.app', createdAt: T - 20_000, readyAt: T - 19_000 };
    const prev = { ...s.deployments.old, createdAt: T - 10_000, readyAt: T - 9_000 };
    const errored = { ...s.deployments.old, id: 'err', url: 'err.vercel.app', readyState: 'ERROR', createdAt: T - 2_000 };
    const preview = { ...s.deployments.old, id: 'prev', url: 'prev.vercel.app', target: 'preview', createdAt: T - 1_000 };
    s.deployments.old = prev;
    s.deployments.older = older;
    s.merged = true;
    s.domain = s.deployments.new;
    s.project.targets.production = s.deployments.new;
    s.project.latestDeployments = [s.deployments.new, preview, errored, prev, older];
    s.health = 1;
  });

  const merged = await f.call('merge', { alreadyMerged: true });
  assert.equal(merged.state, 'merged');
  assert.equal(f.savedRun().targets[0].baseline.id, 'old');

  await f.call('prove');
  await f.call('prove');
  f.mutate(s => { s.health = 0; });
  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'rolled-back');
  assert.equal(f.read().domain.id, 'old');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).rollback.id, 'old');
  assert.ok(f.read().calls.some(c => c[0] === 'vercel' && c[1] === 'rollback' && c[2] === 'old'));

  // When no pre-merge READY production deployment is listed, keep existing behavior without adding a new refusal.
  const f2 = fixture(t);
  f2.mutate(s => {
    s.merged = true;
    s.domain = s.deployments.new;
    s.project.targets.production = s.deployments.new;
    s.project.latestDeployments = [s.deployments.new];
  });
  const merged2 = await f2.call('merge', { alreadyMerged: true });
  assert.equal(merged2.state, 'merged');
  assert.equal(f2.savedRun().targets[0].baseline.id, 'new');
});

test('MONO-1165 addendum: branch-rule BLOCKED with unresolved thread reports thread and PR link, and merges after resolve', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.mutate(s => {
    s.mergeState = 'BLOCKED';
    s.threads = [{ id: 'T-cq-1', isResolved: false, comments: [{ id: 'C1', author: { login: 'greptile-apps[bot]' }, body: 'P2: nit' }] }];
  });
  await assert.rejects(f.call('merge'), /unresolved review thread T-cq-1.*https:\/\/github\.com\/test\/product\/pull\/1/);
  assert.equal(f.read().merged, false);

  f.mutate(s => {
    s.threads[0].isResolved = true;
    s.mergeState = 'CLEAN';
  });
  assert.equal((await f.call('merge')).state, 'merged');
  assert.equal(f.read().merged, true);
});

test('MONO-1165 r1 #2: already-merged PR propagates compare 503 instead of rolling back to new, and rolls back to old on retry', async t => {
  const f = fixture(t);
  f.mutate(s => {
    const prev = { ...s.deployments.old, createdAt: T - 10_000, readyAt: T - 9_000 };
    s.deployments.old = prev;
    s.merged = true;
    s.domain = s.deployments.new;
    s.project.targets.production = s.deployments.new;
    s.project.latestDeployments = [s.deployments.new, prev];
    s.health = 1;
    s.compareError = 'HTTP 503 Service Unavailable';
  });
  let err = null;
  try { await f.call('merge', { alreadyMerged: true }); } catch (e) { err = e; }
  if (!err) {
    await f.call('prove');
    await f.call('prove');
    f.mutate(s => { s.health = 0; });
    await f.call('rollback', { repairIssue: 'MONO-424' });
    const rbCall = f.read().calls.find(c => c[0] === 'vercel' && c[1] === 'rollback');
    assert.fail(`expected compare 503 rejection, but merge succeeded and rollback invoked: ${JSON.stringify(rbCall)} (domain=${f.read().domain.id})`);
  }
  assert.match(err.message, /503/);
  assert.deepEqual(runFiles(f), [], 'failed compare must not persist a run with broken baseline');

  f.mutate(s => { delete s.compareError; });
  assert.equal((await f.call('merge', { alreadyMerged: true })).state, 'merged');
  assert.equal(f.savedRun().targets[0].baseline.id, 'old');
  await f.call('prove');
  await f.call('prove');
  f.mutate(s => { s.health = 0; });
  const rb = await f.call('rollback', { repairIssue: 'MONO-424' });
  assert.equal(rb.state, 'rolled-back');
  assert.equal(f.read().domain.id, 'old');
  assert.ok(f.read().calls.some(c => c[0] === 'vercel' && c[1] === 'rollback' && c[2] === 'old'));
});

test('MONO-1165 r1 #6: deploy uses latestChecksForHead so rerun FAILURE then SUCCESS merges while SUCCESS then FAILURE refuses', async t => {
  const f1 = fixture(t, [{ kind: 'pack' }]);
  f1.mutate(s => {
    s.checks = [
      { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-11-15T09:58:00Z', checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
      { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-15T09:59:00Z', checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
    ];
  });
  assert.equal((await f1.call('merge')).state, 'merged');
  assert.equal(f1.read().merged, true);

  const f2 = fixture(t, [{ kind: 'pack' }]);
  f2.mutate(s => {
    s.checks = [
      { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-11-15T09:58:00Z', checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
      { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-11-15T09:59:00Z', checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
    ];
  });
  await assert.rejects(f2.call('merge'), /checks unfinished or red/);
  assert.equal(f2.read().merged, false);
});

test('MONO-1135 deploy merge gates only risky non-release tasks and stays consistent when workers.json disappears before closeout', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // Ordinary risks (tiny, standard, deep) merge without QA with the release line and close cleanly even after entry removal.
  for (const risk of ['tiny', 'standard', 'deep']) {
    const f = fixture(t); enableQa(f); registerRisk(f.root, 'MONO-423', risk);
    const merged = await f.call('merge');
    assert.equal(merged.state, 'merged', risk);
    assert.equal(merged.tester, 'тестировщик проверит выпуск целиком', risk);
    fs.rmSync(path.join(f.root, 'workers.json'));
    assert.equal((await f.call('merge')).state, 'merged', risk);
    await f.call('prove');
    assert.equal((await f.call('outcome')).state, 'closed', risk);
  }

  // Missing risk class and missing registry entry merge with the explicit unrecorded-risk line.
  for (const kind of ['no-class', 'no-entry']) {
    const f = fixture(t); enableQa(f);
    if (kind === 'no-class') registerRisk(f.root, 'MONO-423', null);
    const merged = await f.call('merge');
    assert.equal(merged.state, 'merged', kind);
    assert.equal(merged.tester, 'риск задачи не записан, тестировщик проверит её в выпуске', kind);
  }

  // Risky release task (pins.release === true) does not wait for QA in deploy merge.
  const rel = fixture(t, [{ kind: 'pack' }]); enableQa(rel);
  const pinsFile = path.join(rel.root, 'dispatch/MONO-423-a1/pins.json');
  atomicJson(pinsFile, { risk: 'risky', release: true });
  registerRisk(rel.root, 'MONO-423', 'risky', { pins: { file: pinsFile } });
  const relMerged = await rel.call('merge', { packRelease: true });
  assert.equal(relMerged.state, 'merged');
  assert.equal(relMerged.tester, 'тестировщик проверит выпуск целиком');

  // Risky task with unreadable pins still waits; once passed, disappearing workers.json between merge and closeout does not strand the run.
  const risky = fixture(t); enableQa(risky);
  const badPins = path.join(risky.root, 'dispatch/MONO-423-a1/pins.json');
  fs.mkdirSync(path.dirname(badPins), { recursive: true });
  fs.writeFileSync(badPins, '{ bad');
  registerRisk(risky.root, 'MONO-423', 'risky', { pins: { file: badPins } });
  assert.equal((await risky.call('merge')).state, 'blocked');
  fs.rmSync(path.dirname(badPins), { recursive: true });
  const gate = qaGate(risky, 'MONO-423', H, { green: true });
  assert.equal((await risky.call('merge')).state, 'merged');
  fs.rmSync(path.join(risky.root, 'workers.json'));
  const repeated = await risky.call('merge');
  assert.equal(repeated.state, 'merged');
  assert.equal(repeated.tester, undefined);
  assert.equal(JSON.parse(fs.readFileSync(gate)).state, 'passed');
  await risky.call('prove');
  const out = await risky.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.qa.state, 'passed');
  assert.deepEqual(out.qa.lists.standGap.map(row => row.item), ['L-EMPTY']);

  // Ordinary task with a pass run on request still delivers its lists via ungatedTester.
  const withPass = fixture(t);
  qaGate(withPass, 'MONO-423', H, { green: true });
  registerRisk(withPass.root, 'MONO-423', 'standard');
  assert.equal((await withPass.call('merge')).state, 'merged');
  await withPass.call('prove');
  const passOut = await withPass.call('outcome');
  assert.equal(passOut.qa.state, 'not-connected');
  assert.equal(passOut.qa.tester, 'passed');
  assert.deepEqual(passOut.qa.lists.standGap.map(row => row.item), ['L-EMPTY']);

  // Unattended, a failure already recorded on this head holds an ordinary task and stays recorded; a green pass frees it.
  const failed = fixture(t);
  const failedGate = qaGate(failed, 'MONO-423', H, { green: true });
  registerRisk(failed.root, 'MONO-423', 'standard');
  const certificate = path.join(path.dirname(failedGate), 'task-report.json'), aside = certificate + '.aside';
  fs.renameSync(certificate, aside);
  atomicJson(failedGate, { issue: 'MONO-423', head: H, state: 'failed', reason: 'QA: crash', lists: null });
  const heldMerge = await failed.call('merge', { afk: true });
  assert.deepEqual([heldMerge.state, heldMerge.qa, heldMerge.reason], ['blocked', 'failed', 'QA: crash']);
  assert.equal(JSON.parse(fs.readFileSync(failedGate)).state, 'failed');
  assert.equal(failed.read().merged, false);
  // Neither a risky retry without a new result, nor QA switched off, nor a removed recipe lifts it.
  const kept = fs.readFileSync(failed.config, 'utf8'), settings = JSON.parse(kept);
  registerRisk(failed.root, 'MONO-423', 'risky');
  const { qa: recipe, ...bare } = settings;
  for (const config of [settings, { ...settings, qa: { ...recipe, beforeMerge: false } }, bare]) {
    fs.writeFileSync(failed.config, JSON.stringify(config));
    assert.equal((await failed.call('merge', { afk: true })).qa, 'failed');
    assert.equal(JSON.parse(fs.readFileSync(failedGate)).state, 'failed');
  }
  fs.writeFileSync(failed.config, kept);
  registerRisk(failed.root, 'MONO-423', 'standard');
  fs.renameSync(aside, certificate);
  assert.equal((await failed.call('merge', { afk: true })).state, 'merged');

  // The owner's refusal of QA does lift it.
  const declined = fixture(t);
  const declinedGate = qaGate(declined, 'MONO-423', H, { green: true });
  fs.unlinkSync(path.join(path.dirname(declinedGate), 'task-report.json'));
  atomicJson(declinedGate, { issue: 'MONO-423', head: H, state: 'failed', reason: 'QA: crash', lists: null });
  const own = JSON.parse(fs.readFileSync(declined.config, 'utf8'));
  fs.writeFileSync(declined.config, JSON.stringify({ ...own, qa: { ...own.qa, enabled: false } }));
  assert.equal((await declined.call('merge', { afk: true })).state, 'merged');
});

test('MONO-1329 already-merged descendant of Ship completes merge -> check -> outcome -> retire closeout without duplicate runs', async t => {
  const f = fixture(t, [{ kind: 'none', paths: ['src/**'], reason: 'проверка клиента' }]);
  const entry = manage(f, 1);
  const pinsFile = path.join(f.root, 'dispatch/MONO-423-a1/pins.json');
  atomicJson(pinsFile, { baseRef: 'origin/main', shipRepo: 'test/product' });
  const workersFile = path.join(f.root, 'workers.json');
  atomicJson(workersFile, { ...readJson(workersFile), 'MONO-423': { ...entry, config: f.config, pins: { file: pinsFile, digest: sha256File(pinsFile) } } });
  // Earlier unmerged run on Ship head H is superseded when descendant F is recorded.
  atomicJson(path.join(f.root, 'landing/deploy', `${H}.json`), {
    head: H, repo: 'test/product', issue: 'MONO-423', pr: 1, config: readJson(f.config).deploy, createdAt: T - 1000, intents: {}, targets: [],
  });
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] }; });

  const refused = retire(f, 1, 'closeout');
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  const [mergeCmd, outcomeCmd] = extractHintCommands(refused.stdout);
  assert.match(mergeCmd, /deploy\.mjs merge .*--already-merged$/u);
  assert.match(outcomeCmd, /deploy\.mjs outcome /u);

  const merged = runHintCommand(f, mergeCmd);
  assert.equal(merged.status, 0, merged.stdout + merged.stderr);
  const mergedJson = JSON.parse(merged.stdout);
  assert.equal(mergedJson.state, 'merged');
  assert.equal(mergedJson.head, F);
  assert.equal(mergedJson.shipHead, H);
  assert.equal(mergedJson.merge, M);
  assert.equal(merges(f), 0, '--already-merged must never call gh pr merge');
  const saved = readJson(path.join(f.root, 'landing/deploy', `${F}.json`));
  assert.equal(saved.head, F);
  assert.equal(saved.shipHead, H);
  assert.equal(saved.alreadyMerged, true);
  assert.equal(saved.merge, M);
  assert.equal(readJson(path.join(f.root, 'landing/deploy', `${H}.json`)).supersededBy, F);

  // check with the same Ship request (head: H) locates landing/deploy/<F>.json and upgrades the none target.
  const checked = await f.call('check', { target: 0, surface: 'none', kind: 'scenario', attempt: 1, id: M, result: 'green', observed: M });
  assert.equal(checked.state, 'recorded');

  // outcome via CLI (--root --issue --attempt, which passes Ship head H) finds <F>.json and reports both commits.
  const closed = runHintCommand(f, outcomeCmd);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const closedJson = JSON.parse(closed.stdout);
  assert.equal(closedJson.state, 'closed');
  assert.equal(closedJson.outcome, 'выкатили и проверили');
  assert.equal(closedJson.head, F);
  assert.equal(closedJson.shipHead, H);

  const done = retire(f, 1, 'closeout');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const receipt = readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json'));
  assert.equal(receipt.deployHead, F);
  assert.equal(receipt.deployRun.head, F);
  assert.equal(receipt.deployRun.shipHead, H);
  assert.equal(receipt.deployRun.merge, M);
  assert.equal(readJson(workersFile)['MONO-423'], undefined);
  assert.equal(retiredShip(f.root, 'MONO-423', 1, 'test/product').head, H);
});

test('MONO-1329 local git ancestry check and GitHub compare fallback when merged head is not fetched locally', async t => {
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.invalid' };
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd, env: gitEnv, encoding: 'utf8' }).trim();

  // 1. Both commits present locally: git merge-base --is-ancestor verifies without GitHub compare; unrelated local commit refuses.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    const wt = f.request.worktree;
    git(wt, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(wt, 'src.txt'), 'base\n');
    git(wt, 'add', 'src.txt'); git(wt, 'commit', '-qm', 'base');
    git(wt, 'checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(wt, 'feat.txt'), 'a\n');
    git(wt, 'add', 'feat.txt'); git(wt, 'commit', '-qm', 'ship A');
    const shipSha = git(wt, 'rev-parse', 'HEAD');
    git(wt, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(wt, 'main.txt'), 'm\n');
    git(wt, 'add', 'main.txt'); git(wt, 'commit', '-qm', 'main advance');
    const unrelatedSha = git(wt, 'rev-parse', 'HEAD');
    git(wt, 'checkout', '-q', 'feat');
    git(wt, 'merge', '--no-edit', '-qm', 'merge main', 'main');
    const mergedHeadSha = git(wt, 'rev-parse', 'HEAD');

    f.mutate(s => { s.merged = true; s.head = unrelatedSha; s.merge = M; });
    await assert.rejects(f.call('merge', { head: shipSha, certificate: cert(shipSha), alreadyMerged: true }),
      new RegExp(`head changed: merged PR #1 has head ${unrelatedSha}, Ship certificate has ${shipSha}.*не является предком`, 'u'));

    f.mutate(s => { s.merged = true; s.head = mergedHeadSha; s.merge = M; s.calls = []; });
    const ok = await f.call('merge', { head: shipSha, certificate: cert(shipSha), alreadyMerged: true });
    assert.equal(ok.state, 'merged');
    assert.equal(ok.head, mergedHeadSha);
    assert.equal(ok.shipHead, shipSha);
    assert.equal(f.read().calls.some(c => c[0] === 'gh' && c.some(arg => String(arg).includes('/compare/'))), false, 'local git proves ancestry without compare');
  }

  // 2. Merged head missing locally (only Ship commit is local): falls back to GitHub compare.
  {
    const f = fixture(t, [{ kind: 'pack' }]);
    const wt = f.request.worktree;
    git(wt, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(wt, 'feat.txt'), 'a\n');
    git(wt, 'add', 'feat.txt'); git(wt, 'commit', '-qm', 'ship A');
    const shipSha = git(wt, 'rev-parse', 'HEAD');
    f.mutate(s => { s.merged = true; s.head = F; s.merge = M; s.comparisons[`${shipSha}...${F}`] = { status: 'ahead', files: [] }; });
    const ok = await f.call('merge', { head: shipSha, certificate: cert(shipSha), alreadyMerged: true });
    assert.equal(ok.state, 'merged');
    assert.equal(ok.head, F);
    assert.equal(ok.shipHead, shipSha);
    assert.equal(f.read().calls.some(c => c[0] === 'gh' && c.some(arg => String(arg).includes(`/compare/${shipSha}...${F}`))), true);
  }
});

test('MONO-1329 guards: live open PR, missing --already-merged, non-ancestor, and foreign PR all refuse without writing a run', async t => {
  // 1. Live merge of open PR still refuses head change even when Ship is an ancestor.
  const f = fixture(t, [{ kind: 'pack' }]);
  f.mutate(s => { s.merged = false; s.head = F; s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] }; });
  await assert.rejects(f.call('merge'), /head changed; back to Ship/u);
  assert.equal(merges(f), 0);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);

  // 2. Merged PR without --already-merged still refuses descendant head.
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; });
  await assert.rejects(f.call('merge'), new RegExp(`head changed: merged PR #1 has head ${F}, Ship certificate has ${H}`, 'u'));
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);

  // 3. --already-merged with diverged or 404 compare refuses with actionable Russian guidance.
  for (const cmp of [{ status: 'diverged', files: [] }, { error: 'HTTP 404: Not Found' }]) {
    f.mutate(s => { s.comparisons[`${H}...${F}`] = cmp; });
    await assert.rejects(f.call('merge', { alreadyMerged: true }),
      new RegExp(`head changed: merged PR #1 has head ${F}, Ship certificate has ${H}.*не является предком`, 'u'));
    assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);
  }

  // 4. Foreign PR (#2) on managed attempt refuses even when Ship commit H is an ancestor of PR #2 head F.
  const f2 = fixture(t, [{ kind: 'pack' }]);
  const entry = manage(f2, 1);
  atomicJson(path.join(f2.root, 'workers.json'), { 'MONO-423': { ...entry, config: f2.config } });
  const pr2Cert = cert(H).replace('/pull/1', '/pull/2');
  f2.mutate(s => {
    s.prs = { 1: { head: H, merged: false, merge: M }, 2: { head: F, merged: true, merge: M } };
    s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] };
  });
  await assert.rejects(f2.call('merge', { certificate: pr2Cert, workerAttempt: 1, alreadyMerged: true }),
    /PR #2 does not belong to MONO-423.*PR #1/u);
  assert.equal(fs.existsSync(path.join(f2.root, 'landing/deploy', `${F}.json`)), false);

  // 5. checkMode refuses a foreign PR run whose shipHead matches Ship head H.
  atomicJson(path.join(f2.root, 'landing/deploy', `${F}.json`), {
    head: F, shipHead: H, alreadyMerged: true, repo: 'test/product', issue: 'MONO-423', pr: 2, merge: M, closedAt: T, outcome: { outcome: 'влито, ждёт выпуска', targets: [] }, targets: [],
  });
  assert.throws(() => checkMode({ root: f2.root, issue: 'MONO-423', attempt: 1, mode: 'closeout', closeout: 'https://linear.app/example/issue/MONO-423#comment-x', repair: null }, { ...entry, config: f2.config }),
    /belongs to test\/product PR #2, not Ship certificate test\/product PR #1/u);
});

test('MONO-1329 honest QA: QA passed on Ship commit A never marks merged descendant B as QA-passed, and risky task still closes out', async t => {
  const f = fixture(t, [{ kind: 'none', paths: ['src/**'], reason: 'клиент' }]);
  const entry = manage(f, 1);
  const shipGate = qaGate(f, 'MONO-423', H, { green: true });
  atomicJson(path.join(f.root, 'workers.json'), { 'MONO-423': { ...entry, config: f.config, risk: 'risky' } });
  atomicJson(shipGate, { issue: 'MONO-423', head: H, state: 'passed', lists: { passed: [{ item: 'T1' }], holding: [], polish: [], standGap: [], separate: [] } });
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] }; });

  const merged = await f.call('merge', { workerAttempt: 1, alreadyMerged: true });
  assert.equal(merged.state, 'merged');
  assert.equal(merged.head, F);
  assert.equal(merged.shipHead, H);
  assert.equal(merged.qa?.state, 'unverified');
  assert.equal(merged.qa?.shipQaRecorded, true);
  assert.match(merged.qa?.reason ?? '', new RegExp(`Ship ${H}.*${F}`, 'u'));
  assert.equal(readJson(path.join(f.root, 'qa/state.json')).tasks['MONO-423'].head, F);

  assert.equal((await f.call('check', { target: 0, surface: 'none', kind: 'scenario', attempt: 1, id: M, result: 'green', observed: M })).state, 'recorded');
  const out = await f.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.outcome, 'выкатили и проверили');
  assert.equal(out.head, F);
  assert.equal(out.shipHead, H);
  assert.equal(out.qa?.state, 'unverified');
  assert.equal(out.qa?.head, F);
  assert.equal(out.qa?.shipHead, H);
  assert.equal(out.qa?.shipQaRecorded, true);

  const done = retire(f, 1, 'closeout');
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(readJson(path.join(f.root, 'consumed/MONO-423-a1/retired.json')).deployRun.shipHead, H);
});

const commandTarget = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };

test('MONO-1360: command target releases, checks with surface local, and closes verified', async t => {
  const f = fixture(t, [commandTarget]);
  assert.equal((await f.call('merge')).state, 'merged');
  const deployed = await f.call('local');
  assert.equal(deployed.state, 'proven');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
  assert.equal((await f.check('scenario', 'green', M, 'local')).state, 'recorded');
  const out = await f.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.outcome, 'выкатили и проверили');
  assert.equal(out.targets[0].versionProven, true);
  assert.equal(out.projectUpdateAllowed, true);
});

test('MONO-1360: command resume after interrupted install observes already-released commit without second install', async t => {
  const f = fixture(t, [commandTarget]);
  await f.call('merge');
  f.editRun(run => {
    run.intents[`${run.targets[0].key}:install`] = { action: 'install', target: M, at: T };
  });
  f.mutate(s => {
    s.local = { copyCommit: M, processCommit: M, startedAt: T + 1000, installing: false, restoring: false };
  });
  const res = await f.call('local');
  assert.equal(res.state, 'proven');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  assert.ok(f.read().calls.some(c => c[0] === 'health'));
});

test('MONO-1360: command on a machine without prior record skips install when status already shows desired commit, while local still installs', async t => {
  const fc = fixture(t, [commandTarget]);
  await fc.call('merge');
  fc.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T - 5000, installing: false, restoring: false }; });
  assert.equal((await fc.call('local')).state, 'proven');
  assert.equal(fc.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  assert.ok(fc.read().calls.some(c => c[0] === 'health'));
  await fc.check('scenario', 'green', M, 'local');
  assert.equal((await fc.call('outcome')).outcome, 'выкатили и проверили');

  // Red health twice on already-released command stops with «вышедшая версия» without rolling back.
  const fcRed = fixture(t, [commandTarget]);
  await fcRed.call('merge');
  fcRed.mutate(s => {
    s.local = { copyCommit: M, processCommit: M, startedAt: T - 5000, installing: false, restoring: false };
    s.health = 1;
  });
  const stopped = await fcRed.call('local');
  assert.equal(stopped.state, 'stopped');
  assert.match(stopped.reason, /вышедшая версия/);
  assert.equal(fcRed.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);

  // Control: local target with the same pre-existing commit still invokes install.
  const fl = fixture(t, [{ kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' }]);
  await fl.call('merge');
  fl.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T - 5000, installing: false, restoring: false }; });
  assert.equal((await fl.call('local')).state, 'proven');
  assert.equal(fl.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
});

test('MONO-1360: command rolls back after two red checks and uses released-version wording on drift', async t => {
  const f = fixture(t, [commandTarget]);
  await f.call('merge');
  f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
  const rb = await f.call('local');
  assert.equal(rb.state, 'rolled-back');
  assert.equal(rb.outcome, 'откатили');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  assert.equal(f.read().local.processCommit, OLD);
  assert.equal((await f.call('outcome')).outcome, 'откатили');

  const fDrift = fixture(t, [commandTarget]);
  await fDrift.call('merge');
  fDrift.mutate(s => {
    s.health = 1;
    s.localAfterHealth = { copyCommit: F, processCommit: F, startedAt: T, installing: false, restoring: false };
  });
  const driftStop = await fDrift.call('local');
  assert.equal(driftStop.state, 'stopped');
  assert.match(driftStop.reason, /вышедшая версия изменилась; откат не делаю/);
  assert.equal(fDrift.read().calls.some(c => c[0] === 'local' && c[1] === 'restore'), false);
});

test('MONO-1360: command refusing install before changes stops without rollback and allows retry once fixed', async t => {
  const target = { kind: 'command', paths: ['src/**'], command: 'node cmd-gate.mjs', check: 'node health.mjs' };
  const f = fixture(t, [target]);
  fs.writeFileSync(path.join(f.root, 'cmd-gate.mjs'), [
    "import fs from 'node:fs';",
    "const p = process.env.MONO_DEPLOY_FIXTURE, s = JSON.parse(fs.readFileSync(p)), [verb, sha] = process.argv.slice(2);",
    "s.calls.push(['cmd', verb, sha]);",
    "if (verb === 'status') { console.log(JSON.stringify(s.local)); fs.writeFileSync(p, JSON.stringify(s)); process.exit(0); }",
    "if (verb === 'install' && s.missingKey) { fs.writeFileSync(p, JSON.stringify(s)); console.error('missing release credential'); process.exit(1); }",
    "s.local = { copyCommit: sha, processCommit: sha, startedAt: s.clock, installing: false, restoring: false };",
    "fs.writeFileSync(p, JSON.stringify(s));",
  ].join('\n'));
  await f.call('merge');
  f.mutate(s => { s.missingKey = true; });
  const refused = await f.call('local');
  assert.equal(refused.state, 'stopped');
  assert.match(refused.reason, /Stop without repeating/);
  assert.equal(f.read().local.processCommit, OLD);
  assert.equal(f.read().calls.filter(c => c[0] === 'cmd' && c[1] === 'install').length, 1);
  assert.equal(f.read().calls.some(c => c[0] === 'cmd' && c[1] === 'restore'), false);

  f.mutate(s => { s.missingKey = false; });
  assert.equal((await f.call('local')).state, 'proven');
  assert.equal(f.read().calls.filter(c => c[0] === 'cmd' && c[1] === 'install').length, 2);
});

test('MONO-1360: validateDeployConfig and ciVerificationTargetRefusal validate command targets and reject unknown fields', () => {
  assert.deepEqual(validateDeployConfig({ targets: [commandTarget] }), { targets: [commandTarget] });
  assert.equal(ciVerificationTargetRefusal({ targets: [commandTarget] }), null);
  assert.throws(() => validateDeployConfig({ targets: [{ ...commandTarget, where: 'cloud' }] }), /unknown target field/);
  assert.throws(() => validateDeployConfig({ targets: [{ kind: 'command', command: 'node rel.mjs' }] }), /command\.check required/);
  assert.match(ciVerificationTargetRefusal({ targets: [{ kind: 'none', reason: 'manual' }] }), /pack, local или command/);
});

test('MONO-1360 review 1 #1: command already at desired commit on fresh machine with releaseVerification creates record without calling install', async t => {
  const target = { kind: 'command', command: 'node local.mjs', check: 'node health.mjs' };
  const f = fixture(t, [target]);
  const g = setupLocalReleaseGit(f);
  const cfg = readJson(f.config);
  cfg.deploy = { targets: [target] };
  atomicJson(f.config, cfg);
  await f.call('merge');
  f.mutate(s => {
    s.local = { copyCommit: g.merged.sha, processCommit: g.merged.sha, startedAt: T - 5000, installing: false, restoring: false };
  });
  let verifyCalls = 0;
  const res = await runDeploy('local', { ...f.request, target: 0 }, {
    now: () => f.read().clock,
    sleep: async ms => f.mutate(s => { s.clock += ms; }),
    verifyRelease: async ({ commit }) => {
      verifyCalls++;
      assert.equal(commit, g.merged.sha);
      g.writeGreen(g.merged);
      return { ok: true };
    },
  });
  assert.equal(res.state, 'proven', res.reason);
  assert.equal(verifyCalls, 1);
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  assert.ok(f.read().calls.some(c => c[0] === 'health'));
  assert.equal((await f.check('scenario', 'green', g.merged.sha, 'local')).state, 'recorded');
  assert.equal((await f.call('outcome')).outcome, 'выкатили и проверили');
});

test('MONO-1360 review 1 #2: command repair when another machine already released fix skips install, keeps awaiting scenario, and never rolls back foreign release on red', async t => {
  const startCommandRepair = async (t, healthOnFix = 0) => {
    const f = fixture(t, [commandTarget]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
    assert.equal((await f.call('local', { repairIssue: 'MONO-424' })).state, 'rolled-back');
    assert.equal((await f.call('outcome')).outcome, 'откатили');

    f.request.head = F;
    f.request.issue = 'MONO-424';
    f.request.certificate = cert(F, 'MONO-424');
    f.mutate(s => {
      s.head = F; s.merge = FM; s.main = FM; s.merged = false;
      s.checks[0].checkSuite.commit.oid = F;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
      s.local = { copyCommit: FM, processCommit: FM, startedAt: s.clock - 1000, installing: false, restoring: false };
      s.healthByCommit = { [FM]: healthOnFix, [OLD]: 0 };
      s.calls = [];
    });
    assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
    return f;
  };

  // Green health waits for scenario without second install, then closes rollback after green scenario.
  {
    const f = await startCommandRepair(t, 0);
    const first = await f.call('local');
    assert.equal(first.state, 'awaiting-local-scenario', first.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(fs.existsSync(f.rbFile()), true);
    assert.equal((await f.check('scenario', 'green', FM, 'local')).state, 'recorded');
    const second = await f.call('local');
    assert.equal(second.state, 'proven', second.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(fs.existsSync(f.rbFile()), false);
    assert.equal((await f.call('outcome')).outcome, 'выкатили и проверили');
  }

  // Red health twice on already-released fix stops without second install or rollback of foreign release.
  {
    const f = await startCommandRepair(t, 1);
    const stopped = await f.call('local');
    assert.equal(stopped.state, 'stopped');
    assert.match(stopped.reason, /вышедшая версия/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);
    assert.equal(f.read().local.processCommit, FM);
    assert.equal(fs.existsSync(f.rbFile()), true);
  }
});

test('MONO-1360 review 1 #3: command refreshes baseline before first own install after manual restore so later rollback returns to OLD, not M', async t => {
  const f = fixture(t, [commandTarget]);
  await f.call('merge');
  f.mutate(s => {
    s.local = { copyCommit: M, processCommit: M, startedAt: T - 5000, installing: false, restoring: false };
    s.healthByCommit = { [M]: 1, [OLD]: 0 };
  });
  const firstStop = await f.call('local');
  assert.equal(firstStop.state, 'stopped');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);

  // Operator manually restores OLD per docs, then reruns deploy.mjs local on this machine.
  f.mutate(s => {
    s.clock += 1000;
    s.local = { copyCommit: OLD, processCommit: OLD, startedAt: s.clock, installing: false, restoring: false };
  });
  const rb = await f.call('local');
  assert.equal(rb.state, 'rolled-back', rb.reason);
  assert.equal(rb.outcome, 'откатили');
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
  assert.deepEqual(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore'), [['local', 'restore', OLD]]);
  assert.equal(f.read().local.processCommit, OLD);
  assert.equal((await f.call('outcome')).outcome, 'откатили');
});

test('MONO-1360 review 2: command repair with descendant N skips install, proves N, closes rollback on green scenario, and never rolls back foreign N on red', async t => {
  const N = '9'.repeat(40);
  const setupDescendantRepair = async (healthOnN = 0) => {
    const f = fixture(t, [commandTarget]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
    assert.equal((await f.call('local', { repairIssue: 'MONO-424' })).state, 'rolled-back');
    assert.equal((await f.call('outcome')).outcome, 'откатили');

    f.request.head = F;
    f.request.issue = 'MONO-424';
    f.request.certificate = cert(F, 'MONO-424');
    f.mutate(s => {
      s.head = F; s.merge = FM; s.main = FM; s.merged = false;
      s.checks[0].checkSuite.commit.oid = F;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
      s.local = { copyCommit: FM, processCommit: FM, startedAt: s.clock - 1000, installing: false, restoring: false };
      s.healthByCommit = { [FM]: 0, [N]: healthOnN, [OLD]: 0 };
      s.calls = [];
    });
    assert.equal((await f.call('merge', { fix: 'MONO-424' })).state, 'merged');
    assert.equal((await f.call('local')).state, 'awaiting-local-scenario');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);

    // Machine B releases descendant N containing FM before A checks scenario.
    f.mutate(s => {
      s.clock += 1000;
      s.local = { copyCommit: N, processCommit: N, startedAt: s.clock, installing: false, restoring: false };
      s.commitConfigs[N] = {};
      s.comparisons[`${FM}...${N}`] = { status: 'ahead', files: [] };
    });
    return f;
  };

  // 1. Green health + green scenario on N: no downgrade install, rollback archived, outcome proven on N.
  {
    const f = await setupDescendantRepair(0);
    const awaiting = await f.call('local');
    assert.equal(awaiting.state, 'awaiting-local-scenario', awaiting.reason);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.read().local.processCommit, N);
    assert.equal(fs.existsSync(f.rbFile()), true);

    assert.equal((await f.check('scenario', 'green', N, 'local')).state, 'recorded');
    const proven = await f.call('local');
    assert.equal(proven.state, 'proven', proven.reason);
    assert.equal(proven.supersededBy, N);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(fs.existsSync(f.rbFile()), false);

    const out = await f.call('outcome');
    assert.equal(out.outcome, 'выкатили и проверили');
    assert.equal(out.targets[0].versionProven, true);
    assert.equal(out.targets[0].proof, N);
  }

  // 2. Red health twice on foreign N: stops without installing FM or rolling back N.
  {
    const f = await setupDescendantRepair(1);
    const stopped = await f.call('local');
    assert.equal(stopped.state, 'stopped');
    assert.match(stopped.reason, /вышедшая версия/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);
    assert.equal(f.read().local.processCommit, N);
    assert.equal(fs.existsSync(f.rbFile()), true);
  }

  // 3. Red scenario twice on foreign N: stops without installing FM or rolling back N.
  {
    const f = await setupDescendantRepair(0);
    assert.equal((await f.call('local')).state, 'awaiting-local-scenario');
    assert.equal((await f.check('scenario', 'red', N, 'local', 1)).state, 'recorded');
    assert.equal((await f.call('local')).state, 'awaiting-local-scenario-repeat');
    assert.equal((await f.check('scenario', 'red', N, 'local', 2)).state, 'recorded');
    const stopped = await f.call('local');
    assert.equal(stopped.state, 'stopped');
    assert.match(stopped.reason, /вышедшей версии/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);
    assert.equal(f.read().local.processCommit, N);
    assert.equal(fs.existsSync(f.rbFile()), true);
  }
});

test('MONO-1373: deploy.lock refuses dead, live and unreadable holders without removing lock and explains recovery', async t => {
  const f = fixture(t, [commandTarget]);
  await f.call('merge');
  const lock = path.join(f.root, 'deploy.lock');
  await withLock(lock, () => { assert.equal(readJson(lock).hostname, os.hostname()); });

  // 1. Dead holder: refuses, keeps lock intact, reports path, pid, time, host, dead status and next steps.
  const deadHolder = { pid: 999999999, hostname: os.hostname(), createdAt: '2026-12-27T10:00:00.000Z', lockId: 'dead-holder' };
  atomicJson(lock, deadHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.ok(err.message.includes(`operation locked: ${lock};`));
    assert.ok(err.message.includes('pid 999999999'));
    assert.ok(err.message.includes('2026-12-27T10:00:00.000Z'));
    assert.ok(err.message.includes(os.hostname()));
    assert.ok(err.message.includes('процесса с этим pid на этой машине нет'));
    assert.ok(err.message.includes('дочерняя'));
    assert.ok(err.message.includes(`удали ${lock} и повтори ту же команду`));
    return true;
  });
  assert.deepEqual(readJson(lock), deadHolder);

  // 2. Live holder: refuses, keeps lock intact, reports live pid on this machine and wait guidance.
  const liveHolder = { pid: process.pid, hostname: os.hostname(), createdAt: '2026-12-27T10:05:00.000Z', lockId: 'live-holder' };
  atomicJson(lock, liveHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.ok(err.message.includes(`pid ${process.pid}`));
    assert.ok(err.message.includes('2026-12-27T10:05:00.000Z'));
    assert.ok(err.message.includes(os.hostname()));
    assert.ok(err.message.includes('процесс с этим pid на этой машине жив'));
    assert.ok(err.message.includes('дочерняя'));
    assert.ok(err.message.includes(`удали ${lock} и повтори ту же команду`));
    return true;
  });
  assert.deepEqual(readJson(lock), liveHolder);

  // 3. Unreadable / corrupt lock: refuses, keeps lock intact, explains manual check and removal.
  fs.writeFileSync(lock, '{broken');
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.ok(err.message.includes('не удалось прочитать замок'));
    assert.ok(err.message.includes('дочерняя'));
    assert.ok(err.message.includes(`удали ${lock} и повтори ту же команду`));
    return true;
  });
  assert.equal(fs.readFileSync(lock, 'utf8'), '{broken');

  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.chmodSync(lock, 0o000);
    t.after(() => { try { fs.chmodSync(lock, 0o600); } catch {} });
    await assert.rejects(f.call('local'), /operation locked:.*не удалось прочитать замок/);
    fs.chmodSync(lock, 0o600);
    assert.equal(fs.readFileSync(lock, 'utf8'), '{broken');
  }
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
});

test('MONO-1373: after interrupted install and manual deploy.lock removal, retry proves already-released version without second install', async t => {
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    // Simulate crash mid-install after version already came out and deploy.lock was left on disk.
    const key = digest(target).slice(0, 16);
    f.editRun(r => {
      r.targets[0].baseline = { copyCommit: OLD, processCommit: OLD, startedAt: T - 10000, installing: false, restoring: false, id: OLD };
      r.intents[`${key}:install`] = { action: 'install', target: M, at: T };
    });
    f.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T + 1000, installing: false, restoring: false }; });
    const lock = path.join(f.root, 'deploy.lock');
    atomicJson(lock, { pid: 999999999, hostname: os.hostname(), createdAt: '2026-12-27T10:00:00.000Z', lockId: `interrupted-${kind}` });

    await assert.rejects(f.call('local'), /operation locked:.*процесса с этим pid на этой машине нет/);
    assert.equal(fs.existsSync(lock), true, `${kind}: lock must remain until removed manually`);

    fs.unlinkSync(lock);
    const out = await f.call('local');
    assert.equal(out.state, 'proven', `${kind}: retry must prove already-released version`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0, `${kind}: must not run install a second time`);
    assert.equal(fs.existsSync(lock), false);
  }
});

test('MONO-1384: deploy.lock from another hostname advises checking that machine without judging local pid; same or missing hostname keeps existing messages', async t => {
  const f = fixture(t, [commandTarget]);
  await f.call('merge');
  const lock = path.join(f.root, 'deploy.lock');
  const localHost = os.hostname().trim();
  const otherHost = localHost === 'other-box.local' ? 'second-box.local' : 'other-box.local';

  // 1. Different hostname with a locally alive pid: must NOT conclude local pid is live / wait.
  const otherLiveHolder = { pid: process.pid, hostname: otherHost, createdAt: '2026-12-27T11:00:00.000Z', lockId: 'other-live' };
  atomicJson(lock, otherLiveHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.equal(
      err.message,
      `operation locked: ${lock}; pid ${process.pid}, время 2026-12-27T11:00:00.000Z; замок записан на ${otherHost}; если это другая машина, проверь там; если это тот же компьютер под прежним именем, проверь процесс ${process.pid} здесь; убедись, что deploy.mjs и команда установки (в том числе дочерняя) не работают, и только после этого удали ${lock} и повтори ту же команду`,
    );
    assert.doesNotMatch(err.message, /жив|дождись|процесса с этим pid на этой машине нет/u);
    return true;
  });
  assert.deepEqual(readJson(lock), otherLiveHolder);

  // 2. Different hostname with a locally free pid: must NOT conclude process is absent locally.
  const otherDeadHolder = { pid: 999999999, hostname: otherHost, createdAt: '2026-12-27T11:05:00.000Z', lockId: 'other-dead' };
  atomicJson(lock, otherDeadHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.equal(
      err.message,
      `operation locked: ${lock}; pid 999999999, время 2026-12-27T11:05:00.000Z; замок записан на ${otherHost}; если это другая машина, проверь там; если это тот же компьютер под прежним именем, проверь процесс 999999999 здесь; убедись, что deploy.mjs и команда установки (в том числе дочерняя) не работают, и только после этого удали ${lock} и повтори ту же команду`,
    );
    assert.doesNotMatch(err.message, /жив|дождись|процесса с этим pid на этой машине нет/u);
    return true;
  });
  assert.deepEqual(readJson(lock), otherDeadHolder);

  // 3. Same hostname (live and dead) and missing hostname keep existing local pid messages unchanged.
  const sameLiveHolder = { pid: process.pid, hostname: localHost, createdAt: '2026-12-27T11:10:00.000Z', lockId: 'same-live' };
  atomicJson(lock, sameLiveHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.equal(
      err.message,
      `operation locked: ${lock}; pid ${process.pid}, время 2026-12-27T11:10:00.000Z, машина ${localHost}; процесс с этим pid на этой машине жив; дождись завершения и проверь, не работает ли ещё deploy.mjs или команда установки (в том числе дочерняя); только после этого удали ${lock} и повтори ту же команду`,
    );
    return true;
  });

  const sameDeadHolder = { pid: 999999999, hostname: localHost, createdAt: '2026-12-27T11:15:00.000Z', lockId: 'same-dead' };
  atomicJson(lock, sameDeadHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.equal(
      err.message,
      `operation locked: ${lock}; pid 999999999, время 2026-12-27T11:15:00.000Z, машина ${localHost}; процесса с этим pid на этой машине нет; проверь, не работает ли ещё команда установки (в том числе дочерняя), затем удали ${lock} и повтори ту же команду`,
    );
    return true;
  });

  const noHostHolder = { pid: 999999999, createdAt: '2026-12-27T11:20:00.000Z', lockId: 'no-host' };
  atomicJson(lock, noHostHolder);
  await assert.rejects(f.call('local'), err => {
    assert.equal(err.code, 'ELOCKED');
    assert.equal(
      err.message,
      `operation locked: ${lock}; pid 999999999, время 2026-12-27T11:20:00.000Z; процесса с этим pid на этой машине нет; проверь, не работает ли ещё команда установки (в том числе дочерняя), затем удали ${lock} и повтори ту же команду`,
    );
    return true;
  });
  assert.deepEqual(readJson(lock), noHostHolder);
  assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
});

test('MONO-1381: first red quick check pauses before retry; second green proves without rollback', async t => {
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    const glitchUntil = T + 2_000;
    fs.writeFileSync(
      path.join(f.root, 'health.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p));s.calls.push(['health',s.clock,s.local.processCommit]);const code=s.local.processCommit===${JSON.stringify(M)}&&s.clock<${glitchUntil}?1:0;fs.writeFileSync(p,JSON.stringify(s));process.exit(code);`,
    );
    const sleeps = [];
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleeps.push(ms); f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(res.state, 'proven', `${kind}: second green check after pause must prove release`);
    assert.deepEqual(sleeps, [5_000], `${kind}: must pause once before second quick check`);
    assert.equal(f.read().local.processCommit, M, `${kind}: new version must stay live`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0, `${kind}: must not roll back`);
    assert.equal(fs.existsSync(f.rbFile()), false, `${kind}: must not write rollback file`);
    const quickChecks = f.savedRun().targets[0].checks.filter(c => c.kind === 'quick' && c.id === M);
    assert.equal(quickChecks.length, 2, `${kind}: expected two quick checks`);
    assert.equal(quickChecks[0].result, 'red');
    assert.equal(quickChecks[1].result, 'green');
    assert.equal(quickChecks[1].at - quickChecks[0].at, 5_000, `${kind}: timestamps must reflect pause`);
    await f.check('scenario', 'green', M, 'local');
    assert.equal((await f.call('outcome')).outcome, 'выкатили и проверили');
  }
});

test('MONO-1381: two red quick checks pause once then roll back once to previous version', async t => {
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
    const sleeps = [];
    const res = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, {
      now: () => f.read().clock,
      sleep: async ms => { sleeps.push(ms); f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(res.state, 'rolled-back', `${kind}: two red checks must roll back`);
    assert.equal(res.outcome, 'откатили');
    assert.deepEqual(sleeps, [5_000], `${kind}: must pause once before second quick check`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1, `${kind}: must roll back exactly once`);
    assert.equal(f.read().local.copyCommit, OLD, `${kind}: previous copy must be live`);
    assert.equal(f.read().local.processCommit, OLD, `${kind}: previous process must be live`);
    const quickOnNew = f.savedRun().targets[0].checks.filter(c => c.kind === 'quick' && c.id === M);
    assert.equal(quickOnNew.length, 2);
    assert.deepEqual(quickOnNew.map(c => c.result), ['red', 'red']);
    assert.equal(quickOnNew[1].at - quickOnNew[0].at, 5_000);
    assert.equal((await f.call('outcome')).outcome, 'откатили');
  }

  // Already-released command version with two red quick checks pauses once and stops without rollback.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => {
      s.local = { copyCommit: M, processCommit: M, startedAt: T - 1000, installing: false, restoring: false };
      s.healthByCommit = { [M]: 1 };
    });
    const sleeps = [];
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleeps.push(ms); f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /чужой выпуск не откатываю/);
    assert.deepEqual(sleeps, [5_000]);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])).length, 0);
    assert.equal(f.read().local.processCommit, M);
  }
});

test('MONO-1381: first green quick check finishes without pausing', async t => {
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    const sleeps = [];
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => { sleeps.push(ms); f.mutate(s => { s.clock += ms; }); },
    });
    assert.equal(res.state, 'proven', `${kind}: first green check must prove release`);
    assert.deepEqual(sleeps, [], `${kind}: must not pause when first check is green`);
    assert.equal(f.read().clock, T, `${kind}: clock must not advance`);
    assert.equal(f.read().calls.filter(c => c[0] === 'health').length, 1, `${kind}: must run only one quick check`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }
});

test('MONO-1389: install and restore longer than short cli limit complete release and keep post-command status headroom', async t => {
  // 1. Both command and local targets complete install running longer than cliTimeoutMs (old 120s limit).
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,[verb,sha]=process.argv.slice(2);const finish=()=>{const s=JSON.parse(fs.readFileSync(p));s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));};if(verb==='install'){setTimeout(finish,2600);}else{finish();}`,
    );
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 2_000,
      localActionTimeoutMs: 15_000,
    });
    assert.equal(res.state, 'proven', `${kind}: install longer than cliTimeoutMs must prove release (${res.reason ?? ''})`);
    assert.equal(f.read().local.processCommit, M, `${kind}: released version must be live`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    await f.check('scenario', 'green', M, 'local');
    assert.equal((await f.call('outcome')).outcome, 'выкатили и проверили');
  }

  // 2. Restore longer than cliTimeoutMs also completes rollback.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,[verb,sha]=process.argv.slice(2);const finish=()=>{const s=JSON.parse(fs.readFileSync(p));s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));}else{if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};}fs.writeFileSync(p,JSON.stringify(s));};if(verb==='restore'){setTimeout(finish,2600);}else{finish();}`,
    );
    const res = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 2_000,
      localActionTimeoutMs: 15_000,
    });
    assert.equal(res.state, 'rolled-back', `restore longer than cliTimeoutMs must finish rollback (${res.reason ?? ''})`);
    assert.equal(res.outcome, 'откатили');
    assert.equal(f.read().local.processCommit, OLD);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }

  // 3. When install consumes almost the entire action deadline and status needs a retry poll, release is still proven.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='install'){s.saved=s.local.processCommit;s.clock+=600_000;s.pendingPolls=1;s.targetSha=sha;}else if(verb==='status'){if(s.pendingPolls>0){s.pendingPolls-=1;console.log(JSON.stringify({...s.local,installing:true}));}else{if(s.targetSha){s.local={copyCommit:s.targetSha,processCommit:s.targetSha,startedAt:s.clock,installing:false,restoring:false};delete s.targetSha;}console.log(JSON.stringify(s.local));}}fs.writeFileSync(p,JSON.stringify(s));`,
    );
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
    });
    assert.equal(res.state, 'proven', `post-command status read must have headroom after near-limit install (${res.reason ?? ''})`);
    assert.equal(f.read().local.processCommit, M);
  }
});

test('MONO-1389: timed-out install or restore reports clear elapsed reason, warns about child processes, and does not repeat', async t => {
  // 1. Timed-out install on command and local targets stops with clear reason, keeps intent, never runs a second install or restore.
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);fs.writeFileSync(p,JSON.stringify(s));if(verb==='status'){console.log(JSON.stringify(s.local));}else if(verb==='install'){setTimeout(()=>{},30_000);}`,
    );
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 4_000,
      localActionTimeoutMs: 2_000,
    });
    assert.equal(res.state, 'stopped', `${kind}: timed-out install must stop`);
    assert.match(res.reason, /команда install прервана по времени/, `${kind}: reason must state timeout explicitly`);
    assert.match(res.reason, /шла \d+(?:\.\d+)? (?:с|мс)/, `${kind}: reason must report elapsed duration`);
    assert.match(res.reason, /перед повтором проверь.*дочерн/, `${kind}: reason must remind to check child processes`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${kind}: must not run install a second time`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0, `${kind}: must not restore`);
    const key = digest(target).slice(0, 16);
    assert.ok(f.savedRun().intents[`${key}:install`], `${kind}: intent must stay saved after timeout`);

    // If a surviving child finishes releasing M, retrying local proves M without running a second install.
    f.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T + 1000, installing: false, restoring: false }; });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 4_000,
      localActionTimeoutMs: 2_000,
    });
    assert.equal(retry.state, 'proven', `${kind}: retry must prove version released by surviving child`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${kind}: retry must not run a second install`);
  }

  // 2. Timed-out restore stops with clear reason and does not run a second restore.
  {
    const target = { kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; });
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='restore'){fs.writeFileSync(p,JSON.stringify(s));setTimeout(()=>{},30_000);}`,
    );
    const res = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 4_000,
      localActionTimeoutMs: 2_000,
    });
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /команда restore прервана по времени/);
    assert.match(res.reason, /шла \d+(?:\.\d+)? (?:с|мс)/);
    assert.match(res.reason, /перед повтором проверь.*дочерн/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }
});

test('MONO-1389: short commands status, check, gh and vercel keep the short cli timeout', async t => {
  const shortLimit = 2_000;
  const longLimit = 20_000;
  const maxShortWallMs = 12_000;

  // 1. status keeps cliTimeoutMs.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(path.join(f.root, 'local.mjs'), `setTimeout(()=>{},25_000);`);
    const started = Date.now();
    await assert.rejects(
      runDeploy('local', { ...f.request, target: 0 }, {
        now: () => f.read().clock,
        sleep: async ms => f.mutate(s => { s.clock += ms; }),
        cliTimeoutMs: shortLimit,
        localActionTimeoutMs: longLimit,
      }),
      err => err.code === 'ETIMEDOUT',
    );
    assert.ok(Date.now() - started < maxShortWallMs, 'status must time out at cliTimeoutMs, not localActionTimeoutMs');
  }

  // 2. check (health) keeps cliTimeoutMs.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T - 1000, installing: false, restoring: false }; });
    fs.writeFileSync(path.join(f.root, 'health.mjs'), `setTimeout(()=>{},25_000);`);
    const started = Date.now();
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: shortLimit,
      localActionTimeoutMs: longLimit,
    });
    assert.equal(res.state, 'stopped');
    assert.equal(f.savedRun().targets[0].checks.filter(c => c.kind === 'quick' && c.result === 'red').length, 2);
    assert.ok(Date.now() - started < maxShortWallMs, 'check must time out at cliTimeoutMs, not localActionTimeoutMs');
  }

  // 3. gh keeps cliTimeoutMs.
  {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, 'gh'), `#!/bin/sh\nexec sleep 25\n`);
    fs.chmodSync(path.join(f.root, 'gh'), 0o755);
    const started = Date.now();
    await assert.rejects(
      runDeploy('merge', { ...f.request, target: 0 }, {
        now: () => f.read().clock,
        sleep: async ms => f.mutate(s => { s.clock += ms; }),
        cliTimeoutMs: shortLimit,
        localActionTimeoutMs: longLimit,
      }),
      err => err.code === 'ETIMEDOUT',
    );
    assert.ok(Date.now() - started < maxShortWallMs, 'gh must time out at cliTimeoutMs, not localActionTimeoutMs');
  }

  // 4. vercel keeps cliTimeoutMs.
  {
    const f = fixture(t);
    await f.call('merge');
    fs.writeFileSync(path.join(f.root, 'vercel'), `#!/bin/sh\nexec sleep 25\n`);
    fs.chmodSync(path.join(f.root, 'vercel'), 0o755);
    const started = Date.now();
    const res = await runDeploy('prove', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: shortLimit,
      localActionTimeoutMs: longLimit,
    });
    assert.equal(res.state, 'unverified');
    assert.match(f.savedRun().targets[0].unread, /Vercel CLI не вошёл в аккаунт или не отвечает/);
    assert.ok(Date.now() - started < maxShortWallMs, 'vercel must time out at cliTimeoutMs, not localActionTimeoutMs');
  }
});

test('MONO-1394: retry confirms surviving install after timeout with installing=true on command and local targets', async t => {
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){if(s.failStatus){fs.writeFileSync(p,JSON.stringify(s));console.error('status unavailable');process.exit(1);}console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.local={...s.local,installing:true};fs.writeFileSync(p,JSON.stringify(s));setTimeout(()=>{},30_000);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`,
    );
    const key = digest(target).slice(0, 16);
    const clock = () => ({
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 4_000,
      localActionTimeoutMs: 2_000,
    });

    const first = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(first.state, 'stopped', `${kind}: timed-out install with installing=true must stop`);
    assert.match(first.reason, /команда install прервана по времени/);
    assert.match(first.reason, /installing=true/);
    assert.equal(f.savedRun().intents[`${key}:install`]?.ownershipUnproven, true, `${kind}: ownershipUnproven must be recorded`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);

    // Still installing -> retry stops without second install or rollback.
    const stillInstalling = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(stillInstalling.state, 'stopped', `${kind}: retry while still installing must stop`);
    assert.match(stillInstalling.reason, /installing=true/);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);

    // Unavailable status -> retry stops without second install or rollback.
    f.mutate(s => { s.failStatus = true; });
    const unavailable = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(unavailable.state, 'stopped', `${kind}: retry with unavailable status must stop`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    f.mutate(s => { s.failStatus = false; });

    // Surviving child finishes on exact target commit M after intent -> retry confirms without second install.
    f.mutate(s => {
      s.local = { copyCommit: M, processCommit: M, startedAt: T + 1_000, installing: false, restoring: false };
    });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(retry.state, 'proven', `${kind}: retry must confirm surviving install (${retry.reason ?? ''})`);
    assert.equal(f.read().local.processCommit, M);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${kind}: must not run install a second time`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
    assert.equal(f.savedRun().stop, undefined, `${kind}: stop marker must clear after confirmation`);
    await f.check('scenario', 'green', M, 'local');
    assert.equal((await f.call('outcome')).outcome, 'выкатили и проверили');
  }
});

test('MONO-1394: ownershipUnproven keeps MONO-1017 protection for foreign commit, split-brain commits, and stale startedAt, and rolls back broken exact commit', async t => {
  const startTimedOutInstall = async kind => {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    fs.writeFileSync(
      path.join(f.root, 'local.mjs'),
      `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){console.log(JSON.stringify(s.local));fs.writeFileSync(p,JSON.stringify(s));}else if(verb==='install'){s.local={...s.local,installing:true};fs.writeFileSync(p,JSON.stringify(s));setTimeout(()=>{},30_000);}else{s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`,
    );
    const clock = () => ({
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
      cliTimeoutMs: 4_000,
      localActionTimeoutMs: 2_000,
    });
    const first = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(first.state, 'stopped');
    assert.match(first.reason, /installing=true/);
    return { f, clock };
  };

  // 1. Different commit (FM) after timeout -> stops without rollback on both command and local.
  for (const kind of ['command', 'local']) {
    const { f, clock } = await startTimedOutInstall(kind);
    f.mutate(s => { s.local = { copyCommit: FM, processCommit: FM, startedAt: T + 1_000, installing: false, restoring: false }; });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, clock());
    assert.equal(retry.state, 'stopped', `${kind}: foreign commit must stay stopped`);
    assert.match(retry.reason, /авторство сборки не доказано, чужую установку не откатываю/);
    assert.equal(f.read().local.processCommit, FM, `${kind}: foreign commit must stay untouched`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }

  // 2. Split-brain (copyCommit !== processCommit) and stale startedAt (< intent.at) -> stop without rollback.
  {
    const { f, clock } = await startTimedOutInstall('local');
    for (const [label, state] of [
      ['copy=M process=OLD', { copyCommit: M, processCommit: OLD, startedAt: T + 1_000, installing: false, restoring: false }],
      ['copy=OLD process=M', { copyCommit: OLD, processCommit: M, startedAt: T + 1_000, installing: false, restoring: false }],
      ['startedAt before intent', { copyCommit: M, processCommit: M, startedAt: T - 1_000, installing: false, restoring: false }],
    ]) {
      f.mutate(s => { s.local = state; });
      const retry = await runDeploy('local', { ...f.request, target: 0 }, clock());
      assert.equal(retry.state, 'stopped', `${label}: must stay stopped`);
      assert.match(retry.reason, /авторство сборки не доказано, чужую установку не откатываю/);
      assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${label}: no second install`);
      assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0, `${label}: no rollback`);
    }
  }

  // 3. Exact surviving commit M confirmed, then health check fails twice -> rolls back broken M to baseline OLD.
  {
    const { f, clock } = await startTimedOutInstall('command');
    f.mutate(s => {
      s.local = { copyCommit: M, processCommit: M, startedAt: T + 1_000, installing: false, restoring: false };
      s.healthByCommit = { [M]: 1, [OLD]: 0 };
    });
    const retry = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, clock());
    assert.equal(retry.state, 'rolled-back', `broken exact commit M must roll back to baseline (${retry.reason ?? ''})`);
    assert.equal(retry.outcome, 'откатили');
    assert.equal(f.read().local.processCommit, OLD);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 1);
  }
});

test('MONO-1395: timed-out status reports command, elapsed time, limit, and read-only next step before install, after install, on retry, rollback, and outcome', async t => {
  const shortLimit = 2_000;
  const longLimit = 20_000;
  const statusMsgRe = /команда status прервана по времени \(шла \d+(?:\.\d+)? (?:с|мс), предел 2 с\); status только читает — проверь, почему команда не отвечает, и повтори ту же команду/;
  const assertStatusTimeoutText = (text, label) => {
    assert.match(text, statusMsgRe, `${label}: unexpected message: ${text}`);
    assert.doesNotMatch(text, /команда установки|команда отката|дочерн/, `${label}: status advice must not mention install/restore child processes`);
  };
  const writeConfigurableLocal = root => fs.writeFileSync(
    path.join(root, 'local.mjs'),
    `import fs from 'node:fs';const p=process.env.MONO_DEPLOY_FIXTURE,s=JSON.parse(fs.readFileSync(p)),[verb,sha]=process.argv.slice(2);s.calls.push(['local',verb,sha]);if(verb==='status'){s.statusCount=(s.statusCount??0)+1;const hang=s.hangStatus===true||(Array.isArray(s.hangStatusAt)&&s.hangStatusAt.includes(s.statusCount));fs.writeFileSync(p,JSON.stringify(s));if(hang){setTimeout(()=>{},30_000);}else{console.log(JSON.stringify(s.local));}}else{if(verb==='install')s.saved=s.local.processCommit;s.local={copyCommit:sha,processCommit:sha,startedAt:s.clock,installing:false,restoring:false};fs.writeFileSync(p,JSON.stringify(s));}`,
  );
  const fastClock = (f, extra = {}) => ({
    now: () => f.read().clock,
    sleep: async ms => f.mutate(s => { s.clock += ms; }),
    cliTimeoutMs: shortLimit,
    localActionTimeoutMs: longLimit,
    ...extra,
  });

  // 1. Before install (no baseline yet) on both command and local: rejects with ETIMEDOUT and clear text, keeps short limit, never runs install.
  for (const kind of ['command', 'local']) {
    const target = { kind, paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    f.mutate(s => { s.hangStatus = true; });
    const started = Date.now();
    await assert.rejects(
      runDeploy('local', { ...f.request, target: 0 }, fastClock(f)),
      err => {
        assert.equal(err.code, 'ETIMEDOUT', `${kind}: must preserve ETIMEDOUT code`);
        assertStatusTimeoutText(err.message, `${kind} before install`);
        return true;
      },
    );
    assert.ok(Date.now() - started < 10_000, `${kind}: status must keep cliTimeoutMs`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
    assert.equal(f.savedRun().targets[0].baseline, undefined);
  }

  // 2. Before install when baseline already exists (liveBeforeInstall): stops with clear text, never runs install.
  {
    const target = { kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    f.editRun(run => { run.targets[0].baseline = { ...f.read().local, id: OLD }; });
    f.mutate(s => { s.hangStatus = true; });
    const res = await runDeploy('local', { ...f.request, target: 0 }, fastClock(f));
    assert.equal(res.state, 'stopped');
    assertStatusTimeoutText(res.reason, 'liveBeforeInstall');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  }

  // 3. After install: both inside observe loop and at post-install current() check, stops with clear text and retry proves without second install.
  for (const [label, hangAt] of [['after install in observe', [3, 4]], ['after install post-action current()', [4]]]) {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    f.mutate(s => { s.hangStatusAt = hangAt; });
    const res = await runDeploy('local', { ...f.request, target: 0 }, fastClock(f, { localActionTimeoutMs: 2_000 }));
    assert.equal(res.state, 'stopped', `${label}: must stop`);
    assertStatusTimeoutText(res.reason, label);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${label}: install once`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0, `${label}: no rollback`);

    f.mutate(s => { s.hangStatusAt = []; });
    const retry = await runDeploy('local', { ...f.request, target: 0 }, fastClock(f));
    assert.equal(retry.state, 'proven', `${label}: retry after status recovers must prove release`);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 1, `${label}: retry must not repeat install`);
  }

  // 4. On retry after failed install: status timeout inside observe puts clear text into status недоступен (...) and keeps ownershipUnproven.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    const key = digest(target).slice(0, 16);
    f.editRun(run => {
      run.targets[0].baseline = { ...f.read().local, id: OLD };
      run.intents[`${key}:install`] = { action: 'install', target: M, at: T, error: 'install failed earlier' };
    });
    // statusCount 1 = liveBeforeInstall (ok), statusCount 2 = observe inside action('install') (hangs)
    f.mutate(s => { s.hangStatusAt = [2]; });
    const res = await runDeploy('local', { ...f.request, target: 0 }, fastClock(f));
    assert.equal(res.state, 'stopped');
    assert.match(res.reason, /status недоступен \(/);
    assertStatusTimeoutText(res.reason, 'retry after failed install');
    assert.equal(f.savedRun().intents[`${key}:install`]?.ownershipUnproven, true);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'install').length, 0);
  }

  // 5. During rollback: before restore, after restore, on pending restore retry, and during rollback repairIssue binding.
  for (const [label, hangAt, expectedRestores] of [
    ['before restore', [5], 0],
    ['after restore in observe', [6, 7], 1],
    ['after restore post-action current()', [7], 1],
  ]) {
    const target = { kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    // status calls before restore: 1=baseline, 2=liveBeforeInstall, 3=observe(install), 4=post-install current, 5=before restore, 6=observe(restore), 7=post-restore current
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 0 }; s.hangStatusAt = hangAt; });
    const res = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, fastClock(f, { localActionTimeoutMs: 2_000 }));
    assert.equal(res.state, 'stopped', `${label}: must stop`);
    assertStatusTimeoutText(res.reason, label);
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, expectedRestores, `${label}: restore count`);
  }
  {
    // Pending restore retry with hanging status in observe.
    const target = { kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    const key = digest(target).slice(0, 16);
    const before = { copyCommit: M, processCommit: M, startedAt: T, installing: false, restoring: false };
    f.editRun(run => {
      run.targets[0].baseline = { ...f.read().local, id: OLD };
      run.targets[0].proof = { ...before, id: M };
      run.targets[0].restoreFrom = before;
      run.intents[`${key}:restore`] = { action: 'restore', target: OLD, at: T };
    });
    f.mutate(s => { s.local = before; s.hangStatus = true; });
    const res = await runDeploy('local', { ...f.request, target: 0, repairIssue: 'MONO-424' }, fastClock(f, { localActionTimeoutMs: 2_000 }));
    assert.equal(res.state, 'stopped');
    assertStatusTimeoutText(res.reason, 'retry pending restore');
    assert.equal(f.read().calls.filter(c => c[0] === 'local' && c[1] === 'restore').length, 0);
  }
  {
    // rollback repairIssue binding with restoreStopReason.
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    const oldState = { ...f.read().local, id: OLD };
    f.editRun(run => {
      run.targets[0].baseline = oldState;
      run.targets[0].proof = oldState;
      run.targets[0].rolledBack = true;
      run.targets[0].restoreStopReason = 'выкатка command остановлена';
    });
    atomicJson(f.rbFile(), { head: H, issue: null, rollback: oldState, before: { copyCommit: M, processCommit: M, startedAt: T }, fix: null, phase: 'rolled-back' });
    f.mutate(s => { s.hangStatus = true; });
    await assert.rejects(
      runDeploy('rollback', { ...f.request, target: 0, repairIssue: 'MONO-424' }, fastClock(f)),
      err => {
        assert.equal(err.code, 'ETIMEDOUT');
        assertStatusTimeoutText(err.message, 'rollback repairIssue');
        return true;
      },
    );
  }

  // 6. During outcome: rejects with ETIMEDOUT and clear text, keeps run open, then succeeds once status recovers.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    writeConfigurableLocal(f.root);
    assert.equal((await runDeploy('local', { ...f.request, target: 0 }, fastClock(f))).state, 'proven');
    await f.check('scenario', 'green', M, 'local');
    f.mutate(s => { s.hangStatus = true; });
    await assert.rejects(
      runDeploy('outcome', { ...f.request, target: 0 }, fastClock(f)),
      err => {
        assert.equal(err.code, 'ETIMEDOUT');
        assertStatusTimeoutText(err.message, 'outcome status');
        return true;
      },
    );
    assert.equal(f.savedRun().closedAt, undefined, 'outcome must keep run open when status times out');
    f.mutate(s => { s.hangStatus = false; });
    assert.equal((await runDeploy('outcome', { ...f.request, target: 0 }, fastClock(f))).outcome, 'выкатили и проверили');
  }

  // 7. check timeout text stays raw ETIMEDOUT (unchanged), while install/restore keep their exact MONO-1389 texts.
  {
    const target = { kind: 'command', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };
    const f = fixture(t, [target]);
    await f.call('merge');
    f.mutate(s => { s.local = { copyCommit: M, processCommit: M, startedAt: T - 1000, installing: false, restoring: false }; });
    fs.writeFileSync(path.join(f.root, 'health.mjs'), `setTimeout(()=>{},30_000);`);
    const res = await runDeploy('local', { ...f.request, target: 0 }, fastClock(f));
    assert.equal(res.state, 'stopped');
    const checks = f.savedRun().targets[0].checks.filter(c => c.kind === 'quick' && c.result === 'red');
    assert.equal(checks.length, 2);
    for (const c of checks) {
      assert.equal(c.reason, '');
      assert.doesNotMatch(c.reason, /прервана по времени/);
    }
  }
});

test('MONO-1392 deploy outcome reports qa.tester: none when mono:qa did not run, keeps real passed/failed and merge gate unchanged', async t => {
  const proveVerified = async f => {
    await f.prove();
    await f.check('quick', 'green', 'new', 'browser', 1);
    await f.check('scenario', 'green', 'new', 'browser', 1);
  };

  // 1. qa/state.json exists without this task -> outcome says qa.tester: none (finished: false), no "failed" anywhere.
  {
    const f = fixture(t);
    atomicJson(path.join(f.root, 'qa/state.json'), { tasks: {}, projects: {}, revision: 1 });
    assert.equal((await f.call('merge')).state, 'merged');
    const saved = readJson(path.join(f.root, 'qa/MONO-423', H, 'gate.json'));
    assert.deepEqual([saved.state, saved.tester.state, saved.tester.finished], ['not-connected', 'none', false]);
    await proveVerified(f);
    const out = await f.call('outcome');
    assert.equal(out.state, 'closed');
    assert.equal(out.outcome, 'выкатили и проверили');
    assert.equal(out.qa.state, 'not-connected');
    assert.equal(out.qa.tester, 'none');
    assert.deepEqual(out.qa.lists, { passed: [], holding: [], polish: [], standGap: [], separate: [] });
    assert.equal(JSON.stringify(out).includes('failed'), false, JSON.stringify(out));
  }

  // 2. Real failed mono:qa pass on ungated merge -> outcome still reports qa.tester: failed and holding items.
  {
    const f = fixture(t);
    const gatePath = qaGate(f, 'MONO-423', H, { green: false });
    const reportPath = path.join(path.dirname(gatePath), 'task-report.json');
    const qaCert = qaCertOf(reportPath);
    qaCert.verdict = 'failed';
    writeCert(reportPath, qaCert);
    const cfg = readJson(f.config); cfg.qa.beforeMerge = false; atomicJson(f.config, cfg);
    assert.equal((await f.call('merge')).state, 'merged');
    await proveVerified(f);
    const out = await f.call('outcome');
    assert.equal(out.qa.state, 'not-connected');
    assert.equal(out.qa.tester, 'failed');
    assert.deepEqual(out.qa.scopes, { task: 'failed' });
    assert.deepEqual(out.qa.lists.holding.map(row => row.item).sort(), ['A-TOPUP', 'V-BALANCE']);
  }

  // 3. Real passed mono:qa pass on ungated merge -> outcome still reports qa.tester: passed and lists.
  {
    const f = fixture(t);
    qaGate(f, 'MONO-423', H, { green: true });
    const cfg = readJson(f.config); cfg.qa.beforeMerge = false; atomicJson(f.config, cfg);
    assert.equal((await f.call('merge')).state, 'merged');
    await proveVerified(f);
    const out = await f.call('outcome');
    assert.equal(out.qa.state, 'not-connected');
    assert.equal(out.qa.tester, 'passed');
    assert.deepEqual(out.qa.lists.standGap.map(row => row.item), ['L-EMPTY']);
  }

  // 4. Gated risky merge with qa/state.json missing this task still blocks merge.
  {
    const f = fixture(t);
    const cfg = readJson(f.config); cfg.qa.beforeMerge = true; atomicJson(f.config, cfg);
    registerRisk(f.root, 'MONO-423', 'risky');
    atomicJson(path.join(f.root, 'qa/state.json'), { tasks: {}, projects: {}, revision: 1 });
    const refused = await f.call('merge');
    assert.deepEqual([refused.state, refused.qa], ['blocked', 'failed']);
    assert.equal(f.read().merged, false);
  }
});

test('MONO-1401: local rollback to the same new version explains missing baseline; normal rollback keeps old message', async t => {
  const local = { kind: 'local', paths: ['src/**'], command: 'node local.mjs', check: 'node health.mjs' };

  // 1. First run of local when the new version M is already installed: baseline equals M, restore hits M, stop reason explains how to restore.
  {
    const f = fixture(t, [local]);
    await f.call('merge');
    f.mutate(s => {
      s.local = { copyCommit: M, processCommit: M, startedAt: T - 1000, installing: false, restoring: false };
      s.healthByCommit = { [M]: 1, [OLD]: 0 };
    });
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
    });
    assert.equal(res.state, 'stopped');
    assert.equal(res.outcome, null);
    assert.equal(res.open, true);
    assert.equal(
      res.reason,
      'deploy: быстрая проверка после отката красная: прежняя версия не записана, потому что local впервые запущен после выхода новой; верни её командой restore с прежней версией из задачи',
    );
    assert.deepEqual(
      f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])),
      [['local', 'install', M], ['local', 'restore', M]],
    );
    assert.equal(f.savedRun().targets[0].baseline.processCommit, M);
    assert.equal(fs.existsSync(f.rbFile()), false);
  }

  // 2. Normal rollback to an actual previous version OLD that also fails quick check keeps the existing stop message.
  {
    const f = fixture(t, [local]);
    await f.call('merge');
    f.mutate(s => { s.healthByCommit = { [M]: 1, [OLD]: 1 }; });
    const res = await runDeploy('local', { ...f.request, target: 0 }, {
      now: () => f.read().clock,
      sleep: async ms => f.mutate(s => { s.clock += ms; }),
    });
    assert.equal(res.state, 'stopped');
    assert.equal(res.outcome, null);
    assert.equal(res.open, true);
    assert.equal(res.reason, 'deploy: restored production quick check failed; Stop');
    assert.deepEqual(
      f.read().calls.filter(c => c[0] === 'local' && ['install', 'restore'].includes(c[1])),
      [['local', 'install', M], ['local', 'restore', OLD]],
    );
    assert.equal(f.read().local.processCommit, OLD);
    assert.equal(fs.existsSync(f.rbFile()), false);
  }
});

test('MONO-1418: closed green pass merges with live debt in merge and outcome, never stored in gate.json', async t => {
  const deploy = fixture(t, [web], { legacyQa: false });
  const f = writeQaFixtureInputs({ root: deploy.root, issue: deploy.request.issue, head: H, base: OLD });
  const config = readJson(deploy.config); config.qa = f.config.qa; atomicJson(deploy.config, config);
  const open1 = openQaPass({ ...f, family: 'claude', model: 'fixture', effort: 'high', mainVideo: f.mainVideo });
  writeFixtureVideo(f.mainVideo);
  publishPassFile({ ...f, part: 'report', bytes: Buffer.from(JSON.stringify(fixtureReport(f, open1)) + '\n') });
  assert.equal(settlePass(f).action, 'closed');
  const merged = await deploy.call('merge');
  assert.equal(merged.state, 'merged', JSON.stringify(merged));
  assert.match(merged.qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
  assert.deepEqual([readJson(path.join(f.dir, 'gate.json')).state, readJson(path.join(f.dir, 'gate.json')).publicationPending], ['passed', undefined]);
  deploy.mutate(s => { s.domain = s.deployments.new; });
  assert.equal((await deploy.call('prove')).state, 'proven');
  await deploy.check('quick', 'green'); await deploy.check('scenario', 'green');
  assert.match((await deploy.call('outcome')).qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
  const bodyFile = path.join(f.root, 'comment-readback.md'), downloadedFile = path.join(f.root, 'download.mp4');
  fs.writeFileSync(bodyFile, formatQaPublication({ ...f, launchId: open1.launch.id }));
  fs.copyFileSync(f.mainVideo, downloadedFile);
  confirmQaPublication({ ...f, launchId: open1.launch.id, commentId: 'g1-c', bodyFile, attachmentId: 'g1-a', downloadedFile });
  const afterConfirm = await deploy.call('outcome');
  assert.deepEqual([afterConfirm.state, afterConfirm.qaPublicationPending, afterConfirm.publicationPending], ['closed', undefined, undefined]);
  assert.equal((await deploy.call('merge')).qaPublicationPending, undefined);
  fs.unlinkSync(path.join(f.dir, 'task-publication.json'));
  assert.match((await deploy.call('merge')).qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
  assert.match((await deploy.call('outcome')).qaPublicationPending ?? '', /отчёт тестировщика или видео ещё не опубликованы/);
});

test('MONO-1480: deploy merge uses risk from orchestrator request without workers.json, enforces stricter risk, and keeps legacy and missing-risk behavior', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // 1. Risky task WITHOUT workers.json or dispatch/ blocks merge until QA passes, then merges and closes cleanly.
  const risky = fixture(t); enableQa(risky);
  assert.equal(fs.existsSync(path.join(risky.root, 'workers.json')), false);
  const blocked = await risky.call('merge', { risk: 'risky' });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.qa, 'waiting');
  assert.equal(risky.read().merged, false);

  qaGate(risky, 'MONO-423', H, { green: true });
  // qaGate writes workers.json by default; remove it so the direct merge genuinely runs with no workers.json.
  fs.rmSync(path.join(risky.root, 'workers.json'), { force: true });
  assert.equal(fs.existsSync(path.join(risky.root, 'workers.json')), false);
  const merged = await risky.call('merge', { risk: 'risky' });
  assert.equal(merged.state, 'merged');
  assert.equal(merged.tester, undefined);
  await risky.call('prove');
  assert.equal(fs.existsSync(path.join(risky.root, 'workers.json')), false);
  // Even if outcome omits risk, saved run.risk keeps the QA gate consistent.
  const out = await risky.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.qa.state, 'passed');

  // 2. Ordinary risk without workers.json merges without QA with release line.
  for (const risk of ['tiny', 'standard', 'deep']) {
    const f = fixture(t); enableQa(f);
    const res = await f.call('merge', { risk });
    assert.equal(res.state, 'merged', risk);
    assert.equal(res.tester, 'тестировщик проверит выпуск целиком', risk);
  }

  // 3. Risk omitted without workers.json keeps existing behavior with explicit no-risk line.
  const noRisk = fixture(t); enableQa(noRisk);
  const noRiskRes = await noRisk.call('merge');
  assert.equal(noRiskRes.state, 'merged');
  assert.equal(noRiskRes.tester, 'риск задачи не записан, тестировщик проверит её в выпуске');

  // 4. Conflict between request risk and legacy workers.json -> stricter wins.
  const conflict1 = fixture(t); enableQa(conflict1);
  registerRisk(conflict1.root, 'MONO-423', 'standard');
  assert.equal((await conflict1.call('merge', { risk: 'risky' })).state, 'blocked');

  const conflict2 = fixture(t); enableQa(conflict2);
  registerRisk(conflict2.root, 'MONO-423', 'risky');
  assert.equal((await conflict2.call('merge', { risk: 'standard' })).state, 'blocked');

  // 5. Risky pack release (packRelease: true) without pins does not wait for QA.
  const rel = fixture(t, [{ kind: 'pack' }]); enableQa(rel);
  const relRes = await rel.call('merge', { risk: 'risky', packRelease: true });
  assert.equal(relRes.state, 'merged');
  assert.equal(relRes.tester, 'тестировщик проверит выпуск целиком');

  // 6. Invalid risk fails fast before touching GitHub.
  const bad = fixture(t); enableQa(bad);
  await assert.rejects(bad.call('merge', { risk: 'medium' }), /risk must be/);
  assert.equal(bad.read().calls.length, 0);
});

test('MONO-1480 R1-2 & R1-3: elevated risk persists across blocked merge retries and corrupt workers.json does not crash direct merge', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // R1-2: existing unmerged run with risk:'tiny' elevated to 'risky' persists 'risky' before returning QA refusal;
  // a 3rd merge without risk (or with 'tiny') still blocks and never downgrades saved risk.
  const f = fixture(t); enableQa(f);
  // First merge fails at gh pr merge after persisting the unmerged run with risk:'tiny'.
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { risk: 'tiny' }));
  assert.equal(f.savedRun().risk, 'tiny');

  const elevated = await f.call('merge', { risk: 'risky' });
  assert.equal(elevated.state, 'blocked');
  assert.equal(elevated.qa, 'waiting');
  assert.equal(f.savedRun().risk, 'risky');

  const thirdNoRisk = await f.call('merge');
  assert.equal(thirdNoRisk.state, 'blocked');
  assert.equal(thirdNoRisk.qa, 'waiting');
  assert.equal(f.read().merged, false);

  const fourthLower = await f.call('merge', { risk: 'tiny' });
  assert.equal(fourthLower.state, 'blocked');
  assert.equal(f.savedRun().risk, 'risky');

  // R1-3: direct task with passed QA merges and closes cleanly even when a corrupt workers.json sits on disk
  // (including a pack target with landing configured).
  const corrupt = fixture(t, [{ kind: 'pack' }]); enableQa(corrupt);
  const cfg = JSON.parse(fs.readFileSync(corrupt.config, 'utf8'));
  cfg.landing = { guard: false };
  fs.writeFileSync(corrupt.config, JSON.stringify(cfg));
  qaGate(corrupt, 'MONO-423', H, { green: true });
  fs.writeFileSync(path.join(corrupt.root, 'workers.json'), '{ corrupt');
  const mergedCorrupt = await corrupt.call('merge', { risk: 'risky' });
  assert.equal(mergedCorrupt.state, 'merged');
  const outCorrupt = await corrupt.call('outcome');
  assert.equal(outCorrupt.state, 'closed');
  assert.equal(outCorrupt.qa.state, 'passed');
});

test('MONO-1480 R2-2: first risky merge refusal remembers risk for this PR and SHA without creating a run file', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const f = fixture(t); enableQa(f);

  // 1. First merge with risk:'risky' is blocked by QA and leaves no run file (MONO-520).
  const first = await f.call('merge', { risk: 'risky' });
  assert.equal(first.state, 'blocked');
  assert.equal(first.qa, 'waiting');
  assert.deepEqual(runFiles(f), []);
  assert.equal(f.read().merged, false);

  // 2. Retry without risk still blocks and does not merge.
  const retryNoRisk = await f.call('merge');
  assert.equal(retryNoRisk.state, 'blocked');
  assert.equal(retryNoRisk.qa, 'waiting');
  assert.deepEqual(runFiles(f), []);
  assert.equal(f.read().merged, false);

  // 3. Retry with lower risk:'tiny' still blocks and does not downgrade saved risk.
  const retryTiny = await f.call('merge', { risk: 'tiny' });
  assert.equal(retryTiny.state, 'blocked');
  assert.equal(retryTiny.qa, 'waiting');
  assert.deepEqual(runFiles(f), []);
  assert.equal(f.read().merged, false);

  // 4. Separate PR with truly unknown risk keeps existing no-risk behavior.
  const fresh = fixture(t); enableQa(fresh);
  const freshRes = await fresh.call('merge');
  assert.equal(freshRes.state, 'merged');
  assert.equal(freshRes.tester, 'риск задачи не записан, тестировщик проверит её в выпуске');
});

test('MONO-1480 R3-2: saved risky refusal applies to issue+SHA across PRs without leaking to other issues or SHAs', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const prCert = (head, pr, issue = 'MONO-423') => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/${pr}`;
  const f = fixture(t); enableQa(f);

  // 1. PR #1 risky refusal -> blocked, no run file.
  const r1 = await f.call('merge', { risk: 'risky', certificate: prCert(H, 1) });
  assert.equal(r1.state, 'blocked');
  assert.equal(r1.qa, 'waiting');
  assert.deepEqual(runFiles(f), []);

  // 2. PR #2 on the same issue + SHA risky refusal -> blocked, overwrites gate.json.
  const r2 = await f.call('merge', { risk: 'risky', certificate: prCert(H, 2) });
  assert.equal(r2.state, 'blocked');
  assert.equal(r2.qa, 'waiting');
  assert.deepEqual(runFiles(f), []);

  // 3. PR #1 retry without risk must still block (not merge).
  const r3 = await f.call('merge', { certificate: prCert(H, 1) });
  assert.equal(r3.state, 'blocked');
  assert.equal(r3.qa, 'waiting');
  assert.equal(f.read().merged, false);

  // 4. Another SHA of the same issue does not inherit the saved risk -> no-risk merges.
  f.mutate(s => {
    s.head = F;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
  });
  const otherSha = await f.call('merge', { head: F, certificate: prCert(F, 1) });
  assert.equal(otherSha.state, 'merged');
  assert.equal(otherSha.tester, 'риск задачи не записан, тестировщик проверит её в выпуске');

  // 5. Another issue on the same SHA H does not inherit the saved risk -> no-risk merges.
  const f2 = fixture(t); enableQa(f2);
  fs.cpSync(path.join(f.root, 'qa', 'MONO-423', H), path.join(f2.root, 'qa', 'MONO-423', H), { recursive: true });
  const otherIssue = await f2.call('merge', { issue: 'MONO-424', certificate: prCert(H, 1, 'MONO-424') });
  assert.equal(otherIssue.state, 'merged');
  assert.equal(otherIssue.tester, 'риск задачи не записан, тестировщик проверит её в выпуске');
});

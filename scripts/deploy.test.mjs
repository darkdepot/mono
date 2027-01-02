import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { before, after, test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { standalone, startDeployCli } from './test-fixtures/cli-worker.mjs';
import { fileURLToPath } from 'node:url';
import { runDeploy, performIntent, parseDeployCli } from './deploy.mjs';
import { affected, validateDeployConfig, ciVerificationTargetRefusal } from './deploy-config.mjs';
import { digest, readJson, sha256File, withLock } from './runtime.mjs';
import { packDefaults } from './settings.mjs';
import { evaluateShip, readShipSnapshot } from './pr-checks.mjs';
import { shipReportFromPr } from './ship-certificate.mjs';
import { releaseVerificationFile } from './pack-release.mjs';
import { computeManifestDigest } from './pack-releases.mjs';
import { ensureQaWorkspace, workspaceRecordFile } from './qa-workspace.mjs';

const H = 'a'.repeat(40), M = 'b'.repeat(40), F = 'c'.repeat(40), FM = 'd'.repeat(40), OLD = 'e'.repeat(40);
const T = Date.parse('2026-11-15T10:00:00Z');
const vercelFixture = name => JSON.parse(fs.readFileSync(new URL(`./fixtures/vercel/${name}.json`, import.meta.url))).response;
const web = { kind: 'vercel', paths: ['src/**'], domain: 'probe.vercel.app', team: 'team_probe', check: 'node health.mjs' };
const cert = (head, issue = 'MONO-423') => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/test/product/pull/1`;
const connection = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
let cli;
before(async () => { cli = await startDeployCli(); });
after(async () => { await cli?.close(); });

function fixture(t, targets = [web]) {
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
  const env = { PATH: process.env.PATH, MONO_DEPLOY_FIXTURE: process.env.MONO_DEPLOY_FIXTURE, MONO_SESSION_TEMP_ROOT: process.env.MONO_SESSION_TEMP_ROOT };
  const sessionTempRoot = path.join(root, 'session-temp-root');
  fs.mkdirSync(sessionTempRoot, { recursive: true });
  process.env.PATH = root + path.delimiter + env.PATH; process.env.MONO_DEPLOY_FIXTURE = file; process.env.MONO_SESSION_TEMP_ROOT = sessionTempRoot;
  t.after(() => { for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value; fs.rmSync(root, { recursive: true, force: true }); });
  const read = () => JSON.parse(fs.readFileSync(file));
  const mutate = fn => { const state = read(); fn(state); fs.writeFileSync(file, JSON.stringify(state)); };
  const request = { root, worktree: root, config, repo: 'test/product', issue: 'MONO-423', head: H, certificate: cert(H) };
  const runFile = head => path.join(root, 'landing/deploy', `${head??request.head}.json`);
  const savedRun = () => JSON.parse(fs.readFileSync(runFile()));
  const editRun = fn => { const r=savedRun();fn(r);fs.writeFileSync(runFile(),JSON.stringify(r)); };
  const call = (command, extra={}) => runDeploy(command, {...request,target:0,...extra}, { now: () => read().clock, sleep: async ms => mutate(s => {s.clock += ms;}) });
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
  ['foreign head',s=>s.head=F,/head changed/],['pending check',s=>s.checks[0].status='IN_PROGRESS',/checks/],['red check',s=>s.checks[0].conclusion='FAILURE',/checks/],['unresolved thread',s=>s.threads=[{id:'thread',isResolved:false,comments:[]}],/unresolved/],['blocked merge state',s=>s.mergeState='BLOCKED',/merge state/]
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
 const f=fixture(t,[{kind:'pack'}]);f.mutate(s=>{s.files=[{filename:'VERSION',patch:'+0.2.0'}];});await f.call('merge',{packRelease:true});f.mutate(s=>s.tags={'v0.2.0':M});const r=await f.call('outcome',{packResult:{outcome:installed,places:[{place:'test-profile',verified:true,expected:'0.2.0',actual:'0.2.0'}],holders:installed==='waiting'?[{pid:123,reason:'active'}]:[]}});assert.equal(r.outcome,installed==='installed'?'выкатили и проверили':installed==='rolled-back'?'откатили':null);assert.equal(!!f.savedRun().closedAt,!['waiting','stopped'].includes(installed));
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
 const f=fixture(t,[{kind:'pack'}]);f.mutate(s=>{s.files=[{filename:'VERSION',patch:'+0.2.0'}];});await f.call('merge',{packRelease:true});await assert.rejects(f.call('outcome',{packResult:{outcome:'installed',sha:OLD,tag:'v0.1.0',places:[{verified:true,expected:'0.1.0',actual:'0.1.0'}]}}),/contain|merge|release/);assert.equal(f.savedRun().closedAt,undefined);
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
for(const discrepancy of [false,true])test(`round1-a2: ${discrepancy?'discrepancy':'normal'} outcome preserves every unavailable reason and checker`,async t=>{
 const f=fixture(t);if(discrepancy)f.mutate(s=>s.health=1);await f.prove();await f.check('quick',discrepancy?'green':'unavailable','new','browser',1,{reason:'quick needs owner',who:'quick checker tomorrow',browserAvailable:true});await f.check('scenario','unavailable','new','browser',1,{reason:'scenario needs owner',who:'scenario checker tomorrow',browserAvailable:true});const r=await f.call('outcome');assert.equal(r.outcome,'выкатили, не проверено');assert.match(r.targets[0].reason,/scenario needs owner/);assert.match(r.targets[0].reason,/scenario checker tomorrow/);if(!discrepancy){assert.match(r.targets[0].reason,/quick needs owner/);assert.match(r.targets[0].reason,/quick checker tomorrow/);}
});
test('round1-a2: team slug is rejected before external calls',async t=>{
 const f=fixture(t,[{...web,team:'darkdepot'}]);await assert.rejects(f.call('merge'),/team.*ID/i);assert.equal(f.read().calls.length,0);
});
test('round1-a2: installed pack belongs to separate release run, ordinary closed run stays awaiting release',async t=>{
 const f=fixture(t,[{kind:'pack'}]);await f.call('merge');assert.equal((await f.call('outcome')).outcome,'влито, ждёт выпуска');assert.equal((await f.call('outcome',{packResult:{outcome:'installed',places:[]}})).outcome,'влито, ждёт выпуска');
});
test('round1-a2: missing review update time in GraphQL response fails closed',async t=>{
 const f=fixture(t);f.mutate(s=>{s.reviewBodies=[{id:'review',body:'unknown edit time',submittedAt:new Date(T-5000).toISOString()}];});await assert.rejects(f.call('merge'),/updatedAt missing/);assert.equal(f.read().merged,false);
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


for (const outcome of ['ответил', 'молчал', 'нет']) test(`Ship certificate ${outcome} waives a pending bot check`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.request.certificate += `\nБот: ${outcome}`;
  f.mutate(s => {
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } });
  });
  await f.call('merge'); assert.equal(f.read().merged, true);
});
for (const scenario of ['red CI', 'pending CI']) test(`Ship bot policy keeps ${scenario} blocked where required`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  f.mutate(s => {
    if (scenario === 'red CI') s.checks[0].conclusion = 'FAILURE';
    if (scenario === 'pending CI') s.checks[0].status = 'IN_PROGRESS';
  });
  await assert.rejects(f.call('merge'), /checks/);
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
for (const ownerReply of [false, true]) test(`unresolved urgent bot thread holds manual Deploy with or without an owner reply: ${ownerReply}`, async t => {
  const f = fixture(t, [{ kind: 'pack' }]); f.request.certificate += '\nБот: ответил';
  f.mutate(s => {
    s.threads = [{ id: 'late-thread', isResolved: false, comments: [{ id: 'bot-comment', author: { login: 'greptile-apps[bot]' }, body: 'P1: late thread', publishedAt: new Date(T + 1).toISOString() }] }];
    s.reviewComments = [{ node_id: 'bot-comment', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'P1: late thread', created_at: new Date(T + 1).toISOString() }];
    if (ownerReply) s.reviewComments.push({ node_id: 'owner-comment', user: { login: 'owner' }, body: 'please fix this', created_at: new Date(T + 2).toISOString() });
  });
  await assert.rejects(f.call('merge'), /unresolved review thread/);
  assert.equal(f.read().merged, false);
});

test('GitHub snapshot retains CI automation for disposition while distinguishing review bots', async t => {
  const f = fixture(t);
  f.mutate(s => s.comments.push(
    { node_id: 'CI', user: { login: 'github-actions[bot]', type: 'Bot' }, body: 'CI warning', created_at: new Date(T).toISOString() },
    { node_id: 'BOT', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'Review complete', created_at: new Date(T).toISOString() }
  ));
  const { readShipSnapshot } = await import('./pr-checks.mjs');
  const snapshot = readShipSnapshot('test/product', 1);
  assert.equal(snapshot.botComments.find(comment => comment.id === 'CI').reviewBot, false);
  assert.equal(snapshot.botComments.find(comment => comment.id === 'BOT').reviewBot, true);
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
  const { readShipSnapshot } = await import('./pr-checks.mjs');
  const snapshot = readShipSnapshot('test/product', 1, Infinity, T - 9000);
  assert.equal(snapshot.ciHistory.length, 1);
  assert.equal(snapshot.botComments.length, 1);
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

test('MONO-1519: Deploy merges without Greptile config, keeps recognized bot remarks blocking, and preserves own/on-demand Greptile', async t => {
  // 1. Product without Greptile config and without any Greptile check merges cleanly.
  const noBot = fixture(t, [{ kind: 'pack' }]);
  await noBot.call('merge');
  assert.equal(noBot.read().merged, true);

  // 2. Product without Greptile config where an optional Greptile check appears still merges,
  //    while an unresolved urgent Greptile thread still blocks merge (reviewBots.recognized).
  const lateBot = fixture(t, [{ kind: 'pack' }]);
  lateBot.mutate(s => {
    s.mergeState = 'UNSTABLE';
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } });
    s.threads = [{ id: 'g-urgent', isResolved: false, comments: [{ id: 'g-c1', author: { login: 'greptile-apps[bot]' }, body: 'P1: real bug', publishedAt: new Date(T + 1).toISOString() }] }];
    s.reviewComments = [{ node_id: 'g-c1', user: { login: 'greptile-apps[bot]', type: 'Bot' }, body: 'P1: real bug', created_at: new Date(T + 1).toISOString() }];
  });
  await assert.rejects(lateBot.call('merge'), /unresolved review thread/);
  assert.equal(lateBot.read().merged, false);
  lateBot.mutate(s => { s.threads[0].isResolved = true; });
  await lateBot.call('merge');
  assert.equal(lateBot.read().merged, true);

  // 3. Product with Greptile mode own/on-demand without botChecks works as before.
  for (const mode of ['own', 'on-demand']) {
    const withGreptile = fixture(t, [{ kind: 'pack' }]);
    const cfg = readJson(withGreptile.config);
    cfg.orchestration = { ship: { greptile: { mode, audience: 'external', securityReview: 'declined' } } };
    fs.writeFileSync(withGreptile.config, JSON.stringify(cfg));
    withGreptile.mutate(s => {
      s.mergeState = 'UNSTABLE';
      s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } });
    });
    await withGreptile.call('merge');
    assert.equal(withGreptile.read().merged, true, `mode=${mode}`);
  }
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
for(const [name,change,pattern] of [['red check',s=>s.checks[0].conclusion='FAILURE',/checks/],['foreign head',s=>s.head=F,/head changed/]])test(`no deploy block still refuses ${name}`,async t=>{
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

// MONO-1507: thin QA merge gate — unmerged risky tasks require explicit qa: { verdict: 'passed', head, report };
// legacy certificates on disk remain readable only for already-merged closeout and remark lists.
const qaClaim = (issue, head, overrides = {}) => ({
  verdict: 'passed',
  head,
  report: `https://linear.app/test/issue/${issue}#comment-qa`,
  ...overrides,
});

function enableRiskyQa(f, issue, head) {
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg));
  registerRisk(f.root, issue, 'risky');
  return path.join(f.root, 'qa', issue, head, 'gate.json');
}

function qaGate(f, issue, head, { green = false } = {}) {
  const gatePath = enableRiskyQa(f, issue, head);
  const dir = path.dirname(gatePath);
  fs.mkdirSync(dir, { recursive: true });
  const qaCert = { scope: 'task', issue, head, base: OLD, mode: 'ship', recipeSource: 'config', gateEligible: true, kind: 'behavior', verdict: green ? 'passed' : 'failed' };
  fs.writeFileSync(path.join(dir, 'task-report.json'), JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(qaCert) }));
  return gatePath;
}
const runFiles = f => fs.existsSync(path.join(f.root, 'landing/deploy')) ? fs.readdirSync(path.join(f.root, 'landing/deploy')).filter(name => name.endsWith('.json')) : [];
const localRelease = { kind: 'local', command: 'node local.mjs', check: 'node health.mjs' };
const merges = f => f.read().calls.filter(c => c[1] === 'pr' && c[2] === 'merge').length;
const deployCliScript = fileURLToPath(new URL('./deploy.mjs', import.meta.url));

test('MONO-1507 thin QA merge gate enforces { verdict, head, report } for unmerged risky PRs and keeps legacy certificates for merged closeout', async t => {
  const f = fixture(t);
  const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg));
  registerRisk(f.root, 'MONO-423', 'risky');

  // 1. Missing qa blocks without creating a deploy run and shows the real refusal line telling what to pass.
  const waiting = await f.call('merge');
  assert.deepEqual([waiting.state, waiting.qa], ['blocked', 'waiting']);
  assert.match(waiting.lines[0], /передайте поле qa:.*verdict: "passed".*head:.*report:/u);
  assert.deepEqual(runFiles(f), []);
  assert.equal(f.read().merged, false);
  assert.equal(f.read().calls.some(c => c[0] === 'vercel'), false);

  // 2. Non-passed verdict, foreign head, or foreign/missing Linear report URL all block with their real human reason in lines[0].
  for (const [label, claim, pattern] of [
    ['failed verdict', qaClaim('MONO-423', H, { verdict: 'failed' }), /проверка не пройдена.*failed/u],
    ['unverified verdict', qaClaim('MONO-423', H, { verdict: 'unverified' }), /проверка не пройдена.*unverified/u],
    ['wrong head', qaClaim('MONO-423', F), /другому коммиту/u],
    ['foreign issue report', qaClaim('MONO-423', H, { report: 'https://linear.app/test/issue/MONO-999#comment-1' }), /ссылка на комментарий отчёта QA/u],
    ['non-Linear report', qaClaim('MONO-423', H, { report: 'https://example.com/report' }), /ссылка на комментарий отчёта QA/u],
  ]) {
    const blocked = await f.call('merge', { qa: claim });
    assert.deepEqual([blocked.state, blocked.qa], ['blocked', 'failed'], label);
    assert.match(blocked.lines[0], pattern, label);
    assert.deepEqual(runFiles(f), [], label);
    assert.equal(f.read().merged, false, label);
  }

  // 3. Valid qa claim merges, records qaAdmission.qa and gate.json, and reaches outcome.
  const validClaim = qaClaim('MONO-423', H);
  const merged = await f.call('merge', { qa: validClaim });
  assert.equal(merged.state, 'merged');
  assert.deepEqual(f.savedRun().qaAdmission.qa, validClaim);
  const savedGate = readJson(path.join(f.root, 'qa/MONO-423', H, 'gate.json'));
  assert.deepEqual([savedGate.state, savedGate.report], ['passed', validClaim.report]);
  await f.call('prove');
  const out = await f.call('outcome');
  assert.equal(out.state, 'closed');
  assert.deepEqual(out.qa, { state: 'passed', report: validClaim.report });

  // 4. Legacy mono-qa certificate on disk NEVER unlocks an unmerged risky PR, but still closes an already-merged PR.
  const legacy = fixture(t);
  qaGate(legacy, 'MONO-423', H, { green: true });
  const legacyUnmerged = await legacy.call('merge');
  assert.deepEqual([legacyUnmerged.state, legacyUnmerged.qa], ['blocked', 'waiting']);
  assert.match(legacyUnmerged.lines[0], /передайте поле qa:/u);
  assert.equal(legacy.read().merged, false);
  // Once already merged (legacy pre-MONO-1507 task), closeout still reads the legacy certificate cleanly.
  legacy.mutate(s => { s.merged = true; s.merge = M; });
  assert.equal((await legacy.call('merge')).state, 'merged');
  await legacy.call('prove');
  assert.equal((await legacy.call('outcome')).qa.state, 'passed');

  // 5. qa.beforeMerge: false and qa.enabled: false merge risky tasks without request.qa.
  for (const patch of [{ beforeMerge: false }, { beforeMerge: true, enabled: false }]) {
    const g = fixture(t);
    const c = readJson(g.config); Object.assign(c.qa, patch); atomicJson(g.config, c);
    registerRisk(g.root, 'MONO-423', 'risky');
    assert.equal((await g.call('merge')).state, 'merged');
  }

  // 6. P1-1 regression: failed CI after valid qa OR spoofed gate.json NEVER unlocks a later merge without qa.
  const retry = fixture(t);
  const rc = readJson(retry.config); rc.qa.beforeMerge = true; atomicJson(retry.config, rc);
  registerRisk(retry.root, 'MONO-423', 'risky');
  retry.mutate(s => { s.checks[0].status = 'IN_PROGRESS'; });
  await assert.rejects(retry.call('merge', { qa: qaClaim('MONO-423', H) }), /checks/);
  retry.mutate(s => { s.checks[0].status = 'COMPLETED'; });
  const noQaAfterFail = await retry.call('merge');
  assert.deepEqual([noQaAfterFail.state, noQaAfterFail.qa], ['blocked', 'waiting']);
  assert.equal(retry.read().merged, false);
  // Even an explicitly forged { issue, head, state: 'passed' } gate.json on disk must NOT unlock merge.
  atomicJson(path.join(retry.root, 'qa/MONO-423', H, 'gate.json'), { issue: 'MONO-423', head: H, state: 'passed', report: qaClaim('MONO-423', H).report });
  const forgedBlocked = await retry.call('merge');
  assert.deepEqual([forgedBlocked.state, forgedBlocked.qa], ['blocked', 'waiting']);
  assert.equal(retry.read().merged, false);

  // 7. P2-5 regression: real merge preserves existing legacy lists.polish and lists.screenNotes on the same issue+head.
  const keepLists = fixture(t);
  const kc = readJson(keepLists.config); kc.qa.beforeMerge = true; atomicJson(keepLists.config, kc);
  registerRisk(keepLists.root, 'MONO-423', 'risky');
  const gatePath = path.join(keepLists.root, 'qa/MONO-423', H, 'gate.json');
  atomicJson(gatePath, {
    issue: 'MONO-423', head: H, state: 'waiting',
    lists: {
      passed: [], holding: [], standGap: [], separate: [],
      polish: [{ item: 'L1', remark: 'old-polish-1', expected: 'a', actual: 'b' }],
      screenNotes: [{ item: 'N1', screen: 'Home', point: 'title/font', kind: 'font-1px' }],
    },
  });
  assert.equal((await keepLists.call('merge', { qa: qaClaim('MONO-423', H) })).state, 'merged');
  const afterMergeGate = readJson(gatePath);
  assert.equal(afterMergeGate.state, 'passed');
  assert.deepEqual(afterMergeGate.lists.polish.map(r => r.remark), ['old-polish-1']);
  assert.deepEqual(afterMergeGate.lists.screenNotes.map(r => r.item), ['N1']);
  const { polishRemarks, addRemarks, readRemarks } = await import('./qa-remarks.mjs');
  assert.deepEqual(polishRemarks(keepLists.root, [{ issue: 'MONO-423', head: H }]).map(r => r.id), ['MONO-423:old-polish-1']);
  assert.deepEqual(polishRemarks(keepLists.root, [{ issue: 'MONO-423', head: H }], { noiseOnly: true }).map(r => r.id), ['MONO-423:N1']);

  // 8. R2 #8: qa.remarks closes fixed screen-check remarks once on normal merge (validated BEFORE merge, applied AFTER merge,
  // repeated merge changes nothing; merge without remarks leaves them open).
  {
    const fRem = fixture(t);
    enableRiskyQa(fRem, 'MONO-423', H);
    const ev = path.join(fRem.root, 'qa/MONO-423', H, 'fixed.png');
    fs.mkdirSync(path.dirname(ev), { recursive: true });
    fs.writeFileSync(ev, 'png-bytes');
    addRemarks(fRem.root, 'MONO-423', H, [
      { id: 'SC-L1', source: 'screen-check', item: 'L1', kind: 'look', expected: '16px', actual: '24px', evidence: [ev] },
      { id: 'SC-L2', source: 'screen-check', item: 'L2', kind: 'look', expected: 'bold', actual: 'regular', evidence: [ev] },
    ]);

    // Invalid qa.remarks (missing evidence / unknown remark / prefix conflict) blocks BEFORE merge and writes nothing.
    for (const badRemarks of [
      [{ id: 'MONO-423:SC-L1', outcome: 'closed', evidence: [ev] }, { id: 'MONO-423:SC-L2', outcome: 'closed', evidence: [path.join(fRem.root, 'no-file.png')] }],
      [{ id: 'MONO-423:UNKNOWN', outcome: 'closed', evidence: [ev] }],
      [{ id: 'MONO-423:SC-L1', issue: 'MONO-999', outcome: 'closed', evidence: [ev] }],
    ]) {
      const blocked = await fRem.call('merge', { qa: qaClaim('MONO-423', H, { remarks: badRemarks }) });
      assert.deepEqual([blocked.state, blocked.qa], ['blocked', 'failed']);
      assert.equal(fRem.read().merged, false);
      assert.equal(readRemarks(fRem.root, 'MONO-423').find(r => r.id === 'SC-L1').outcome, 'open');
    }

    // Valid qa.remarks closes SC-L1 after successful merge; SC-L2 stays open; polishRemarks excludes SC-L1.
    const mergedWithRem = await fRem.call('merge', {
      qa: qaClaim('MONO-423', H, {
        remarks: [
          { id: 'MONO-423:SC-L1', outcome: 'closed', evidence: [ev] },
          { id: 'MONO-423:SC-L2', outcome: 'open' },
        ],
      }),
    });
    assert.equal(mergedWithRem.state, 'merged');
    assert.equal(fRem.savedRun().qaAdmission.qa.remarks, undefined, 'qaAdmission keeps clean claim without raw remark paths');
    assert.deepEqual(polishRemarks(fRem.root, [{ issue: 'MONO-423', head: H }]).map(r => r.id), ['MONO-423:SC-L2']);

    // Repeat merge on already-merged PR changes nothing even if another remarks payload is passed.
    const repeated = await fRem.call('merge', {
      qa: qaClaim('MONO-423', H, { remarks: [{ id: 'MONO-423:SC-L2', outcome: 'closed', evidence: [ev] }] }),
    });
    assert.equal(repeated.state, 'merged');
    assert.deepEqual(polishRemarks(fRem.root, [{ issue: 'MONO-423', head: H }]).map(r => r.id), ['MONO-423:SC-L2']);
  }

  // Same flow WITHOUT qa.remarks leaves the open remark untouched.
  {
    const fNoRem = fixture(t);
    enableRiskyQa(fNoRem, 'MONO-423', H);
    const ev = path.join(fNoRem.root, 'qa/MONO-423', H, 'open.png');
    fs.mkdirSync(path.dirname(ev), { recursive: true });
    fs.writeFileSync(ev, 'png-bytes');
    addRemarks(fNoRem.root, 'MONO-423', H, [
      { id: 'SC-L1', source: 'screen-check', item: 'L1', kind: 'look', expected: '16px', actual: '24px', evidence: [ev] },
    ]);
    assert.equal((await fNoRem.call('merge', { qa: qaClaim('MONO-423', H) })).state, 'merged');
    assert.deepEqual(polishRemarks(fNoRem.root, [{ issue: 'MONO-423', head: H }]).map(r => r.id), ['MONO-423:SC-L1']);
  }
});

test('MONO-520 waiting tester blocks merge without a run; turning beforeMerge off replaces stale gate.json', async t => {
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
  toHead(F); const gate = enableRiskyQa(f, 'MONO-424', F);
  const r = await f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F, { verdict: 'failed' }) });
  assert.equal(r.state, 'blocked'); assert.ok(fs.existsSync(gate));
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix ?? null, null);
  assert.equal(fs.existsSync(path.join(f.root, 'landing/deploy', `${F}.json`)), false);
  const G = '9'.repeat(40); toHead(G); enableRiskyQa(f, 'MONO-424', G);
  assert.equal((await f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', G) })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, G);
});

test('MONO-529 finding 6: a repair head refused after green QA never binds; the next head of the same PR merges', async t => {
  const f = fixture(t);
  await f.badNew(); await f.call('rollback', { repairIssue: 'MONO-424' }); await f.call('outcome');
  const toHead = head => {
    f.request.head = head; f.request.issue = 'MONO-424'; f.request.certificate = cert(head, 'MONO-424');
    f.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = false; s.checks[0].checkSuite.commit.oid = head;
      s.checks[0].conclusion = 'SUCCESS'; s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  toHead(F); enableRiskyQa(f, 'MONO-424', F);
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F) }), /checks unfinished or red/);
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix ?? null, null, 'QA was green, Ship checks were not: no binding');
  const rb = JSON.parse(fs.readFileSync(f.rbFile())); rb.fix = { issue: 'MONO-424', pr: 1, head: F }; fs.writeFileSync(f.rbFile(), JSON.stringify(rb));
  const G = '9'.repeat(40); toHead(G); enableRiskyQa(f, 'MONO-424', G);
  assert.equal((await f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', G) })).state, 'merged');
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
  toHead(F); enableRiskyQa(f, 'MONO-424', F);
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F) }), /merge refused/);
  assert.equal(JSON.parse(fs.readFileSync(f.rbFile())).fix.head, F, 'bound right before the refused merge');
  const G = '9'.repeat(40); toHead(G); enableRiskyQa(f, 'MONO-424', G);
  assert.equal((await f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', G) })).state, 'merged');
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
  toHead(F); enableRiskyQa(f, 'MONO-424', F);
  f.mutate(s => { s.mergeFail = true; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F) }), /merge refused/);
  const G = '9'.repeat(40); toHead(G); enableRiskyQa(f, 'MONO-424', G);
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  await assert.rejects(f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', G) }), /checks unfinished or red/);
  toHead(F); enableRiskyQa(f, 'MONO-424', F);
  const back = await f.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F) });
  assert.equal(back.state, 'merged', back.reason);
  const fresh = JSON.parse(fs.readFileSync(path.join(f.root, 'landing/deploy', `${F}.json`)));
  assert.deepEqual([fresh.supersededBy, fresh.closedAt ?? null, fresh.merge], [undefined, null, FM]);
  const g = fixture(t);
  await g.badNew(); await g.call('rollback', { repairIssue: 'MONO-424' }); await g.call('outcome');
  const move = (head, merged = false) => {
    g.request.head = head; g.request.issue = 'MONO-424'; g.request.certificate = cert(head, 'MONO-424');
    g.mutate(s => { s.head = head; s.merge = FM; s.main = FM; s.merged = merged; s.checks[0].checkSuite.commit.oid = head;
      s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${head}`, created_at: new Date(s.clock).toISOString() }]; });
  };
  move(F); enableRiskyQa(g, 'MONO-424', F);
  g.mutate(s => { s.mergeFail = true; });
  await assert.rejects(g.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', F) }), /merge refused/);
  move(G, true);
  assert.equal((await g.call('merge', { fix: 'MONO-424', qa: qaClaim('MONO-424', G) })).state, 'merged');
  assert.equal(JSON.parse(fs.readFileSync(g.rbFile())).fix.head, G);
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

test('MONO-673: a failed final read waits with the GitHub reason and can retry the same head', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  guarded(f);
  f.mutate(s => { s.onLandingCheck = { state: { reviewCommentsError: 'gh: connection reset' } }; });

  const result = await f.call('merge');
  assert.equal(result.state, 'waiting-remarks');
  assert.match(result.lines[0], /final PR remarks read failed:.*connection reset/s);
  assert.equal(merges(f), 0);
  assert.deepEqual(runFiles(f), []);
  f.mutate(s => { delete s.reviewCommentsError; });
  assert.equal((await f.call('merge')).state, 'merged');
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
  f.mutate(s => { s.files = [{ filename: 'VERSION', patch: '+0.2.0' }]; });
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

test('PR 591 regression 2: Deploy refuses unresolved urgent Greptile P1 thread posted before publishedAt', async t => {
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

test('MONO-1508: merge and outcome omit Размер: sizeLine and read legacy run JSON with size without error', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const merged = await f.call('merge');
  assert.equal(merged.state, 'merged');
  assert.equal(merged.sizeLine, undefined);
  assert.equal(merged.size, undefined);
  // Legacy run JSON containing saved size/sizeLine still loads cleanly on outcome.
  f.editRun(run => {
    run.size = { lines: 640, testLines: 262, testShare: 41, files: 14, actual: 'L', forecast: 'M' };
    run.sizeLine = 'Размер: прогноз M, факт 640 строк (тесты 41%), L';
    delete run.closedAt;
    delete run.outcome;
    delete run.autoClosed;
  });
  const out = await f.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.sizeLine, undefined);
  assert.equal(out.size, undefined);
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
    await assert.rejects(f.call('merge', reqD), /product on rollback; only recorded repair Issue allowed \(--fix MONO-425\)/);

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
    assert.equal(evaluateShip(snapshot, { botChecks: ['Greptile Review'] }), 'all ship conditions satisfied');
    const prReport = shipReportFromPr({ repo: f.request.repo, number: 1, issue, head: H, snapshot });
    assert.equal(prReport.pr, 1);
    assert.equal(prReport.head, H);

    // 2. Deploy merges on the new prReport without certificate even though UNSTABLE is caused by optional red checks.
    const merged = await f.call('merge', { certificate: undefined, pr: 1, prReport });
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

  // 3. Kind none closes immediately on merge without a separate outcome call.
  {
    const f = fixture(t, [none]);
    const merged = await f.call('merge');
    assert.equal(merged.state, 'merged');
    assert.equal(merged.closed, true);
    assert.equal(merged.outcome, 'выкатили, не проверено');
    assert.ok(f.savedRun().closedAt);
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

  // 5b. Merged with explicit packRelease:true on pack+none (confirmed release PR touching VERSION + plugin.json) -> never auto-closes on merge, and bare outcome stops without closing.
  {
    const f = fixture(t, [{ kind: 'pack' }, none]);
    f.mutate(s => {
      s.files = [{ filename: 'VERSION', status: 'modified', patch: '-0.1.0\n+0.2.0' }, { filename: 'src/a.js', status: 'modified', patch: '+a' }];
      s.contentsByRef = {
        [M]: { VERSION: '0.1.0\n' }, main: { VERSION: '0.1.0\n' },
        [H]: { VERSION: '0.2.0\n', '.claude-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }), '.codex-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }) },
      };
    });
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

test('MONO-1132 full merge -> local -> outcome chain passes under QA gate without manual Ship certificate', async t => {
  const f = fixture(t, [localRelease]);
  const cfg = readJson(f.config); cfg.qa.beforeMerge = true; atomicJson(f.config, cfg);
  registerRisk(f.root, f.request.issue, 'risky');
  const claim = qaClaim(f.request.issue, f.request.head);

  // Merge using PR-based Ship report (no manual certificate).
  const merged = await f.call('merge', {
    certificate: undefined,
    pr: 1,
    prReport: { repo: f.request.repo, pr: 1, head: f.request.head, issue: f.request.issue },
    qa: claim,
  });
  assert.equal(merged.state, 'merged');
  const savedRun = f.savedRun();
  assert.equal(savedRun.qaAdmission.ship, undefined);
  assert.deepEqual(savedRun.qaAdmission.qa, claim);
  assert.equal(savedRun.qaAdmission.shipCertificate, undefined);
  assert.equal(fs.existsSync(path.join(f.root, 'reports', 'linear-outbox')), false, 'merge creates no linear-outbox files');

  // Post-merge local -> outcome succeeds without certificate or pr in request.
  const local = await f.call('local', { certificate: undefined, pr: undefined });
  assert.equal(local.state, 'proven');
  assert.equal((await f.call('check', { certificate: undefined, pr: undefined, kind: 'scenario', result: 'green', id: M, surface: 'local', attempt: 1 })).state, 'recorded');
  const out = await f.call('outcome', { certificate: undefined, pr: undefined });
  assert.equal(out.outcome, 'выкатили и проверили');
  assert.equal(fs.existsSync(path.join(f.root, 'reports', 'linear-outbox')), false, 'outcome creates no linear-outbox files');
});

test('MONO-1132 round 2: open deploy finishes local -> outcome with mixed-case repo and preserves original spelling', async t => {
  const f = fixture(t, [localRelease]);
  const cfg = readJson(f.config); cfg.qa.beforeMerge = true; atomicJson(f.config, cfg);
  registerRisk(f.root, f.request.issue, 'risky');
  f.request.repo = 'Test/Product';
  const legacyCert = cert(f.request.head, f.request.issue); // lowercase https://github.com/test/product/pull/1
  const claim = qaClaim(f.request.issue, f.request.head);

  // Merge under mixed-case repo against lowercase certificate URL; original spelling 'Test/Product' is preserved.
  const merged = await f.call('merge', { certificate: legacyCert, qa: claim });
  assert.equal(merged.state, 'merged');
  assert.equal(f.savedRun().repo, 'Test/Product');
  assert.equal(f.savedRun().qaAdmission.ship, undefined);

  // Simulate an open 0.80.0 deploy run on disk (shipCertificate only, lowercase URL) -> local -> check -> outcome succeeds.
  f.editRun(run => {
    delete run.qaAdmission.ship;
    run.qaAdmission.shipCertificate = legacyCert;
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

  // Recorded risky beats saved pins.release === true even on a pack release PR.
  const rel = fixture(t, [{ kind: 'pack' }]); enableQa(rel);
  rel.mutate(s => { s.files = [{ filename: 'VERSION', patch: '+0.2.0' }]; });
  const pinsFile = path.join(rel.root, 'dispatch/MONO-423-a1/pins.json');
  atomicJson(pinsFile, { risk: 'risky', release: true });
  registerRisk(rel.root, 'MONO-423', 'risky', { pins: { file: pinsFile } });
  const relMerged = await rel.call('merge', { packRelease: true });
  assert.equal(relMerged.state, 'blocked');
  assert.equal(relMerged.qa, 'waiting');

  // Risky task with unreadable pins still waits; once passed, disappearing workers.json between merge and closeout does not strand the run.
  const risky = fixture(t); enableQa(risky);
  const badPins = path.join(risky.root, 'dispatch/MONO-423-a1/pins.json');
  fs.mkdirSync(path.dirname(badPins), { recursive: true });
  fs.writeFileSync(badPins, '{ bad');
  registerRisk(risky.root, 'MONO-423', 'risky', { pins: { file: badPins } });
  assert.equal((await risky.call('merge')).state, 'blocked');
  fs.rmSync(path.dirname(badPins), { recursive: true });
  const gate = enableRiskyQa(risky, 'MONO-423', H);
  assert.equal((await risky.call('merge', { qa: qaClaim('MONO-423', H) })).state, 'merged');
  fs.rmSync(path.join(risky.root, 'workers.json'));
  const repeated = await risky.call('merge');
  assert.equal(repeated.state, 'merged');
  assert.equal(repeated.tester, undefined);
  assert.equal(JSON.parse(fs.readFileSync(gate)).state, 'passed');
  await risky.call('prove');
  const out = await risky.call('outcome');
  assert.equal(out.state, 'closed');
  assert.equal(out.qa.state, 'passed');

  // Unattended, a failure already recorded on this head holds an ordinary task and stays recorded; a green pass frees it.
  const failed = fixture(t);
  const failedGate = enableRiskyQa(failed, 'MONO-423', H);
  registerRisk(failed.root, 'MONO-423', 'standard');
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
  assert.equal((await failed.call('merge', { afk: true, qa: qaClaim('MONO-423', H) })).state, 'merged');

  // The owner's refusal of QA does lift it.
  const declined = fixture(t);
  const declinedGate = enableRiskyQa(declined, 'MONO-423', H);
  atomicJson(declinedGate, { issue: 'MONO-423', head: H, state: 'failed', reason: 'QA: crash', lists: null });
  const own = JSON.parse(fs.readFileSync(declined.config, 'utf8'));
  fs.writeFileSync(declined.config, JSON.stringify({ ...own, qa: { ...own.qa, enabled: false } }));
  assert.equal((await declined.call('merge', { afk: true })).state, 'merged');
});

test('MONO-1329 already-merged descendant of Ship completes merge -> check -> outcome without duplicate runs', async t => {
  const f = fixture(t, [{ kind: 'none', paths: ['src/**'], reason: 'проверка клиента' }]);
  const reqFile = path.join(f.root, 'req.json');
  atomicJson(reqFile, f.request);
  // Earlier unmerged run on Ship head H is superseded when descendant F is recorded.
  atomicJson(path.join(f.root, 'landing/deploy', `${H}.json`), {
    head: H, repo: 'test/product', issue: 'MONO-423', pr: 1, config: readJson(f.config).deploy, createdAt: T - 1000, intents: {}, targets: [],
  });
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] }; });

  const runCli = args => spawnSync(process.execPath, [deployCliScript, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${f.root}${path.delimiter}${process.env.PATH}` },
  });
  const merged = runCli(['merge', '--request', reqFile, '--already-merged']);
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

  // outcome via CLI (--request, which passes Ship head H) finds <F>.json and reports both commits.
  const closed = runCli(['outcome', '--request', reqFile]);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const closedJson = JSON.parse(closed.stdout);
  assert.equal(closedJson.state, 'closed');
  assert.equal(closedJson.outcome, 'выкатили и проверили');
  assert.equal(closedJson.head, F);
  assert.equal(closedJson.shipHead, H);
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
  await assert.rejects(f.call('merge'), /head changed; повторите проверки и ревью на новом коммите/u);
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

});

test('MONO-1329 honest QA: QA passed on Ship commit A never marks merged descendant B as QA-passed, and risky task still closes out', async t => {
  const f = fixture(t, [{ kind: 'none', paths: ['src/**'], reason: 'клиент' }]);
  const shipGate = qaGate(f, 'MONO-423', H, { green: true });
  atomicJson(path.join(f.root, 'workers.json'), { 'MONO-423': { issue: 'MONO-423', config: f.config, risk: 'risky' } });
  atomicJson(shipGate, { issue: 'MONO-423', head: H, state: 'passed', lists: { passed: [{ item: 'T1' }], holding: [], polish: [], standGap: [], separate: [] } });
  f.mutate(s => { s.merged = true; s.head = F; s.merge = M; s.comparisons[`${H}...${F}`] = { status: 'ahead', files: [] }; });

  const merged = await f.call('merge', { alreadyMerged: true });
  assert.equal(merged.state, 'merged');
  assert.equal(merged.head, F);
  assert.equal(merged.shipHead, H);
  assert.equal(merged.qa?.state, 'unverified');
  assert.equal(merged.qa?.shipQaRecorded, true);
  assert.match(merged.qa?.reason ?? '', new RegExp(`Ship ${H}.*${F}`, 'u'));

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

test('MONO-1480: deploy merge uses risk from orchestrator request without workers.json, enforces stricter risk, and keeps legacy and missing-risk behavior', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // 1. Risky task WITHOUT workers.json or dispatch/ blocks merge until QA passes, then merges and closes cleanly.
  const risky = fixture(t); enableQa(risky);
  assert.equal(fs.existsSync(path.join(risky.root, 'workers.json')), false);
  const blocked = await risky.call('merge', { risk: 'risky' });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.qa, 'waiting');
  assert.equal(risky.read().merged, false);

  assert.equal(fs.existsSync(path.join(risky.root, 'workers.json')), false);
  const merged = await risky.call('merge', { risk: 'risky', qa: qaClaim('MONO-423', H) });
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

  // 5. Risky pack release (packRelease: true on PR with modified VERSION > base + matching plugin.json) without recorded risky does not wait for QA.
  const rel = fixture(t, [{ kind: 'pack' }]); enableQa(rel);
  rel.mutate(s => {
    s.files = [{ filename: 'VERSION', status: 'modified', patch: '-0.1.0\n+0.2.0' }];
    s.contentsByRef = {
      [M]: { VERSION: '0.1.0\n' }, main: { VERSION: '0.1.0\n' },
      [H]: { VERSION: '0.2.0\n', '.claude-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }), '.codex-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }) },
    };
  });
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
  fs.writeFileSync(path.join(corrupt.root, 'workers.json'), '{ corrupt');
  const mergedCorrupt = await corrupt.call('merge', { risk: 'risky', qa: qaClaim('MONO-423', H) });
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

  // 4. Another SHA of the same issue inherits the saved issue risk (MONO-1485 R2 P1 #3) -> still blocks until QA passes on F.
  f.mutate(s => {
    s.head = F;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
  });
  const otherSha = await f.call('merge', { head: F, certificate: prCert(F, 1) });
  assert.equal(otherSha.state, 'blocked');
  assert.equal(otherSha.qa, 'waiting');

  // 5. Another issue on the same SHA H does not inherit the saved risk -> no-risk merges.
  const f2 = fixture(t); enableQa(f2);
  fs.cpSync(path.join(f.root, 'qa', 'MONO-423', H), path.join(f2.root, 'qa', 'MONO-423', H), { recursive: true });
  const otherIssue = await f2.call('merge', { issue: 'MONO-424', certificate: prCert(H, 1, 'MONO-424') });
  assert.equal(otherIssue.state, 'merged');
  assert.equal(otherIssue.tester, 'риск задачи не записан, тестировщик проверит её в выпуске');
});

test('MONO-1485: false packRelease and missing or tampered pins fail closed', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // 1. MONO-1480 #1: false packRelease: true cannot bypass risky QA on a non-pack product or after a non-release risky refusal.
  const nonPack = fixture(t); enableQa(nonPack);
  const nonPackRes = await nonPack.call('merge', { risk: 'risky', packRelease: true });
  assert.equal(nonPackRes.state, 'blocked');
  assert.equal(nonPackRes.qa, 'waiting');

  const packAfterRisky = fixture(t, [{ kind: 'pack' }]); enableQa(packAfterRisky);
  assert.equal((await packAfterRisky.call('merge', { risk: 'risky' })).state, 'blocked');
  const afterFalseRelease = await packAfterRisky.call('merge', { risk: 'risky', packRelease: true });
  assert.equal(afterFalseRelease.state, 'blocked');
  assert.equal(afterFalseRelease.qa, 'waiting');

  // 2. MONO-1480 #2: missing or tampered pins.json (with digest) fails closed in deploy merge (blocks instead of losing risk).
  const pinned = fixture(t); enableQa(pinned);
  const pinsFile = path.join(pinned.root, 'dispatch', 'MONO-423-a1', 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ risk: 'risky', release: false }));
  fs.writeFileSync(path.join(pinned.root, 'workers.json'), JSON.stringify({
    'MONO-423': { attempt: 1, pins: { file: pinsFile, digest: '1'.repeat(64) } },
  }));
  const tamperedRes = await pinned.call('merge');
  assert.equal(tamperedRes.state, 'blocked');
  assert.equal(tamperedRes.qa, 'failed');
  assert.match(tamperedRes.reason, /pins\.json/i);
  assert.equal(pinned.read().merged, false);
  fs.rmSync(pinsFile);
  const missingRes = await pinned.call('merge');
  assert.equal(missingRes.state, 'blocked');
  assert.equal(missingRes.qa, 'failed');
  assert.match(missingRes.reason, /pins\.json/i);
  assert.equal(pinned.read().merged, false);
});

test('MONO-1485 R1: corrupt gate.json fails closed in deploy merge', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const f2 = fixture(t); enableQa(f2);
  const badGate = path.join(f2.root, 'qa', 'MONO-423', H, 'gate.json');
  fs.mkdirSync(path.dirname(badGate), { recursive: true });
  fs.writeFileSync(badGate, '{ corrupt json');
  await assert.rejects(f2.call('merge'), /gate\.json|unreadable/i);
  assert.equal(f2.read().merged, false);
});

test('MONO-1485 R1: P1 #2 stale run.release does not survive retries, recorded risky beats saved release, and release is confirmed on PR', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // 1. PR without VERSION change cannot bypass risky QA even with packRelease: true.
  const fakeRel = fixture(t, [{ kind: 'pack' }]); enableQa(fakeRel);
  const fakeRes = await fakeRel.call('merge', { risk: 'risky', packRelease: true });
  assert.equal(fakeRes.state, 'blocked');
  assert.equal(fakeRes.qa, 'waiting');
  assert.equal(fakeRel.read().merged, false);

  // 2. Stale run.release saved on failed merge attempt does not survive a retry without packRelease or with risk: risky.
  const retry = fixture(t, [{ kind: 'pack' }]); enableQa(retry);
  retry.mutate(s => {
    s.files = [{ filename: 'VERSION', status: 'modified', patch: '-0.1.0\n+0.2.0' }];
    s.contentsByRef = {
      [M]: { VERSION: '0.1.0\n' }, main: { VERSION: '0.1.0\n' },
      [H]: { VERSION: '0.2.0\n', '.claude-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }), '.codex-plugin/plugin.json': JSON.stringify({ name: 'mono', version: '0.2.0' }) },
    };
    s.mergeFail = true;
  });
  await assert.rejects(retry.call('merge', { packRelease: true }), /merge refused/);
  assert.equal(retry.savedRun().release, true);
  // Retry without packRelease and with risk: risky must block (not reuse run.release) and clear run.release.
  const retryBlocked = await retry.call('merge', { risk: 'risky' });
  assert.equal(retryBlocked.state, 'blocked');
  assert.equal(retryBlocked.qa, 'waiting');
  assert.equal(retry.read().merged, false);
  assert.equal(retry.savedRun().release, undefined);

  // 3. Recorded risky in gate.json beats saved pins.release and packRelease: true.
  const rec = fixture(t, [{ kind: 'pack' }]); enableQa(rec);
  rec.mutate(s => { s.files = [{ filename: 'VERSION', patch: '+0.2.0' }]; });
  const gatePath = path.join(rec.root, 'qa', 'MONO-423', H, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  fs.writeFileSync(gatePath, JSON.stringify({ issue: 'MONO-423', head: H, risk: 'risky', state: 'waiting' }));
  const recBlocked = await rec.call('merge', { packRelease: true });
  assert.equal(recBlocked.state, 'blocked');
  assert.equal(recBlocked.qa, 'waiting');
  assert.equal(rec.read().merged, false);
});

test('MONO-1485 R1: P1 #3 incomplete GitHub checks refuse merge while readable empty rules still merge', async t => {
  // 1. Missing required check from an active ruleset refuses merge even when mergeState is CLEAN.
  const missingReq = fixture(t);
  missingReq.mutate(s => {
    s.requiredRules = [{ type: 'required_status_checks', ruleset_id: 10, parameters: { required_status_checks: [{ context: 'Verify' }] } }];
    s.rulesets = { 10: { id: 10, enforcement: 'active' } };
  });
  await assert.rejects(missingReq.call('merge'), /checks/);
  assert.equal(missingReq.read().merged, false);

  // 2. New QUEUED check without startedAt/completedAt over an earlier SUCCESS run of the same name refuses merge.
  const rerunQueued = fixture(t);
  rerunQueued.mutate(s => {
    s.checks = [
      { __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: new Date(T - 5000).toISOString(), checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
      { __typename: 'CheckRun', name: 'validate', status: 'QUEUED', conclusion: null, startedAt: null, completedAt: null, checkSuite: { commit: { oid: H }, app: { slug: 'github-actions' } } },
    ];
  });
  await assert.rejects(rerunQueued.call('merge'), /checks/);
  assert.equal(rerunQueued.read().merged, false);

  // 3. Empty checks when rules cannot be read (HTTP 403) refuses merge.
  const unreadableRules = fixture(t);
  unreadableRules.mutate(s => { s.checks = []; s.rulesStatus = 403; });
  await assert.rejects(unreadableRules.call('merge'), /rules|checks/);
  assert.equal(unreadableRules.read().merged, false);

  // 4. Repo with readable empty rules and no checks merges as before.
  const emptyRulesOk = fixture(t);
  emptyRulesOk.mutate(s => { s.checks = []; s.requiredRules = []; });
  await emptyRulesOk.call('merge');
  assert.equal(emptyRulesOk.read().merged, true);
});

test('MONO-1485 R1: P1 #4 active CHANGES_REQUESTED and bot-started unresolved thread with human last word refuse merge', async t => {
  // 1. Active CHANGES_REQUESTED submitted before Ship boundary still holds merge.
  const cr = fixture(t);
  cr.mutate(s => {
    s.reviews = [{ id: 101, state: 'CHANGES_REQUESTED', user: { login: 'reviewer' }, body: 'Fix this', submitted_at: new Date(T - 5000).toISOString(), commit_id: H }];
  });
  await assert.rejects(cr.call('merge'), /changes requested by reviewer/i);
  assert.equal(cr.read().merged, false);

  // 2. Unresolved thread started by bot where a human replied last (even before Ship boundary) holds merge.
  const botHuman = fixture(t);
  botHuman.mutate(s => {
    s.threads = [{
      id: 'T-bot-human',
      isResolved: false,
      comments: [
        { id: 'B1', author: { login: 'greptile-apps[bot]' }, body: 'Minor suggestion', publishedAt: new Date(T - 6000).toISOString(), pullRequestReview: { state: 'COMMENTED' } },
        { id: 'H1', author: { login: 'reviewer' }, body: 'Good catch, please address this before merge', publishedAt: new Date(T - 4000).toISOString(), pullRequestReview: { state: 'COMMENTED' } },
      ],
    }];
  });
  await assert.rejects(botHuman.call('merge'), /unresolved review thread/);
  assert.equal(botHuman.read().merged, false);
});

test('MONO-1485 R1: P1 #7 legacy worker entry with amended pinsVersion and no old delivery report does not break deploy', async t => {
  const { createHash } = await import('node:crypto');
  const f = fixture(t, [{ kind: 'pack' }]);
  const cfg = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  cfg.landing = { guard: false };
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  const pinsFile = path.join(f.root, 'dispatch', 'MONO-423-a1', 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  const pinsBytes = JSON.stringify({ risk: 'standard', release: false });
  fs.writeFileSync(pinsFile, pinsBytes);
  const digestHex = createHash('sha256').update(pinsBytes).digest('hex');
  registerRisk(f.root, 'MONO-423', 'standard', {
    attempt: 1,
    stage: 'mono-deliver',
    pinsVersion: 1,
    pins: { file: pinsFile, digest: digestHex },
  });
  const res = await f.call('merge');
  assert.equal(res.state, 'merged');
  assert.equal(f.read().merged, true);
  assert.equal(f.read().calls.some(c => c.includes('record')), false);
});

test('MONO-1485 R1: P2 required Greptile Review with app slug and draft PR both refuse merge', async t => {
  // 1. Required Greptile Review with real greptile-apps slug must not be excluded.
  const reqBot = fixture(t, [{ kind: 'pack' }]);
  reqBot.mutate(s => {
    s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Greptile Review' }] } }];
    s.checks.push({ __typename: 'CheckRun', name: 'Greptile Review', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H }, app: { slug: 'greptile-apps' } } });
  });
  await assert.rejects(reqBot.call('merge'), /checks/);
  assert.equal(reqBot.read().merged, false);

  // 2. Draft PR is explicitly refused in deploy merge even if mergeStateStatus is CLEAN.
  const draft = fixture(t);
  draft.mutate(s => { s.draft = true; });
  await assert.rejects(draft.call('merge'), /draft/i);
  assert.equal(draft.read().merged, false);
});

test('MONO-1485 R2: P1 #2 pack release requires modified VERSION > base and matching plugin.json files, allowing extra code files', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const setReleaseContents = (s, { baseVer = '0.1.0', headVer = '0.2.0', claudeVer = headVer, codexVer = headVer } = {}) => {
    s.contentsByRef = {
      [M]: { VERSION: `${baseVer}\n` },
      main: { VERSION: `${baseVer}\n` },
      [H]: {
        VERSION: `${headVer}\n`,
        '.claude-plugin/plugin.json': JSON.stringify({ name: 'mono', version: claudeVer }),
        '.codex-plugin/plugin.json': JSON.stringify({ name: 'mono', version: codexVer }),
      },
    };
  };

  // Rejected cases: added VERSION, removed VERSION, non-increasing VERSION, mismatched claude/codex plugin.json.
  for (const [label, setup] of [
    ['VERSION added', s => { s.files = [{ filename: 'VERSION', status: 'added', patch: '+0.2.0' }]; setReleaseContents(s); }],
    ['VERSION removed', s => { s.files = [{ filename: 'VERSION', status: 'removed', patch: '-0.1.0' }]; setReleaseContents(s); }],
    ['VERSION unchanged', s => { s.files = [{ filename: 'VERSION', status: 'modified', patch: '+0.1.0' }]; setReleaseContents(s, { baseVer: '0.1.0', headVer: '0.1.0' }); }],
    ['VERSION downgraded', s => { s.files = [{ filename: 'VERSION', status: 'modified', patch: '+0.0.9' }]; setReleaseContents(s, { baseVer: '0.1.0', headVer: '0.0.9' }); }],
    ['claude plugin mismatch', s => { s.files = [{ filename: 'VERSION', status: 'modified', patch: '+0.2.0' }]; setReleaseContents(s, { claudeVer: '0.1.0' }); }],
    ['codex plugin mismatch', s => { s.files = [{ filename: 'VERSION', status: 'modified', patch: '+0.2.0' }]; setReleaseContents(s, { codexVer: '0.1.0' }); }],
  ]) {
    const f = fixture(t, [{ kind: 'pack' }]); enableQa(f);
    f.mutate(setup);
    const res = await f.call('merge', { risk: 'risky', packRelease: true });
    assert.equal(res.state, 'blocked', `${label}: must not confirm pack release`);
    assert.equal(f.read().merged, false, label);
  }

  // Accepted: modified VERSION > base, both plugin.json match on head, extra code files allowed.
  const ok = fixture(t, [{ kind: 'pack' }]); enableQa(ok);
  ok.mutate(s => {
    s.files = [
      { filename: 'VERSION', status: 'modified', patch: '-0.1.0\n+0.2.0' },
      { filename: '.claude-plugin/plugin.json', status: 'modified', patch: '+0.2.0' },
      { filename: '.codex-plugin/plugin.json', status: 'modified', patch: '+0.2.0' },
      { filename: 'scripts/fix.mjs', status: 'modified', patch: '+export const ok = 1;' },
    ];
    setReleaseContents(s);
  });
  const okRes = await ok.call('merge', { risk: 'risky', packRelease: true });
  assert.equal(okRes.state, 'merged');
  assert.equal(okRes.tester, 'тестировщик проверит выпуск целиком');
});

test('MONO-1485 R2: P1 #3 risk survives new head commit while QA verdict stays bound to checked commit', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };
  const f = fixture(t); enableQa(f);

  // First risky merge attempt on head H fails waiting for QA and records issue risk.
  const first = await f.call('merge', { risk: 'risky' });
  assert.deepEqual([first.state, first.qa], ['blocked', 'waiting']);

  // Move PR to a new head F: risk MUST survive onto F, and QA from H must NOT pass F.
  f.mutate(s => {
    s.head = F;
    s.checks[0].checkSuite.commit.oid = F;
    s.comments = [{ user: { login: 'owner' }, body: `<!-- mono:ship --> ${F}`, created_at: new Date(s.clock).toISOString() }];
  });
  const blockedOnF = await f.call('merge', { head: F, certificate: cert(F) });
  assert.equal(blockedOnF.state, 'blocked');
  assert.ok(['waiting', 'failed'].includes(blockedOnF.qa), `expected waiting/failed on new head F, got ${blockedOnF.qa}`);
  assert.equal(f.read().merged, false);
  const blockedWrongClaim = await f.call('merge', { head: F, certificate: cert(F), qa: qaClaim('MONO-423', H) });
  assert.deepEqual([blockedWrongClaim.state, blockedWrongClaim.qa], ['blocked', 'failed']);
  assert.equal(f.read().merged, false);
});

test('MONO-1485 R2: P1 #6 incomplete GraphQL check response stops Deploy while honest statusCheckRollup:null allows empty rules', async t => {
  // 1. object: null stops merge with incomplete response reason.
  const nullObj = fixture(t);
  nullObj.mutate(s => { s.checkObject = null; });
  await assert.rejects(nullObj.call('merge'), /incomplete|object/i);
  assert.equal(nullObj.read().merged, false);

  // 2. statusCheckRollup: {} (missing contexts) stops merge.
  const noCtx = fixture(t);
  noCtx.mutate(s => { s.statusCheckRollup = {}; });
  await assert.rejects(noCtx.call('merge'), /incomplete|contexts/i);
  assert.equal(noCtx.read().merged, false);

  // 3. Honest statusCheckRollup: null with readable empty rules merges cleanly.
  const honestEmpty = fixture(t);
  honestEmpty.mutate(s => { s.statusCheckRollup = null; s.requiredRules = []; });
  await honestEmpty.call('merge');
  assert.equal(honestEmpty.read().merged, true);
});

test('MONO-1485 R2: P2 #8 required check enforces specific integration_id app identity in Deploy', async t => {
  const f = fixture(t);
  f.mutate(s => {
    s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate', integration_id: 15368 }] } }];
    // Wrong app (databaseId 99999) reports SUCCESS for 'validate'.
    s.checks = [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: new Date(T - 5000).toISOString(), completedAt: new Date(T - 4000).toISOString(), databaseId: 10, checkSuite: { commit: { oid: H }, app: { slug: 'other-app', databaseId: 99999 } } }];
  });
  await assert.rejects(f.call('merge'), /checks/);
  assert.equal(f.read().merged, false);

  // Once the required app (15368) passes, merge succeeds.
  f.mutate(s => {
    s.checks.push({ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: new Date(T - 3000).toISOString(), completedAt: new Date(T - 2000).toISOString(), databaseId: 11, checkSuite: { commit: { oid: H }, app: { slug: 'github-actions', databaseId: 15368 } } });
  });
  await f.call('merge');
  assert.equal(f.read().merged, true);
});

test('MONO-1485 R2: P2 #10/#11/#12 closed rules reason, anonymous CHANGES_REQUESTED, and invalid stored risk', async t => {
  const enableQa = f => { const cfg = JSON.parse(fs.readFileSync(f.config)); cfg.qa.beforeMerge = true; fs.writeFileSync(f.config, JSON.stringify(cfg)); };

  // P2 #10: closed rules (403) + no checks gives actionable message to add check or merge manually in GitHub.
  const closedRules = fixture(t);
  closedRules.mutate(s => { s.checks = []; s.rulesStatus = 403; });
  await assert.rejects(closedRules.call('merge'), /добавь проверку или влей в GitHub вручную/i);

  // P2 #11: CHANGES_REQUESTED without author login still blocks merge.
  const anonCr = fixture(t);
  anonCr.mutate(s => {
    s.reviews = [{ id: 201, state: 'CHANGES_REQUESTED', user: null, body: 'Fix', submitted_at: new Date(T - 5000).toISOString(), commit_id: H }];
  });
  await assert.rejects(anonCr.call('merge'), /changes requested/i);
  assert.equal(anonCr.read().merged, false);

  // P2 #12: invalid stored risk in gate.json throws clear error instead of silently falling back.
  const badRisk = fixture(t); enableQa(badRisk);
  const gatePath = path.join(badRisk.root, 'qa', 'MONO-423', H, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  fs.writeFileSync(gatePath, JSON.stringify({ issue: 'MONO-423', head: H, risk: 'urgent', state: 'waiting' }));
  await assert.rejects(badRisk.call('merge'), /invalid .*risk.*urgent/i);
});

test('MONO-1508: direct CLI flags work without --request, --request remains compatible, and target=none closes in one merge command', async t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'CLI library without live prod' }]);
  const remarksFile = path.join(f.root, 'remarks.json');
  const ev = path.join(f.root, 'proof.png');
  fs.writeFileSync(ev, 'png-bytes');
  const { addRemarks, readRemarks } = await import('./qa-remarks.mjs');
  addRemarks(f.root, 'MONO-423', H, [{ id: 'SC-1', source: 'screen-check', item: 'L1', kind: 'look', evidence: [ev] }]);
  atomicJson(remarksFile, [{ id: 'SC-1', outcome: 'closed', evidence: ev }]);

  // Direct flags parse cleanly without a JSON request file (--qa-head is required with --qa-verdict/--qa-report).
  assert.throws(() => parseDeployCli([
    'merge', '--pr', '1', '--issue', 'MONO-423', '--risk', 'risky', '--repo', 'test/product', '--head', H,
    '--qa-verdict', 'passed', '--qa-report', 'https://linear.app/test/issue/MONO-423#comment-1',
    '--root', f.root, '--config', f.config, '--worktree', f.root,
  ]), /--qa-head/);

  const parsed = parseDeployCli([
    'merge',
    '--pr', '1',
    '--issue', 'MONO-423',
    '--risk', 'risky',
    '--repo', 'test/product',
    '--head', H,
    '--qa-verdict', 'passed',
    '--qa-head', H,
    '--qa-report', 'https://linear.app/test/issue/MONO-423#comment-1',
    '--qa-remarks', remarksFile,
    '--root', f.root,
    '--config', f.config,
    '--worktree', f.root,
  ]);
  assert.equal(parsed.command, 'merge');
  assert.equal(parsed.request.pr, 1);
  assert.equal(parsed.request.risk, 'risky');
  assert.deepEqual(parsed.request.qa, {
    verdict: 'passed',
    head: H,
    report: 'https://linear.app/test/issue/MONO-423#comment-1',
    remarks: [{ id: 'SC-1', outcome: 'closed', evidence: ev }],
  });

  // Enable QA gate, add a harmless PR comment, remove Ship markers from PR body -> single merge succeeds and closes none target.
  const cfg = readJson(f.config);
  cfg.qa.beforeMerge = true;
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  f.mutate(s => {
    s.body = 'Чистое описание PR без скрытых меток.\n\nЗадача: [MONO-423](https://linear.app/test/issue/MONO-423)';
    s.comments = [{ id: 500, user: { login: 'teammate' }, body: 'Looks good to me!', created_at: new Date(T + 5000).toISOString() }];
  });
  const res = await runDeploy(parsed.command, parsed.request, { now: () => f.read().clock, sleep: async () => {} });
  assert.equal(res.state, 'merged');
  assert.equal(res.closed, true, 'target=none must close in one merge command');
  assert.equal(res.outcome, 'выкатили, не проверено');
  assert.equal(res.sizeLine, undefined);
  assert.equal(f.read().merged, true);
  assert.equal(readRemarks(f.root, 'MONO-423').find(r => r.id === 'SC-1').outcome, 'closed');

  // Legacy --request file continues to work alongside --already-merged.
  const reqFile = path.join(f.root, 'req.json');
  atomicJson(reqFile, { root: f.root, config: f.config, worktree: f.root, repo: 'test/product', issue: 'MONO-423', head: H, pr: 1, risk: 'standard' });
  const parsedReq = parseDeployCli(['merge', '--request', reqFile, '--already-merged']);
  assert.equal(parsedReq.request.alreadyMerged, true);
  assert.equal(parsedReq.request.pr, 1);

  // Any --qa-* flag replaces request.qa from --request completely (never merges stale report/remarks from HEAD A onto HEAD B).
  const headA = 'a'.repeat(40);
  const headB = H;
  const fQa = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const cfgQa = readJson(fQa.config);
  cfgQa.qa.beforeMerge = true;
  fs.writeFileSync(fQa.config, JSON.stringify(cfgQa));
  const evA = path.join(fQa.root, 'ev-a.png');
  fs.writeFileSync(evA, 'proof-a');
  addRemarks(fQa.root, 'MONO-423', headA, [{ id: 'SC-A1', source: 'screen-check', item: 'A1', kind: 'look', evidence: [evA] }]);
  const reqAFile = path.join(fQa.root, 'req-a.json');
  atomicJson(reqAFile, {
    root: fQa.root,
    config: fQa.config,
    worktree: fQa.root,
    repo: 'test/product',
    issue: 'MONO-423',
    head: headA,
    pr: 1,
    risk: 'risky',
    qa: {
      verdict: 'passed',
      head: headA,
      report: 'https://linear.app/test/issue/MONO-423#comment-a',
      remarks: [{ id: 'SC-A1', outcome: 'closed', evidence: evA }],
    },
  });
  // Case 1: req.json for A + --head B --qa-head B (incomplete --qa-* set) -> clear refusal, does NOT inherit A's verdict/report.
  assert.throws(() => parseDeployCli([
    'merge', '--request', reqAFile, '--head', headB, '--qa-head', headB,
  ]), /--qa-verdict.*--qa-head.*--qa-report/);
  // Case 2: req.json for A + full --qa-* set for B -> merges B cleanly, and remarks from A stay open.
  const parsedB = parseDeployCli([
    'merge', '--request', reqAFile, '--head', headB,
    '--qa-verdict', 'passed', '--qa-head', headB, '--qa-report', 'https://linear.app/test/issue/MONO-423#comment-b',
  ]);
  assert.deepEqual(parsedB.request.qa, {
    verdict: 'passed',
    head: headB,
    report: 'https://linear.app/test/issue/MONO-423#comment-b',
  });
  const mergedB = await runDeploy(parsedB.command, parsedB.request, { now: () => fQa.read().clock, sleep: async () => {} });
  assert.equal(mergedB.state, 'merged');
  assert.equal(mergedB.closed, true);
  assert.equal(readRemarks(fQa.root, 'MONO-423').find(r => r.id === 'SC-A1').outcome, 'open', 'remarks from req.json for HEAD A must NOT be inherited or closed');
  // Case 3: --request alone without --qa-* flags keeps request.qa from req.json intact.
  const parsedOnlyReq = parseDeployCli(['merge', '--request', reqAFile]);
  assert.equal(parsedOnlyReq.request.qa.head, headA);
  assert.equal(parsedOnlyReq.request.qa.remarks.length, 1);

  // Invalid --pr is rejected cleanly.
  assert.throws(() => parseDeployCli(['merge', '--pr', '0', '--issue', 'MONO-423', '--repo', 'test/product', '--head', H]), /positive integer/);

  // No deploy block also closes in one merge command without calling outcome.
  const nb = fixture(t);
  noBlock(nb);
  const nbRes = await nb.call('merge');
  assert.equal(nbRes.state, 'merged');
  assert.equal(nbRes.closed, true);
  assert.equal(nbRes.outcome, 'выкатили, не проверено');

  // Target=none with unmatched paths (zero matched targets) also closes in one merge command.
  const unmatched = fixture(t, [{ kind: 'none', paths: ['src/**'], reason: 'CLI library without live prod' }]);
  unmatched.mutate(s => { s.files = [{ filename: 'docs/readme.md' }]; });
  const unmatchedRes = await unmatched.call('merge');
  assert.equal(unmatchedRes.state, 'merged');
  assert.equal(unmatchedRes.closed, true);
  assert.equal(unmatchedRes.outcome, null);
  assert.deepEqual(unmatchedRes.targets, []);
  assert.equal(unmatched.savedRun().outcome.noTargets, true);
});

test('MONO-1508: harmless PR comments and legacy/clean PR bodies merge, while red CI, missing required check, skipped check, and risky without QA obey hard gates', async t => {
  // 1. Legacy PR body WITH old mono:ship body marker + harmless post-body comment merges cleanly.
  const legacy = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  legacy.mutate(s => {
    s.body = `<!-- mono:ship -->\n<!-- mono:ship body head=${H} published=${new Date(T).toISOString()} -->\nOld PR\n<!-- /mono:ship body -->\n`;
    s.comments = [{ id: 701, user: { login: 'owner' }, body: 'Thanks for the quick fix!', created_at: new Date(T + 10000).toISOString() }];
    s.checks.push({ __typename: 'CheckRun', name: 'optional-skipped', status: 'COMPLETED', conclusion: 'SKIPPED', checkSuite: { commit: { oid: H } } });
  });
  const legacyRes = await legacy.call('merge', { certificate: undefined, pr: 1, risk: 'standard' });
  assert.equal(legacyRes.state, 'merged');
  assert.equal(legacyRes.closed, true);

  // 2. Missing required check on HEAD blocks merge even when other checks pass or skip.
  const missingReq = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  missingReq.mutate(s => {
    s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate' }, { context: 'required-e2e' }] } }];
  });
  await assert.rejects(missingReq.call('merge', { certificate: undefined, pr: 1 }), /checks/);
  assert.equal(missingReq.read().merged, false);

  // 3. Risky PR without QA via direct flags blocks merge; QA report on HEAD A cannot open merge of HEAD B.
  const riskyNoQa = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const cfg = readJson(riskyNoQa.config);
  cfg.qa.beforeMerge = true;
  fs.writeFileSync(riskyNoQa.config, JSON.stringify(cfg));
  const parsedNoQa = parseDeployCli([
    'merge', '--pr', '1', '--issue', 'MONO-423', '--risk', 'risky', '--repo', 'test/product', '--head', H,
    '--root', riskyNoQa.root, '--config', riskyNoQa.config, '--worktree', riskyNoQa.root,
  ]);
  const blocked = await runDeploy('merge', parsedNoQa.request, { now: () => riskyNoQa.read().clock, sleep: async () => {} });
  assert.equal(blocked.state, 'blocked');
  assert.equal(riskyNoQa.read().merged, false);

  const staleQaParsed = parseDeployCli([
    'merge', '--pr', '1', '--issue', 'MONO-423', '--risk', 'risky', '--repo', 'test/product', '--head', H,
    '--qa-verdict', 'passed', '--qa-head', '9'.repeat(40), '--qa-report', 'https://linear.app/test/issue/MONO-423#comment-1',
    '--root', riskyNoQa.root, '--config', riskyNoQa.config, '--worktree', riskyNoQa.root,
  ]);
  const blockedStale = await runDeploy('merge', staleQaParsed.request, { now: () => riskyNoQa.read().clock, sleep: async () => {} });
  assert.equal(blockedStale.state, 'blocked');
  assert.match(blockedStale.reason, /другому коммиту/);
  assert.equal(riskyNoQa.read().merged, false);

  // 4. Product without QA recipe still rejects invalid passed QA claim (wrong HEAD, foreign report, or failed verdict).
  const noRecipe = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const noRecipeCfg = readJson(noRecipe.config);
  noRecipeCfg.qa = { enabled: true };
  fs.writeFileSync(noRecipe.config, JSON.stringify(noRecipeCfg));
  for (const badQa of [
    { verdict: 'passed', head: '8'.repeat(40), report: 'https://linear.app/test/issue/MONO-423#comment-1' },
    { verdict: 'passed', head: H, report: 'https://linear.app/test/issue/OTHER-9#comment-1' },
    { verdict: 'failed', head: H, report: 'https://linear.app/test/issue/MONO-423#comment-1' },
  ]) {
    const res = await noRecipe.call('merge', { risk: 'risky', qa: badQa });
    assert.equal(res.state, 'blocked');
    assert.equal(noRecipe.read().merged, false);
  }
  const okNoRecipe = await noRecipe.call('merge', { risk: 'risky' });
  assert.equal(okNoRecipe.state, 'merged');
});

test('MONO-1508: pendingQaRemarks survives retry without remarks file and closes with QA report URL if temp evidence vanishes after merge', async t => {
  const f = fixture(t, [{ kind: 'pack' }]);
  const cfg = readJson(f.config);
  cfg.qa.beforeMerge = true;
  fs.writeFileSync(f.config, JSON.stringify(cfg));
  const ev = path.join(f.root, 'ev.png');
  fs.writeFileSync(ev, 'proof-bytes');
  const reportUrl = 'https://linear.app/test/issue/MONO-423#comment-99';
  const { addRemarks, readRemarks } = await import('./qa-remarks.mjs');
  addRemarks(f.root, 'MONO-423', H, [
    { id: 'SC-R1', source: 'screen-check', item: 'R1', kind: 'look', evidence: [ev] },
    { id: 'SC-R2', source: 'screen-check', item: 'R2', kind: 'look', evidence: [ev] },
  ]);

  // Pre-merge: missing evidence file is still a refusal.
  const missingEv = path.join(f.root, 'missing-before-merge.png');
  const preRefused = await f.call('merge', {
    risk: 'risky',
    qa: { verdict: 'passed', head: H, report: reportUrl, remarks: [{ id: 'SC-R1', outcome: 'closed', evidence: missingEv }] },
  });
  assert.equal(preRefused.state, 'blocked');
  assert.match(preRefused.reason, /not found/i);
  assert.equal(f.read().merged, false);

  // Pre-merge retry WITHOUT remarks file must preserve already-saved pendingQaRemarks for the same HEAD.
  const runFile = path.join(f.root, 'landing/deploy', `${H}.json`);
  atomicJson(runFile, {
    head: H,
    risk: 'risky',
    repo: 'test/product',
    issue: 'MONO-423',
    pr: 1,
    config: { targets: [{ kind: 'pack' }] },
    createdAt: T,
    intents: {},
    targets: [{ key: digest({ kind: 'pack' }).slice(0, 16), index: 0, recipe: { kind: 'pack' }, checks: [] }],
    pendingQaRemarks: { 'MONO-423': [{ id: 'SC-R1', outcome: 'closed', evidence: [ev] }] },
    pendingQaReport: reportUrl,
  });
  // Simulate retry before merge (without passing qa.remarks): merge succeeds and applies preserved pendingQaRemarks.
  const mergedWithoutRemarksArg = await f.call('merge', { risk: 'risky', qa: { verdict: 'passed', head: H, report: reportUrl } });
  assert.equal(mergedWithoutRemarksArg.state, 'merged');
  assert.equal(readRemarks(f.root, 'MONO-423').find(r => r.id === 'SC-R1').outcome, 'closed');
  assert.equal(readRemarks(f.root, 'MONO-423').find(r => r.id === 'SC-R2').outcome, 'open');
  assert.equal(f.savedRun().qaRemarksApplied, true);
  assert.equal(f.savedRun().pendingQaRemarks, undefined);
  assert.equal(f.savedRun().pendingQaReport, undefined);
  const checksAfterFirst = readRemarks(f.root, 'MONO-423').find(r => r.id === 'SC-R1').checks.length;

  // Second retry does NOT re-apply or duplicate check entries.
  const retriedTwice = await f.call('merge', { risk: 'risky', qa: { verdict: 'passed', head: H, report: reportUrl } });
  assert.equal(retriedTwice.state, 'merged');
  assert.equal(readRemarks(f.root, 'MONO-423').find(r => r.id === 'SC-R1').checks.length, checksAfterFirst);

  // Post-merge crash recovery when temp evidence file disappeared after merge:
  // remark closes using the saved QA report URL instead of trapping the run forever.
  const f2 = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const cfg2 = readJson(f2.config);
  cfg2.qa.beforeMerge = true;
  fs.writeFileSync(f2.config, JSON.stringify(cfg2));
  const tempEv = path.join(f2.root, 'temp-proof.png');
  fs.writeFileSync(tempEv, 'temp-bytes');
  addRemarks(f2.root, 'MONO-423', H, [{ id: 'SC-G1', source: 'screen-check', item: 'G1', kind: 'look', evidence: [tempEv] }]);
  atomicJson(path.join(f2.root, 'landing/deploy', `${H}.json`), {
    head: H,
    risk: 'risky',
    repo: 'test/product',
    issue: 'MONO-423',
    pr: 1,
    config: { targets: [{ kind: 'none', paths: ['**'], reason: 'none' }] },
    createdAt: T,
    intents: {},
    targets: [{ key: digest({ kind: 'none', paths: ['**'], reason: 'none' }).slice(0, 16), index: 0, recipe: { kind: 'none', paths: ['**'], reason: 'none' }, checks: [] }],
    pendingQaRemarks: { 'MONO-423': [{ id: 'SC-G1', outcome: 'closed', evidence: [tempEv] }] },
    pendingQaReport: reportUrl,
  });
  fs.unlinkSync(tempEv); // Temporary evidence file disappeared after GitHub merge!
  f2.mutate(s => { s.merged = true; });

  const recovered = await f2.call('merge', { risk: 'risky', qa: { verdict: 'passed', head: H, report: reportUrl } });
  assert.equal(recovered.state, 'merged');
  assert.equal(recovered.closed, true);
  const closedRemark = readRemarks(f2.root, 'MONO-423').find(r => r.id === 'SC-G1');
  assert.equal(closedRemark.outcome, 'closed');
  assert.deepEqual(closedRemark.checks.at(-1).evidence, [reportUrl]);
  assert.equal(f2.savedRun().qaRemarksApplied, true);
  assert.equal(f2.savedRun().pendingQaRemarks, undefined);
  assert.equal(f2.savedRun().pendingQaReport, undefined);
});

test('MONO-1517: deploy merge refusal names failed, pending, or missing required checks, or GitHub merge state', async t => {
  // 1. Red required check -> names check and «упала».
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Verify' }] } }];
      s.checks = [{ __typename: 'CheckRun', name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } }];
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /Verify/);
      assert.match(err.message, /упала/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }

  // 2. Pending required check -> names check and «ещё идёт».
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Verify' }] } }];
      s.checks = [{ __typename: 'CheckRun', name: 'Verify', status: 'IN_PROGRESS', conclusion: null, checkSuite: { commit: { oid: H } } }];
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /Verify/);
      assert.match(err.message, /ещё идёт/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }

  // 3. Missing required check -> names check and «не запускалась».
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate' }, { context: 'required-e2e' }] } }];
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /required-e2e/);
      assert.match(err.message, /не запускалась/);
      assert.doesNotMatch(err.message, /validate/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }

  // 4. All required checks green, GitHub still holds PR -> names GitHub state (BLOCKED).
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.requiredRules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'validate' }] } }];
      s.checks.push({ __typename: 'CheckRun', name: 'optional-lint', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } });
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /BLOCKED/);
      assert.doesNotMatch(err.message, /optional-lint/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }

  // 5. Multiple required checks (red CheckRun + pending StatusContext + missing) and no-rules red check.
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.requiredRules = [{
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'Verify' }, { context: 'ci/status' }, { context: 'e2e' }] },
      }];
      s.checks = [
        { __typename: 'CheckRun', name: 'Verify', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } },
        { __typename: 'StatusContext', context: 'ci/status', state: 'PENDING', createdAt: new Date(T - 1000).toISOString() },
      ];
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /Verify — упала/);
      assert.match(err.message, /ci\/status — ещё идёт/);
      assert.match(err.message, /e2e — не запускалась/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }
  {
    const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    f.mutate(s => {
      s.mergeState = 'BLOCKED';
      s.checks = [{ __typename: 'CheckRun', name: 'validate', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { commit: { oid: H } } }];
    });
    await assert.rejects(f.call('merge', { certificate: undefined, pr: 1 }), err => {
      assert.match(err.message, /merge state is not clean/);
      assert.match(err.message, /validate — упала/);
      return true;
    });
    assert.equal(f.read().merged, false);
  }
});

test('MONO-1534: deploy.mjs merge cleans merged task QA stands (including legacy) and vanished-checkout stands, preserves sibling task and evidence, and never cleans before confirmed merge', t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const scratch = fs.realpathSync(f.root);
  const home = path.join(scratch, 'test-home');
  const repo = path.join(scratch, 'qa-source-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'head\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-m', 'head');
  const headSha = git(repo, 'rev-parse', 'HEAD');

  const qaScript = fileURLToPath(new URL('./orchestrator/qa.mjs', import.meta.url));
  const cliEnv = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
  const qaCopy = (issue, cwd) => {
    const res = spawnSync(process.execPath, [qaScript, 'copy', '--root', scratch, '--issue', issue, '--head', headSha, '--base', baseSha, '--source', repo], { encoding: 'utf8', env: cliEnv, cwd });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  // 1. Aborted QA stand for merged task MONO-423 in shared checkout + evidence file.
  const mergedStand = qaCopy('MONO-423', repo);
  const evidenceVideo = path.join(scratch, 'qa', 'MONO-423', headSha, 'main.mp4');
  fs.writeFileSync(evidenceVideo, 'video-bytes');

  // 2. Legacy stand for MONO-423 without checkout field (must still be cleaned by issue key).
  const legacyId = '22222222-2222-4222-8222-222222222222';
  const legacyWs = ensureQaWorkspace({ root: scratch, issue: 'MONO-423', head: H, scope: 'task', launchId: legacyId });
  const legacyRec = workspaceRecordFile(scratch, 'MONO-423', H, legacyId);

  // 3. Sibling task MONO-999 stand in surviving checkout (Case 6: must stay untouched).
  const siblingStand = qaCopy('MONO-999', repo);

  // 4. Aborted/cancelled task MONO-777 stand whose tester worktree disappears (Case 10/14).
  const vanishedWt = path.join(scratch, 'vanished-wt');
  git(repo, 'worktree', 'add', '--detach', vanishedWt, headSha);
  const vanishedStand = qaCopy('MONO-777', fs.realpathSync(vanishedWt));
  git(repo, 'worktree', 'remove', '--force', vanishedWt);

  const reqFile = path.join(scratch, 'merge-req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root: scratch, worktree: scratch }));

  // Before confirmed merge (red CI), nothing is deleted.
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  const refused = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env: cliEnv });
  assert.equal(refused.status, 1);
  assert.equal(fs.existsSync(mergedStand.workspace), true);
  assert.equal(fs.existsSync(legacyWs), true);
  assert.equal(fs.existsSync(siblingStand.workspace), true);
  assert.equal(fs.existsSync(vanishedStand.workspace), true);

  // Confirmed merge removes MONO-423 stands (current + legacy) and vanished-checkout MONO-777, keeping MONO-999 and evidence.
  f.mutate(s => { s.checks[0].conclusion = 'SUCCESS'; });
  const merged = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env: cliEnv });
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).state, 'merged');
  assert.equal(fs.existsSync(mergedStand.workspace), false, 'merged task stand must be removed');
  assert.equal(fs.existsSync(legacyWs), false, 'legacy stand of merged task must be removed');
  assert.equal(fs.existsSync(legacyRec), false);
  assert.equal(fs.existsSync(mergedStand.evidence), true, 'evidence must survive');
  assert.equal(fs.existsSync(evidenceVideo), true, 'video evidence must survive');
  assert.equal(fs.existsSync(vanishedStand.workspace), false, 'vanished-checkout stand must be swept on merge');
  assert.equal(fs.existsSync(siblingStand.workspace), true, 'sibling task stand must remain untouched');
  assert.equal(fs.existsSync(workspaceRecordFile(scratch, 'MONO-999', headSha, siblingStand.launchId)), true);
});

test('MONO-1534: deploy.mjs merge keeps unknown-busy stand and retries on next merge, and succeeds unchanged when cleanup fails', t => {
  const setupRepo = dir => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => {
      const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git('init', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-m', '1');
    const baseSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'a.txt'), '2\n'); git('add', '.'); git('commit', '-m', '2');
    const headSha = git('rev-parse', 'HEAD');
    return { repo, baseSha, headSha };
  };
  const qaScript = fileURLToPath(new URL('./orchestrator/qa.mjs', import.meta.url));
  const readCleanup = root => {
    const file = path.join(root, 'cleanup.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  };

  // Baseline merge output (no cleanup failure).
  const fBase = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const baseRoot = fs.realpathSync(fBase.root);
  const baseHome = path.join(baseRoot, 'home');
  fs.mkdirSync(baseHome, { recursive: true });
  const baseReq = path.join(baseRoot, 'req.json');
  fs.writeFileSync(baseReq, JSON.stringify({ ...fBase.request, root: baseRoot, worktree: baseRoot }));
  const baseRes = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', baseReq], {
    encoding: 'utf8', env: { ...process.env, HOME: baseHome, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' },
  });
  assert.equal(baseRes.status, 0, baseRes.stderr);
  const normalizeMergeOut = out => {
    assert.equal(typeof out.closedAt, 'number');
    const { closedAt: _ts, ...rest } = out;
    return rest;
  };
  const baseOut = normalizeMergeOut(JSON.parse(baseRes.stdout));

  // Case 11: unknown busy keeps stand; next merge retries; foreign folder at former path stays untouched.
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
  const { repo, baseSha, headSha } = setupRepo(root);
  const standRes = spawnSync(process.execPath, [qaScript, 'copy', '--root', root, '--issue', 'MONO-423', '--head', headSha, '--base', baseSha, '--source', repo], { encoding: 'utf8', env, cwd: repo });
  assert.equal(standRes.status, 0, standRes.stderr);
  const stand = JSON.parse(standRes.stdout);
  const reqFile = path.join(root, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: root }));

  // First merge with failing ps (unknown busy state) -> merge succeeds with exact baseOut, stand kept, logged.
  const badBin = path.join(root, 'bad-bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.writeFileSync(path.join(badBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const merge1 = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], {
    encoding: 'utf8', env: { ...env, PATH: `${badBin}${path.delimiter}${env.PATH}` },
  });
  assert.equal(merge1.status, 0, merge1.stderr);
  assert.deepEqual(normalizeMergeOut(JSON.parse(merge1.stdout)), baseOut);
  assert.equal(fs.existsSync(stand.workspace), true);
  assert.ok(readCleanup(root).some(r => r.action === 'keep' && /process list unavailable/.test(r.reason)));

  // Next merge with normal busy snapshot removes the stand.
  const merge2 = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env });
  assert.equal(merge2.status, 0, merge2.stderr);
  assert.equal(JSON.parse(merge2.stdout).state, 'merged');
  assert.equal(fs.existsSync(stand.workspace), false);

  // Foreign folder placed at former stand path stays untouched on repeat merge.
  fs.mkdirSync(stand.workspace, { recursive: true });
  fs.writeFileSync(path.join(stand.workspace, 'keep.txt'), 'foreign');
  const merge3 = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env });
  assert.equal(merge3.status, 0, merge3.stderr);
  assert.equal(fs.readFileSync(path.join(stand.workspace, 'keep.txt'), 'utf8'), 'foreign');

  // Case 12: fresh merge where stand removal fails (unwritable container + unreadable qa/<KEY>) -> exit 0, identical response to baseOut, error in cleanup.jsonl.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const fFail = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
    const failRoot = fs.realpathSync(fFail.root);
    const failHome = path.join(failRoot, 'home');
    fs.mkdirSync(failHome, { recursive: true });
    const failEnv = { ...process.env, HOME: failHome, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
    const failRepo = setupRepo(failRoot);
    const failStandRes = spawnSync(process.execPath, [qaScript, 'copy', '--root', failRoot, '--issue', 'MONO-423', '--head', failRepo.headSha, '--base', failRepo.baseSha, '--source', failRepo.repo], { encoding: 'utf8', env: failEnv, cwd: failRepo.repo });
    assert.equal(failStandRes.status, 0, failStandRes.stderr);
    const failStand = JSON.parse(failStandRes.stdout);
    const failReq = path.join(failRoot, 'req.json');
    fs.writeFileSync(failReq, JSON.stringify({ ...fFail.request, root: failRoot, worktree: failRoot }));
    const lockedSub = path.join(failStand.workspace, 'locked');
    fs.mkdirSync(lockedSub, { recursive: true });
    fs.writeFileSync(path.join(lockedSub, 'file.txt'), 'locked');
    const container = path.dirname(failStand.workspace);
    const qaIssueDir = path.join(failRoot, 'qa', 'MONO-423');
    const restorePerms = () => {
      try { fs.chmodSync(qaIssueDir, 0o700); } catch {}
      try { fs.chmodSync(container, 0o700); } catch {}
      try { fs.chmodSync(failStand.workspace, 0o700); } catch {}
      try { fs.chmodSync(lockedSub, 0o700); } catch {}
    };
    t.after(restorePerms);
    fs.chmodSync(lockedSub, 0o500);
    fs.chmodSync(failStand.workspace, 0o500);
    fs.chmodSync(container, 0o500);
    const mergeFailClean = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', failReq], { encoding: 'utf8', env: failEnv });
    assert.equal(mergeFailClean.status, 0, mergeFailClean.stderr);
    assert.deepEqual(normalizeMergeOut(JSON.parse(mergeFailClean.stdout)), baseOut);
    assert.equal(fFail.read().merged, true);
    assert.ok(readCleanup(failRoot).some(r => r.action === 'keep' && /(?:remove failed|error):/.test(r.reason)));
    restorePerms();

    // Unreadable qa/<KEY> directory during sweep also logs error and leaves merge unaffected.
    const beforeCount = readCleanup(failRoot).length;
    fs.chmodSync(qaIssueDir, 0o000);
    const mergeUnreadableQa = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', failReq], { encoding: 'utf8', env: failEnv });
    assert.equal(mergeUnreadableQa.status, 0, mergeUnreadableQa.stderr);
    assert.equal(JSON.parse(mergeUnreadableQa.stdout).state, 'merged');
    assert.ok(readCleanup(failRoot).slice(beforeCount).some(r => r.action === 'keep' && /^error:/.test(r.reason)));
    restorePerms();
  }
});

test('MONO-1534: deploy.mjs merge re-checks busy per stand right before removal', t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-m', '1');
  const baseSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n'); git('add', '.'); git('commit', '-m', '2');
  const headSha = git('rev-parse', 'HEAD');

  const qaScript = fileURLToPath(new URL('./orchestrator/qa.mjs', import.meta.url));
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '99999999-9999-4999-8999-999999999999';
  const standA = JSON.parse(spawnSync(process.execPath, [qaScript, 'copy', '--root', root, '--issue', 'MONO-423', '--head', headSha, '--base', baseSha, '--launch-id', idA, '--source', repo], { encoding: 'utf8', env, cwd: repo }).stdout);
  const standB = JSON.parse(spawnSync(process.execPath, [qaScript, 'copy', '--root', root, '--issue', 'MONO-423', '--head', headSha, '--base', baseSha, '--launch-id', idB, '--source', repo], { encoding: 'utf8', env, cwd: repo }).stdout);

  // Wrapper around real ps: on the 1st ps invocation (checking standA), capture real ps output FIRST,
  // then start a live process inside standB so standB becomes busy mid-sweep before standB is removed.
  const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
  const wrapBin = path.join(root, 'wrap-bin');
  fs.mkdirSync(wrapBin, { recursive: true });
  const marker = path.join(root, 'ps-once');
  const pidFile = path.join(root, 'holder.pid');
  const readyFile = path.join(root, 'holder.ready');
  t.after(() => {
    try {
      const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {}
  });
  const holderScript = path.join(root, 'holder.cjs');
  fs.writeFileSync(holderScript, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok');
setInterval(() => {}, 1000);
`);
  const launchScript = path.join(root, 'launch-holder.cjs');
  fs.writeFileSync(launchScript, `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(holderScript)}], {
  cwd: ${JSON.stringify(standB.copy)}, detached: true, stdio: 'ignore',
});
child.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const deadline = Date.now() + 5000;
while (!fs.existsSync(${JSON.stringify(readyFile)}) && Date.now() < deadline) {}
`);
  fs.writeFileSync(path.join(wrapBin, 'ps'), `#!/bin/sh
if [ "$1" = "-ww" ] && [ ! -f ${JSON.stringify(marker)} ]; then
  : > ${JSON.stringify(marker)}
  tmp=${JSON.stringify(path.join(root, 'ps.out'))}
  ${JSON.stringify(realPs)} "$@" > "$tmp"
  status=$?
  ${JSON.stringify(process.execPath)} ${JSON.stringify(launchScript)}
  cat "$tmp"
  rm -f "$tmp"
  exit $status
fi
exec ${JSON.stringify(realPs)} "$@"
`, { mode: 0o755 });

  const reqFile = path.join(root, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: root }));
  const res = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], {
    encoding: 'utf8', env: { ...env, PATH: `${wrapBin}${path.delimiter}${env.PATH}` },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).state, 'merged');
  assert.equal(fs.existsSync(standA.workspace), false, 'idle first stand must be removed');
  assert.equal(fs.existsSync(standB.workspace), true, 'stand occupied mid-sweep must be kept');

  const log = fs.readFileSync(path.join(root, 'cleanup.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(log.some(r => r.issue === 'MONO-423' && r.launchId === idB && r.action === 'keep'), 'busy standB keep must be logged');

  // Stop holder and verify next merge removes standB.
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  try { process.kill(pid, 'SIGKILL'); } catch {}
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { break; }
  }
  const res2 = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env });
  assert.equal(res2.status, 0, res2.stderr);
  assert.equal(fs.existsSync(standB.workspace), false, 'standB must be removed once process exits');
});

test('MONO-1534: deploy.mjs merge logs unreadable workspace record of another task to cleanup.jsonl without changing merge result', t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };

  const corruptId = '33333333-3333-4333-8333-333333333333';
  const corruptRec = workspaceRecordFile(root, 'OTHER-9', H, corruptId);
  fs.mkdirSync(path.dirname(corruptRec), { recursive: true });
  fs.writeFileSync(corruptRec, '{broken-json');

  const reqFile = path.join(root, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: root }));
  const res = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.state, 'merged');
  assert.equal(out.closed, true);

  const logFile = path.join(root, 'cleanup.jsonl');
  assert.equal(fs.existsSync(logFile), true, 'cleanup.jsonl must be written for unreadable record of another task');
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(log.some(r => r.issue === 'OTHER-9' && r.launchId === corruptId && r.action === 'keep' && /unreadable workspace record/i.test(r.reason)));
});

test('MONO-1534: deploy.mjs merge re-reads record and re-checks cleanup reason right before removal so a stand resumed mid-sweep survives', t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', '1');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n'); git(repo, 'add', '.'); git(repo, 'commit', '-m', '2');
  const headSha = git(repo, 'rev-parse', 'HEAD');

  const qaScript = fileURLToPath(new URL('./orchestrator/qa.mjs', import.meta.url));
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };

  // standA belongs to merged task MONO-423 (processed first because 'MONO-423' < 'OTHER-7').
  const standA = JSON.parse(spawnSync(process.execPath, [qaScript, 'copy', '--root', root, '--issue', 'MONO-423', '--head', headSha, '--base', baseSha, '--source', repo], { encoding: 'utf8', env, cwd: repo }).stdout);

  // standB belongs to OTHER-7 whose old checkout vanished before the sweep started.
  const wtOld = path.join(root, 'wt-old'), wtNew = path.join(root, 'wt-new');
  git(repo, 'worktree', 'add', '--detach', wtOld, headSha);
  git(repo, 'worktree', 'add', '--detach', wtNew, headSha);
  const realWtOld = fs.realpathSync(wtOld), realWtNew = fs.realpathSync(wtNew);
  const standB = JSON.parse(spawnSync(process.execPath, [qaScript, 'copy', '--root', root, '--issue', 'OTHER-7', '--head', headSha, '--base', baseSha, '--source', repo], { encoding: 'utf8', env, cwd: realWtOld }).stdout);
  git(repo, 'worktree', 'remove', '--force', wtOld);

  // While standA is checked during sweep (1st `ps -ww`), OTHER-7 resumes from wtNew via real `qa.mjs copy`
  // (updating its record checkout to wtNew and exiting before standB is reached, so standB is idle).
  const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
  const wrapBin = path.join(root, 'wrap-resume-bin');
  fs.mkdirSync(wrapBin, { recursive: true });
  const marker = path.join(root, 'resumed-once');
  const resumeScript = path.join(root, 'resume-other.cjs');
  fs.writeFileSync(resumeScript, `const { spawnSync } = require('node:child_process');
const res = spawnSync(process.execPath, [
  ${JSON.stringify(qaScript)}, 'copy',
  '--root', ${JSON.stringify(root)},
  '--issue', 'OTHER-7',
  '--head', ${JSON.stringify(headSha)},
  '--base', ${JSON.stringify(baseSha)},
  '--launch-id', ${JSON.stringify(standB.launchId)},
  '--name', 'resumed',
  '--version', ${JSON.stringify(baseSha)},
  '--source', ${JSON.stringify(repo)},
], { cwd: ${JSON.stringify(realWtNew)}, env: { ...process.env, HOME: ${JSON.stringify(home)}, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' }, encoding: 'utf8' });
if (res.status !== 0) { process.stderr.write(res.stderr); process.exit(res.status ?? 1); }
`);
  fs.writeFileSync(path.join(wrapBin, 'ps'), `#!/bin/sh
if [ "$1" = "-ww" ] && [ ! -f ${JSON.stringify(marker)} ]; then
  : > ${JSON.stringify(marker)}
  ${JSON.stringify(process.execPath)} ${JSON.stringify(resumeScript)} || exit 1
fi
exec ${JSON.stringify(realPs)} "$@"
`, { mode: 0o755 });

  const reqFile = path.join(root, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: root }));
  const res = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], {
    encoding: 'utf8', env: { ...env, PATH: `${wrapBin}${path.delimiter}${env.PATH}` },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).state, 'merged');
  assert.equal(fs.existsSync(standA.workspace), false, 'merged task standA must be removed');
  assert.equal(fs.existsSync(standB.workspace), true, 'resumed standB must survive mid-sweep');
  assert.equal(fs.existsSync(path.join(standB.workspace, 'resumed')), true, 'new copy inside resumed standB must survive');
  const recB = JSON.parse(fs.readFileSync(workspaceRecordFile(root, 'OTHER-7', headSha, standB.launchId), 'utf8'));
  assert.equal(recB.checkout, realWtNew);
});

function writeFakeCurrentRelease(home, { version, commit }) {
  const releasesRoot = path.join(home, '.mono', 'releases');
  const packRoot = path.join(releasesRoot, commit);
  fs.mkdirSync(packRoot, { recursive: true });
  fs.writeFileSync(path.join(packRoot, 'VERSION'), `${version}\n`);
  const manifestCore = {
    schema: 1,
    tag: `v${version}`,
    version,
    commit,
    tree: '1'.repeat(40),
    algorithm: 'sha1',
    surfaceRevision: 1,
    entryPaths: { skills: 'skills', references: 'references', templates: 'templates', scripts: 'scripts', agents: 'agents', versionFile: 'VERSION' },
    files: {},
  };
  const manifest = { ...manifestCore, manifestSha256: computeManifestDigest(manifestCore), publishedAt: new Date(T).toISOString() };
  fs.writeFileSync(path.join(packRoot, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const realPackRoot = fs.realpathSync(packRoot);
  fs.writeFileSync(path.join(releasesRoot, 'current.json'), JSON.stringify({
    schema: 1,
    sequence: 1,
    tag: `v${version}`,
    version,
    commit,
    tree: manifest.tree,
    surfaceRevision: 1,
    packRoot: realPackRoot,
    manifestFile: 'release-manifest.json',
    manifestSha256: manifest.manifestSha256,
    updatedAt: new Date(T).toISOString(),
    previous: null,
  }, null, 2) + '\n');
  return { releasesRoot, packRoot: realPackRoot };
}

function makeNewInstallerFixture(t, { version = '0.115.0', tagSha = M } = {}) {
  const f = fixture(t, [{ kind: 'pack' }]);
  const tempHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1538-home-')));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  const productRoot = fs.realpathSync(f.root);
  const monoRoot = path.join(tempHome, '.mono', 'orchestrator', 'mono');
  const monoConfig = path.join(productRoot, '.agents', 'mono.config.json');
  fs.mkdirSync(path.dirname(monoConfig), { recursive: true });
  for (const dir of ['landing/install', 'workbench', 'hooks']) {
    fs.mkdirSync(path.join(monoRoot, dir), { recursive: true });
  }
  // Standard Claude profile so workbenchLocation succeeds and checkReady actually reads ready.json.
  const claudeDir = path.join(tempHome, '.claude');
  fs.mkdirSync(path.join(claudeDir, 'plugins', 'marketplaces', 'mono-marketplace'), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(claudeDir, 'plugins', 'known_marketplaces.json'), '{}\n');
  fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), '{"version":2,"plugins":{}}\n');
  const stalePackRoot = path.join(claudeDir, 'plugins', 'cache', 'mono-marketplace', 'mono', '0.114.0');
  fs.mkdirSync(stalePackRoot, { recursive: true });
  // Simulate a Mono release run started by 0.114.0 (projectName 'Mono Agent Workflow' -> workbenchRequired: true).
  atomicJson(monoConfig, { ...readJson(f.config), projectName: 'Mono Agent Workflow', linearTeam: 'Mono' });
  f.request.root = monoRoot;
  f.request.config = monoConfig;
  f.request.worktree = productRoot;
  f.mutate(s => {
    s.files = [{ filename: 'VERSION', patch: `+${version}` }];
    s.tags = { [`v${version}`]: tagSha };
  });
  // Write a stale 0.114.0 ready.json to prove the new installer path never touches or requires fresh ready.json.
  const readyFile = path.join(monoRoot, 'workbench', 'ready.json');
  const staleReady = JSON.stringify({
    version: '0.114.0',
    mode: 'work',
    productRoot,
    packRoot: stalePackRoot,
    packRoots: { claude: stalePackRoot },
  }, null, 2) + '\n';
  fs.writeFileSync(readyFile, staleReady);
  const savedRun = () => JSON.parse(fs.readFileSync(path.join(monoRoot, 'landing/deploy', `${f.request.head}.json`), 'utf8'));
  const runOutcomeCli = packResult => {
    const reqFile = path.join(f.root, `outcome-req-${Math.random().toString(16).slice(2)}.json`);
    fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, target: 0, packResult }));
    const res = spawnSync(process.execPath, [path.resolve('scripts/deploy.mjs'), 'outcome', '--request', reqFile], {
      encoding: 'utf8',
      env: { ...process.env, HOME: tempHome, PATH: f.root + path.delimiter + process.env.PATH, MONO_DEPLOY_FIXTURE: f.file },
    });
    return { ...res, json: res.stdout.trim() ? JSON.parse(res.stdout) : null };
  };
  return { f, tempHome, monoRoot, readyFile, staleReady, savedRun, runOutcomeCli };
}

test('MONO-1538: new installer installed closes Mono release (even with workbenchRequired and stale ready.json)', async t => {
  const { f, tempHome, readyFile, staleReady, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  assert.equal(savedRun().workbenchRequired, true);
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: M });
  const places = [
    { kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true },
    { kind: 'codex', place: path.join(tempHome, '.codex'), expected: '0.115.0', actual: '0.115.0', verified: true },
  ];
  const res = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: M, places });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.state, 'closed');
  assert.equal(res.json.outcome, 'выкатили и проверили');
  assert.equal(res.json.projectUpdateAllowed, true);
  assert.equal(res.json.targets[0].proof, M);
  assert.ok(savedRun().closedAt);
  assert.equal(fs.readFileSync(readyFile, 'utf8'), staleReady, 'stale 0.114.0 ready.json must remain untouched');
});

test('MONO-1538: mismatched place keeps release open and names that place in reason', async t => {
  const { f, tempHome, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: M });
  const badPlace = path.join(tempHome, '.codex');
  const res = runOutcomeCli({
    outcome: 'installed',
    version: '0.115.0',
    commit: M,
    places: [
      { kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true },
      { kind: 'codex', place: badPlace, expected: '0.115.0', actual: '0.114.0', verified: false },
    ],
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.json.state, 'stopped');
  assert.equal(res.json.outcome, null);
  assert.equal(res.json.open, true);
  assert.match(res.json.reason, new RegExp(badPlace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(res.json.reason, /0\.114\.0/);
  assert.equal(savedRun().closedAt, undefined);

  // Empty places and unverified place also keep the release open.
  const emptyRes = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: M, places: [] });
  assert.equal(emptyRes.status, 0, emptyRes.stderr);
  assert.equal(emptyRes.json.state, 'stopped');
  assert.equal(emptyRes.json.open, true);
  assert.equal(savedRun().closedAt, undefined);

  const unverifiedRes = runOutcomeCli({
    outcome: 'installed',
    version: '0.115.0',
    commit: M,
    places: [{ kind: 'codex', place: badPlace, expected: '0.115.0', actual: '0.115.0', verified: false }],
  });
  assert.equal(unverifiedRes.status, 0, unverifiedRes.stderr);
  assert.equal(unverifiedRes.json.state, 'stopped');
  assert.match(unverifiedRes.json.reason, new RegExp(badPlace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(savedRun().closedAt, undefined);

  // Place with verified=true for an older version still fails when version disagrees.
  const wrongVersionPlace = runOutcomeCli({
    outcome: 'installed',
    version: '0.115.0',
    commit: M,
    places: [{ kind: 'codex', place: badPlace, expected: '0.114.0', actual: '0.114.0', verified: true }],
  });
  assert.equal(wrongVersionPlace.status, 0, wrongVersionPlace.stderr);
  assert.equal(wrongVersionPlace.json.state, 'stopped');
  assert.match(wrongVersionPlace.json.reason, new RegExp(badPlace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(savedRun().closedAt, undefined);
});

test('MONO-1538: current.json mismatch, missing current.json, tag commit mismatch, or non-containing tag keep release open', async t => {
  const { f, tempHome, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  const places = [{ kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true }];

  // 1. Missing current.json
  const missing = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: M, places });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.json.state, 'stopped');
  assert.equal(missing.json.open, true);
  assert.match(missing.json.reason, /current\.json/);
  assert.equal(savedRun().closedAt, undefined);

  // 2. Machine current.json points to another version/commit (0.114.0 / OLD)
  writeFakeCurrentRelease(tempHome, { version: '0.114.0', commit: OLD });
  const mismatch = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: M, places });
  assert.equal(mismatch.status, 0, mismatch.stderr);
  assert.equal(mismatch.json.state, 'stopped');
  assert.equal(mismatch.json.open, true);
  assert.match(mismatch.json.reason, /0\.114\.0/);
  assert.equal(savedRun().closedAt, undefined);

  // 3. Installer commit does not match tag commit (tag is M, installer reports F)
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: F });
  const wrongCommit = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: F, places });
  assert.equal(wrongCommit.status, 0, wrongCommit.stderr);
  assert.equal(wrongCommit.json.state, 'stopped');
  assert.equal(wrongCommit.json.open, true);
  assert.match(wrongCommit.json.reason, /тега v0\.115\.0/);
  assert.equal(savedRun().closedAt, undefined);

  // 4. Tag commit does not contain this merge (tag points to OLD)
  f.mutate(s => { s.tags = { 'v0.115.0': OLD }; });
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: OLD });
  const oldTag = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: OLD, places });
  assert.notEqual(oldTag.status, 0);
  assert.match(oldTag.stderr, /contain this merge/);
  assert.equal(savedRun().closedAt, undefined);
});

test('MONO-1538: new installer rolled-back closes as rollback and stopped stays open with reason', async t => {
  const { f, tempHome, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  const places = [{ kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.114.0', actual: '0.114.0', verified: true }];

  // Stopped keeps run open with reason
  const stoppedRes = runOutcomeCli({
    outcome: 'stopped',
    version: '0.115.0',
    commit: M,
    places,
    reason: 'не удалось обновить ~/.codex',
  });
  assert.equal(stoppedRes.status, 0, stoppedRes.stderr);
  assert.equal(stoppedRes.json.state, 'stopped');
  assert.equal(stoppedRes.json.outcome, null);
  assert.equal(stoppedRes.json.open, true);
  assert.equal(stoppedRes.json.reason, 'не удалось обновить ~/.codex');
  assert.equal(savedRun().closedAt, undefined);

  // Rolled-back closes as откат
  const rbRes = runOutcomeCli({
    outcome: 'rolled-back',
    version: '0.114.0',
    commit: OLD,
    places,
    reason: 'вернули 0.114.0 после сбоя',
  });
  assert.equal(rbRes.status, 0, rbRes.stderr);
  assert.equal(rbRes.json.state, 'closed');
  assert.equal(rbRes.json.outcome, 'откатили');
  assert.equal(rbRes.json.projectUpdateAllowed, false);
  assert.ok(savedRun().closedAt);
});

test('MONO-1538: old installer response without commit reads ready.json on standard Mono layout', async t => {
  const { f, tempHome, readyFile, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: M });
  const places = [{ kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true }];

  // 1. Standard layout passes workbenchLocation and reaches checkReady on stale ready.json (fails publication check, not folder layout).
  const staleRes = runOutcomeCli({ outcome: 'installed', places });
  assert.equal(staleRes.status, 0, staleRes.stderr);
  assert.equal(staleRes.json.state, 'stopped');
  assert.equal(staleRes.json.open, true);
  assert.match(staleRes.json.reason, /публикац/i);
  assert.doesNotMatch(staleRes.json.reason, /нужны постоянная папка|нет ни одного профиля/);
  assert.equal(savedRun().closedAt, undefined);

  // 2. Without ready.json, checkReady explicitly reports Workbench not installed.
  fs.unlinkSync(readyFile);
  const noReadyRes = runOutcomeCli({ outcome: 'installed', places });
  assert.equal(noReadyRes.status, 0, noReadyRes.stderr);
  assert.equal(noReadyRes.json.state, 'stopped');
  assert.equal(noReadyRes.json.open, true);
  assert.match(noReadyRes.json.reason, /Workbench не установлен|не установлен/i);
  assert.equal(savedRun().closedAt, undefined);
});

test('MONO-1538 review: present empty operationId/workbench fields never bypass Workbench verification', async t => {
  const { f, tempHome, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: M });
  const places = [{ kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true }];

  for (const extra of [{ operationId: null }, { operationId: '' }, { workbench: null }, { workbench: false }]) {
    const res = runOutcomeCli({ outcome: 'installed', version: '0.115.0', commit: M, places, ...extra });
    assert.equal(res.status, 0, `${JSON.stringify(extra)}: ${res.stderr}`);
    assert.equal(res.json.state, 'stopped', `${JSON.stringify(extra)} must not bypass Workbench`);
    assert.equal(res.json.outcome, null);
    assert.equal(res.json.open, true);
    assert.match(res.json.reason, /публикац|Workbench/i);
    assert.doesNotMatch(res.json.reason, /нужны постоянная папка|нет ни одного профиля/);
    assert.equal(savedRun().closedAt, undefined);
  }
});

test('MONO-1538 review: installed without version or with version: null stays open with reason', async t => {
  const { f, tempHome, savedRun, runOutcomeCli } = makeNewInstallerFixture(t);
  await f.call('merge', { packRelease: true });
  writeFakeCurrentRelease(tempHome, { version: '0.115.0', commit: M });
  const places = [{ kind: 'claude', place: path.join(tempHome, '.claude'), expected: '0.115.0', actual: '0.115.0', verified: true }];

  for (const [label, payload] of [
    ['new installer version: null', { outcome: 'installed', version: null, commit: M, places }],
    ['new installer missing version', { outcome: 'installed', commit: M, places }],
  ]) {
    const res = runOutcomeCli(payload);
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    assert.equal(res.json.state, 'stopped', `${label} must stay open`);
    assert.equal(res.json.outcome, null);
    assert.equal(res.json.open, true);
    assert.match(res.json.reason, /верси/i);
    assert.equal(savedRun().closedAt, undefined);
  }

  // Non-mono old installer with explicit version: null must also stop instead of falling back to places[0].expected.
  const fNonMono = fixture(t, [{ kind: 'pack' }]);
  fNonMono.mutate(s => { s.files = [{ filename: 'VERSION', patch: '+0.2.0' }]; s.tags = { 'v0.2.0': M }; });
  await fNonMono.call('merge', { packRelease: true });
  const reqFile = path.join(fNonMono.root, 'outcome-null-ver.json');
  fs.writeFileSync(reqFile, JSON.stringify({
    ...fNonMono.request,
    target: 0,
    packResult: { outcome: 'installed', version: null, places: [{ place: 'p', verified: true, expected: '0.2.0', actual: '0.2.0' }] },
  }));
  const nonMonoRes = spawnSync(process.execPath, [path.resolve('scripts/deploy.mjs'), 'outcome', '--request', reqFile], {
    encoding: 'utf8',
    env: { ...process.env, PATH: fNonMono.root + path.delimiter + process.env.PATH, MONO_DEPLOY_FIXTURE: fNonMono.file },
  });
  assert.equal(nonMonoRes.status, 0, nonMonoRes.stderr);
  const nonMonoJson = JSON.parse(nonMonoRes.stdout);
  assert.equal(nonMonoJson.state, 'stopped');
  assert.equal(nonMonoJson.open, true);
  assert.match(nonMonoJson.reason, /верси/i);
  assert.equal(fNonMono.savedRun().closedAt, undefined);
});

function setupMergedWorktreesFixture(t) {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'temp-home');
  const wbWorktrees = path.join(home, '.linear', 'local-coding-worker', 'worktrees', 'test');
  const bare = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(wbWorktrees, { recursive: true });
  fs.mkdirSync(bare, { recursive: true });

  const git = (cwd, ...args) => {
    const res = spawnSync(
      'git',
      ['-c', 'user.name=F', '-c', 'user.email=f@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  git(bare, 'init', '--bare', '-b', 'main');
  git(root, 'clone', bare, repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), [
    'node_modules/',
    'dist/',
    '.env',
    '.env.*',
    '*.pem',
    'secrets/',
    '.claude/settings.local.json',
    '.DS_Store',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  git(repo, 'push', '-u', 'origin', 'main');
  const baseSha = git(repo, 'rev-parse', 'HEAD');

  const createWorktree = (parentDir, dirName, { branch = null, from = baseSha, commitFile = null, commitText = 'c\n' } = {}) => {
    const target = path.join(parentDir, dirName);
    if (branch) git(repo, 'worktree', 'add', '-b', branch, target, from);
    else git(repo, 'worktree', 'add', '--detach', target, from);
    const realTarget = fs.realpathSync(target);
    if (commitFile) {
      fs.writeFileSync(path.join(realTarget, commitFile), commitText);
      git(realTarget, 'add', '.');
      git(realTarget, 'commit', '-m', `add ${commitFile}`);
    }
    return { dir: realTarget, sha: git(realTarget, 'rev-parse', 'HEAD') };
  };

  const readCleanup = () => {
    const file = path.join(root, 'cleanup.jsonl');
    return fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      : [];
  };

  const prObj = (number, { state = 'closed', mergedAt = '2027-01-02T10:00:00Z', mergeCommitSha = baseSha, baseRef = 'main', headRef = 'feat', headRepo = 'test/product' } = {}) => ({
    number,
    state,
    merged_at: mergedAt,
    merge_commit_sha: mergedAt ? mergeCommitSha : null,
    base: { ref: baseRef, repo: { full_name: 'test/product' } },
    head: { ref: headRef, repo: { full_name: headRepo } },
  });

  const sessionTempRoot = path.join(root, 'session-tmp');
  fs.mkdirSync(sessionTempRoot, { recursive: true });
  const env = { ...process.env, HOME: home, MONO_SESSION_TEMP_ROOT: sessionTempRoot, MONO_HOST: 'cli', MONO_HOUSEKEEP_BACKGROUND: '1' };
  const mergeCli = (worktreeDir = repo, { cwd = root, extraEnv = {} } = {}) => {
    const reqFile = path.join(root, 'merge-req.json');
    fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: worktreeDir }));
    return spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], {
      encoding: 'utf8',
      cwd,
      env: { ...env, ...extraEnv },
    });
  };

  return { f, root, home, wbWorktrees, bare, repo, baseSha, git, createWorktree, readCleanup, prObj, env, mergeCli };
}

test('MONO-1535: deploy.mjs merge releases clean merged Workbench worktrees and preserves sibling task, self/request worktree, human worktree, local branches, and history (cases 6, 7, 13, 15)', t => {
  const ctx = setupMergedWorktreesFixture(t);
  const { f, root, home, wbWorktrees, repo, baseSha, git, createWorktree, readCleanup, prObj, mergeCli } = ctx;

  // Merged task worktree on PR branch (with two commits; we also test a detached worktree at the earlier non-tip commit).
  const mergedBranch = 'sasha/mono-100';
  const mergedWt = createWorktree(wbWorktrees, 'wt-merged-branch', { branch: mergedBranch, commitFile: 'm1.txt', commitText: 'm1\n' });
  const nonTipSha = mergedWt.sha;
  fs.writeFileSync(path.join(mergedWt.dir, 'm2.txt'), 'm2\n');
  git(mergedWt.dir, 'add', '.');
  git(mergedWt.dir, 'commit', '-m', 'second commit');
  const tipSha = git(mergedWt.dir, 'rev-parse', 'HEAD');
  // Build/dep folders inside mergedWt must NOT block releasing it.
  fs.mkdirSync(path.join(mergedWt.dir, 'node_modules', 'dotenv'), { recursive: true });
  fs.writeFileSync(path.join(mergedWt.dir, 'node_modules', 'dotenv', '.env'), 'DEP_ENV=1\n');
  fs.mkdirSync(path.join(mergedWt.dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(mergedWt.dir, 'dist', 'bundle.js'), 'ok\n');
  fs.writeFileSync(path.join(mergedWt.dir, '.DS_Store'), 'os');

  // Detached worktree at the earlier (non-tip) commit of the same merged PR.
  const detachedMergedWt = createWorktree(wbWorktrees, 'wt-merged-detached', { from: nonTipSha });

  // Case 6: sibling task in an open PR (must remain intact).
  const siblingWt = createWorktree(wbWorktrees, 'wt-sibling', { branch: 'sasha/mono-200', commitFile: 's.txt', commitText: 's\n' });

  // Case 13: external human worktree outside Workbench + symlink inside worktrees pointing outside.
  const humanDir = path.join(root, 'human-worktrees');
  fs.mkdirSync(humanDir, { recursive: true });
  const humanWt = createWorktree(humanDir, 'human-copy', { from: tipSha });
  const symlinkEscape = path.join(wbWorktrees, 'wt-symlink-escape');
  fs.symlinkSync(humanWt.dir, symlinkEscape);

  // request.worktree and caller's own cwd worktree (both at merged commit -> must be skipped!).
  const reqWt = createWorktree(wbWorktrees, 'wt-request', { from: tipSha });
  const callerWt = createWorktree(wbWorktrees, 'wt-caller', { from: tipSha });

  // Case 7: history/logs/evidence files that must never be touched.
  const qaEvidence = path.join(root, 'qa', 'MONO-423', H, 'main.mp4');
  fs.mkdirSync(path.dirname(qaEvidence), { recursive: true });
  fs.writeFileSync(qaEvidence, 'mp4-bytes');
  const fakeConversation = path.join(home, '.claude', 'projects', 'demo', 'session.jsonl');
  fs.mkdirSync(path.dirname(fakeConversation), { recursive: true });
  fs.writeFileSync(fakeConversation, '{"msg":"hello"}\n');

  // Advance origin/main with a squash commit so origin/main moves ahead of baseSha.
  const adv = createWorktree(humanDir, 'adv-main', { from: baseSha, commitFile: 'squashed.txt', commitText: 'merged\n' });
  git(adv.dir, 'push', 'origin', 'HEAD:refs/heads/main');
  const newMainSha = adv.sha;
  git(repo, 'worktree', 'remove', '--force', adv.dir);

  f.mutate(s => {
    s.commitPulls = {
      [tipSha]: [prObj(100, { headRef: mergedBranch, mergeCommitSha: newMainSha })],
      [nonTipSha]: [prObj(100, { headRef: mergedBranch, mergeCommitSha: newMainSha })],
      [siblingWt.sha]: [prObj(200, { state: 'open', mergedAt: null, headRef: 'sasha/mono-200' })],
    };
  });

  // Before confirmed merge (red CI), nothing is touched.
  f.mutate(s => { s.checks[0].conclusion = 'FAILURE'; });
  const refused = mergeCli(reqWt.dir, { cwd: callerWt.dir });
  assert.equal(refused.status, 1);
  assert.equal(git(mergedWt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), mergedBranch);
  assert.equal(git(detachedMergedWt.dir, 'rev-parse', 'HEAD'), nonTipSha);

  // Confirmed merge detaches mergedWt and detachedMergedWt to fetched origin/main.
  f.mutate(s => { s.checks[0].conclusion = 'SUCCESS'; });
  const merged = mergeCli(reqWt.dir, { cwd: callerWt.dir });
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).state, 'merged');

  assert.equal(git(mergedWt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'merged PR branch worktree must be detached');
  assert.equal(git(mergedWt.dir, 'rev-parse', 'HEAD'), newMainSha, 'merged PR branch worktree must sit on fetched origin/main');
  assert.equal(git(detachedMergedWt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(git(detachedMergedWt.dir, 'rev-parse', 'HEAD'), newMainSha, 'non-tip detached worktree must sit on origin/main');

  // Local branches survive!
  assert.equal(git(repo, 'rev-parse', `refs/heads/${mergedBranch}`), tipSha, 'local branch of merged PR must survive');
  assert.equal(git(repo, 'rev-parse', 'refs/heads/sasha/mono-200'), siblingWt.sha);

  // Case 6, Case 13, self/request exclusions survive untouched!
  assert.equal(git(siblingWt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'sasha/mono-200');
  assert.equal(git(siblingWt.dir, 'rev-parse', 'HEAD'), siblingWt.sha);
  assert.equal(git(humanWt.dir, 'rev-parse', 'HEAD'), tipSha, 'external human worktree must remain untouched');
  assert.equal(git(reqWt.dir, 'rev-parse', 'HEAD'), tipSha, 'request.worktree must remain untouched');
  assert.equal(git(callerWt.dir, 'rev-parse', 'HEAD'), tipSha, 'caller worktree must remain untouched');

  // Case 7: evidence, conversation, ledger, cleanup log remain intact.
  assert.equal(fs.readFileSync(qaEvidence, 'utf8'), 'mp4-bytes');
  assert.equal(fs.readFileSync(fakeConversation, 'utf8'), '{"msg":"hello"}\n');
  assert.equal(fs.existsSync(path.join(root, 'ledger.md')), true);
  const log = readCleanup();
  assert.ok(log.some(r => r.path === mergedWt.dir && r.action === 'release' && r.pr === 100));
  assert.ok(log.some(r => r.path === detachedMergedWt.dir && r.action === 'release' && r.pr === 100));
  assert.ok(log.some(r => r.path === siblingWt.dir && r.action === 'keep' && /open PR #200/.test(r.reason)));
});

test('MONO-1535: deploy.mjs merge preserves dirty worktrees, ignored config/key files, and unmerged/non-main/wrong-branch PRs (cases 8, 9)', t => {
  const ctx = setupMergedWorktreesFixture(t);
  const { f, wbWorktrees, baseSha, git, createWorktree, readCleanup, prObj, mergeCli } = ctx;

  // Base merged commit reused for dirty/ignored/wrong-branch checks.
  const mergedWt = createWorktree(wbWorktrees, 'wt-dirty-edit', { branch: 'sasha/m8-edit', commitFile: 'e.txt', commitText: 'v1\n' });
  const mergedSha = mergedWt.sha;
  fs.writeFileSync(path.join(mergedWt.dir, 'e.txt'), 'uncommitted edit\n');

  const untrackedWt = createWorktree(wbWorktrees, 'wt-dirty-new', { from: mergedSha });
  fs.writeFileSync(path.join(untrackedWt.dir, 'new-file.txt'), 'untracked\n');

  const envWt = createWorktree(wbWorktrees, 'wt-ignored-env', { from: mergedSha });
  fs.writeFileSync(path.join(envWt.dir, '.env.local'), 'API_KEY=secret\n');

  const pemWt = createWorktree(wbWorktrees, 'wt-ignored-pem', { from: mergedSha });
  fs.writeFileSync(path.join(pemWt.dir, 'dev.pem'), 'PRIVATE KEY\n');

  const localCfgWt = createWorktree(wbWorktrees, 'wt-ignored-cfg', { from: mergedSha });
  fs.mkdirSync(path.join(localCfgWt.dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(localCfgWt.dir, '.claude', 'settings.local.json'), '{"key":1}\n');

  const wrongBranchWt = createWorktree(wbWorktrees, 'wt-wrong-branch', { branch: 'sasha/other-branch', from: mergedSha });

  // Case 9 variants: extra local commit, non-main merge, closed unmerged, open PR, merged+open PR.
  const extraCommitWt = createWorktree(wbWorktrees, 'wt-extra-commit', { branch: 'sasha/extra', from: mergedSha, commitFile: 'extra.txt', commitText: 'extra\n' });
  const nonMainWt = createWorktree(wbWorktrees, 'wt-non-main', { branch: 'sasha/release-pr', commitFile: 'rel.txt', commitText: 'rel\n' });
  const closedUnmergedWt = createWorktree(wbWorktrees, 'wt-closed-unmerged', { branch: 'sasha/closed-pr', commitFile: 'cl.txt', commitText: 'cl\n' });
  const openPrWt = createWorktree(wbWorktrees, 'wt-open-pr', { branch: 'sasha/open-pr', commitFile: 'op.txt', commitText: 'op\n' });
  const bothMergedAndOpenWt = createWorktree(wbWorktrees, 'wt-merged-and-open', { branch: 'sasha/both-pr', commitFile: 'bo.txt', commitText: 'bo\n' });

  f.mutate(s => {
    s.commitPulls = {
      [mergedSha]: [prObj(80, { headRef: 'sasha/m8-edit' })],
      [extraCommitWt.sha]: [],
      [nonMainWt.sha]: [prObj(91, { baseRef: 'release', headRef: 'sasha/release-pr' })],
      [closedUnmergedWt.sha]: [prObj(92, { state: 'closed', mergedAt: null, headRef: 'sasha/closed-pr' })],
      [openPrWt.sha]: [prObj(93, { state: 'open', mergedAt: null, headRef: 'sasha/open-pr' })],
      [bothMergedAndOpenWt.sha]: [
        prObj(94, { headRef: 'sasha/both-pr' }),
        prObj(95, { state: 'open', mergedAt: null, headRef: 'sasha/both-pr' }),
      ],
    };
  });

  const res = mergeCli();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).state, 'merged');

  // None of these worktrees may be switched to baseSha (origin/main).
  for (const [label, wt, expectedSha] of [
    ['uncommitted edit', mergedWt, mergedSha],
    ['untracked file', untrackedWt, mergedSha],
    ['ignored .env.local', envWt, mergedSha],
    ['ignored dev.pem', pemWt, mergedSha],
    ['ignored settings.local.json', localCfgWt, mergedSha],
    ['wrong branch', wrongBranchWt, mergedSha],
    ['extra commit', extraCommitWt, extraCommitWt.sha],
    ['non-main merge', nonMainWt, nonMainWt.sha],
    ['closed unmerged', closedUnmergedWt, closedUnmergedWt.sha],
    ['open PR', openPrWt, openPrWt.sha],
    ['merged + open PR', bothMergedAndOpenWt, bothMergedAndOpenWt.sha],
  ]) {
    assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), expectedSha, `${label} must remain on its commit`);
    assert.notEqual(git(wt.dir, 'rev-parse', 'HEAD'), baseSha, `${label} must not switch to origin/main`);
  }
  assert.equal(fs.readFileSync(path.join(mergedWt.dir, 'e.txt'), 'utf8'), 'uncommitted edit\n');
  assert.equal(fs.readFileSync(path.join(untrackedWt.dir, 'new-file.txt'), 'utf8'), 'untracked\n');
  assert.equal(fs.readFileSync(path.join(envWt.dir, '.env.local'), 'utf8'), 'API_KEY=secret\n');

  const log = readCleanup();
  assert.ok(log.some(r => r.path === mergedWt.dir && r.action === 'keep' && /dirty/.test(r.reason)));
  assert.ok(log.some(r => r.path === untrackedWt.dir && r.action === 'keep' && /dirty/.test(r.reason)));
  assert.ok(log.some(r => r.path === envWt.dir && r.action === 'keep' && /ignored file: \.env\.local/.test(r.reason)));
  assert.ok(log.some(r => r.path === pemWt.dir && r.action === 'keep' && /ignored file: dev\.pem/.test(r.reason)));
  assert.ok(log.some(r => r.path === localCfgWt.dir && r.action === 'keep' && /ignored file: \.claude/.test(r.reason)));
  assert.ok(log.some(r => r.path === wrongBranchWt.dir && r.action === 'keep' && /does not match merged PR/.test(r.reason)));
  assert.ok(log.some(r => r.path === extraCommitWt.dir && r.action === 'keep' && /no PR for commit/.test(r.reason)));
  assert.ok(log.some(r => r.path === nonMainWt.dir && r.action === 'keep' && /no merged PR to main/.test(r.reason)));
  assert.ok(log.some(r => r.path === closedUnmergedWt.dir && r.action === 'keep' && /no merged PR to main/.test(r.reason)));
  assert.ok(log.some(r => r.path === openPrWt.dir && r.action === 'keep' && /open PR #93/.test(r.reason)));
  assert.ok(log.some(r => r.path === bothMergedAndOpenWt.dir && r.action === 'keep' && /open PR #95/.test(r.reason)));
});

test('MONO-1535: deploy.mjs merge preserves busy or unknown-busy worktrees, re-checks busy mid-sweep, and retries on next merge (case 11)', t => {
  const ctx = setupMergedWorktreesFixture(t);
  const { f, root, wbWorktrees, baseSha, git, createWorktree, readCleanup, prObj, env, mergeCli } = ctx;

  const wtA = createWorktree(wbWorktrees, 'wt-1-first', { branch: 'sasha/busy-a', commitFile: 'a.txt', commitText: 'a\n' });
  const wtB = createWorktree(wbWorktrees, 'wt-2-second', { branch: 'sasha/busy-b', commitFile: 'b.txt', commitText: 'b\n' });
  f.mutate(s => {
    s.commitPulls = {
      [wtA.sha]: [prObj(111, { headRef: 'sasha/busy-a' })],
      [wtB.sha]: [prObj(112, { headRef: 'sasha/busy-b' })],
    };
  });

  // 1. Unknown busy (broken ps) -> both kept, merge succeeds.
  const badBin = path.join(root, 'bad-bin');
  fs.mkdirSync(badBin, { recursive: true });
  fs.writeFileSync(path.join(badBin, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const unknownRes = mergeCli(ctx.repo, { extraEnv: { PATH: `${badBin}${path.delimiter}${env.PATH}` } });
  assert.equal(unknownRes.status, 0, unknownRes.stderr);
  assert.equal(JSON.parse(unknownRes.stdout).state, 'merged');
  assert.equal(git(wtA.dir, 'rev-parse', 'HEAD'), wtA.sha);
  assert.equal(git(wtB.dir, 'rev-parse', 'HEAD'), wtB.sha);
  assert.ok(readCleanup().some(r => r.path === wtA.dir && r.action === 'keep' && /process list unavailable/.test(r.reason)));

  // 2. Process starts inside wtB mid-sweep (after wtA's ps check) -> wtA detached, wtB kept.
  const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
  const wrapBin = path.join(root, 'wrap-ps');
  fs.mkdirSync(wrapBin, { recursive: true });
  const marker = path.join(root, 'ps-fired');
  const pidFile = path.join(root, 'holder.pid');
  const readyFile = path.join(root, 'holder.ready');
  const killHolder = () => {
    try {
      const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL');
    } catch {}
  };
  t.after(killHolder);
  const holderScript = path.join(root, 'holder.cjs');
  fs.writeFileSync(holderScript, `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(readyFile)}, 'ok');
setInterval(() => {}, 1000);
`);
  const launchScript = path.join(root, 'launch.cjs');
  fs.writeFileSync(launchScript, `const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(holderScript)}], { cwd: ${JSON.stringify(wtB.dir)}, detached: true, stdio: 'ignore' });
child.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const until = Date.now() + 5000;
while (!fs.existsSync(${JSON.stringify(readyFile)}) && Date.now() < until) {}
`);
  fs.writeFileSync(path.join(wrapBin, 'ps'), `#!/bin/sh
if [ "$1" = "-ww" ] && [ ! -f ${JSON.stringify(marker)} ]; then
  : > ${JSON.stringify(marker)}
  tmp=${JSON.stringify(path.join(root, 'ps.out'))}
  ${JSON.stringify(realPs)} "$@" > "$tmp"
  status=$?
  ${JSON.stringify(process.execPath)} ${JSON.stringify(launchScript)}
  cat "$tmp"
  rm -f "$tmp"
  exit $status
fi
exec ${JSON.stringify(realPs)} "$@"
`, { mode: 0o755 });

  const midSweepRes = mergeCli(ctx.repo, { extraEnv: { PATH: `${wrapBin}${path.delimiter}${env.PATH}` } });
  assert.equal(midSweepRes.status, 0, midSweepRes.stderr);
  assert.equal(git(wtA.dir, 'rev-parse', 'HEAD'), baseSha, 'idle wtA must be detached to origin/main');
  assert.equal(git(wtB.dir, 'rev-parse', 'HEAD'), wtB.sha, 'wtB occupied mid-sweep must stay untouched');
  assert.ok(readCleanup().some(r => r.path === wtB.dir && r.action === 'keep' && /process/.test(r.reason)));

  // 3. After process exits, next merge picks up wtB.
  const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  killHolder();
  const waitExit = Date.now() + 3000;
  while (Date.now() < waitExit) {
    try { process.kill(pid, 0); } catch { break; }
  }
  const retryRes = mergeCli();
  assert.equal(retryRes.status, 0, retryRes.stderr);
  assert.equal(git(wtB.dir, 'rev-parse', 'HEAD'), baseSha, 'wtB must be detached once process exits');
});

test('MONO-1535: cleanup failure leaves deploy.mjs merge exit code and JSON output unchanged and next merge cleans remainder (case 12)', t => {
  const normalizeMergeOut = out => {
    assert.equal(typeof out.closedAt, 'number');
    const { closedAt: _ts, ...rest } = out;
    return rest;
  };

  // Baseline merge output with no worktrees / no failure.
  const baseCtx = setupMergedWorktreesFixture(t);
  const baseRes = baseCtx.mergeCli();
  assert.equal(baseRes.status, 0, baseRes.stderr);
  const baseOut = normalizeMergeOut(JSON.parse(baseRes.stdout));

  // Merge where GitHub pulls lookup fails -> exit 0, identical output, error in cleanup.jsonl.
  const ctx = setupMergedWorktreesFixture(t);
  const { f, wbWorktrees, baseSha, git, createWorktree, readCleanup, prObj, mergeCli } = ctx;
  const wt = createWorktree(wbWorktrees, 'wt-retry', { branch: 'sasha/retry-12', commitFile: 'r.txt', commitText: 'r\n' });
  f.mutate(s => { s.commitPullsError = 'HTTP 500: GitHub unavailable'; });
  const failGhRes = mergeCli();
  assert.equal(failGhRes.status, 0, failGhRes.stderr);
  assert.deepEqual(normalizeMergeOut(JSON.parse(failGhRes.stdout)), baseOut);
  assert.equal(f.read().merged, true);
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), wt.sha);
  assert.ok(readCleanup().some(r => r.path === wt.dir && r.action === 'keep' && /HTTP 500/.test(r.reason)));

  // Merge where git switch fails due to index.lock -> exit 0, identical output, error in cleanup.jsonl.
  f.mutate(s => {
    delete s.commitPullsError;
    s.commitPulls = { [wt.sha]: [prObj(120, { headRef: 'sasha/retry-12' })] };
  });
  const wtGitDir = path.resolve(wt.dir, git(wt.dir, 'rev-parse', '--git-dir'));
  const indexLock = path.join(wtGitDir, 'index.lock');
  fs.writeFileSync(indexLock, 'locked');
  const failSwitchRes = mergeCli();
  assert.equal(failSwitchRes.status, 0, failSwitchRes.stderr);
  assert.deepEqual(normalizeMergeOut(JSON.parse(failSwitchRes.stdout)), baseOut);
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), wt.sha);
  assert.ok(readCleanup().some(r => r.path === wt.dir && r.action === 'keep' && /switch failed/.test(r.reason)));

  // Next merge after index.lock is removed cleans up the remainder.
  fs.unlinkSync(indexLock);
  const okRes = mergeCli();
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.equal(git(wt.dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), baseSha);
});

test('MONO-1535 review B5: releaseMergedWorktrees runs after deploy.lock is released', t => {
  const ctx = setupMergedWorktreesFixture(t);
  const { f, root, wbWorktrees, baseSha, git, createWorktree, prObj, mergeCli } = ctx;
  const wt = createWorktree(wbWorktrees, 'wt-outside-lock', { branch: 'sasha/outside-lock', commitFile: 'l.txt', commitText: 'l\n' });
  f.mutate(s => {
    s.recordLockStateAt = path.join(root, 'deploy.lock');
    s.commitPulls = {
      [wt.sha]: [{ ...prObj(155, { headRef: 'sasha/outside-lock' }), merge_commit_sha: baseSha, head: { ref: 'sasha/outside-lock', repo: { full_name: 'test/product' } } }],
    };
  });
  const res = mergeCli();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).state, 'merged');
  assert.equal(f.read().lockHeldDuringCleanup, false, 'deploy.lock must be released before releaseMergedWorktrees runs');
  assert.equal(git(wt.dir, 'rev-parse', 'HEAD'), baseSha);
});

test('MONO-1568: deploy.mjs merge prioritizes merged PR branch/HEAD copy and releases empty ignored dir while keeping real ignored file', t => {
  const ctx = setupMergedWorktreesFixture(t);
  const { f, wbWorktrees, repo, baseSha, git, createWorktree, readCleanup, prObj, mergeCli } = ctx;
  fs.appendFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-m', 'ignore worktrees');
  git(repo, 'push', 'origin', 'main');
  const mainSha = git(repo, 'rev-parse', 'HEAD');

  const wtOld = createWorktree(wbWorktrees, 'wt-a-old', { branch: 'sasha/old-1568', from: mainSha, commitFile: 'a.txt', commitText: 'a\n' });
  fs.mkdirSync(path.join(wtOld.dir, '.worktrees', 'empty'), { recursive: true });
  const wtRealIgnored = createWorktree(wbWorktrees, 'wt-b-env', { branch: 'sasha/env-1568', from: mainSha, commitFile: 'b.txt', commitText: 'b\n' });
  fs.writeFileSync(path.join(wtRealIgnored.dir, '.env.local'), 'SECRET=1\n');
  const wtMerged = createWorktree(wbWorktrees, 'wt-z-merged', { branch: 'sasha/mono-1568-e2e', from: mainSha, commitFile: 'z.txt', commitText: 'z\n' });
  fs.mkdirSync(path.join(wtMerged.dir, '.worktrees'), { recursive: true });

  f.mutate(s => {
    s.headRef = 'sasha/mono-1568-e2e';
    s.commitPulls = {
      [wtOld.sha]: [prObj(160, { headRef: 'sasha/old-1568', mergeCommitSha: mainSha })],
      [wtRealIgnored.sha]: [prObj(161, { headRef: 'sasha/env-1568', mergeCommitSha: mainSha })],
      [wtMerged.sha]: [prObj(162, { headRef: 'sasha/mono-1568-e2e', mergeCommitSha: mainSha })],
    };
  });

  const res = mergeCli();
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).state, 'merged');
  assert.equal(git(wtMerged.dir, 'rev-parse', 'HEAD'), mainSha, 'just-merged task copy must be released');
  assert.equal(git(wtOld.dir, 'rev-parse', 'HEAD'), mainSha, 'old copy with empty .worktrees must be released');
  assert.equal(git(wtRealIgnored.dir, 'rev-parse', 'HEAD'), wtRealIgnored.sha, 'copy with real .env.local must remain');

  const log = readCleanup().filter(r => r.kind === 'worktree');
  assert.equal(log[0]?.path, wtMerged.dir, 'merged PR copy must be processed before alphabetically earlier copies');
  assert.equal(log[0]?.action, 'release');
});

test('MONO-1536: deploy.mjs merge removes vanished copy session temp folder, keeps neighbor and foreign entries, works with Codex-only env, and ignores cleanup errors', t => {
  const f = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root = fs.realpathSync(f.root);
  const home = path.join(root, 'home');
  const tempRoot = path.join(root, 'user-tmp');
  const worktreesRoot = path.join(home, '.linear', 'local-coding-worker', 'worktrees');
  const copyGone = path.join(worktreesRoot, 'darkdepot', 'mono-merged');
  const copyNeighbor = path.join(worktreesRoot, 'darkdepot', 'mono-neighbor');
  fs.mkdirSync(copyGone, { recursive: true });
  fs.mkdirSync(copyNeighbor, { recursive: true });
  fs.mkdirSync(tempRoot, { recursive: true });

  const sessionTempScript = fileURLToPath(new URL('./session-temp.mjs', import.meta.url));
  const codexEnv = {
    ...process.env,
    HOME: home,
    MONO_SESSION_TEMP_ROOT: tempRoot,
    MONO_HOST: 'cli',
    MONO_HOUSEKEEP_BACKGROUND: '1',
    CODEX_THREAD_ID: 'codex-only-merge',
    TMPDIR: path.join(root, 'codex-custom-tmp'),
  };
  delete codexEnv.CLAUDECODE;
  delete codexEnv.CLAUDE_SESSION_ID;
  delete codexEnv.CLAUDE_CODE_SESSION_ID;
  delete codexEnv.CLAUDE_CONFIG_DIR;
  delete codexEnv.DEVELOPER_DIR;

  const allocGone = spawnSync(process.execPath, [sessionTempScript], { cwd: copyGone, env: codexEnv, encoding: 'utf8' });
  const allocNeighbor = spawnSync(process.execPath, [sessionTempScript], { cwd: copyNeighbor, env: codexEnv, encoding: 'utf8' });
  assert.equal(allocGone.status, 0, allocGone.stderr);
  assert.equal(allocNeighbor.status, 0, allocNeighbor.stderr);
  const dirGone = allocGone.stdout.trim();
  const dirNeighbor = allocNeighbor.stdout.trim();
  fs.writeFileSync(path.join(dirGone, 'build.bin'), 'stale-build');
  fs.writeFileSync(path.join(dirNeighbor, 'keep.bin'), 'neighbor-build');

  // Foreign folder without marker and symlink inside mono/ must remain untouched.
  const foreignDir = path.join(tempRoot, 'mono', 'darkdepot-foreign');
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, 'note.txt'), 'foreign\n');
  const symTarget = path.join(root, 'sym-target');
  fs.mkdirSync(symTarget, { recursive: true });
  fs.writeFileSync(path.join(symTarget, 'note.txt'), 'target\n');
  const symLink = path.join(tempRoot, 'mono', 'darkdepot-link');
  fs.symlinkSync(symTarget, symLink);

  // Remove merged session copy; neighbor stays.
  fs.rmSync(copyGone, { recursive: true, force: true });

  const reqFile = path.join(root, 'req.json');
  fs.writeFileSync(reqFile, JSON.stringify({ ...f.request, root, worktree: root }));
  const mergeRes = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile], { encoding: 'utf8', env: codexEnv });
  assert.equal(mergeRes.status, 0, mergeRes.stderr);
  const out = JSON.parse(mergeRes.stdout);
  assert.equal(out.state, 'merged');
  assert.equal(out.closed, true);

  assert.equal(fs.existsSync(dirGone), false, 'vanished copy temp folder must be removed on deploy.mjs merge');
  assert.equal(fs.existsSync(dirNeighbor), true, 'neighbor copy temp folder must remain');
  assert.equal(fs.readFileSync(path.join(dirNeighbor, 'keep.bin'), 'utf8'), 'neighbor-build');
  assert.equal(fs.readFileSync(path.join(foreignDir, 'note.txt'), 'utf8'), 'foreign\n');
  assert.equal(fs.lstatSync(symLink).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(symTarget, 'note.txt'), 'utf8'), 'target\n');

  const log = fs.readFileSync(path.join(root, 'cleanup.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(log.some(r => r.kind === 'session-temp' && r.path === dirGone && r.action === 'remove'));

  // Cleanup failure (unresolvable MONO_SESSION_TEMP_ROOT) logs error to cleanup.jsonl without changing merge response or exit code.
  const f2 = fixture(t, [{ kind: 'none', paths: ['**'], reason: 'none' }]);
  const root2 = fs.realpathSync(f2.root);
  const reqFile2 = path.join(root2, 'req.json');
  fs.writeFileSync(reqFile2, JSON.stringify({ ...f2.request, root: root2, worktree: root2 }));
  const failRes = spawnSync(process.execPath, [deployCliScript, 'merge', '--request', reqFile2], {
    encoding: 'utf8',
    env: { ...codexEnv, MONO_SESSION_TEMP_ROOT: path.join(root2, 'missing-temp-root'), MONO_DEPLOY_FIXTURE: f2.file, PATH: root2 + path.delimiter + process.env.PATH },
  });
  assert.equal(failRes.status, 0, failRes.stderr);
  assert.equal(JSON.parse(failRes.stdout).state, 'merged');
  const log2 = fs.readFileSync(path.join(root2, 'cleanup.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(log2.some(r => r.kind === 'session-temp' && r.action === 'keep' && /^error:/.test(r.reason)));
});

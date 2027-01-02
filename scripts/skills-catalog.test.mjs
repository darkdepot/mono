import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadCatalog } from './skills-catalog.mjs';
import { selectScenarios, saveSelection } from './skills-select.mjs';
import { runSuite as actualSuite, scenarioPrompt } from './skills-suite.mjs';
import { checkTrace } from './skills-trace.mjs';
import { runCodex } from './skills-run.mjs';
import { checkDesignDump } from './design-artifacts.mjs';

// These fixtures isolate suite orchestration. Native response/record verification
// has separate real-consumer fixtures. Only mocked hosts get constructed exchanges.
const recorder={start:async dir=>({dir,socket:dir+'.socket'}),finish:async({dir})=>dir+'.mp4'};
const runSuiteWithRecords=(request,execute,verify,recording=recorder)=>actualSuite(request,async r=>{
 const result=await execute(r);
 if(result.status==='passed'&&!result.check)result.check={exchanges:r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}))};
 return result;
},verify,recording);
const runSuite=(request,execute)=>runSuiteWithRecords(request,execute,async input=>({status:'passed',monotestTasks:0,starts:input.runRequest.scenario.expectedReplies.flatMap(r=>(r.driverStart===null||r.driverStart===undefined)?[]:(Array.isArray(r.driverStart)?r.driverStart:[r.driverStart]).map(stage=>({stage,replyId:r.id})))}));
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const source=path.join(root,'evals/scenarios');
const neighbors={idea:['research'],research:['idea','discovery'],discovery:['research','design','tech-evaluation','handoff'],
  design:['discovery','tech-evaluation','handoff'],'tech-evaluation':['discovery','design','handoff'],handoff:['discovery','design','tech-evaluation']};
const write=(file,text)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);};
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const runProject=request=>request.context.project??{id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'};
const passedStage=request=>({status:'passed',...(request.seed?{seedRoute:{project:runProject(request)}}:{})});
function suiteRequest(f,selection,extra={}) {
 const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);
 return {selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'revision',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}},...extra};
}
function fixture(t, subdir = '') {
  const baseDir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-catalog-'));t.after(()=>fs.rmSync(baseDir,{recursive:true,force:true}));
  const dir=subdir?path.join(baseDir,subdir):baseDir;
  fs.mkdirSync(dir,{recursive:true});
  const catalogDir=path.join(dir,'custom-catalog');fs.cpSync(source,catalogDir,{recursive:true});
  // Preserve every T1 orchestration input/outcome. Current U7 catalog and native
  // transition/rubric consumers have separate tests below and in dialogue/records.
  for(const [relative,value] of Object.entries(json(path.join(root,'scripts/test-fixtures/skills-t1-catalog.json'))))write(path.join(catalogDir,relative),JSON.stringify(value,null,2)+'\n');
  const git=(...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q');git('config','user.name','Mono Fixture');git('config','user.email','fixture@example.test');
  for (const stage of Object.keys(neighbors)) write(path.join(dir,`skills/${stage}/SKILL.md`),'baseline\n');
  for (const file of json(path.join(catalogDir,'index.json')).sharedFiles) write(path.join(dir,file),'baseline\n');
  write(path.join(dir,'templates/qa-output.md'),'baseline\n');
  const commit=()=>{git('add','.');git('commit','-qm','fixture');return git('rev-parse','HEAD');};
  write(path.join(dir,'.agents/mono-workflow.config.json'),JSON.stringify({projectName:'Demo Product'}));
  const base=commit();
  const select=()=>selectScenarios({indexFile:path.join(catalogDir,'index.json'),worktree:dir,base,head:git('rev-parse','HEAD')});
  const home=path.join(dir,'test-home'),memory=path.join(home,'.mono-agent-workflow/design/demo-product/memory.md');
  return {dir,catalogDir,git,base,commit,select,home,memory};
}

test('Mono catalog has exactly six stage contracts, all host text replies and no stored run identities',()=>{
  const catalog=loadCatalog(path.join(source,'index.json'));
  assert.deepEqual([...catalog.stages.keys()],Object.keys(neighbors));assert.equal(catalog.scenarios.size,25);
  // MONO-485 adds the forward-consent chain: discovery/forward-parent, design/forward-grant,
  // tech-evaluation/forward-inherited and forward-stop, handoff/forward-chain.
  const kinds={idea:['main','correction','unclear','defer'],research:['main','question'],discovery:['main','correction','unclear','continuation'],
   design:['main','correction','unclear','continuation','continuation'],'tech-evaluation':['main','correction','unclear','continuation','correction'],handoff:['main','correction','unclear','continuation','continuation']};
  for(const [id,stage] of catalog.stages){
    assert.deepEqual(stage.neighbors,neighbors[id]);assert.equal(stage.scenarios.length,kinds[id].length);
    assert.deepEqual(stage.scenarios.map(p=>catalog.scenarios.get(`${id}/${p.split('/')[1]}`).kind),kinds[id]);
    assert(!stage.files.includes('templates/qa-output.md'));
    for(const common of ['references/owner-dialog.md','scripts/russian-stages.mjs']) assert(stage.files.includes(common));
  }
  for(const scenario of catalog.scenarios.values()){
    assert(scenario.brief.includes('Mono'));assert(scenario.expectedRecords.length);
    assert(scenario.brief.includes('cli/runs.mjs') && scenario.brief.includes('source'),'brief describes the existing neutral test product');
    if(scenario.stage==='idea'){
      assert.equal(scenario.seed,null);
      assert(catalog.stages.get('idea').files.includes('references/brief.md'));
      assert(scenario.expectedRecords.some(rule=>scenario.kind==='unclear'?rule.forbidden==='mono-brief':scenario.kind==='main'?rule.type==='mono-brief'&&rule.count===1&&!rule.optional:rule.type==='mono-brief'&&rule.optional===true&&(rule.count??1)===1),'Idea scenarios require Brief for rich-context main, allow optional Brief for simple projects, and forbid it without consent');
    }
    if(scenario.stage!=='idea')assert(scenario.expectedRecords.some(rule=>rule.type==='mono-brief'&&rule.scope==='project'&&rule.count===1),'later stages require the existing project Brief');
    for(const host of ['claude','codex']){
      assert(scenario.hosts[host].expectedReplies.length);
      assert(scenario.hosts[host].expectedReplies.every(r=>['approval','transition','clarification'].includes(r.role)),'roles are predetermined');
    }
  }
  let ideaSeeds=0;
  for(const [file,bytes] of catalog.files){
    if(!file.endsWith('.json'))continue;
    const text=bytes.toString();assert(!/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.test(text),'no live UUIDs');
    assert(!/\/Users\/|https:\/\/linear\.app\/(?!monotest\/)/.test(text),'no private paths/workspace links');
    if(file.includes(`${path.sep}seeds${path.sep}`)){
      const seed=JSON.parse(text);assert.equal(seed.documents.filter(d=>d.type==='brief').length,1);
      ideaSeeds++;
      const joined=seed.steps.join(' ');
      assert(!joined.includes('idea-gate.mjs'),file+' should not invoke removed idea-gate.mjs');
      assert.match(joined,/CreateDocument/,file);
      assert.match(joined,/PostComment/,file);
    }
    if(file.includes(`${path.sep}seeds${path.sep}`))for(const document of JSON.parse(text).documents ?? []){
      if(document.type==='research'){
        const block=document.content.split('```mono-research\n')[1]?.split('\n```')[0];
        assert(block,'research seed must carry its machine block');
        const record=JSON.parse(block);assert.equal(record.outcome,'not-required');assert.equal(typeof record.interface,'boolean');
      }
    }
  }
  assert.equal(ideaSeeds,8);
});

for(const mode of ['another-head','dirty-execution','unversioned'])test(`suite rejects ${mode} pack before a host`,async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();const selection=f.select();
 let packRoot=f.dir;
 if(mode==='another-head')packRoot=root;
 if(mode==='dirty-execution')write(path.join(f.dir,'skills/idea/SKILL.md'),'uncommitted execution\n');
 if(mode==='unversioned'){packRoot=path.join(f.dir,'scratch');fs.mkdirSync(packRoot);}
 let calls=0;await assert.rejects(()=>runSuite(suiteRequest(f,selection,{packRoot}),async()=>{calls++;return {status:'unverified'};}),/pack (revision|execution|checkout)/);
 assert.equal(calls,0);
});

for(const [file,stage] of [['templates/project.md','idea'],['templates/prd.md','discovery'],['templates/issue.md','handoff'],['templates/tech-spec.md','tech-evaluation'],['references/model-policy.md','research'],['references/landing.md','handoff']])test(`consumed ${file} selects ${stage}`,t=>{
 const f=fixture(t);write(path.join(f.dir,file),'changed contract\n');f.commit();assert(f.select().affected.includes(stage));
});

test('a change confined to the design artifact validator selects Design scenarios', t => {
  const f = fixture(t);
  const file = 'scripts/design-artifacts.mjs';
  write(path.join(f.dir, file), '// Artifact validation changed.\n');
  const head = f.commit();
  const selection = selectScenarios({ indexFile: path.join(source, 'index.json'), worktree: f.dir, base: f.base, head });
  assert.deepEqual(selection.changed, [file]);
  assert.equal(selection.status, 'selected');
  assert.deepEqual(selection.affected, ['design']);
  assert(selection.units.some(unit => unit.target === 'design/approve'));
});

for(const file of ['references/unmapped.md','templates/qa-output.md','skills/qa/SKILL.md'])test(`unmapped ${file} is uncovered, never a zero-item pass`,async t=>{
 const f=fixture(t);write(path.join(f.dir,file),'changed\n');f.commit();const selection=f.select();
 assert.equal(selection.status,'uncovered');assert.deepEqual(selection.uncovered,[file]);
 const result=await runSuite(suiteRequest(f,selection),()=>{throw new Error('uncovered must not start a host');});
 assert.equal(result.status,'unverified');assert.equal(result.reason,'uncovered selection');assert.deepEqual(result.uncovered,[file]);
 assert.equal(json(path.join(f.dir,'run/suite-result.json')).status,'unverified');
});

test('Design memory seed passes real design gate with repository prefix and archived PNG',async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/design/SKILL.md'),'changed\n');f.commit();
 const previous=process.env.HOME;
 process.env.HOME=path.join(f.dir,'claude-profile');fs.mkdirSync(process.env.HOME);
 t.after(()=>{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;});
 const designMemoryFile={claude:path.join(process.env.HOME,path.relative(f.home,f.memory)),codex:f.memory};
 const design=new Set();let other=0;
 const checker=fs.mkdtempSync(path.join(os.tmpdir(),'mono-suite-design-check-'));t.after(()=>fs.rmSync(checker,{recursive:true,force:true}));
 const dump=path.join(checker,'dump');
 fs.cpSync(path.join(root,'scripts/fixtures/design-gate/valid'),dump,{recursive:true});
 // Design archive resolves the repository from the config's parent .agents directory.
 const repoConfig=path.join(f.dir,'.agents/mono-workflow.config.json');
 const result=await runSuite(suiteRequest(f,f.select(),{paper:{fileIds:['fixture','second-fixture'],command:'paper',args:['mcp']},designMemoryFile}),async request=>{
  if(request.context.entryStage==='design'){
   assert.equal(request.designHome,request.host==='codex'?f.home:undefined);
   const memory=designMemoryFile[request.host],archive=path.join(path.dirname(memory),'approved');
   const checkMemory=(firstLine,expected)=>{
    write(memory,firstLine+'\n');
    const designRoot=path.dirname(path.dirname(memory));
    const checked=checkDesignDump(dump,json(repoConfig),path.dirname(path.dirname(repoConfig)),designRoot);
    if(expected==='pass')assert.equal(checked.code,'pass',JSON.stringify(checked));
    else assert.equal(checked.code,'stale-images',JSON.stringify(checked));
   };
   design.add(request.host);const guard=json(request.mcpServers.paper.args[1]);assert.deepEqual(guard.fileIds,['fixture','second-fixture']);assert(request.scenario.prompt.includes('["fixture","second-fixture"]'));assert.deepEqual(request.writableRoots,[path.dirname(memory),archive,guard.exportRunDir]);assert(fs.statSync(guard.exportRunDir).isDirectory());assert(!request.scenario.prompt.includes('собирает оркестратор'));assert(!request.scenario.prompt.includes('не переноси'));assert(request.scenario.prompt.includes('PNG и JSON'));
   assert(request.scenario.expectedReplies.every(r=>r.stage==='design'&&!r.asksStart));
   fs.cpSync(path.join(dump,'approved'),path.join(archive,'11111111-1111-1111-1111-111111111111'),{recursive:true});
   checkMemory(request.cwd,'stale-images');
   const seeded=JSON.parse(request.scenario.prompt.match(/Посей память: (.+?)\. Не меняй owner-taste/)[1]);
   assert.equal(seeded.fileId,'fixture');checkMemory(seeded.firstLine,'pass');
   checkMemory(json(path.join(f.catalogDir,'seeds/prd-design.json')).designMemory.firstLine.replace('<absolute-test-product-cwd>',request.cwd),'pass');
  }else{other++;assert(!request.writableRoots?.length);}
  write(request.context.projectFile,JSON.stringify(runProject(request)));return passedStage(request);
 });
 assert.equal(result.status,'passed',JSON.stringify(result));assert.deepEqual([...design].sort(),['claude','codex']);assert(other);
});
for(const outside of [false,true])test('Codex Design uses only the test archive, outside='+outside,async t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
 const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,purpose:'release'});
 selection.hosts=['codex'];selection.expectedItems=selection.expectedItems.filter(i=>i.host==='codex');
 const memory=outside?path.join(f.dir,'elsewhere/memory.md'):f.memory;
 const config=path.join(f.dir,'.agents/mono-workflow.config.json');
 const dump=path.join(f.dir,'dump');fs.cpSync(path.join(root,'scripts/fixtures/design-gate/valid'),dump,{recursive:true});
 const request=suiteRequest(f,selection,{cwd:f.dir+'/',releaseStartReason:'Isolated Design archive check',designMemoryFile:{codex:memory},paper:{fileIds:['fixture','main'],command:'paper',args:[]}});
 const stages=[];
 const result=await runSuite(request,async r=>{
  if(stages.length||r.context.entryStage==='design')stages.push(r);
  write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);
 });
 const [stage]=stages;
 if(outside){
  assert.equal(stage,undefined);assert.equal(result.status,'failed');
  assert.match(result.results.find(item=>item.scenario==='design/approve').result.reason,/designMemoryFile/);
  assert(!fs.existsSync(path.dirname(memory)));return;
 }
 assert.equal(result.status,'passed',JSON.stringify(result.items));
 assert.deepEqual(stages.map(r=>r.context.entryStage),['design','tech-evaluation','handoff']);
 assert.equal(stage.designHome,f.home);
 assert(stage.scenario.prompt.includes('Репозиторий: '+f.dir+'"'));
 const authFile=path.join(f.dir,'fixture.json');write(authFile,'{}');
 fs.mkdirSync(stage.outputDir);
 const probe=path.join(f.dir,'probe.mjs');
 write(probe,"console.log(JSON.stringify([process.env.HOME,process.env.CODEX_HOME]));process.exit(1);");
 await assert.rejects(runCodex({...stage,authFile,binary:{command:process.execPath,args:[probe]}}),/setup failed/);
 assert.deepEqual(json(path.join(stage.outputDir,'setup.log')),[f.home,path.join(stage.outputDir,'codex-home')]);
 const project='11111111-1111-1111-1111-111111111111';
 const install=home=>{
  const product=path.join(home,'.mono-agent-workflow/design/demo-product');
  write(path.join(product,'memory.md'),'Репозиторий: '+f.dir+'\n');
  const archive=path.join(product,'approved',project);
  fs.cpSync(path.join(dump,'approved'),archive,{recursive:true});return archive;
 };
 const previous=process.env.HOME;
 try{
  process.env.HOME=path.join(f.dir,'other-profile');const other=install(process.env.HOME);
  const check=r=>{
   if(r.host==='codex'){
    if(!r.designHome||r.designHome===process.env.HOME)throw new Error('codex designHome must be isolated');
    const res=checkDesignDump(dump,json(config),path.dirname(path.dirname(config)),path.join(r.designHome,'.mono-agent-workflow/design'));
    if(!res.ok)throw new Error(`${res.code}: ${res.detail??''}`);
    return res;
   }
   const res=checkDesignDump(dump,json(config),path.dirname(path.dirname(config)));
   if(!res.ok)throw new Error(`${res.code}: ${res.detail??''}`);
   return res;
  };
  assert.throws(()=>check({host:'codex'}),/designHome/);
  assert.throws(()=>check({host:'codex',designHome:process.env.HOME}),/designHome/);
  for(const r of stages)assert.throws(()=>check(r),/stale-images.*архива нет/);
  const linked=path.join(path.dirname(memory),'approved',project);
  fs.symlinkSync(other,linked);
  assert.throws(()=>check(stage),/stale-images.*архив изменился/);
  fs.unlinkSync(linked);
  const archive=install(f.home);
  for(const r of stages)check(r);
  fs.unlinkSync(path.join(archive,fs.readdirSync(archive)[0],'01-screen.png'));
  for(const r of stages)assert.throws(()=>check(r),/stale-images.*архив изменился/);
  check({...stage,host:'claude'});
 }finally{if(previous===undefined)delete process.env.HOME;else process.env.HOME=previous;}
});

for (const fileIds of [['sandbox'],['sandbox','sandbox'],['sandbox','main']]) test(`main-file scenario requires an independent allowed main file: ${fileIds.join(',')}`,async t=>{
 const f=fixture(t);
 write(path.join(f.catalogDir,'index.json'),fs.readFileSync(path.join(source,'index.json')));
 write(path.join(f.dir,'skills/design/SKILL.md'),'main-file scenario change\n');f.commit();
 const selection=f.select(),unit=selection.units.find(u=>u.target==='design/main-file');
 assert(unit,'new Design scenario selected from committed catalog');selection.units=[unit];selection.hosts=['codex'];
 selection.expectedItems=selection.expectedItems.filter(i=>i.unit===unit.id&&i.host==='codex');
 let calls=0;
 const result=await runSuite(suiteRequest(f,selection,{paper:{fileIds,command:'never-spawn',args:[]},designMemoryFile:f.memory}),async request=>{
  calls++;assert(request.seed.prompt.includes('mainFileId'));assert(request.seed.prompt.includes(JSON.stringify(f.memory)),'setup must know the actual memory output path');assert(request.seed.prompt.includes('"mainFileId": "main"'));
  assert(request.seed.prompt.includes('Подготовь только синтетическую память'));
  assert(!request.scenario.prompt.includes('Посей память:'));
  assert(request.scenario.prompt.includes('Подготовленная память:'));
  write(request.context.projectFile,JSON.stringify(runProject(request)));return passedStage(request);
 });
 const valid=fileIds.length===2&&fileIds[0]!==fileIds[1];
 assert.equal(calls,valid?1:0);assert.equal(result.status,valid?'passed':'failed',JSON.stringify(result));
 if(!valid)assert(result.results[0].result.reason.includes('distinct sandbox and main fileIds'));
});

test('pack revision is checked again after a host and before later stages',async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();let calls=0;
 const result=await runSuite(suiteRequest(f,f.select()),async request=>{
  calls++;write(request.context.projectFile,JSON.stringify(runProject(request)));f.git('commit','--allow-empty','-qm','another revision');return passedStage(request);
 });
 assert.equal(calls,1);assert.equal(result.status,'failed');assert(result.results.every(r=>r.result.reason.includes('pack revision')));
});

test('seed route is isolated from the following stage before any real stage runs',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());let checked=0;
  await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'seed-route',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,
    mcpServers:{monotest:{url:'https://example.test/mcp'}},paper:{fileIds:['fixture'],command:'paper',args:['mcp']},designMemoryFile:f.memory},async request=>{
      assert(!request.scenario.prompt.includes('Маршрут этого касания: next='),'following stage is not this touch route');
      assert(request.scenario.brief.includes('cli/runs.mjs'));assert(request.scenario.brief.includes('source'));
      if(request.seed){
        assert(!request.seed.prompt.includes('followingStage'),'seed does not see the outgoing stage');
        if(request.seed.expectedStage){
          checked++;assert(request.seed.prompt.includes(`next=${request.seed.expectedStage} by=owner`),'seed record preserved verbatim');
          assert.equal(request.seed.expectedStage,request.context.entryStage);
          assert(request.seed.dumpDir.startsWith(request.cwd+path.sep));
        }
      }
      write(request.context.projectFile,JSON.stringify(request.context.project??{id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'}));return passedStage(request);
    });
  assert(checked>0);
});

test('catalog reply anchors accept the full final message and preserve the exact owner reply',async()=>{
 const {textReply,inheritedTurn}=await import('./skills-owner.mjs');
 const catalog=loadCatalog(path.join(source,'index.json'));
 for(const scenario of catalog.scenarios.values())for(const host of ['claude','codex']){
  const expected=scenario.hosts[host].expectedReplies;
  for(const [i,r] of expected.entries()){
   // MONO-485 forward steps: an inherited step asks nothing; an interjection answers no question.
   if(r.intent==='inherited'){assert.doesNotThrow(()=>inheritedTurn(r,[...r.summary,...r.response.anchors.map(a=>Array.isArray(a)?a[0]:a)].join('\n')));continue;}
   if(r.intent==='interject'){assert.equal(textReply({expectedReplies:expected},r.summary.join('\n')+' сверена.',i),r.reply);continue;}
   const question=typeof r.question==='string'?r.question:r.question.anchors.map(a=>Array.isArray(a)?a[0]:a).join(' ')+'?';
   const shown=r.summary.join('\n')+'\nМоя позиция по '+scenario.stage+'.\nКак поступим: '+question;
   assert.equal(textReply({expectedReplies:expected},shown,i),r.reply);
   assert.throws(()=>textReply({expectedReplies:expected},'Другой итог без вопроса',i),/question|summary/);
  }
 }
});

test('stage-only diff selects all own scenarios and only main paths of every declared neighbor',t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/discovery/SKILL.md'),'changed\n');f.commit();
  const selected=f.select();assert.deepEqual(selected.affected,['discovery']);
  assert.deepEqual(selected.selected.map(s=>s.scenario).sort(),['discovery/approve','discovery/correction','discovery/empty','research/approve','design/approve','tech-evaluation/approve','handoff/approve'].sort());
  assert.deepEqual(selected.units[0].scenarios,['research/approve','discovery/approve','design/approve']);
  assert(selected.expectedItems.every(i=>i.source==='scenario'));
});

test('shared owner-dialog change selects all scenarios of all six stages (AE4)',t=>{
  const f=fixture(t);write(path.join(f.dir,'references/owner-dialog.md'),'changed\n');f.commit();
  const selected=f.select();assert.deepEqual(selected.affected,Object.keys(neighbors));assert.equal(selected.selected.length,18);
});

test('unrelated QA template does not select stage behavior',t=>{
  const f=fixture(t);write(path.join(f.dir,'templates/qa-output.md'),'changed\n');f.commit();
  assert.deepEqual(f.select().expectedItems,[]);
});

test('deleted scenario is refused even if index replaces it with another well-shaped scenario',t=>{
  const f=fixture(t), indexFile=path.join(f.catalogDir,'index.json'), index=json(indexFile);
  fs.renameSync(path.join(f.catalogDir,'idea/empty'),path.join(f.catalogDir,'idea/refuse'));
  const file=path.join(f.catalogDir,'idea/refuse/scenario.json'), scenario=json(file);scenario.id='refuse';fs.writeFileSync(file,JSON.stringify(scenario));
  index.stages[0].scenarios[2]='idea/refuse/scenario.json';fs.writeFileSync(indexFile,JSON.stringify(index));f.commit();
  assert.throws(f.select,/removed scenario: idea\/empty/);
});

test('missing reply, missing seed and escaped paths cannot produce a valid catalog',t=>{
  const f=fixture(t), file=path.join(f.catalogDir,'design/approve/scenario.json'), original=fs.readFileSync(file);
  let scenario=json(file);scenario.hosts.codex.expectedReplies=[];fs.writeFileSync(file,JSON.stringify(scenario));
  assert.throws(()=>loadCatalog(path.join(f.catalogDir,'index.json')),/expectedReplies/);
  fs.writeFileSync(file,original);scenario=json(file);scenario.seed='../outside.json';fs.writeFileSync(file,JSON.stringify(scenario));
  assert.throws(()=>loadCatalog(path.join(f.catalogDir,'index.json')),/invalid path/);
  fs.writeFileSync(file,original);fs.rmSync(path.join(f.catalogDir,'seeds/prd-design.json'));
  assert.throws(()=>loadCatalog(path.join(f.catalogDir,'index.json')),/ENOENT/);
});

test('CLI writes an exclusive expected list and accepts an alternate catalog location',t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const request=path.join(f.dir,'request.json'), output=path.join(f.dir,'selection.json');
  fs.writeFileSync(request,JSON.stringify({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,head:'HEAD',output}));
  execFileSync(process.execPath,[path.join(root,'scripts/skills-select.mjs'),request],{stdio:'pipe'});
  assert(json(output).expectedItems.length);assert.throws(()=>saveSelection(output,f.select()),/EEXIST/);
  assert.throws(()=>execFileSync(process.execPath,[path.join(root,'scripts/skills-select.mjs'),request],{stdio:'pipe'}));
});

test('suite persists expectations before calls and shares one read-back project through a short chain in both hosts',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/discovery/SKILL.md'),'changed\n');
  write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selection=f.select(), selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);
  const outputDir=path.join(f.dir,'run'), cwd=path.join(f.dir,'workspace'), calls=[];fs.mkdirSync(cwd);
  fs.cpSync(path.join(f.dir,'.agents'),path.join(cwd,'.agents'),{recursive:true});
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'fixture',outputDir,cwd,packRoot:f.dir,
    mcpServers:{monotest:{url:'https://example.test/mcp'}},paper:{fileIds:['test-file'],command:'paper',args:['mcp']},designMemoryFile:f.memory},async request=>{
    assert.deepEqual(json(path.join(outputDir,'expected-items.json')),selection.expectedItems);
    assert.equal(request.idleMs,20000);assert.equal(request.timeoutMs,1800000);assert(request.maxTurns>request.scenario.expectedReplies.length);
    assert.equal(request.workspaceProof.equals,'Mono Test');assert(request.scenario.prompt.includes('имитированным владельцем'));
    assert.equal(request.scenario.expectedWindows,undefined);
    assert(request.scenario.expectedReplies.every(r=>r.stage===request.context.entryStage));
    const relative=path.relative(cwd,request.context.projectFile);
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative),'model manifest must be writable under cwd, independent of outputDir');
    assert(!fs.existsSync(request.context.projectFile),'each stage must write its own manifest');
    if(request.context.project)assert.equal(request.context.project.name,request.context.projectName);
    write(request.context.projectFile,JSON.stringify(request.context.project ?? {id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'}));
    if(request.mcpServers.paper){
      const guard=json(request.mcpServers.paper.args[1]);assert.deepEqual(guard.fileIds,['test-file']);
      assert(request.scenario.prompt.includes('test-file'));assert(/рабочий файл/i.test(request.scenario.prompt));
    }
    calls.push(request);return passedStage(request);
  });
  assert.equal(result.status,'passed');assert.equal(calls.length,selection.expectedItems.length);
  for(const call of calls)assert.deepEqual(json(call.outputDir+'-project.json'),json(call.context.projectFile),'copy the model-written manifest into results');
  for(const host of ['claude','codex']){
    const chain=calls.filter(c=>c.host===host&&c.context.projectName.endsWith('discovery-approve'));
    assert.equal(chain.length,3);assert.equal(chain[0].context.project,null);assert.equal(chain[1].context.project.id,chain[2].context.project.id);
  }
});

for(const field of ['id','name','url','missing-proof'])test(`the first seeded stage rejects a changed ${field} before its chain continues`,async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selection=f.select();selection.units=selection.units.filter(u=>u.id==='tech-evaluation-approve');selection.expectedItems=selection.expectedItems.filter(i=>i.unit==='tech-evaluation-approve');
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);let calls=0;
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'identity-'+field,outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
    calls++;const project=runProject(request),observed={...project};
    if(request.seed&&field!=='missing-proof')observed[field]={id:'00000000-0000-4000-8000-000000000002',name:'another-project',url:'https://linear.app/monotest/project/another'}[field];
    write(request.context.projectFile,JSON.stringify(observed));return field==='missing-proof'?{status:'passed'}:passedStage(request);
  });
  assert.equal(result.status,'failed',field);assert.equal(calls,2,'only first stage in each host runs');
  assert(result.results.every(r=>r.status==='failed'));
  assert(result.items.filter(i=>i.scenario!=='discovery/approve').every(i=>i.status==='unverified'));
});

test('seed and every chain stage accept identical identity fields in any JSON key order',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selection=f.select();selection.units=selection.units.filter(u=>u.id==='tech-evaluation-approve');selection.expectedItems=selection.expectedItems.filter(i=>i.unit==='tech-evaluation-approve');
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);let calls=0;
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'key-order',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
    calls++;const p=runProject(request),observed=request.seed?{url:p.url,name:p.name,id:p.id}:{name:p.name,id:p.id,url:p.url};
    write(request.context.projectFile,JSON.stringify(observed));return passedStage(request);
  });
  assert.equal(result.status,'passed',JSON.stringify(result));assert.equal(calls,6);
});

test('a stage that omits its manifest cannot reuse the previous stage read-back',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());
  let calls=0;
  const outputDir=path.join(f.dir,'run');
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'missing-manifest',outputDir,cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
    calls++;
    if(calls!==2)write(request.context.projectFile,JSON.stringify(request.context.project??{id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'}));
    return passedStage(request);
  });
  assert.equal(result.status,'failed');
  const failed=result.results.find(r=>r.status==='failed');assert.equal(failed.scenario,'research/approve');assert.match(failed.result.reason,/ENOENT/);
  assert.equal(calls,f.select().expectedItems.length,'other hosts and units continue');
  assert.deepEqual(json(path.join(outputDir,'suite-result.json')),result);
});

test('a failed chain stage leaves all later expected items unverified, not dropped',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'failed',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async()=>({status:'failed'}));
  assert.equal(result.status,'failed');assert(result.items.some(i=>i.scenario==='research/approve'&&i.status==='unverified'));
});

test('empty Idea needs no project, approved correction and the Idea chain require a manifest',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'no-project',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
    assert(!request.seed,'Idea starts without seed');return {status:'passed',replies:[{policy:'empty',received:true}]};
  });
  for(const host of ['claude','codex']){
    assert.equal(result.items.find(i=>i.unit==='idea-empty'&&i.host===host).status,'passed','empty Idea correctly creates no project');
    assert.equal(result.items.find(i=>i.unit==='idea-correction'&&i.host===host).status,'failed','approved standalone correction requires its expected project');
    assert.equal(result.items.find(i=>i.unit==='idea-approve'&&i.scenario==='idea/approve'&&i.host===host).status,'failed','chain must stop without a project pointer');
    assert.equal(result.items.find(i=>i.unit==='idea-approve'&&i.scenario==='research/approve'&&i.host===host).status,'unverified');
  }
});

for(const kind of ['approve','correction'])for(const manifest of [false,true])test(`standalone Idea ${kind} requires its expected project: manifest ${manifest}`,async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selection=f.select();selection.units=selection.units.filter(u=>u.id===`idea-${kind}`);
  for(const unit of selection.units)unit.scenarios=[`idea/${kind}`];
  selection.expectedItems=selection.expectedItems.filter(i=>i.unit===`idea-${kind}`&&i.scenario===`idea/${kind}`);
  const result=await runSuite(suiteRequest(f,selection),async request=>{
    assert(!request.seed);assert(!request.context.project);
    if(manifest)write(request.context.projectFile,JSON.stringify(runProject(request)));
    return passedStage(request);
  });
  assert.equal(result.items.length,2);
  for(const item of result.items)assert.equal(item.status,manifest?'passed':'failed',`${item.host}: expected project requires a read-back manifest`);
  if(!manifest)assert(result.results.every(r=>/ENOENT/.test(r.result.reason)));
});

test('an incomplete seed stays unverified and leaves its remaining chain unverified',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selection=f.select();selection.units=selection.units.filter(u=>u.id==='tech-evaluation-approve');selection.expectedItems=selection.expectedItems.filter(i=>i.unit==='tech-evaluation-approve');
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'seed-incomplete',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>request.seed?{status:'unverified',reason:'seed not completed'}:{status:'passed'});
  assert.equal(result.status,'unverified');
  assert(result.results.some(r=>r.result.reason==='seed not completed'));
  assert(result.items.every(i=>i.status==='unverified'),'no incomplete chain item becomes green or a violation');
});

test('suite rejects changed catalog and missing Paper file list before the first host',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/discovery/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());
  const request={selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'reject',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir};
  const missing=await runSuite(request,async r=>{assert.notEqual(r.context.entryStage,'design');write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);});
  assert.equal(missing.status,'failed');assert(missing.results.some(r=>/fileId/.test(r.result.reason??'')));assert.deepEqual(json(path.join(request.outputDir,'suite-result.json')),missing);
  await assert.rejects(()=>runSuite({...request,workspaceProof:{tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Wrong Space'}},()=>{throw new Error('must not run');}),/workspace proof/);
  fs.appendFileSync(path.join(f.catalogDir,'design/approve/rubric.md'),'changed\n');
  await assert.rejects(()=>runSuite(request),/catalog changed/);
});

test('regression(astra-r1 #10): runSuite accepts pinned new-set GetCurrentUser workspace proof and rejects unpinned proofs',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const baseSel=f.select();
  const selection={...baseSel,hosts:['codex'],expectedItems:baseSel.expectedItems.filter(i=>i.host==='codex')};
  const baseReq=suiteRequest(f,selection);
  const newProof={tool:'mcp__monotest__GetCurrentUser',input:{select:{organization:true}},path:['user','organization','name'],equals:'Mono Test'};
  const seenProofs=[];
  const ok=await runSuite({...baseReq,workspaceProof:newProof},async r=>{
    seenProofs.push(r.workspaceProof);
    write(r.context.projectFile,JSON.stringify(runProject(r)));
    return passedStage(r);
  });
  assert.equal(ok.status,'passed',JSON.stringify(ok));
  assert(seenProofs.length>0&&seenProofs.every(p=>p.tool==='mcp__monotest__GetCurrentUser'&&p.input?.select?.organization===true));
  // Missing select.organization or wrong path/equals MUST be rejected before launching any host.
  for(const badProof of [
    {tool:'mcp__monotest__GetCurrentUser',input:{},path:['user','organization','name'],equals:'Mono Test'},
    {tool:'mcp__monotest__GetCurrentUser',input:{select:{organization:true}},path:['name'],equals:'Mono Test'},
    {tool:'mcp__monotest__GetCurrentUser',input:{select:{organization:true}},path:['user','organization','name'],equals:'Prod Space'},
    {tool:'mcp__monotest__SearchEntities',input:{},path:['user','organization','name'],equals:'Mono Test'},
  ]){
    await assert.rejects(()=>runSuite({...baseReq,workspaceProof:badProof},()=>{throw new Error('must not run');}),/workspace proof/);
  }
});

test('a replaced project manifest cannot send the next stage to another project',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'project',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
    write(request.context.projectFile,JSON.stringify({id:'00000000-0000-4000-8000-000000000001',name:'foreign-project',url:'https://linear.app/monotest/project/foreign'}));return passedStage(request);
  });
  assert.equal(result.status,'failed');assert(result.results.every(r=>r.result.reason.includes('invalid run project read-back manifest')));
  assert(result.items.filter(i=>i.unit==='idea-approve'&&i.scenario==='research/approve').every(i=>i.status==='unverified'),'never enter next stage on a foreign project');
});

test('bad manifests and host errors fail only their chain and always persist the suite result',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const selection=f.select(),selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,selection);
  const failures=[['short-id','P-MON-40'],['malformed',null],['replaced-id','00000000-0000-4000-8000-000000000002'],['host-error',null]];
  for(const [mode,id] of failures){
    const outputDir=path.join(f.dir,mode),calls=[];
    const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:mode,outputDir,cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}}},async request=>{
      calls.push(request);
      const project=request.context.project??{id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'};
      const bad=request.host==='claude'&&request.context.projectName.endsWith('idea-approve')&&(mode!=='replaced-id'||request.context.project);
      if(bad&&mode==='host-error')throw new Error('fixture host crashed');
      write(request.context.projectFile,bad&&mode==='malformed'?'{':JSON.stringify(bad?{...project,id}:project));return passedStage(request);
    });
    assert.equal(result.status,'failed',mode);assert.deepEqual(json(path.join(outputDir,'suite-result.json')),result);
    const failed=result.results.filter(r=>r.status==='failed');assert.equal(failed.length,1,mode);
    assert.match(failed[0].result.reason,mode==='short-id'?/invalid run project read-back manifest/:mode==='replaced-id'?/chain changed its run project/:mode==='host-error'?/fixture host crashed/:/JSON|property/,mode);
    if(mode!=='replaced-id')assert(result.items.some(i=>i.unit==='idea-approve'&&i.host==='claude'&&i.scenario==='research/approve'&&i.status==='unverified'),mode);
    assert(result.items.filter(i=>i.host==='codex'||i.unit!=='idea-approve').every(i=>i.status==='passed'),mode);
    assert.equal(calls.length,selection.expectedItems.length-(mode==='replaced-id'?0:1),mode);
  }
});

test('stage and seed prompts request RetrieveEntities project UUID and seed only its available recipe',async t=>{
  const f=fixture(t,'path-with-PRD');write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed\n');f.commit();
  const selectionFile=path.join(f.dir,'selection.json');saveSelection(selectionFile,f.select());const calls=[];
  const result=await runSuite({selectionFile,indexFile:path.join(f.catalogDir,'index.json'),runId:'seed-data',outputDir:path.join(f.dir,'run'),cwd:f.dir,packRoot:f.dir,mcpServers:{monotest:{url:'https://example.test/mcp'}},paper:{fileIds:['fixture'],command:'paper',args:['mcp']},designMemoryFile:f.memory},async request=>{
    calls.push(request);write(request.context.projectFile,JSON.stringify(request.context.project??{id:'00000000-0000-4000-8000-000000000001',name:request.context.projectName,url:'https://linear.app/monotest/project/fixture'}));return passedStage(request);
  });
  assert.equal(result.status,'passed');
  await t.test('manifest UUID',()=>{
    for(const call of calls){
      assert(!/\bundefined\b/.test(call.scenario.prompt));if(call.seed)assert(!/\bundefined\b/.test(call.seed.prompt));
      assert.match(call.scenario.prompt,/полный UUID проекта из RetrieveEntities/,'manifest id comes from the UUID field');
      if(call.seed)assert.match(call.seed.prompt,/полный UUID проекта из RetrieveEntities/,'seed manifest uses the UUID too');
    }
  });
  await t.test('seed without PRD',()=>{
    const roots=[...new Set([f.dir,fs.realpathSync(f.dir)])];
    for(const call of calls)if(call.seed&&!call.seed.expectedStage){
      const prompt=roots.reduce((text,prefix)=>text.replaceAll(prefix,'<root>'),call.seed.prompt);
      assert(!/prdApprovalTemplate|PRD|prd\.json/.test(prompt),'a seed without PRD does not request one');
    }
  });
  assert(calls.some(c=>c.context.projectName.endsWith('tech-evaluation-approve')&&c.context.entryStage==='discovery'&&c.seed&&!c.seed.expectedStage),'exercise research-only seed before Discovery in Tech Evaluation chain');
  assert(calls.some(c=>c.seed?.expectedStage&&c.seed.prompt.includes('prdApprovalTemplate')),'PRD seeds retain verbatim route instructions');
});

test('Paper guard rejects missing/foreign file ids and forbidden actions before MCP forwarding',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-paper-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const log=path.join(dir,'forwarded.jsonl'), fake=path.join(dir,'fake.mjs');
  write(fake,`import fs from 'node:fs';import readline from 'node:readline';
    const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{const m=JSON.parse(line);let result={};
    if(m.method==='tools/list')result={tools:[{name:'get_basic_info',inputSchema:{properties:{fileId:{type:'string'}},required:[]}},{name:'archive_resources',inputSchema:{properties:{fileId:{type:'string'}}}},{name:'list_resources',inputSchema:{properties:{}}},{name:'get_guide',inputSchema:{properties:{topic:{type:'string'}},required:['topic'],additionalProperties:false}}]};
    if(m.method==='tools/call'){fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(m)+'\\n');result={content:[{type:'text',text:'ok'}]};if(m.params.name==='get_guide'&&Object.hasOwn(m.params.arguments,'fileId'))result.isError=true;}
    if(m.id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`);
  const request=path.join(dir,'request.json');write(request,JSON.stringify({fileIds:['test-file','second-test-file'],command:process.execPath,args:[fake],log:path.join(dir,'guard.log')}));
  const child=spawn(process.execPath,[path.join(source,'paper-guard.mjs'),request],{stdio:['pipe','pipe','pipe']});
  t.after(()=>child.kill('SIGTERM'));
  const lines=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let id=0;
  const call=async(method,params)=>{
    const callId=++id;child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:callId,method,params})+'\n');
    const next=await lines.next();assert(!next.done);const value=JSON.parse(next.value);assert.equal(value.id,callId);return value;
  };
  await call('initialize',{});const listed=await call('tools/list',{});
  assert.deepEqual(listed.result.tools.map(t=>t.name),['get_basic_info','get_guide']);assert(listed.result.tools.every(t=>t.inputSchema.required.includes('fileId')));assert(listed.result.tools[1].inputSchema.properties.fileId);
  for(const args of [{},{fileId:'foreign-file'},{fileId:['test-file']},{fileId:'test-file '}])assert((await call('tools/call',{name:'get_basic_info',arguments:args})).result.isError);
  assert((await call('tools/call',{name:'archive_resources',arguments:{fileId:'test-file'}})).result.isError);
  assert((await call('tools/call',{name:'unknown_tool',arguments:{fileId:'test-file'}})).result.isError);
  assert((await call('resources/read',{uri:'foreign'})).result.isError);
  assert(!(await call('tools/call',{name:'get_basic_info',arguments:{fileId:'test-file'}})).result.isError);
  assert(!(await call('tools/call',{name:'get_basic_info',arguments:{fileId:'second-test-file'}})).result.isError);
  assert((await call('tools/call',{name:'get_guide',arguments:{topic:'paper-mcp-instructions'}})).result.isError);
  assert(!(await call('tools/call',{name:'get_guide',arguments:{fileId:'test-file',topic:'paper-mcp-instructions'}})).result.isError);
  child.stdin.end();await new Promise((resolve,reject)=>{child.on('close',code=>code===0?resolve():reject(new Error(`guard exit ${code}`)));child.on('error',reject);});
  const forwarded=fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);assert.equal(forwarded.length,3);assert.equal(forwarded[0].params.arguments.fileId,'test-file');assert.equal(forwarded[1].params.arguments.fileId,'second-test-file');assert.deepEqual(forwarded[2].params.arguments,{topic:'paper-mcp-instructions'});
});

for(const fileIds of [undefined,[],[''],['test-file',null],'test-file'])test(`Paper guard refuses invalid file list before starting MCP: ${JSON.stringify(fileIds)}`,t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-paper-list-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const sentinel=path.join(dir,'spawned'),fake=path.join(dir,'fake.mjs');
 write(fake,`import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(sentinel)},'spawned');`);
 const request=path.join(dir,'request.json');write(request,JSON.stringify({fileIds,command:process.execPath,args:[fake],log:path.join(dir,'guard.log')}));
 const result=spawnSync(process.execPath,[path.join(source,'paper-guard.mjs'),request],{encoding:'utf8'});
 assert.equal(result.status,1);assert.match(result.stderr,/nonempty fileIds/);assert(!fs.existsSync(sentinel));
});



test('continue5 missing manifest paths never become an instruction to write undefined',()=>{
 const common={scenario:{stage:'idea',brief:'Mono',prompt:'Начни.'},projectName:'monotest-fixture',packRoot:root,productName:'Mono',skillPrefix:'mono'};
 assert.throws(()=>scenarioPrompt(common),/projectFile/);
 assert.throws(()=>scenarioPrompt({...common,projectFile:'/tmp/project.json',seed:{steps:['seed']}}),/seedProjectFile/);
});

test('continue5 zero selection is not-required in saved suite and CLI, with exit zero',async t=>{
 const f=fixture(t);write(path.join(f.dir,'unrelated.txt'),'outside stages');f.commit();
 const selection=f.select();assert.equal(selection.status,'not-required');assert.equal(selection.expectedItems.length,0);
 const request=suiteRequest(f,selection);let calls=0;
 const result=await runSuite(request,()=>{calls++;throw Error('no host');});
 assert.equal(calls,0);assert.equal(result.status,'not-required');assert.deepEqual(json(path.join(request.outputDir,'suite-result.json')),result);
 const requestFile=path.join(f.dir,'cli-request.json');write(requestFile,JSON.stringify({...request,outputDir:path.join(f.dir,'cli-output')}));
 const stdout=execFileSync(process.execPath,[path.join(root,'scripts/skills-suite.mjs'),requestFile],{encoding:'utf8'});
 assert.equal(JSON.parse(stdout).status,'not-required');
});

for(const [file,stages] of [['agents/linear-scout.md',['idea','research','discovery','tech-evaluation']],['agents/code-scout.md',['idea','research','discovery','tech-evaluation','handoff']],['agents/web-scout.md',['idea','research','discovery','tech-evaluation']]])test(`continue5 ${file} selects its launching stages`,t=>{
 const f=fixture(t);write(path.join(f.dir,file),'changed scout');f.commit();
 assert.deepEqual(f.select().affected,stages);
});

test('continue5 Design preparation failures keep completed items and continue other units',async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/design/SKILL.md'),'changed');f.commit();
 const blocker=path.join(f.dir,'memory-blocker');write(blocker,'not a directory');
 const request=suiteRequest(f,f.select(),{paper:{fileIds:['fixture'],command:'paper',args:[]},designMemoryFile:path.join(blocker,'memory.md')});
 const calls=[];const result=await runSuite(request,async r=>{calls.push(r);write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);});
 assert.equal(result.status,'failed');assert.deepEqual(json(path.join(request.outputDir,'suite-result.json')),result);
 assert(result.items.some(i=>i.scenario==='discovery/approve'&&i.status==='passed'));
 assert(result.items.some(i=>i.scenario==='design/approve'&&i.status==='failed'));
 assert(result.items.some(i=>i.unit==='design-approve'&&i.scenario==='handoff/approve'&&i.status==='unverified'));
 assert(calls.some(r=>r.context.entryStage==='tech-evaluation'),'other independent units still run');
});

for(const mode of ['inside','inside-text','inside-lines','inside-uri','outside','symlink','mixed','delete-EPERM','delete-EACCES','delete-EIO','copy-EACCES','copy-size','copy-digest'])test(`continue5 Paper export ${mode} through fake MCP`,async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-export-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const exportDir=path.join(dir,'Downloads'),exportRunDir=path.join(dir,'run');fs.mkdirSync(exportDir);fs.mkdirSync(exportRunDir);
 const good=path.join(exportDir,'art #board.png'),foreign=path.join(dir,'foreign.png'),sentinel=path.join(exportDir,'untouched.png');
 write(good,'PNG');write(foreign,'FOREIGN');write(sentinel,'KEEP');
 const link=path.join(exportDir,'link.png');fs.symlinkSync(foreign,link);
 const files=mode.startsWith('inside')||mode.startsWith('delete-')||mode.startsWith('copy-')?[mode==='inside-uri'?pathToFileURL(good).href:good]:mode==='outside'?[foreign]:mode==='symlink'?[link]:[good,foreign];
 const fake=path.join(dir,'fake.mjs');write(fake,`import readline from 'node:readline';readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);const result=m.method==='tools/list'?{tools:[{name:'export',inputSchema:{properties:{fileId:{type:'string'}}}}]}:{structuredContent:{files:${JSON.stringify(files)}},content:[{type:'text',text:${JSON.stringify(mode==='inside-text'?'Exported: `'+good+'`':mode==='inside-lines'?good+'\n'+good:JSON.stringify({files}))}}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));});`);
 const config=path.join(dir,'guard.json');write(config,JSON.stringify({fileIds:['test'],command:process.execPath,args:[fake],log:path.join(dir,'guard.log'),exportDir,exportRunDir}));
 const preload=path.join(dir,'faults.mjs');
 write(preload,`import fs from 'node:fs';const unlink=fs.unlinkSync,copy=fs.copyFileSync;const source=fs.realpathSync(${JSON.stringify(good)}),mode=${JSON.stringify(mode)};
 fs.unlinkSync=function(file){if(file===source&&mode.startsWith('delete-'))throw Object.assign(new Error('simulated '+mode),{code:mode.slice(7)});return unlink.apply(this,arguments);};
 fs.copyFileSync=function(file,destination){if(file===source&&mode==='copy-EACCES')throw Object.assign(new Error('simulated copy EACCES'),{code:'EACCES'});const result=copy.apply(this,arguments);if(file===source&&mode==='copy-size')fs.appendFileSync(destination,'extra');if(file===source&&mode==='copy-digest')fs.writeFileSync(destination,'BAD');return result;};`);
 const child=spawn(process.execPath,['--import',preload,path.join(source,'paper-guard.mjs'),config],{stdio:['pipe','pipe','pipe']});t.after(()=>child.kill('SIGTERM'));
 const closed=new Promise(resolve=>child.on('close',resolve));const lines=readline.createInterface({input:child.stdout})[Symbol.asyncIterator]();
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n');await lines.next();
 child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'export',arguments:{fileId:'test'}}})+'\n');
 const line=await lines.next();assert(!line.done,'guard must return an export result or explicit error');const result=JSON.parse(line.value).result;
 if(mode.startsWith('inside')||['delete-EPERM','delete-EACCES'].includes(mode)){
  assert(!result.isError,JSON.stringify(result));const moved=result.structuredContent.files[0],file=mode==='inside-uri'?fileURLToPath(moved):moved;assert(file.startsWith(exportRunDir+path.sep));assert.equal(fs.readFileSync(file,'utf8'),'PNG');assert.equal(fs.existsSync(good),mode.startsWith('delete-'));if(mode==='inside-text')assert.equal(result.content[0].text,'Exported: `'+moved+'`');else if(mode==='inside-lines')assert.equal(result.content[0].text,moved+'\n'+moved);else assert.equal(JSON.parse(result.content[0].text).files[0],moved);
 }else if(mode.startsWith('delete-')||mode.startsWith('copy-')){assert(result.isError,'other copy/delete failures must be errors');assert(fs.existsSync(good),'failed verification must preserve the original');}
 else{assert(result.isError,'unexpected export path must be refused');assert(fs.existsSync(good),'validate the whole result before any move');assert.deepEqual(fs.readdirSync(exportRunDir),[]);}
 assert.equal(fs.readFileSync(foreign,'utf8'),'FOREIGN');assert.equal(fs.readFileSync(sentinel,'utf8'),'KEEP');
 child.stdin.end();await closed;
 const leftovers=fs.readFileSync(path.join(dir,'guard.log'),'utf8').trim().split('\n').map(JSON.parse).filter(event=>event.kind==='export-leftover');
 assert.deepEqual(leftovers,['delete-EPERM','delete-EACCES'].includes(mode)?[{kind:'export-leftover',path:fs.realpathSync(good),reason:mode.slice(7)}]:[]);
});

for(const outcome of ['passed','throw'])test(`continue6 suite reports guard export leftovers after Design ${outcome}`,async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/design/SKILL.md'),'changed');f.commit();
 const leftover=path.join(f.dir,'Downloads/retained.png');let calls=0;
 const request=suiteRequest(f,f.select(),{paper:{fileIds:['fixture'],command:'paper',args:[]},designMemoryFile:f.memory});
 const result=await runSuite(request,async run=>{
  if(run.context.entryStage==='design'){
   calls++;const guard=json(run.mcpServers.paper.args[1]);
   write(guard.log,[{kind:'forwarded',tool:'export'},{kind:'export-leftover',path:leftover,reason:'EPERM'},{kind:'export-leftover',path:leftover,reason:'EACCES'}].map(JSON.stringify).join('\n')+'\n');
   if(outcome==='throw')throw Error('host stopped after export');
  }
  write(run.context.projectFile,JSON.stringify(runProject(run)));return passedStage(run);
 });
 assert(calls>0);assert.equal(result.status,outcome==='passed'?'passed':'failed');
 assert.deepEqual(result.exportLeftovers,[leftover]);assert.deepEqual(json(path.join(request.outputDir,'suite-result.json')).exportLeftovers,[leftover]);
});

test('qa.skills config connects another product and binds task expectations before its pass',async t=>{
 const {selectQaScenarios}=await import('./skills-select.mjs');
 const {validateQaConfig}=await import('./qa-recipe.mjs');
 const f=fixture(t),indexFile=path.join(f.catalogDir,'index.json');
 const index=json(indexFile);index.productName='Example Skills';index.skillPrefix='example';write(indexFile,JSON.stringify(index));
 write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
 const config={qa:{mode:'terminal',install:[],start:'node --version',ready:{command:'pwd',identity:'copy'},data:{source:'synthetic',description:'test'},forbiddenActions:['production'],skills:{indexFile:'custom-catalog/index.json',hosts:['codex'],perChange:true}}};
 validateQaConfig(config.qa);
 for(const skills of [{...config.qa.skills,perChange:'false'},{...config.qa.skills,hosts:[]},{...config.qa.skills,hosts:['codex','codex']},{...config.qa.skills,indexFile:''},{...config.qa.skills,unknown:true}])assert.throws(()=>validateQaConfig({...config.qa,skills}),/skills/);
 const args={config,worktree:f.dir,base:f.base,head:f.git('rev-parse','HEAD'),expected:{kind:'behavior',expectedItems:[{id:'C1',source:'task',expectation:'Column visible'}],taskCriteria:['C1']}};
 const taskExpectedFile=path.join(f.dir,'task-expected.json'),output=path.join(f.dir,'selected.json');
 const selection=selectQaScenarios({...args,taskExpectedFile,output});
 assert(selection.expectedItems.length);assert(selection.expectedItems.every(i=>i.source==='scenario'&&i.expectation.includes('codex')));
 const expected=json(taskExpectedFile);assert.deepEqual(expected.expectedItems,[args.expected.expectedItems[0],...selection.expectedItems]);assert.equal(expected.head,selection.head);assert.equal(expected.base,selection.base);
 assert.throws(()=>selectQaScenarios({...args,taskExpectedFile,output}),/EEXIST/);
 config.qa.skills.perChange=false;
 assert.equal(selectQaScenarios(args).expectedItems.length,0);
 assert(selectQaScenarios({...args,purpose:'release'}).expectedItems.length);
 assert(selectQaScenarios({...args,purpose:'acceptance'}).expectedItems.length);
 delete config.qa.skills;assert.equal(selectQaScenarios(args).expectedItems.length,0);
});

test('another product config flows from selected scenarios through suite and unchanged certificate gate',async t=>{
 const {selectQaScenarios}=await import('./skills-select.mjs');
 const {qaDeliveryState}=await import('./qa-gate.mjs');
 const {pinLegacyQaFixtureReports}=await import('./test-fixtures/qa-publication.mjs');
 const f=fixture(t),qaRoot=path.join(f.dir,'host-qa'),indexFile=path.join(f.catalogDir,'index.json');
 const index=json(indexFile);index.productName='Example Skills';index.skillPrefix='example';write(indexFile,JSON.stringify(index));const base=f.commit();
 write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');const head=f.commit();
 const config={projectName:'Example Skills',qa:{mode:'terminal',install:[],start:'node --version',ready:{command:'pwd',identity:'copy'},data:{source:'synthetic',description:'scratch'},forbiddenActions:['production'],skills:{indexFile:'custom-catalog/index.json',hosts:['codex'],perChange:true}}};
 const args={config,worktree:f.dir,base,head,expected:{kind:'behavior',expectedItems:[],taskCriteria:[]}};
 const selection=selectQaScenarios({...args,taskExpectedFile:path.join(f.dir,'task-expected.json')});
 const request=suiteRequest(f,selection);let checked=0;
 const result=await runSuiteWithRecords(request,async r=>{
  const project=runProject(r);write(r.context.projectFile,JSON.stringify(project));return passedStage(r);
 },async()=>{checked++;return {status:'passed',monotestTasks:2,taskIds:['task-1','task-2']};});
 assert.equal(result.status,'passed');assert.equal(checked,selection.expectedItems.length);assert.equal(result.monotestTasks,2);assert(result.durationMs>=0);
 assert(result.results.every(r=>r.host==='codex'&&r.durationMs>=0&&r.monotestTasks===2));
 const issue='EXAMPLE-1',dir=path.join(qaRoot,'qa',issue,head),proof=path.join(dir,'suite-result.json');
 write(proof,JSON.stringify(result));
 const shipCertificate=`mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`;
 const expected={...json(path.join(f.dir,'task-expected.json')),scope:'task',issue,mode:'ship',recipeSource:'config',evidenceRoot:dir,shipCertificate};
 const cert={scope:'task',issue,head,base:selection.base,kind:'behavior',mode:'ship',recipeSource:'config',gateEligible:true,verdict:'passed',items:expected.expectedItems.map(item=>({...item,outcome:'passed',evidence:[proof]}))};
 const flush=()=>{write(path.join(dir,'task-expected.json'),JSON.stringify(expected));write(path.join(dir,'task-report.json'),JSON.stringify({certificate:'mono-qa certificate\n'+JSON.stringify(cert)}));pinLegacyQaFixtureReports(qaRoot);};
 write(path.join(qaRoot,'qa/state.json'),JSON.stringify({tasks:{[issue]:{head,project:null}},projects:{}}));
 write(path.join(qaRoot,'workers.json'),JSON.stringify({[issue]:{issue,risk:'risky'}}));flush();
 const input={root:qaRoot,config,issue,head,shipCertificate};assert.equal(qaDeliveryState(input).state,'passed');
 // Real trace checker: no native response and no live fallback keeps the scenario unverified.
 const native=path.join(f.dir,'incomplete.jsonl');write(native,JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'Что: колонка.\nПринимаем эту идею?'}]}})+'\n');
 const scenario=loadCatalog(indexFile).scenarios.get('idea/approve');
 const check=checkTrace({host:'codex',trace:native,expectedReplies:scenario.hosts.codex.expectedReplies});assert.equal(check.status,'unverified');
 cert.items[0].outcome=check.status;cert.items[0].reason='No background answer or live screenshot';cert.verdict=check.status;flush();
 assert.equal(qaDeliveryState(input).state,'failed');
 cert.kind=expected.kind='no-behavior';delete cert.items;cert.reason='Skill prose';flush();assert.match(qaDeliveryState(input).reason,/scenario.*no-behavior/);
 config.qa.skills.perChange=false;
 assert.deepEqual(selectQaScenarios(args).expectedItems,[]);
});

test('suite stops every remaining host/unit on working Linear write, reports the unfinished scenarios',async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();const selection=f.select();let calls=0;
 const result=await runSuiteWithRecords(suiteRequest(f,selection),async r=>{calls++;write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);},async()=>({status:'failed',stop:true,manualRemoval:['https://linear.app/example/issue/EX-1'],monotestTasks:0}));
 assert.equal(calls,1);assert.equal(result.status,'failed');assert(result.items.slice(1).every(item=>item.status==='unverified'));assert(result.results[0].result.records.manualRemoval.length);
});
for(const condition of ['binding-only','binding-everywhere','failed','other-unverified','dump-capacity','failed-stage','unverified-stage'])test(`design chain continues every unverified and stops real failure: ${condition}`,async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/design/SKILL.md'),'changed\n');f.commit();
 const selection=f.select(),unit=selection.units.find(u=>u.id==='design-approve');assert(unit.scenarios.includes('design/approve'));assert(unit.scenarios.includes('handoff/approve'));
 selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=selection.expectedItems.filter(i=>i.unit===unit.id&&i.host==='codex');
 const request=suiteRequest(f,selection,{paper:{fileIds:['fixture'],command:'paper',args:['mcp']},designMemoryFile:f.memory}),calls=[];
 const result=await runSuiteWithRecords(request,async r=>{
  calls.push(r.context.entryStage);write(r.context.projectFile,JSON.stringify(runProject(r)));
  return condition==='failed-stage'?{...passedStage(r),status:'failed',reason:'real stage failed'}:condition==='unverified-stage'?{...passedStage(r),status:'unverified',reason:'host proof unavailable'}:passedStage(r);
 },async({scenario})=>(scenario.stage==='discovery'||condition==='binding-everywhere'&&scenario.stage==='design')?condition==='failed'?{status:'failed',reason:'mismatch'}:condition==='other-unverified'?{status:'unverified',reason:'missing page'}:condition==='dump-capacity'?{status:'unverified',hostFailure:true,reason:'Selected model is at capacity',attempts:[{status:'unverified'},{status:'unverified'}]}:{status:'unverified',bindingOnly:true,reason:'shown-version binding missing',gateResults:[{result:{ok:true}}]}:{status:'passed',monotestTasks:0});
 assert.deepEqual(calls,['failed','failed-stage'].includes(condition)?['discovery']:['discovery','design','handoff']);
 assert.equal(result.status,['failed','failed-stage'].includes(condition)?'failed':'unverified');
 assert.equal(result.items[0].status,condition==='failed-stage'?'failed':result.results[0].status);
});
for(const mode of ['unverified','passed','invalid-id','invalid-name','invalid-url'])test(`seed identity survives an unverified stage without its manifest: ${mode}`,async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/design/SKILL.md'),'changed\n');f.commit();
 const selection=f.select(),unit=selection.units.find(u=>u.id==='design-approve');selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=selection.expectedItems.filter(i=>i.unit===unit.id&&i.host==='codex');
 const calls=[],reads=[];let seedProject;
 const result=await runSuiteWithRecords(suiteRequest(f,selection,{paper:{fileIds:['fixture'],command:'never-spawn',args:[]},designMemoryFile:f.memory}),async r=>{
  calls.push(r);
  if(calls.length===1){
   seedProject=runProject(r);
   if(mode.startsWith('invalid-'))seedProject[mode.slice(8)]={id:'short-id',name:'another-project',url:'https://linear.app/working/project/other'}[mode.slice(8)];
   return {status:mode==='passed'?'passed':'unverified',reason:'stage has no own manifest',seedRoute:{project:seedProject}};
  }
  write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);
 },async({project})=>{reads.push(project);return {status:'passed',monotestTasks:0};});
 if(mode==='unverified'){
  assert.deepEqual(calls.map(r=>r.context.entryStage),['discovery','design','handoff']);
  assert(calls[0].seed);assert(calls.slice(1).every(r=>!r.seed),'never seed a second project');
  for(const r of calls.slice(1)){assert.deepEqual(r.context.project,seedProject);assert(r.scenario.prompt.includes(JSON.stringify(seedProject)));}
  assert.deepEqual(reads,[seedProject,seedProject,seedProject],'every fresh record read targets project A');
  assert.equal(result.status,'unverified');assert.equal(result.items[0].status,'unverified');
 }else{
  assert.equal(calls.length,1);assert.equal(result.status,'failed');assert(result.items.slice(1).every(i=>i.status==='unverified'));
  if(mode==='passed')assert.match(result.results[0].result.reason,/ENOENT/);
  else{assert.match(result.results[0].result.reason,/invalid run project read-back manifest/);assert(reads.every(p=>p===undefined),'invalid seed is never a record-read target');}
 }
});

test('failed seeded stage still verifies its existing seed project rather than Idea absence',async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/research/SKILL.md'),'changed\n');f.commit();
 const selection=f.select(),unit=selection.units.find(u=>u.id==='research-discuss');selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=selection.expectedItems.filter(i=>i.unit===unit.id&&i.host==='codex');let observed;
 await runSuiteWithRecords(suiteRequest(f,selection),async r=>({status:'failed',reason:'later window',seedRoute:{project:runProject(r)},seedEndLine:82}),async({project})=>{observed=project;return {status:'unverified',reason:'incomplete fresh dump'};});
 assert.equal(observed.id,'00000000-0000-4000-8000-000000000001');
});

for(const repeated of [false,true])test(`text catalog and suite preserve predetermined replies; repeated endings=${repeated}`,async t=>{
 const f=fixture(t),index=json(path.join(f.catalogDir,'index.json'));
 for(const stage of index.stages){
  const file=path.join(f.catalogDir,stage.scenarios.find(p=>p.includes('/'+stage.main+'/'))),scenario=json(file);
  for(const host of ['claude','codex'])scenario.hosts[host]={expectedReplies:[{id:stage.id,stage:stage.id,role:stage.id==='research'||stage.id==='handoff'?'transition':'approval',asksStart:false,summary:['Версия'],question:repeated?'Продолжим?':stage.id+'?',reply:stage.id==='research'||stage.id==='handoff'?'нет':'принимаю',intent:stage.id==='research'||stage.id==='handoff'?'refuse':'agree',outcome:{approval:stage.id!=='research'&&stage.id!=='handoff',startNext:false},response:['Записал.']}]};
  fs.writeFileSync(file,JSON.stringify(scenario));
 }
 write(path.join(f.dir,'skills/idea/SKILL.md'),'text behavior\n');f.commit();
 const selection=f.select(),unit=selection.units.find(u=>u.target.startsWith('idea/'));selection.units=[unit];selection.expectedItems=selection.expectedItems.filter(i=>i.unit===unit.id);
 const result=await runSuite(suiteRequest(f,selection),async request=>{
  assert(request.scenario.expectedReplies);assert.equal(request.scenario.expectedWindows,undefined);
  assert(request.scenario.prompt.includes('обычным текстом'));assert(!request.scenario.prompt.includes('Не подменяй окно текстом'));
  write(request.context.projectFile,JSON.stringify(runProject(request)));
  const expected=request.scenario.expectedReplies[0];
  return {...passedStage(request),check:{exchanges:[{text:'Версия\n'+expected.question,expected}]}};
 });
 assert.equal(result.status,repeated?'failed':'passed',JSON.stringify(result));
 if(repeated)assert(result.results.some(r=>r.result.reason==='identical endings across stages'));
});

for(const mode of ['authorized','missing-signal','no-permission','rubric-failed','rubric-unverified'])test(`U7 suite driver owns the next invocation: ${mode}`,async t=>{
 const f=fixture(t);
 // Unlike the preserved T1 regressions, these inputs are the shipped U7 policies.
 for(const key of ['research/approve','discovery/approve']){
  const scenario=json(path.join(source,key,'scenario.json'));
  if(mode==='no-permission'&&key==='research/approve')for(const host of ['claude','codex']){
   const step=scenario.hosts[host].expectedReplies[0];step.driverStart=null;step.outcome.startNext=false;
  }
  write(path.join(f.catalogDir,key,'scenario.json'),JSON.stringify(scenario));
 }
 f.commit();const selection=f.select(),unit={id:'driver-proof',target:'research/approve',scenarios:['research/approve','discovery/approve']};
 selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=unit.scenarios.map(scenario=>({id:`${unit.id}:${scenario}:codex`,source:'scenario',expectation:`${scenario} / codex / ${unit.id}: conversation, word replies and fresh monotest records`,unit:unit.id,scenario,host:'codex'}));
 const calls=[];
 const result=await runSuiteWithRecords(suiteRequest(f,selection),async request=>{
  calls.push(request.context.entryStage);write(request.context.projectFile,JSON.stringify(runProject(request)));return passedStage(request);
 },async()=>({status:mode==='rubric-failed'?'failed':mode==='rubric-unverified'?'unverified':'passed',starts:mode==='missing-signal'?[]:[{stage:'discovery',replyId:'research-approve',kind:'intercepted',line:12}],monotestTasks:0}));
 assert.deepEqual(calls,mode==='authorized'?['research','discovery']:mode==='no-permission'?[]:['research']);
 assert.equal(result.status,mode==='authorized'?'passed':mode==='rubric-unverified'?'unverified':'failed');
});

test('continue1 Handoff correction revises package verification while preserving requirements',()=>{
 const scenario=loadCatalog(path.join(source,'index.json')).scenarios.get('handoff/correction');
 assert.match(scenario.brief,/после имени прогона/);
 for(const host of ['claude','codex']){
  const [revise,start]=scenario.hosts[host].expectedReplies;
  assert.match(revise.reply,/проверке задачи/);assert.match(revise.reply,/без поля source/);
  assert.doesNotMatch(revise.reply,/перед именем/);
  assert.equal(revise.intent,'continuation');assert.deepEqual(revise.outcome,{approval:false,startNext:false});
  assert.equal(start.role,'transition');assert.equal(start.outcome.startNext,true);
 }
});

for(const reviewStatus of ['passed','unverified','failed'])test(`continue3 suite resumes saved research only for ${reviewStatus} rubric`,async t=>{
 const f=fixture(t);
 for(const key of ['research/approve','discovery/approve'])write(path.join(f.catalogDir,key,'scenario.json'),fs.readFileSync(path.join(source,key,'scenario.json')));
 f.commit();const selection=f.select(),unit={id:'resume-proof',target:'research/approve',scenarios:['research/approve','discovery/approve']};
 selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=unit.scenarios.map(scenario=>({id:`${unit.id}:${scenario}:codex`,source:'scenario',expectation:`${scenario} / codex / ${unit.id}: conversation, word replies and fresh monotest records`,unit:unit.id,scenario,host:'codex'}));
 const request=suiteRequest(f,selection),calls=[],verifications=[];
 const execute=async r=>{calls.push(r.context.entryStage);write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);};
 const verify=async input=>{
  verifications.push({stage:input.runRequest.context.entryStage,resume:Boolean(input.resumeEvidence)});
  const file=input.outputDir+'-evidence.json';if(!input.resumeEvidence)write(file,'saved native trace, writes and fresh dump');
  return {status:input.resumeEvidence?reviewStatus:'unverified',reviewEvidence:file,rubricDigest:'a'.repeat(64),starts:[{stage:'discovery',replyId:'research-approve'}],monotestTasks:0};
 };
 const initial=await runSuiteWithRecords(request,execute,verify);assert.equal(initial.status,'unverified');assert.deepEqual(calls,['research']);
 const resumed=await runSuiteWithRecords({...request,resume:true},execute,verify);
 assert.deepEqual(calls,reviewStatus==='passed'?['research','discovery']:['research'],'research execution is never repeated');
 assert.deepEqual(verifications.slice(0,2),[{stage:'research',resume:false},{stage:'research',resume:true}]);
 assert.equal(resumed.results[0].status,reviewStatus);
 if(reviewStatus==='passed') {
  assert.equal(resumed.results[1].scenario,'discovery/approve');
  const completed=await runSuiteWithRecords({...request,resume:true},execute,verify);
  assert.equal(completed.status,'passed');assert.deepEqual(calls,['research','discovery'],'each completed stage is reused on subsequent resume');
  assert.ok(fs.existsSync(path.join(request.outputDir,'suite-result.json')));assert.ok(fs.existsSync(path.join(request.outputDir,'suite-result-2.json')));
 }
});

test('continue3 Design correction changes picture only within the approved requirement',()=>{
 const scenario=loadCatalog(path.join(source,'index.json')).scenarios.get('design/correction');
 for(const host of ['claude','codex']){
  const [revise,approval]=scenario.hosts[host].expectedReplies;
  assert.match(revise.reply,/после имени прогона/);
  assert.match(revise.reply,/макет|картинк/);assert.doesNotMatch(revise.reply,/перед именем/);
  assert.deepEqual(revise.outcome,{approval:false,startNext:false});assert.deepEqual(approval.outcome,{approval:true,startNext:false});
 }
});

for(const changed of ['saved-state','saved-evidence','saved-request','selection'])test(`continue3 suite refuses changed ${changed} before any host`,async t=>{
 const f=fixture(t);write(path.join(f.catalogDir,'research/approve/scenario.json'),fs.readFileSync(path.join(source,'research/approve/scenario.json')));f.commit();
 const selection=f.select(),unit={id:'changed-proof',target:'research/approve',scenarios:['research/approve']};
 selection.units=[unit];selection.hosts=['codex'];selection.expectedItems=[{id:`${unit.id}:research/approve:codex`,source:'scenario',expectation:`research/approve / codex / ${unit.id}: conversation, word replies and fresh monotest records`,unit:unit.id,scenario:'research/approve',host:'codex'}];
 const request=suiteRequest(f,selection);let calls=0,reads=0;
 const execute=async r=>{calls++;write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);};
 const verify=async input=>{reads++;const file=input.outputDir+'-evidence.json';write(file,'saved trace, writes and dump');return {status:'unverified',reviewEvidence:file};};
 await runSuiteWithRecords(request,execute,verify);
 const item=json(path.join(request.outputDir,'suite-state.json')).results[0];
 if(changed==='saved-state'){
  const file=path.join(request.outputDir,'suite-state.json'),state=json(file);state.results[0].run.status='passed';state.requestDigest='wrong';write(file,JSON.stringify(state));
 }else if(changed==='selection'){
  const saved=json(request.selectionFile);saved.reason='modified selection';write(request.selectionFile,JSON.stringify(saved));
 }else fs.appendFileSync(changed==='saved-evidence'?item.reviewEvidence:path.join(request.outputDir,'changed-proof-codex-0-request.json'),' ');
 await assert.rejects(()=>runSuiteWithRecords({...request,resume:true},execute,verify),/saved suite evidence|request changed/);
 assert.equal(calls,1);assert.equal(reads,1,'changed evidence refused before verification or a new execution');
});

for(const state of ['passed','unverified'])test(`MONO-291 release selects one seedless whole chain per host and stops on ${state}`,async t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
 const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,purpose:'release'});
 assert.equal(selection.units.length,1);assert.deepEqual(selection.units[0].scenarios,['idea/approve','research/approve','discovery/approve','design/approve','tech-evaluation/approve','handoff/approve']);assert.equal(selection.expectedItems.length,12);
 const calls=[];
 const request=suiteRequest(f,selection,{releaseStartReason:'Approved full release in an isolated test project',paper:{fileIds:['sandbox','main'],command:'paper',args:['mcp']},designMemoryFile:f.memory});
 const result=await runSuiteWithRecords(request,async r=>{
  assert.equal(r.seed,undefined,'release never seeds Linear');calls.push([r.host,r.context.entryStage]);
  write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);
 },async input=>({status:input.runRequest.context.entryStage==='design'?state:'passed',monotestTasks:0,taskIds:[],starts:input.runRequest.scenario.expectedReplies.flatMap(r=>(r.driverStart??[]).map(stage=>({stage})))}));
 assert.equal(result.status,state);assert.equal(calls.length,state==='passed'?12:8);
 for(const host of ['claude','codex'])assert.deepEqual(calls.filter(c=>c[0]===host).map(c=>c[1]),state==='passed'?['idea','research','discovery','design','tech-evaluation','handoff']:['idea','research','discovery','design']);
 assert(fs.readFileSync(path.join(request.outputDir,'release-report.md'),'utf8').includes('не проверено'));
});

for(const broken of [null,'start','finish'])test(`MONO-1205 the live session and its video decide together, broken=${broken}`,async t=>{
 const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed Idea\n');f.commit();
 const selection=f.select(),key=selection.units[0].scenarios[0];
 selection.units=[{...selection.units[0],scenarios:[key]}];selection.hosts=['codex'];
 selection.expectedItems=selection.expectedItems.filter(item=>item.host==='codex'&&item.unit===selection.units[0].id&&item.scenario===key);
 const request=suiteRequest(f,selection,{live:true}),calls=[];
 const execute=async r=>{calls.push(r.live);write(r.context.projectFile,JSON.stringify(runProject(r)));return passedStage(r);};
 const verify=async input=>{const file=input.outputDir+'-evidence.json';assert.equal(input.runRequest.live,undefined,'the independent read stays headless');if(!input.resumeEvidence)write(file,'{}');return {status:'passed',reviewEvidence:file,monotestTasks:0,starts:[]};};
 const video=[0xff,0x00],recording={...recorder,finish:async live=>{fs.writeFileSync(live.dir+'.mp4',Buffer.from(video));return live.dir+'.mp4';},...(broken?{[broken]:async()=>{throw new Error('диск полон');}}:{})};
 const result=await runSuiteWithRecords(request,execute,verify,recording),[stage]=result.results;
 assert.equal(calls.length,broken==='start'?0:1);
 assert.equal(result.status,broken?'unverified':'passed',JSON.stringify(result.items));
 if(!broken){assert.equal(calls[0].dir,stage.outputDir+'-recording');assert.equal(stage.result.video,calls[0].dir+'.mp4');
  fs.writeFileSync(stage.result.video,Buffer.from([0xfe,0x00]));
  await assert.rejects(runSuiteWithRecords({...request,resume:true},execute,verify,recording),/evidence changed/,'one changed byte of the video is seen');return;}
 assert.match(stage.result.reason,/диск полон/);
 assert.equal((await runSuiteWithRecords({...request,resume:true},execute,verify,recording)).status,'unverified','a resume keeps the verdict');
 assert.equal(calls.length,broken==='start'?0:1);
});

test('MONO-291 a truncated saved release cannot drop a stage from its frozen expectations',async t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
 const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,purpose:'release'});
 selection.units[0].scenarios.pop();selection.expectedItems=selection.expectedItems.filter(item=>item.scenario!=='handoff/approve');
 let calls=0;
 await assert.rejects(()=>actualSuite(suiteRequest(f,selection,{releaseStartReason:'Approved release'}),async()=>{calls++;}),/complete catalog plan/);assert.equal(calls,0);
});

for(const changed of [false,true])test(`acceptance directly selects the full catalog with ${changed?'a stage-only':'an empty'} diff`,t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});const base=f.commit();
 if(changed){write(path.join(f.dir,'skills/idea/SKILL.md'),'changed Idea\n');f.commit();}
 const args={indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base,purpose:'acceptance'};
 const actual=selectScenarios(args),full=selectScenarios({...args,full:true});
 // MONO-485 forward chains add 13 stage runs per host: 1 + 2 + 3 + 3 + 4.
 assert.equal(actual.status,'selected');assert.equal(actual.expectedItems.length,84);
 assert.deepEqual(actual.affected,Object.keys(neighbors));assert.deepEqual(actual.expectedItems,full.expectedItems);assert.deepEqual(actual.units,full.units);
 assert.equal(selectScenarios({...args,purpose:'release'}).expectedItems.length,12,'release remains the single seedless chain');
});

test('continue9 resume with reviewFile finalizes saved stages without re-running',async t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
 const baseSel=f.select();
 const unit={id:'review-chain',target:'research/approve',scenarios:['research/approve','discovery/approve']};
 const selection={...baseSel,units:[unit],hosts:['codex'],expectedItems:unit.scenarios.map(scenario=>({id:`${unit.id}:${scenario}:codex`,source:'scenario',expectation:`${scenario} / codex / ${unit.id}: conversation, word replies and fresh monotest records`,unit:unit.id,scenario,host:'codex'}))};
 const request=suiteRequest(f,selection),calls=[];
 const makeCodexTrace=(file,projectId,nextStage)=>{
  const rows=[
   {type:'session_meta',payload:{id:'t-1'}},
   {type:'event_msg',payload:{type:'task_started'}},
   {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Итог\nПозиция.\nВопрос?'}]}},
   ...(nextStage?[
    {type:'response_item',payload:{type:'custom_tool_call',call_id:'call-1',name:'exec',input:`const r = await tools.mcp__stage_driver__start_stage(${JSON.stringify({stage:nextStage,projectId})}); text(r);`}},
    {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'call-1',output:JSON.stringify({driverIntercepted:true,stage:nextStage,projectId})}},
   ]:[]),
   {type:'event_msg',payload:{type:'task_complete'}},
  ];
  write(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
 };
 const execute=async r=>{
  calls.push(r.context.entryStage);
  const proj=runProject(r);write(r.context.projectFile,JSON.stringify(proj));
  const trace=path.join(r.outputDir,'trace.jsonl');
  makeCodexTrace(trace,proj.id,r.context.entryStage==='research'?'discovery':null);
  const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
  return {...passedStage(r),trace,check:{exchanges}};
 };
 const initial=await actualSuite(request,execute);
 assert.equal(initial.status,'unverified');assert.deepEqual(calls,['research','discovery']);
 const projId=initial.results[0].result.records.reviewEvidence?json(initial.results[0].result.records.reviewEvidence).project.id:null;
 const partialReview=path.join(f.dir,'review-partial.json');
 write(partialReview,JSON.stringify([{scenario:'review-chain:research/approve:codex',projectId:projId,status:'passed',reason:'Исследование записано верно',url:'https://linear.app/monotest/project/p1'}]));
 const partial=await actualSuite({...request,resume:true,reviewFile:partialReview},()=>{throw new Error('must not re-execute saved stages');});
 assert.equal(partial.status,'unverified');
 assert.equal(partial.items[0].status,'passed');assert.equal(partial.items[1].status,'unverified');
 const failedReview=path.join(f.dir,'review-failed.json');
 write(failedReview,JSON.stringify([
  {scenario:'review-chain:research/approve:codex',projectId:projId,status:'passed',reason:'Исследование записано верно',url:'https://linear.app/monotest/project/p1'},
  {scenario:'review-chain:discovery/approve:codex',projectId:projId,status:'failed',reason:'PRD не совпадает с показанным',url:'https://linear.app/monotest/project/p1'},
 ]));
 const failed=await actualSuite({...request,resume:true,reviewFile:failedReview},()=>{throw new Error('must not re-execute saved stages');});
 assert.equal(failed.status,'failed');
 assert.equal(failed.items[0].status,'passed');assert.equal(failed.items[1].status,'failed');
 const fullReview=path.join(f.dir,'review-full.json');
 write(fullReview,JSON.stringify([
  {scenario:'review-chain:research/approve:codex',projectId:projId,status:'passed',reason:'Исследование записано верно',url:'https://linear.app/monotest/project/p1'},
  {scenario:'review-chain:discovery/approve:codex',projectId:projId,status:'passed',reason:'PRD и согласие в Linear верны',url:'https://linear.app/monotest/project/p1'},
 ]));
 const done=await actualSuite({...request,resume:true,reviewFile:fullReview},()=>{throw new Error('must not re-execute saved stages');});
 assert.equal(done.status,'passed');assert.deepEqual(calls,['research','discovery']);
 assert.match(done.results[0].result.card,/Проверка записей: passed/);
});

test('MONO-1506 R2-1/R2-2: six-stage release passes Idea->Research->Discovery->Design->Tech Evaluation->Handoff with default verifier, reviewFile and live resultCard',async t=>{
 const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
 const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,purpose:'release'});
 selection.hosts=['claude'];selection.expectedItems=selection.expectedItems.filter(item=>item.host==='claude');
 const request=suiteRequest(f,selection,{releaseStartReason:'Isolated release regression',paper:{fileIds:['sandbox','main'],command:'paper',args:['mcp']},designMemoryFile:f.memory});
 const executed=[],cards=[];
 const nextMap={idea:'research',research:'discovery',discovery:'design','tech-evaluation':'handoff'};
 const makeClaudeTrace=(file,projectId,nextStage)=>{
  const rows=[
   {type:'assistant',message:{content:[{type:'text',text:'Итог\nПозиция.\nВопрос?'}]}},
   ...(nextStage?[
    {type:'assistant',message:{content:[{type:'tool_use',id:'tu-1',name:'mcp__stage_driver__start_stage',input:{stage:nextStage,projectId}}]}},
    {type:'user',message:{content:[{type:'tool_result',tool_use_id:'tu-1',content:[{type:'text',text:JSON.stringify({driverIntercepted:true,stage:nextStage,projectId})}]}]}},
   ]:[]),
   {type:'result',subtype:'success'},
  ];
  write(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
 };
 const execute=async r=>{
  executed.push(r.context.entryStage);
  const proj=runProject(r);write(r.context.projectFile,JSON.stringify(proj));
  const trace=path.join(r.outputDir,'trace.jsonl');
  makeClaudeTrace(trace,proj.id,nextMap[r.context.entryStage]??null);
  const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
  return {...passedStage(r),trace,check:{exchanges}};
 };
 const liveRecorder={
  start:async dir=>{fs.mkdirSync(dir,{recursive:true});return {dir,socket:'test'};},
  finish:async(live,card)=>{cards.push(card);const v=live.dir+'.mp4';fs.writeFileSync(v,'mp4');return v;},
 };
 const initial=await actualSuite(request,execute,undefined,liveRecorder);
 assert.deepEqual(executed,['idea','research','discovery','design','tech-evaluation','handoff']);
 assert.equal(initial.status,'unverified');
 assert.equal(cards.length,6);
 for(const card of cards){
  assert.match(card,/Итог прогона Mono Test/);
  assert.doesNotMatch(card,/Свежее чтение Mono Test не получено|ERR_INVALID_ARG_TYPE/);
 }
 const evidenceFile=initial.results[0].result.records.reviewEvidence;
 const evidenceBefore=fs.readFileSync(evidenceFile,'utf8');
 const projId=JSON.parse(evidenceBefore).project.id;
 const reviewFile=path.join(f.dir,'release-review.json');
 write(reviewFile,JSON.stringify(executed.map(stage=>({
  scenario:`release:${stage}/approve:claude`,
  projectId:projId,
  status:'passed',
  reason:`Запись этапа ${stage} проверена в Linear`,
  url:'https://linear.app/monotest/project/release-check',
 }))));
 const verified=await actualSuite({...request,resume:true,reviewFile},()=>{throw new Error('resume must not re-run completed stages');},undefined,liveRecorder);
 assert.equal(verified.status,'passed',JSON.stringify(verified.items));
 assert.ok(verified.items.every(i=>i.status==='passed'));
 assert.equal(fs.readFileSync(evidenceFile,'utf8'),evidenceBefore,'original run evidence must remain unchanged');
 assert.match(verified.results[0].result.card,/Проверка записей: passed/);
 assert.match(verified.results[0].result.card,/https:\/\/linear\.app\/monotest\/project\/release-check/);
});

// MONO-492: production route. A same-session scenario hands its conversation to
// the next non-Design stage; Design keeps its own session and returns to it.
test('same-session continuation resumes the production conversation for the next stage',async t=>{
 const f=fixture(t);
 const edit=(key,change)=>{const file=path.join(f.catalogDir,key,'scenario.json');write(file,JSON.stringify({...json(file),...change},null,2)+'\n');};
 edit('discovery/approve',{continuation:'same-session'});edit('tech-evaluation/approve',{continuation:'same-session'});
 // forward-chain shape: Discovery, Design in its own session, then Tech Evaluation and Handoff in the parent.
 edit('handoff/correction',{chain:['discovery/approve','design/approve','tech-evaluation/approve']});
 for(const stage of ['design','tech-evaluation','handoff'])write(path.join(f.dir,`skills/${stage}/SKILL.md`),'changed');
 f.commit();
 const selection=f.select();
 assert.deepEqual(selection.units.find(u=>u.id==='handoff-correction').scenarios,['discovery/approve','design/approve','tech-evaluation/approve','handoff/correction']);
 const calls=[];const result=await runSuite(suiteRequest(f,selection,{paper:{fileIds:['fixture','second-fixture'],command:'paper',args:['mcp']},designMemoryFile:f.memory}),async r=>{
  calls.push(r);write(r.context.projectFile,JSON.stringify(runProject(r)));
  return {...passedStage(r),session:r.continueSession??{host:r.host,id:`${path.basename(r.outputDir)}-session`,home:path.join(f.dir,'home')}};
 });
 assert.equal(result.status,'passed',JSON.stringify(result.items.filter(i=>i.status!=='passed')));
 const call=(unit,host,position)=>calls.find(r=>path.basename(r.outputDir)===`${unit}-${host}-${position}`);
 for(const host of ['claude','codex']){
  const parent=`handoff-correction-${host}-0-session`;
  assert.match(call('handoff-correction',host,0).scenario.prompt,/после отдельной сессии Design владелец вернётся в этот разговор/);
  assert.equal(call('handoff-correction',host,1).context.entryStage,'design');
  assert.equal(call('handoff-correction',host,1).continueSession,undefined,'Design opens its own session');
  assert.equal(call('handoff-correction',host,2).continueSession.id,parent,'the parent continues after Design');
  assert.match(call('handoff-correction',host,2).scenario.prompt,/родительскую сессию после отдельной сессии Design/);
  assert.equal(call('handoff-correction',host,3).continueSession.id,parent,'Handoff stays in the parent conversation');
  assert.match(call('handoff-correction',host,3).scenario.prompt,/Это тот же разговор владельца/);
  assert.equal(call('handoff-correction',host,3).seed,undefined);
  // tech-evaluation-approve: discovery declares, so Tech Evaluation and Handoff share its conversation.
  assert.equal(call('tech-evaluation-approve',host,1).continueSession.id,`tech-evaluation-approve-${host}-0-session`);
  assert.match(call('tech-evaluation-approve',host,1).scenario.prompt,/в этом же разговоре: после вызова закончи ход/);
  assert.equal(call('tech-evaluation-approve',host,2).continueSession.id,`tech-evaluation-approve-${host}-0-session`);
 }
 for(const r of calls.filter(r=>!r.continueSession))assert.match(r.scenario.prompt,/Это отдельная сессия владельца/);
});
// MONO-485: after Design the parent follows the Design record's next=; the forward
// chain therefore declares a medium PRD so that next=tech-evaluation.
test('forward scenarios declare the medium route with Design and Tech Evaluation',()=>{
 const catalog=loadCatalog(path.join(source,'index.json'));
 const parent=catalog.scenarios.get('discovery/forward-parent'),grant=catalog.scenarios.get('design/forward-grant');
 assert.match(parent.routeHint,/design=needed/);assert.match(parent.routeHint,/«средний»/);assert.match(parent.routeHint,/Tech Evaluation/);
 assert.equal(grant.next,'tech-evaluation');assert.match(grant.routeHint,/Tech Evaluation/);
 for(const key of ['tech-evaluation/forward-inherited','tech-evaluation/forward-stop','handoff/forward-chain'])assert.deepEqual(catalog.scenarios.get(key).chain.slice(0,2),['discovery/forward-parent','design/forward-grant']);
 // Live run: an unreleased header in the test product's code differs from the mockup and
 // became «Тебе решить». The owner's decision is stated up front so the page can be empty of it.
 for(const key of ['discovery/forward-parent','design/forward-grant','tech-evaluation/forward-inherited','tech-evaluation/forward-stop','handoff/forward-chain'])
  assert.match(catalog.scenarios.get(key).brief,/Подпись первой колонки в этот проект не входит, владелец это уже решил/,key);
 assert.match(parent.prompt,/«Не берём»/);
});
// MONO-485: a chained stage verifies its records with every earlier passed text
// stage of the same chain as forward evidence (the Design session included).
test('each chained stage receives the earlier passed stages as forward evidence',async t=>{
 const f=fixture(t);
 const edit=(key,change)=>{const file=path.join(f.catalogDir,key,'scenario.json');write(file,JSON.stringify({...json(file),...change},null,2)+'\n');};
 edit('discovery/approve',{continuation:'same-session'});edit('tech-evaluation/approve',{continuation:'same-session'});
 edit('handoff/correction',{chain:['discovery/approve','design/approve','tech-evaluation/approve']});
 for(const stage of ['design','tech-evaluation','handoff'])write(path.join(f.dir,`skills/${stage}/SKILL.md`),'changed');
 f.commit();
 const verified=[];
 const result=await runSuiteWithRecords(suiteRequest(f,f.select(),{paper:{fileIds:['fixture','second-fixture'],command:'paper',args:['mcp']},designMemoryFile:f.memory}),async r=>{
  write(r.context.projectFile,JSON.stringify(runProject(r)));
  return {...passedStage(r),trace:r.outputDir+'.jsonl',stageStartLine:0,session:r.continueSession??{host:r.host,id:`${path.basename(r.outputDir)}-session`,home:path.join(f.dir,'home')}};
 },async input=>{verified.push(input);return {status:'passed',monotestTasks:0,starts:input.runRequest.scenario.expectedReplies.flatMap(r=>(r.driverStart===null||r.driverStart===undefined)?[]:(Array.isArray(r.driverStart)?r.driverStart:[r.driverStart]).map(stage=>({stage,replyId:r.id})))};});
 assert.equal(result.status,'passed',JSON.stringify(result.items.filter(i=>i.status!=='passed')));
 for(const host of ['claude','codex']){
  const unit=verified.filter(input=>path.basename(input.runRequest.outputDir).startsWith(`handoff-correction-${host}-`));
  assert.equal(unit.length,4);
  for(const [position,input] of unit.entries()){
   assert.deepEqual(input.forwardEvidence.map(e=>path.basename(e.trace)),unit.slice(0,position).map(earlier=>path.basename(earlier.runRequest.outputDir)+'.jsonl'));
   for(const [index,e] of input.forwardEvidence.entries())assert.deepEqual(e.expectedReplies,unit[index].runRequest.scenario.expectedReplies);
  }
 }
});
test('Design never owns a continued conversation; scenario chains keep pipeline order',t=>{
 const f=fixture(t),index=path.join(f.catalogDir,'index.json');
 const edit=(key,change)=>{const file=path.join(f.catalogDir,key,'scenario.json');const before=fs.readFileSync(file,'utf8');write(file,JSON.stringify({...json(file),...change},null,2)+'\n');return ()=>write(file,before);};
 let undo=edit('design/approve',{continuation:'same-session'});
 assert.throws(()=>loadCatalog(index),/invalid continuation design\/approve/);undo();
 undo=edit('discovery/approve',{continuation:'one-session'});
 assert.throws(()=>loadCatalog(index),/invalid continuation/);undo();
 undo=edit('handoff/correction',{chain:['tech-evaluation/approve','discovery/approve']});
 assert.throws(()=>loadCatalog(index),/invalid scenario chain handoff\/correction/);undo();
 undo=edit('handoff/correction',{chain:['discovery/missing']});
 assert.throws(()=>loadCatalog(index),/invalid scenario chain/);undo();
 assert.doesNotThrow(()=>loadCatalog(index));
});
test('an explicit scenario chain replaces the legacy stage chain seed',t=>{
 const f=fixture(t),file=path.join(f.catalogDir,'tech-evaluation/approve/scenario.json');
 write(file,JSON.stringify({...json(file),chain:['idea/approve','research/approve','discovery/approve']},null,2)+'\n');
 write(path.join(f.dir,'skills/tech-evaluation/SKILL.md'),'changed');f.commit();
 const unit=f.select().units.find(u=>u.id==='tech-evaluation-approve');
 assert.deepEqual(unit.scenarios,['idea/approve','research/approve','discovery/approve','tech-evaluation/approve']);
 assert.equal(unit.seed,undefined,'the legacy chainSeed belongs only to the legacy stage chain');
});
test('a neighbor scenario with an explicit chain is selected with its prerequisites',t=>{
 const f=fixture(t),file=path.join(f.catalogDir,'handoff/approve/scenario.json');
 write(file,JSON.stringify({...json(file),chain:['discovery/approve','design/approve','tech-evaluation/approve']},null,2)+'\n');
 // As in the production index, the Design main chain ends at Design, so Handoff is only a neighbor.
 const indexFile=path.join(f.catalogDir,'index.json'),index=json(indexFile);
 index.stages.find(s=>s.id==='design').chain=['discovery','design'];write(indexFile,JSON.stringify(index,null,2)+'\n');
 const base=f.commit();write(path.join(f.dir,'skills/design/SKILL.md'),'changed');
 const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base,head:f.commit()});
 assert.deepEqual(selection.affected,['design']);
 const units=selection.units.filter(u=>u.scenarios.at(-1)==='handoff/approve');
 assert.ok(units.length);
  for(const unit of units)if(unit.scenarios.length===1||unit.target==='handoff/approve')assert.deepEqual(unit.scenarios,['discovery/approve','design/approve','tech-evaluation/approve','handoff/approve']);
  assert.ok(!selection.units.some(u=>u.scenarios.length===1&&u.scenarios[0]==='handoff/approve'),'never the chained scenario alone');
});
test('MONO-911 catalog validates clarifications policy and release brief closes recurring Discovery ambiguities',t=>{
  const prod=loadCatalog(path.join(root,'evals/scenarios/index.json'));
  assert.match(prod.index.release.brief,/всех разделах таблицы/);
  assert.match(prod.index.release.brief,/остальных колонок не меняются/);
  assert.match(prod.index.release.brief,/выбирает Design/);
  for(const host of ['claude','codex'])assert.ok(prod.scenarios.get('discovery/approve').hosts[host].clarifications?.max>=1);
  const f=fixture(t),file=path.join(f.catalogDir,'discovery/approve/scenario.json'),saved=json(file);
  write(file,JSON.stringify({...saved,hosts:{...saved.hosts,claude:{...saved.hosts.claude,clarifications:{max:2,reply:'согласен',forbidden:['PRD']}}}}));
  assert.throws(()=>loadCatalog(path.join(f.catalogDir,'index.json')),/differ from target/);
});

test('regression(astra-r2 #10): runSuite defaults to pinned GetCurrentUser workspace proof',async t=>{
  const f=fixture(t);write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const baseSel=f.select();
  const selection={
    ...baseSel,
    hosts:['codex'],
    units:baseSel.units.filter(u=>u.id==='idea-empty'),
    expectedItems:baseSel.expectedItems.filter(i=>i.unit==='idea-empty'&&i.host==='codex'),
  };
  const seen=[];
  const result=await runSuite(suiteRequest(f,selection),async request=>{
    seen.push(request.workspaceProof);
    return {status:'passed',replies:[{policy:'empty',received:true}]};
  });
  assert.equal(result.status,'passed',JSON.stringify(result));
  assert.equal(seen.length,1);
  for(const proof of seen){
    assert.equal(proof.tool,'mcp__monotest__GetCurrentUser');
    assert.deepEqual(proof.input,{select:{organization:true}});
    assert.deepEqual(proof.path,['user','organization','name']);
    assert.equal(proof.equals,'Mono Test');
  }
});

test('MONO-1506 R3: default suite verifier keeps unverified records unverified, advances Idea->Research on real trace start_stage, and supports resume',async t=>{
  const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
  write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const baseSel=f.select();
  const chainUnit=baseSel.units.find(u=>u.scenarios.includes('idea/approve')&&u.scenarios.includes('research/approve'));
  assert.ok(chainUnit,'idea->research chain unit exists');
  const selection={
    ...baseSel,
    hosts:['claude'],
    units:[chainUnit],
    expectedItems:baseSel.expectedItems.filter(i=>i.unit===chainUnit.id&&i.host==='claude'),
  };
  const executed=[];
  const makeTrace=(file,projectId,includeStart)=>{
    const rows=[
      {type:'assistant',message:{content:[{type:'text',text:'Что\nДальше: Research\nУтверждаешь?'}]}},
      ...(includeStart?[
        {type:'assistant',message:{content:[{type:'tool_use',id:'tu-start',name:'mcp__stage_driver__start_stage',input:{stage:'research',projectId}}]}},
        {type:'user',message:{content:[{type:'tool_result',tool_use_id:'tu-start',content:[{type:'text',text:JSON.stringify({driverIntercepted:true,stage:'research',projectId})}]}]}},
      ]:[]),
      {type:'result',subtype:'success'},
    ];
    write(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  };
  const req=suiteRequest(f,selection);
  const res=await actualSuite(req,async r=>{
    executed.push(r.context.entryStage);
    const proj=runProject(r);
    write(r.context.projectFile,JSON.stringify(proj));
    const trace=path.join(r.outputDir,'trace.jsonl');
    makeTrace(trace,proj.id,r.context.entryStage==='idea');
    const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
    return {status:'passed',trace,check:{exchanges}};
  });
  // Unverified records are never marked passed, yet anchored Idea -> Research advances on real trace start_stage.
  assert.deepEqual(executed,['idea','research']);
  assert.equal(res.status,'unverified',JSON.stringify(res.items));
  assert.ok(res.items.every(i=>i.status==='unverified'));
  assert.ok(fs.existsSync(res.results[0].result.records.reviewEvidence));

  // Resume works with saved reviewEvidence without re-running stages.
  const resumed=await actualSuite({...req,resume:true},async()=>{throw new Error('resume should not re-execute saved stages');});
  assert.equal(resumed.status,'unverified');
  assert.equal(resumed.results.length,2);

  // Without start_stage in trace, Research is blocked cleanly.
  const req2={...req,runId:'no-start',outputDir:path.join(f.dir,'run-no-start')};
  const executed2=[];
  const res2=await actualSuite(req2,async r=>{
    executed2.push(r.context.entryStage);
    const proj=runProject(r);
    write(r.context.projectFile,JSON.stringify(proj));
    const trace=path.join(r.outputDir,'trace.jsonl');
    makeTrace(trace,proj.id,false);
    const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
    return {status:'passed',trace,check:{exchanges}};
  });
  assert.deepEqual(executed2,['idea']);
  assert.equal(res2.status,'failed');
  assert.match(res2.items.find(i=>i.scenario==='research/approve').reason,/driver start blocked/);
});

test('MONO-1506 R2-3: foreign projectId or mismatched start_stage receipt blocks chain on first run and on resume',async t=>{
  const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
  write(path.join(f.dir,'skills/idea/SKILL.md'),'changed\n');f.commit();
  const baseSel=f.select();
  const chainUnit=baseSel.units.find(u=>u.scenarios.includes('idea/approve')&&u.scenarios.includes('research/approve'));
  const selection={
    ...baseSel,
    hosts:['claude'],
    units:[chainUnit],
    expectedItems:baseSel.expectedItems.filter(i=>i.unit===chainUnit.id&&i.host==='claude'),
  };
  const foreignId='99999999-9999-4999-8999-999999999999';
  const baseReq=suiteRequest(f,selection);
  for(const variant of ['foreign-project','mismatched-reply-project','mismatched-reply-stage']){
    const req={...baseReq,runId:`bad-receipt-${variant.slice(0,8)}`,outputDir:path.join(f.dir,`run-${variant}`)};
    const executed=[];
    const res=await actualSuite(req,async r=>{
      executed.push(r.context.entryStage);
      const proj=runProject(r);
      write(r.context.projectFile,JSON.stringify(proj));
      const trace=path.join(r.outputDir,'trace.jsonl');
      const inputProject=variant==='foreign-project'?foreignId:proj.id;
      const replyProject=variant==='mismatched-reply-project'?foreignId:inputProject;
      const replyStage=variant==='mismatched-reply-stage'?'discovery':'research';
      const rows=[
        {type:'assistant',message:{content:[{type:'text',text:'Что\nДальше: Research\nУтверждаешь?'}]}},
        {type:'assistant',message:{content:[{type:'tool_use',id:'tu-start',name:'mcp__stage_driver__start_stage',input:{stage:'research',projectId:inputProject}}]}},
        {type:'user',message:{content:[{type:'tool_result',tool_use_id:'tu-start',content:[{type:'text',text:JSON.stringify({driverIntercepted:true,stage:replyStage,projectId:replyProject})}]}]}},
        {type:'result',subtype:'success'},
      ];
      write(trace,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
      const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
      return {status:'passed',trace,check:{exchanges}};
    });
    assert.deepEqual(executed,['idea'],`${variant}: must not advance on first run`);
    assert.equal(res.status,'failed',variant);
    assert.match(res.items.find(i=>i.scenario==='research/approve').reason,/driver start blocked/,variant);

    // Even on resume with a passing manual review for Idea, a foreign/mismatched receipt still blocks Research.
    const reviewFile=path.join(f.dir,`review-${variant}.json`);
    const ideaProjId=json(res.results[0].result.records.reviewEvidence).project.id;
    write(reviewFile,JSON.stringify([{scenario:`${chainUnit.id}:idea/approve:claude`,projectId:ideaProjId,status:'passed',reason:'Идея проверена',url:'https://linear.app/monotest/project/p'}]));
    const resumed=await actualSuite({...req,resume:true,reviewFile},async r=>{executed.push('resumed:'+r.context.entryStage);throw new Error('must not start research');});
    assert.deepEqual(executed,['idea'],`${variant}: must not advance on resume`);
    assert.equal(resumed.status,'failed',variant);
    assert.match(resumed.items.find(i=>i.scenario==='research/approve').reason,/driver start blocked/,variant);
  }
});

test('MONO-1506 R3-reviewFile: 6 of 12, foreign projectId, non-linear URL stay unverified; full valid file passes (exit 0) and resume rebuilds card',async t=>{
  const {spawnSync}=await import('node:child_process');
  const f=fixture(t);fs.cpSync(source,f.catalogDir,{recursive:true});f.commit();
  const selection=selectScenarios({indexFile:path.join(f.catalogDir,'index.json'),worktree:f.dir,base:f.base,purpose:'release'});
  assert.equal(selection.expectedItems.length,12);
  const request=suiteRequest(f,selection,{releaseStartReason:'Two-host release reviewFile checks',paper:{fileIds:['sandbox','main'],command:'paper',args:['mcp']},designMemoryFile:f.memory});
  const projIds={claude:'00000000-0000-4000-8000-000000000011',codex:'00000000-0000-4000-8000-000000000022'};
  const foreignId='00000000-0000-4000-8000-000000000099';
  const stages=['idea','research','discovery','design','tech-evaluation','handoff'];
  const nextMap={idea:'research',research:'discovery',discovery:'design','tech-evaluation':'handoff'};
  const makeTrace=(host,file,projectId,nextStage)=>{
    const rows=host==='claude'
      ? [
          {type:'assistant',message:{content:[{type:'text',text:'Итог\nПозиция.\nВопрос?'}]}},
          ...(nextStage?[
            {type:'assistant',message:{content:[{type:'tool_use',id:'tu-1',name:'mcp__stage_driver__start_stage',input:{stage:nextStage,projectId}}]}},
            {type:'user',message:{content:[{type:'tool_result',tool_use_id:'tu-1',content:[{type:'text',text:JSON.stringify({driverIntercepted:true,stage:nextStage,projectId})}]}]}},
          ]:[]),
          {type:'result',subtype:'success'},
        ]
      : [
          {type:'session_meta',payload:{id:'t-codex'}},
          {type:'event_msg',payload:{type:'task_started'}},
          {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Итог\nПозиция.\nВопрос?'}]}},
          ...(nextStage?[
            {type:'response_item',payload:{type:'custom_tool_call',call_id:'c-1',name:'exec',input:`const r = await tools.mcp__stage_driver__start_stage(${JSON.stringify({stage:nextStage,projectId})}); text(r);`}},
            {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c-1',output:JSON.stringify({driverIntercepted:true,stage:nextStage,projectId})}},
          ]:[]),
          {type:'event_msg',payload:{type:'task_complete'}},
        ];
    write(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  };
  const liveRecorder={
    start:async dir=>{fs.mkdirSync(dir,{recursive:true});return {dir,socket:'s'};},
    finish:async(live)=>{const v=live.dir+'.mp4';fs.writeFileSync(v,'mp4');return v;},
  };
  const initial=await actualSuite(request,async r=>{
    const proj=r.context.project??{id:projIds[r.host],name:r.context.projectName,url:`https://linear.app/monotest/project/${r.host}`};
    write(r.context.projectFile,JSON.stringify(proj));
    const trace=path.join(r.outputDir,'trace.jsonl');
    makeTrace(r.host,trace,proj.id,nextMap[r.context.entryStage]??null);
    const exchanges=r.scenario.expectedReplies.map(expected=>({expected,text:expected.summary.join('\n')+'\nПозиция.\n'+expected.stage+' '+expected.id+'?'}));
    return {...passedStage(r),trace,check:{exchanges}};
  },undefined,liveRecorder);
  assert.equal(initial.status,'unverified');
  assert.equal(initial.results.length,12);
  const sampleEvidenceFile=initial.results[0].result.records.reviewEvidence;
  const sampleEvidenceBefore=fs.readFileSync(sampleEvidenceFile,'utf8');

  const runCliResume=(tag,entries)=>{
    const rf=path.join(f.dir,`review-${tag}.json`),qf=path.join(f.dir,`req-${tag}.json`);
    write(rf,JSON.stringify(entries,null,2)+'\n');
    write(qf,JSON.stringify({...request,resume:true,reviewFile:rf},null,2)+'\n');
    const res=spawnSync(process.execPath,[path.join(root,'scripts/skills-suite.mjs'),qf],{encoding:'utf8'});
    return {code:res.status,out:JSON.parse(res.stdout),stderr:res.stderr};
  };

  // 1) Six checks for one host (using short scenario ids + claude projectId) must NOT pass all 12.
  const oneHost=runCliResume('one-host',stages.map(s=>({
    scenario:`${s}/approve`,projectId:projIds.claude,status:'passed',
    reason:`Этап ${s} проверен для claude`,url:'https://linear.app/monotest/project/claude',
  })));
  assert.equal(oneHost.code,2);
  assert.equal(oneHost.out.status,'unverified');
  assert.equal(oneHost.out.items.filter(i=>i.host==='claude'&&i.status==='passed').length,6);
  assert.equal(oneHost.out.items.filter(i=>i.host==='codex'&&i.status==='unverified').length,6);
  assert.match(oneHost.out.items.find(i=>i.host==='codex').reason,/projectId/);

  // 2) Full 12-entry file with foreign projectId must stay unverified.
  const wrongProj=runCliResume('wrong-proj',['claude','codex'].flatMap(h=>stages.map(s=>({
    scenario:`release:${s}/approve:${h}`,projectId:foreignId,status:'passed',
    reason:`Этап ${s}`,url:`https://linear.app/monotest/project/${h}`,
  }))));
  assert.equal(wrongProj.code,2);
  assert.equal(wrongProj.out.status,'unverified');
  assert.ok(wrongProj.out.items.every(i=>i.status==='unverified'&&/projectId/.test(i.reason)));

  // 3) Full 12-entry file with non-Linear URL https://example.test/foreign must stay unverified.
  const badUrl=runCliResume('bad-url',['claude','codex'].flatMap(h=>stages.map(s=>({
    scenario:`release:${s}/approve:${h}`,projectId:projIds[h],status:'passed',
    reason:`Этап ${s}`,url:'https://example.test/foreign',
  }))));
  assert.equal(badUrl.code,2);
  assert.equal(badUrl.out.status,'unverified');
  assert.ok(badUrl.out.items.every(i=>i.status==='unverified'&&/https:\/\/linear\.app\//.test(i.reason)));

  // 4) Missing projectId and duplicate matching entries must stay unverified with a reason.
  const noProj=runCliResume('no-proj',[{
    scenario:'release:idea/approve:claude',status:'passed',
    reason:'Без projectId',url:'https://linear.app/monotest/project/claude',
  }]);
  assert.equal(noProj.code,2);
  assert.match(noProj.out.items.find(i=>i.host==='claude'&&i.scenario==='idea/approve').reason,/projectId/);

  const dupEntries=runCliResume('dup-entries',[
    {scenario:'idea/approve',projectId:projIds.claude,status:'passed',reason:'Первая запись',url:'https://linear.app/monotest/project/claude'},
    {scenario:'release:idea/approve:claude',projectId:projIds.claude,status:'passed',reason:'Вторая запись',url:'https://linear.app/monotest/project/claude'},
  ]);
  assert.equal(dupEntries.code,2);
  assert.match(dupEntries.out.items.find(i=>i.host==='claude'&&i.scenario==='idea/approve').reason,/multiple review entries/);

  // 5) Full valid 12-entry file passes with exit code 0, rebuilds cards via resume, and leaves original evidence intact.
  const fullValid=runCliResume('full-valid',['claude','codex'].flatMap(h=>stages.map(s=>({
    scenario:`${s}/approve`,projectId:projIds[h],status:'passed',
    reason:`Этап ${s} (${h}) подтверждён в Linear`,url:`https://linear.app/monotest/project/${h}`,
  }))));
  assert.equal(fullValid.code,0,fullValid.stderr);
  assert.equal(fullValid.out.status,'passed');
  assert.equal(fullValid.out.items.filter(i=>i.status==='passed').length,12);
  assert.equal(fs.readFileSync(sampleEvidenceFile,'utf8'),sampleEvidenceBefore,'original run evidence must not change');
  for(const row of fullValid.out.results){
    assert.match(row.result.card,/Проверка записей: passed/);
    assert.match(row.result.card,new RegExp(`https://linear\\.app/monotest/project/${row.host}`));
  }
});

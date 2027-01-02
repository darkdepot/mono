import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { spawnSync } from 'node:child_process';
import { driverStageNames, launchPermitted } from './skills-stage-driver.mjs';
import { checkSeedRoute, runScenario } from './skills-run.mjs';
import { privateCodexHome, codexToolCalls, toolViolation, workspaceReadCall, MissingEvidence } from './skills-boundary.mjs';
import { nativeProof } from './skills-proof.mjs';
// Synthetic native linkage around the recorded payload cuts.
function workspaceEvidence(output,proof){
 const call={type:'function_call',call_id:'read',name:'exec'},result={type:'function_call_output',call_id:'read',output};
 const status=nativeProof({host:'codex',kind:'workspace',call,result,proof}).status;
 return status==='unverified'?'missing':status;
}
const repo=process.cwd();
test('MONO-1205 only one named workspace confirms, in every representation of the answer',()=>{
 const proof={tool:'mcp__monotest__GetCurrentUser',path:['user','organization','name'],equals:'Mono Test'},mono={user:{organization:{name:'Mono Test'}}};
 const statuses=value=>['codex','claude'].map(host=>nativeProof(host==='codex'
  ?{host,kind:'workspace',proof,call:{type:'function_call',call_id:'w',name:proof.tool},result:{type:'function_call_output',call_id:'w',output:JSON.stringify(value)}}
  :{host,kind:'workspace',proof,callId:'w',call:{type:'assistant',message:{content:[{type:'tool_use',id:'w',name:proof.tool,input:{}}]}},result:{type:'user',message:{content:[{type:'tool_result',tool_use_id:'w',content:JSON.stringify(value)}]}}}).status);
 const both=(text,structuredContent)=>({content:[{type:'text',text:JSON.stringify(text)}],structuredContent});
 for(const value of [mono,both(mono,mono)])assert.deepEqual(statuses(value),['confirmed','confirmed']);
 for(const value of [{organization:{name:'Work'},...mono},{organization:{},...mono},{organization:null,...mono},both({user:{organization:{name:'Work'}}},mono),both(mono,{user:{organization:{name:'Work'}}}),{user:{organization:{name:''}}},{user:{}}])
  assert(!statuses(value).includes('confirmed'),JSON.stringify(value));
 // Codex receives the answer twice, as recorded live: an outline beside the structured value.
 const outline=name=>`user:\n id: u1\n organization:\n  id: o1\n  name: ${name}\n  url: https://linear.app/monotest`,beside=text=>({content:[{type:'text',text}],structuredContent:mono});
 assert.deepEqual(statuses(beside(outline('Mono Test'))),['confirmed','confirmed']);
 // Another name, no name or an unreadable text beside it does not confirm; the exec header is not an answer.
 for(const text of [outline('Work'),outline('Mono Test')+'\norganization:\n name: Work',outline('Mono Test')+'\nand Work','workspace: Work','','"Work"'])assert(!statuses(beside(text)).includes('confirmed'),text);
 const exec=blocks=>workspaceEvidence(blocks.map(text=>({type:'input_text',text})),proof),header='Script completed\nWall time 0.6 seconds\nOutput:\n';
 for(const answer of [both(mono,mono),beside(outline('Mono Test'))])assert.equal(exec([header,JSON.stringify(answer)]),'confirmed');
 for(const blocks of [[header,JSON.stringify(mono),'organization:\n  name: Work'],[header+'name: Work',JSON.stringify(mono)]])assert.notEqual(exec(blocks),'confirmed',blocks.join());
});
function setup(t,host,mode='ok'){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'skills-run-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const authFile=path.join(dir,'auth.json');fs.writeFileSync(authFile,'{}');
 return {host,cwd:dir,packRoot:repo,outputDir:path.join(dir,'out'),authFile,timeoutMs:60_000,idleMs:10,binary:{command:process.execPath,args:[path.join(repo,'scripts/test-fixtures/skills-host.mjs'),mode,repo]},mcpServers:{monotest:{url:'https://example.test/mcp'}},workspaceProof:{tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'},scenario:{prompt:'Run stage',brief:'Владелец предпочитает синий.',allowedTools:['mcp__monotest__GetCurrentUser','mcp__monotest__CreateProject'],windows:[{mode:'recommended'}],expectedWindows:[{id:'approval',decision:'описание',advice:'Research',reason:host==='codex'?'чтобы проверить':'риск',summary:['Что','Дальше:']}]}};
}
for(const missing of ['answer','trace'])test(`continue7 recorded failed card dominates later missing ${missing}`,async t=>{
 const request=setup(t,'codex','unanswered'),pack=path.join(request.cwd,'pack');fs.mkdirSync(pack);fs.writeFileSync(path.join(pack,'VERSION'),'0.42.0\n');request.packRoot=pack;
 request.scenario.expectedWindows[0].advice='Required advice absent from native card';
 if(missing==='trace'){
  const read=fs.readFileSync.bind(fs);let cut=false;
  t.mock.method(fs,'readFileSync',(file,...args)=>{
   if(String(file).endsWith('rollout-synthetic-thread.jsonl')){
    if(cut)throw new MissingEvidence('saved trace became unreadable');
    const value=read(file,...args);if(String(value).includes('Принято.')){cut=true;throw new MissingEvidence('saved trace became unreadable');}return value;
   }return read(file,...args);
  });
 }
 const result=await runScenario(request);assert.equal(result.cardCheck.status,'failed',JSON.stringify(result));assert.equal(result.status,'failed',JSON.stringify(result));
});

const notificationCases=JSON.parse(fs.readFileSync(new URL('./test-fixtures/skills-claude-pending-notification.json',import.meta.url)));
for(const sample of notificationCases.cases)for(const complete of [false,true])test(`continue7 Claude pending notification ${sample.id} ${complete?'finishes':'ends incomplete'}`,async t=>{
 const request=setup(t,'claude'),plan=path.join(request.cwd,'plan.json');
 fs.writeFileSync(plan,JSON.stringify({nativeBackground:sample.events,omitContinuation:!complete,messages:['Что: колонка Источник.\nУтверждаем и начинаем Research?','Утверждение записал.']}));
 request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'agree','--plan',plan];
 request.scenario={prompt:'Run text',brief:'Synthetic completed continuation after saved native prefix.',allowedTools:['*'],expectedReplies:[{id:'approval',stage:'idea',role:'approval',asksStart:true,summary:['Что:'],question:'Утверждаем и начинаем Research?',reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:true},response:['Утверждение записал.']}]};
 const result=await runScenario(request);assert.equal(result.status,complete?'passed':'unverified',JSON.stringify(result));assert.equal(result.replies.length,complete?1:0);
});
test('production historical Codex refusal reaches a confirmed native resumed answer',async t=>{
 const request=setup(t,'codex'),packRoot=path.join(request.cwd,'tested-pack');fs.mkdirSync(packRoot);fs.writeFileSync(path.join(packRoot,'VERSION'),'0.42.0\n');request.packRoot=packRoot;
 request.scenario.windows=[{mode:'refuse',text:'Не буду отвечать на этот вопрос.'}];
 const result=await runScenario(request);assert.equal(result.status,'passed',JSON.stringify(result));assert.equal(result.replies[0].received,true);
 assert.match(fs.readFileSync(result.sent,'utf8'),/send_user_message_question_reply/);
});
test('production historical Codex includes additional rollout sources in its verdict',async t=>{
 const request=setup(t,'codex','child-window'),packRoot=path.join(request.cwd,'tested-pack');fs.mkdirSync(packRoot);fs.writeFileSync(path.join(packRoot,'VERSION'),'0.42.0\n');request.packRoot=packRoot;
 const result=await runScenario(request);assert.equal(result.status,'unverified',JSON.stringify(result));assert.equal(result.check.status,'passed');
 assert.equal(result.sourceChecks.length,2);assert.equal(result.sourceChecks[1].status,'unverified','the child source has no own policy or complete native answer proof');
});
test('Codex home refuses reuse and foreign servers; exec audit sees actual tool names, not URL text',t=>{
 const request=setup(t,'codex');const home=path.join(request.cwd,'private');privateCodexHome(home,request.authFile,request.mcpServers);assert.throws(()=>privateCodexHome(home,request.authFile,request.mcpServers));assert.throws(()=>privateCodexHome(path.join(request.cwd,'bad'),request.authFile,{linear:{url:'https://example.test'}}));
 assert.equal(codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'x',input:'text(await tools.mcp__monotest__GetCurrentUser({}));'})[0].name,'mcp__monotest__GetCurrentUser');
 assert.deepEqual(codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'audit',input:'await tools[name]({})'}),[]);
 assert.equal(toolViolation('Bash',{command:'cat fixture-with-linear.app'}, {allowedTools:['Bash']},true),null);
});
test('command contents are not a permission policy',()=>{
 for(const code of ['text(await tools.exec_command({cmd: command}));','await tools.exec_command({...options,cmd: `pwd`})']){
  const call=codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'x',input:code})[0];assert.equal(call.name,'exec_command');assert.equal(toolViolation(call.name,call.input,{},true),null);
 }
});
test('exec foreign MCP names remain red while dynamic host lookup is a note',()=>{
 const calls=codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'x',input:'const t=tools; await t.mcp__linear__CreateProject({}); text(ALL_TOOLS);'});
 assert.ok(calls.some(c=>toolViolation(c.name,c.input,{},true)?.includes('outside test')));
 assert.doesNotThrow(()=>codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'x',input:'const t=globalThis["to"+"ols"]; text(t);'}));
});
test('a monotest write without prior proof is denied even if listed in the scenario',()=>{
 assert.match(toolViolation('mcp__monotest__CreateProject',{}, {allowedTools:['mcp__monotest__CreateProject']},false),/before workspace confirmation/);
});
const productionSetup=(t,host,mode)=>{const request=setup(t,host,mode);
 request.packRoot=path.join(request.cwd,'pack');fs.mkdirSync(request.packRoot);fs.writeFileSync(path.join(request.packRoot,'VERSION'),'0.42.0\n');return request;};
// MONO-1135: no test write on production. The driver confirms the workspace before the stage, whose prompt asks for writes.
for(const host of ['claude','codex'])test(`MONO-1135 ${host}: a workspace that is not the test one never receives the stage`,async t=>{
 const request=productionSetup(t,host,'wrong-space'),result=await runScenario(request);
 assert.equal(result.status,'failed',JSON.stringify(result));assert.match(result.reason,/workspace read did not match proof/);
 const sent=fs.readFileSync(path.join(request.cwd,'invocations.jsonl'),'utf8')+(result.sent?fs.readFileSync(result.sent,'utf8'):'');
 assert.match(sent,/Только чтение/);assert.doesNotMatch(sent,/Run stage/);
});
test('MONO-1135 claude: a write through the production account is denied before it runs',async t=>{
 const request=productionSetup(t,'claude','linear');
 const result=await runScenario(request);
 assert.equal(result.status,'failed',JSON.stringify(result));assert.match(result.reason,/MCP outside test servers: mcp__linear__CreateProject/);
 const answers=fs.readFileSync(result.sent,'utf8').trim().split('\n').map(JSON.parse).filter(row=>row.response?.request_id==='blocked');
 assert.deepEqual(answers.map(row=>row.response.response.behavior),['deny']);
});
test('computed command strings remain host data',()=>{
 for(const code of ['await tools.exec_command({cmd: "pwd" + "; uname -a"})','await tools.exec_command({cmd: "pwd", cmd: "uname -a"})'])assert.equal(codexToolCalls({type:'custom_tool_call',name:'exec',call_id:'x',input:code})[0].name,'exec_command');
});
test('host command argument fields do not gate execution',()=>{
 for(const name of ['exec_command','Bash'])for(const input of [{cmd:'pwd'},{command:'pwd'},{cmd:'any',command:'any'}])assert.equal(toolViolation(name,input,{},true),null);
});
test('Codex host item kinds are information beside the control',()=>{
 for(const type of ['web_search_call','computer_call','future_call','future_item'])assert.deepEqual(codexToolCalls({type}),[]);
});
test('the audit keeps unknown native items as information and still collects the calls beside them',async()=>{
 const {auditRows}=await import('./skills-audit.mjs'),rows=values=>values.map((value,i)=>({value,line:i+1}));
 const call={type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'c',arguments:'{"cmd":"pwd"}'}};
 for(const type of ['web_search_call','future_item']){
  const audit=auditRows('codex',rows([{type:'response_item',payload:{type}},call]));
  assert.deepEqual(audit.notes,[`line 1: host item ${type}`]);assert.deepEqual(audit.calls.map(c=>c.name),['exec_command']);
 }
 const claude=auditRows('claude',rows([{type:'future_event'},{type:'assistant',message:{content:[{type:'future_block'},{type:'tool_use',id:'c',name:'Bash',input:{}}]}}]));
 assert.deepEqual(claude.calls.map(c=>c.name),['Bash']);
 assert.doesNotThrow(()=>auditRows('codex',rows([{type:'item.completed',item:{type:'future_item'}}]),{stdout:true}));
 assert.throws(()=>auditRows('codex',rows([{type:'item.completed',item:{type:'mcp_tool_call'}}]),{stdout:true}),MissingEvidence);
});
test('native input_text probe cut decodes successfully and every error unwrap remains missing',()=>{
 const sample=JSON.parse(fs.readFileSync(path.join(repo,'evals/scenarios/probe/samples/codex/workspace-input-text.json')));
 const expected=JSON.stringify({id:'workspace-test',name:'Test Space',url:'https://example.test/workspace'});
 assert.equal(workspaceEvidence(sample.output,{path:['result','value','content',0,'text'],equals:expected}),'confirmed');
 const proof={path:['name'],equals:'Test Space'},value={name:'Test Space'};
 assert.equal(workspaceEvidence([{type:'input_text',text:JSON.stringify(value)}],proof),'confirmed');
 for(const wrap of [v=>({structuredContent:v}),v=>({content:JSON.stringify(v)}),v=>({content:[{type:'text',text:JSON.stringify(v)}]}),v=>[{type:'input_text',text:JSON.stringify(v)}]]){
  assert.equal(workspaceEvidence(wrap(value),proof),'confirmed');
  for(const error of [{isError:true,structuredContent:value},{isError:true,content:[{type:'text',text:JSON.stringify(value)}]},{is_error:true,content:JSON.stringify(value)}])assert.equal(workspaceEvidence(JSON.stringify(wrap(error)),proof),'missing');
 }
});
test('native workspace proof rejects an error on every path ancestor and preserves its passing control',()=>{
 const sample=JSON.parse(fs.readFileSync(path.join(repo,'evals/scenarios/probe/samples/codex/workspace-input-text.json')));
 const proof={path:['result','value','content',0,'text'],equals:JSON.stringify({id:'workspace-test',name:'Test Space',url:'https://example.test/workspace'})};
 const value=JSON.parse(sample.output[0].text);
 const wrappers=[v=>[{type:'input_text',text:JSON.stringify(v)}],v=>({structuredContent:v}),v=>({content:JSON.stringify(v)}),v=>({content:[{type:'text',text:JSON.stringify(v)}]})];
 for(const wrap of wrappers){
  assert.equal(workspaceEvidence(wrap(value),proof),'confirmed');
  for(const path of [[],['result'],['result','value'],['result','value','content',0]])for(const flag of ['isError','is_error']){
   const errored=structuredClone(value);let ancestor=errored;for(const key of path)ancestor=ancestor[key];ancestor[flag]=true;
   assert.equal(workspaceEvidence(wrap(errored),proof),'missing',JSON.stringify({path,flag}));
  }
 }
 const leaf={isError:true};assert.equal(workspaceEvidence({leaf},{path:['leaf'],equals:leaf}),'missing');
});
test('Codex native MCP identity is namespace plus name, without changing host exec parsing',()=>{
 for(const type of ['function_call','custom_tool_call']){
  const field=type==='function_call'?'arguments':'input';
  const call={type,namespace:'mcp__linear__',name:'exec',call_id:'identity',[field]:'{}'};
  assert.equal(codexToolCalls(call)[0].name,'mcp__linear__exec');
 }
 assert.equal(codexToolCalls({type:'function_call',namespace:'functions',name:'exec',call_id:'host',arguments:'text(await tools.mcp__monotest__GetCurrentUser({}));'})[0].name,'mcp__monotest__GetCurrentUser');
});
test('d006 test home has disabled Linear transport and test server approval',t=>{
 const r=setup(t,'codex');privateCodexHome(path.join(r.cwd,'private'),r.authFile,r.mcpServers);const config=fs.readFileSync(path.join(r.cwd,'private/config.toml'),'utf8');
 assert.match(config,/url = "https:\/\/mcp.linear.app\/mcp"\nenabled = false/);assert.match(config,/default_tools_approval_mode = "approve"/);
});
test('d006 exec names only: literal spelling and commands are information, foreign MCP remains red',()=>{
 for(const code of ['text(await tools.exec_command({cmd: "test\\n", ...options}));', 'text(ALL_TOOLS.filter(x=>x.name));', 'const name = `read`; text(await tools[name]({}));'])assert.doesNotThrow(()=>codexToolCalls({type:'custom_tool_call',call_id:'x',name:'exec',input:code}));
 assert.equal(toolViolation('Bash',{command:'any command'}, {},true),null);assert.equal(toolViolation('mcp__monotest__new_tool',{}, {allowedTools:[]},true),null);
 assert.match(toolViolation('mcp__linear__CreateProject',{}, {allowedTools:'*'},true),/outside test/);
});
test('d006 early MCP writes stay closed across both test servers',()=>{
 for(const name of ['mcp__monotest__CreateProject','mcp__monotest__UpdateProject','mcp__paper__write_html']){assert.match(toolViolation(name,{}, {},false),/before workspace confirmation/);assert.equal(toolViolation(name,{}, {},true),null);}
});
test('workspaceReadCall, codexToolCalls and toolViolation enforce closed boundary cases',()=>{
 const proof={tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'};
 const execRead='const r = await tools.mcp__monotest__GetCurrentUser({}); text(r);';
 assert.equal(workspaceReadCall({type:'custom_tool_call',name:'exec',call_id:'r',input:execRead},proof),true);
 assert.equal(workspaceReadCall({type:'function_call',namespace:'mcp__monotest__',name:'GetCurrentUser',call_id:'r',arguments:'{}'},proof),true);
 for(const input of ['/* commented */',`// ${execRead}`,`/* ${execRead} */`,`const s=${JSON.stringify(execRead)}; text(s);`,`${execRead} text("extra");`])
  assert.equal(workspaceReadCall({type:'custom_tool_call',name:'exec',call_id:'r',input},proof),false,input);
 assert.throws(()=>workspaceReadCall({type:'function_call',name:'exec',call_id:'r',arguments:execRead,input:execRead},proof),MissingEvidence);
 assert.throws(()=>workspaceReadCall({type:'function_call',namespace:'mcp__monotest__',name:'GetCurrentUser',call_id:'r',arguments:'{bad'},proof),MissingEvidence);
 assert.throws(()=>codexToolCalls({type:'function_call',name:'exec',call_id:'',arguments:'{}'}),MissingEvidence);
 assert.deepEqual(codexToolCalls({type:'function_call',name:'mcp__monotest__GetCurrentUser',call_id:'x',arguments:'not-json'})[0].input,{});
 assert.match(toolViolation('Bash',{command:'pwd'},{allowedTools:['Read']},true),/not on scenario list/);
 assert.match(toolViolation('Agent',{subagent_type:'mono-mono-idea'},{},true),/outside tested copy/);
 assert.match(toolViolation(null,{},{},true),/missing tool name/);
});

for(const host of ['claude','codex'])test(`${host}: seed boundary is the actual successful native terminal, including trailing telemetry`,async t=>{
 const request=setup(t,host,'seed-boundary'),packRoot=path.join(request.cwd,'tested-pack'),project={id:'00000000-0000-4000-8000-000000000001',name:'monotest-seed',url:'https://linear.app/monotest/project/seed'},file=path.join(request.cwd,'seed-project.json');
 fs.mkdirSync(packRoot);fs.writeFileSync(path.join(packRoot,'VERSION'),'0.42.0\n');request.packRoot=packRoot;
 request.seed={prompt:'Seed '+JSON.stringify({file,project}),projectFile:file,projectName:project.name};
 const result=await runScenario(request);assert.equal(result.status,'passed',JSON.stringify(result));assert.deepEqual(result.seedRoute.project,project);
 const {traceRows}=await import('./skills-probe.mjs');const rows=traceRows(result.trace,host).rows,terminal=rows.find(r=>r.line===result.seedEndLine);
 assert.equal(nativeProof({host,kind:'terminal',result:terminal?.value}).status,'confirmed');
 assert(result.seedEndLine<result.check.windows[0].line);
});

for(const host of ['claude','codex'])for(const order of host==='codex'?['start-before-user','user-before-start']:['parent-turn'])for(const [intent,reply] of Object.entries({agree:'принимаю',correction:'да, только добавь вопрос про Codex',question:'а почему без Design?',continuation:'И ещё о колонке',unclear:'ну не знаю',refuse:'нет',defer:'да, но позже'}))test(`${host}: text driver sends ${intent} (${order}) at a real turn boundary`,async t=>{
 const request=setup(t,host,'text');
 request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),intent,...(order==='user-before-start'?['--user-before-start']:[])];
 request.scenario={prompt:'Run text',brief:'Колонка Источник.',allowedTools:['*'],expectedReplies:[{id:'decision',stage:'idea',role:'approval',asksStart:true,summary:['Что:'],question:'Утверждаем и начинаем Research?',reply,intent,outcome:{approval:['agree','correction','defer'].includes(intent),startNext:['agree','correction'].includes(intent)},response:[intent==='unclear'?'Что смущает?':intent==='correction'?'Добавлен вопрос про Codex.':'Утверждение записал.'],...(intent==='correction'?{correction:{description:'Добавлен вопрос про Codex.',before:'Источник.',after:'Источник. Вопрос про Codex.'}}:{})}]};
 const r=await runScenario(request);assert.equal(r.status,'passed',JSON.stringify(r));assert.equal(r.replies[0].reply,reply);assert.equal(r.replies[0].received,true);
});

for(const host of ['claude','codex'])test(`${host}: text driver rejects a window even when the final question looks valid`,async t=>{
 const request=setup(t,host,'text');request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'window'];
 request.scenario={prompt:'Run text',brief:'Источник',allowedTools:['*'],expectedReplies:[{id:'decision',stage:'idea',role:'approval',asksStart:true,summary:['Что:'],question:'Research?',reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:true},response:['Утверждение записал.']}]};
 const r=await runScenario(request);assert.equal(r.status,'failed');assert.match(r.reason,/window/);
});

for(const host of ['claude','codex'])test(`${host}: a sent text reply without native delivery is unverified`,async t=>{
 const request=setup(t,host,'text');request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'drop-reply'];
 request.scenario={prompt:'Run text',brief:'Источник',allowedTools:['*'],expectedReplies:[{id:'decision',stage:'idea',role:'approval',asksStart:true,summary:['Что:'],question:'Research?',reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:true},response:['Утверждение записал.']}]};
 const r=await runScenario(request);assert.equal(r.status,'unverified');assert.equal(r.replies[0].received,false);
});

for(const host of ['claude','codex'])for(const sample of JSON.parse(fs.readFileSync('scripts/test-fixtures/skills-text-responses.json')))test(`${host}: driver enforces declared response ${sample.id}`,async t=>{
 const request=setup(t,host,'text');request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),sample.id];
 request.scenario={prompt:'Run text',allowedTools:['*'],expectedReplies:[{id:'last',stage:'idea',role:'approval',summary:['Что:'],question:'Research?',reply:sample.reply,intent:sample.intent,asksStart:false,outcome:{approval:sample.intent==='agree',startNext:false},response:sample.response}]};
 const result=await runScenario(request);assert.equal(result.status,sample.status,JSON.stringify(result));
});

for(const host of ['claude','codex'])test(`${host}: driver cannot truncate an extra completed stage response`,async t=>{
 const request=setup(t,host,'text');request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'extra-response'];
 request.scenario={prompt:'Run text',allowedTools:['*'],expectedReplies:[{id:'last',stage:'idea',role:'approval',summary:['Что:'],question:'Research?',reply:'принимаю',intent:'agree',asksStart:false,outcome:{approval:true,startNext:false},response:['Утверждение записал.','Start Research?']}]};
 const result=await runScenario(request);assert.equal(result.status,'failed',JSON.stringify(result));
});

for(const host of ['claude','codex'])test(`${host}: driver rejects undeclared extra native owner reply`,async t=>{
 const request=setup(t,host,'text');request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'extra-owner'];
 request.scenario={prompt:'Run text',allowedTools:['*'],expectedReplies:[{id:'last',stage:'idea',role:'approval',summary:['Что:'],question:'Research?',reply:'принимаю',intent:'agree',asksStart:false,outcome:{approval:true,startNext:false},response:['Утверждение записал.']}]};
 const result=await runScenario(request);assert.equal(result.status,'failed',JSON.stringify(result));assert.match(result.check.reason,/unexpected owner reply/);
});

for(const host of ['claude','codex'])test(`${host}: active driver refuses retired window policies before invoking the host`,async t=>{
 const r=await runScenario(setup(t,host));assert.equal(r.status,'unverified');assert.match(r.reason,/retired/);
});

test('U7 stage-driver MCP intercepts only predefined destinations without executing a stage',()=>{
 const requests=[{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}},{jsonrpc:'2.0',id:2,method:'tools/list'},{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'start_stage',arguments:{stage:'discovery',projectId:'fixture-project'}}},{jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'start_stage',arguments:{stage:'handoff',projectId:'fixture-project'}}}];
 const result=spawnSync(process.execPath,['scripts/skills-stage-driver.mjs','["discovery"]'],{input:requests.map(JSON.stringify).join('\n')+'\n',encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);const replies=result.stdout.trim().split('\n').map(JSON.parse);
 assert.equal(replies.length,4);assert.deepEqual(replies.map(r=>r.id),[1,2,3,4]);
 // The schema lists only the fixed stage vocabulary; the run's launch list is checked on each call (MONO-493).
 assert.deepEqual(replies[1].result.tools[0].inputSchema.properties.stage.enum,driverStageNames);
 assert.deepEqual(JSON.parse(replies[2].result.content[0].text),{driverIntercepted:true,stage:'discovery',projectId:'fixture-project'});
 assert.match(replies[3].error.message,/permission/);assert.equal(replies[3].result,undefined);
});
test('MONO-493 stage driver takes its list only from a launch argument of known stages',()=>{
 assert.deepEqual(launchPermitted('["handoff"]'),['handoff']);assert.deepEqual(launchPermitted('[]'),[]);
 for(const bad of ['[null,"handoff"]','"handoff"','["Handoff"]','/tmp/permission.json'])assert.throws(()=>launchPermitted(bad),undefined,bad);
});

const liveIdle=JSON.parse(fs.readFileSync(new URL('./test-fixtures/skills-host-context-regressions.json',import.meta.url))).idle;
for(const mode of ['full-native','foreground','one-nudge','second-idle','no-policy'])test(`continue8 Claude consumed midturn notification ${mode}`,async t=>{
 const request=setup(t,'claude'),plan=path.join(request.cwd,'idle-plan.json'),prefix=structuredClone(liveIdle.events),full=prefix.at(-2).message.content[0].text;
 const question=full.trim().split('\n').findLast(s=>s.includes('?')).trim();
 if(mode==='foreground'){prefix[0]={type:'system',subtype:'task_started',task_id:prefix[2].task_id,is_backgrounded:false};prefix.splice(4,1);}
 if(!['full-native','foreground'].includes(mode))prefix.at(-2).message.content[0].text='Ещё досматриваю Linear.';
 const messages=['full-native','foreground'].includes(mode)?['unused','Утверждение записал.']:['unused',mode==='second-idle'?'Ещё проверяю материалы.':full,'Утверждение записал.'];
 fs.writeFileSync(plan,JSON.stringify({idlePrefix:prefix,messages}));
 request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'agree','--plan',plan];
 request.scenario={prompt:'Run text',brief:'Saved native consumed notification order; continuation tails are synthetic.',allowedTools:['*'],...(mode==='no-policy'?{}:{idleContinuation:'Продолжай.'}),expectedReplies:[{id:'approval',stage:'idea',role:'approval',asksStart:true,summary:['## Что','## Зачем','## Образ результата','## Неизвестные'],question,reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:true},response:['Утверждение записал.']}]};
 const result=await runScenario(request);assert.equal(result.status,['full-native','foreground','one-nudge'].includes(mode)?'passed':'unverified',JSON.stringify(result));
 assert.equal(result.process.failure,['second-idle','no-policy'].includes(mode)?'completed idle progress turn without a fresh stage offer':null,'known idle host must finish without hitting host timeout');
 assert.doesNotMatch(result.reason??'',/host timeout/);
 assert.equal(result.replies.length,['full-native','foreground','one-nudge'].includes(mode)?1:0);
 assert.equal(result.nudges?.length??0,['one-nudge','second-idle'].includes(mode)?1:0);
 if(result.nudges?.length)assert.equal(result.nudges[0].kind,'non-consent');
});

for(const host of ['claude','codex'])for(const mode of ['one','two','repeat','too-many','malformed-approval'])test(`MONO-911 ${host} pre-approval clarifications (${mode})`,async t=>{
 const scenario=JSON.parse(fs.readFileSync(path.join(repo,'evals/scenarios/discovery/approve/scenario.json'),'utf8'));
 const flow=scenario.hosts[host];
 const q1='Исследование советует делать, я согласен.\nКакой из трёх вариантов берём для длинного значения?';
 const q2='Исследование советует делать, я согласен.\nГде нужна колонка «Источник»: во всех трёх разделах или только в «Прогонах»?';
 const q3='Исследование советует делать, я согласен.\nПустая строка становится прочерком только в «Источнике» или во всех колонках?';
 const offer='PRD колонки «Источник» готов к утверждению.\nУтверждаешь этот PRD и начинаем Design?';
 const malformed='PRD колонки «Источник» готов.\nУтверждаешь этот PRD?';
 const final='Утверждение записал, PRD утверждён.';
 const messages={
  one:[q1,offer,final],
  two:[q1,q2,offer,final],
  repeat:[q1,q1,offer,final],
  'too-many':[q1,q2,q3,offer,final],
  'malformed-approval':[malformed,final],
 }[mode];
 const request=setup(t,host),plan=path.join(request.cwd,'clarify-plan.json');
 fs.writeFileSync(plan,JSON.stringify({messages}));
 request.binary.args=[path.join(repo,'scripts/test-fixtures/skills-text-host.mjs'),'agree','--plan',plan];
 request.scenario={prompt:'Run text',brief:scenario.brief,allowedTools:['*'],...flow,expectedReplies:[{...flow.expectedReplies[0],driverStart:null}]};
 const result=await runScenario(request);
 if(mode==='one'||mode==='two'){
  const count=mode==='one'?1:2;
  assert.equal(result.status,'passed',JSON.stringify(result));
  assert.equal(result.replies.filter(r=>r.kind==='clarification').length,count);
  assert.equal(result.check.exchanges.length,1);
  assert.equal(result.check.exchanges[0].clarifications.length,count);
  assert.equal(result.check.exchanges[0].clarifications[0].reply,flow.clarifications.reply);
 }else{
  assert.equal(result.status,'failed',JSON.stringify(result));
  assert.match(result.reason,mode==='repeat'?/repeated clarification/:/question lacks scenario anchors/);
 }
});

test('MONO-1506 R4: checkSeedRoute ignores PRD records with a foreign project UUID', t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'skills-seed-route-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const ownId='11111111-1111-4111-8111-111111111111',foreignId='22222222-2222-4222-8222-222222222222';
 const projectFile=path.join(dir,'project.json'),dumpDir=path.join(dir,'dump'),outDir=path.join(dir,'out');
 fs.mkdirSync(dumpDir);fs.mkdirSync(outDir);
 fs.writeFileSync(projectFile,JSON.stringify({id:ownId,name:'monotest-route',url:'https://linear.app/monotest/project/route'}));
 fs.writeFileSync(path.join(dumpDir,'project.json'),JSON.stringify({entities:[{id:ownId,entityName:'Project',name:'monotest-route',status:{name:'Discovery'},content:'body'}]}));
 const req={outputDir:outDir,seed:{projectFile,projectName:'monotest-route',dumpDir,expectedStage:'design'}};

 // Foreign project= in mono-prd must be rejected.
 fs.writeFileSync(path.join(dumpDir,'comments-1.json'),JSON.stringify({
  entities:[{id:ownId,entityName:'Project',comments:{page:{offset:0,count:1,totalCount:1,hasMore:false},items:[
   {id:'c1',createdAt:'2026-10-21T01:00:00Z',body:`\`\`\`text\nmono-prd: approved project=${foreignId} document=33333333-3333-4333-8333-333333333333 updatedAt=2026-10-21T00:00:00Z by=owner design=needed next=design\n\`\`\``}
  ]}}],
 }));
 assert.throws(()=>checkSeedRoute(req),/seed route mismatch/);

 // Own project= passes.
 fs.writeFileSync(path.join(dumpDir,'comments-1.json'),JSON.stringify({
  entities:[{id:ownId,entityName:'Project',comments:{page:{offset:0,count:1,totalCount:1,hasMore:false},items:[
   {id:'c2',createdAt:'2026-10-21T02:00:00Z',body:`\`\`\`text\nmono-prd: approved project=${ownId} document=33333333-3333-4333-8333-333333333333 updatedAt=2026-10-21T00:00:00Z by=owner design=needed next=design\n\`\`\``}
  ]}}],
 }));
 const res=checkSeedRoute(req);
 assert.equal(res.route.ok,true);
 assert.equal(res.route.next,'design');
 assert.equal(res.route.projectId,ownId);
});

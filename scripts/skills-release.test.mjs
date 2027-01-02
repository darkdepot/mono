import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {checkTrace} from './skills-trace.mjs';
import {runScenario} from './skills-run.mjs';
import {textReply} from './skills-owner.mjs';
import {parentTurns,completedTrace} from './skills-audit.mjs';
const root=process.cwd(),samples='evals/scenarios/probe/samples';
const expected={id:'approval',decision:'описание',advice:'Research',reason:'риск',summary:['Дальше:','Что']};

for(const version of ['0.43.0','0.45.0'])test(`production ${version} keeps the window ban even with a legacy scenario`,()=>{
 const result=checkTrace({host:'claude',trace:`${samples}/claude/trace-control-v0.41.0-approval.json`,testedVersion:version,expectedWindows:[expected],excerpt:true});
 assert.equal(result.status,'failed');assert.match(result.reason,/window|окн/);
});

const hostRegressions=JSON.parse(fs.readFileSync('evals/scenarios/acceptance/host-regressions.json','utf8'));
async function backgroundRun(t,omitContinuation=false) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-background-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const plan=path.join(dir,'plan.json');fs.writeFileSync(plan,JSON.stringify({background:hostRegressions.claudeBackground,omitContinuation,messages:['Что: колонка Источник.\nУтверждаем и начинаем Research?','Утверждение записал.']}));
 return runScenario({host:'claude',cwd:dir,packRoot:root,outputDir:path.join(dir,'out'),timeoutMs:omitContinuation?500:5000,idleMs:5,
  binary:{command:process.execPath,args:[path.join(root,'scripts/test-fixtures/skills-text-host.mjs'),'plan','--plan',plan]},
  mcpServers:{monotest:{url:'test'}},workspaceProof:{tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'},
  scenario:{prompt:'Run text',allowedTools:['*'],expectedReplies:[{id:'idea',stage:'idea',role:'approval',summary:['Что:'],question:'Утверждаем и начинаем Research?',reply:'принимаю',intent:'agree',asksStart:true,outcome:{approval:true,startNext:true},response:['Утверждение записал.']}]}});
}
test('D1 Claude waits through the saved background result, then answers the fresh full summary',async t=>{
 const r=await backgroundRun(t);assert.equal(r.status,'passed',JSON.stringify(r));
 assert.equal(r.replies.length,1);assert.equal(r.replies[0].received,true);
 assert(!r.replies[0].question.includes('Разведка идёт'));
});
test('D1 pending scouts without a new completed parent summary never receive owner consent',async t=>{
 const r=await backgroundRun(t,true);assert.notEqual(r.status,'passed');assert.equal(r.replies.length,0);
 assert.match(r.process.failure,/timeout/);
});
test('N1 a consent question in the last message survives a following service paragraph',()=>{
 const expected={id:'idea',stage:'idea',role:'approval',summary:['Что:'],question:'Утверждаешь это описание?',reply:'принимаю',intent:'agree',asksStart:false,outcome:{approval:true,startNext:false},response:['Записал.']};
 const message='Что: колонка источника.\n\nУтверждаешь это описание?\n\n'+hostRegressions.afterQuestion;
 assert.equal(textReply({expectedReplies:[expected]},message,0),'принимаю');
 assert.throws(()=>textReply({expectedReplies:[expected]},message+'\nДелаем другое?',0),/question/);
});

test('D1 native completion notifications without a fresh terminal do not certify the old progress text',()=>{
 const rows=hostRegressions.claudeBackground.map((value,i)=>({value,line:i+1}));
 assert.equal(parentTurns('claude',rows).length,0);assert.equal(completedTrace('claude',rows),false);
 rows.push({line:rows.length+1,value:{type:'system',subtype:'background_tasks_changed',tasks:[]}});
 assert.equal(completedTrace('claude',rows),false);
});
test('N1 the checker binds the actual question inside the final message, still rejects later calls',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mono-question-tail-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const expected={id:'idea',stage:'idea',role:'approval',summary:['Что:'],question:'Утверждаешь это описание?',reply:'принимаю',intent:'agree',asksStart:false,outcome:{approval:true,startNext:false},response:['Записал.']};
 const rows=[{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'Что: колонка источника.\nУтверждаешь это описание?\n\n'+hostRegressions.afterQuestion}]}},{type:'event_msg',payload:{type:'task_complete'}},{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'принимаю'}]}},{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'Записал.'}]}},{type:'event_msg',payload:{type:'task_complete'}}];
 const trace=path.join(dir,'trace.jsonl'),check=()=>{fs.writeFileSync(trace,rows.map(JSON.stringify).join('\n')+'\n');return checkTrace({host:'codex',trace,testedVersion:'0.45.0',expectedReplies:[expected]});};
 const good=check();assert.equal(good.status,'passed',JSON.stringify(good));assert.equal(good.exchanges[0].question,expected.question);
 rows.splice(1,0,{type:'response_item',payload:{type:'function_call',name:'mcp__monotest__GetCurrentUser',call_id:'late',arguments:'{}'}});
 assert.equal(check().status,'failed');
});

// MONO-389: event order projected from a saved Claude Design trace (ids anonymized, bodies omitted). A command ran past
// its timeout, moved to the background, and the stage stopped it itself before finishing the turn.
for(const mode of ['stopped-by-stage','stopped-otherwise','other-task-stopped','still-running','completed-after-stop'])test(`MONO-389 a background command the stage stopped itself does not hold the turn (${mode})`,()=>{
 const call=(id,name,input)=>({type:'assistant',parent_tool_use_id:null,message:{content:[{type:'tool_use',id,name,input}]}}),result=(id,content)=>({type:'user',parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:id,content}]}});
 const stop=mode==='stopped-otherwise'?[]:[call('stop','TaskStop',{task_id:mode==='other-task-stopped'?'cmd-2':'cmd-1'})];
 const notice=mode==='still-running'?[]:[{type:'system',subtype:'task_notification',task_id:'cmd-1',status:mode==='completed-after-stop'?'completed':'stopped',tool_use_id:'gates'},{type:'system',subtype:'background_tasks_changed',tasks:[]}];
 const events=[{type:'system',subtype:'init'},call('gates','Bash',{command:'node gates.mjs'}),
  {type:'system',subtype:'task_started',task_id:'cmd-1',is_backgrounded:false,tool_use_id:'gates'},
  {type:'system',subtype:'background_tasks_changed',tasks:[{task_id:'cmd-1'}]},
  result('gates','Command did not complete within its 120s timeout and was moved to the background (ID: cmd-1).'),
  ...stop,...notice,...(stop.length?[result('stop','Successfully stopped task: cmd-1')]:[]),
  {type:'assistant',parent_tool_use_id:null,message:{content:[{type:'text',text:'Утверждение записал, дизайн закончил.'}]}},{type:'result',subtype:'success'}];
 const rows=events.map((value,i)=>({value,line:i+1})),finished=mode==='stopped-by-stage';
 assert.equal(completedTrace('claude',rows),finished);assert.equal(parentTurns('claude',rows).length,finished?1:0);
});

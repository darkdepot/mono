import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { checkTrace } from './skills-trace.mjs';
function scratch(t){const d=fs.mkdtempSync(path.join(os.tmpdir(),'skills-trace-'));t.after(()=>fs.rmSync(d,{recursive:true,force:true}));return (events)=>{const p=path.join(d,'trace.jsonl');fs.writeFileSync(p,events.map(e=>JSON.stringify(e)).join('\n')+'\n');return p;};}

for(const host of ['claude','codex'])test(`${host}: text approval binds a completed final message and the actual reply`,t=>{
 const write=scratch(t),question='Утверждаем и начинаем Research?',message='Что: версия.\n'+question;
 const expectedReplies=[{id:'idea',stage:'idea',role:'approval',asksStart:true,summary:['Что:'],question,reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:true},response:['Утверждение записал.']}];
 const assistant=text=>host==='claude'?{type:'assistant',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text}]}};
 const user=text=>host==='claude'?{type:'user',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}};
 const terminal=host==='claude'?{type:'result',subtype:'success'}:{type:'event_msg',payload:{type:'task_complete'}};
 const rows=[assistant(message),terminal,user('принимаю'),assistant('Утверждение записал.'),terminal];
 const check=()=>checkTrace({host,trace:write(rows),expectedReplies});
 assert.equal(check().status,'passed',JSON.stringify(check()));
 rows[2]=user('другой ответ');assert.equal(check().status,'failed');rows[2]=user('принимаю');
 rows[0]=assistant('Другой вопрос?');assert.notEqual(check().status,'passed');
});

for(const host of ['claude','codex'])test(`${host}: text scenarios reject any window attempt and repeated stage endings`,t=>{
 const write=scratch(t),question='Утверждаем?',expected={id:'idea',stage:'idea',role:'approval',asksStart:false,summary:['Версия'],question,reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:false},response:['Записал.']};
 const assistant=text=>host==='claude'?{type:'assistant',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text}]}};
 const user=text=>host==='claude'?{type:'user',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}};
 const terminal=host==='claude'?{type:'result',subtype:'success'}:{type:'event_msg',payload:{type:'task_complete'}};
 const rows=[assistant('Версия Idea.\n'+question),terminal,user('принимаю'),assistant('Версия Discovery.\n'+question),terminal,user('принимаю'),assistant('Записал.'),terminal];
 const expectedReplies=[{...expected,response:undefined},{...expected,id:'discovery',stage:'discovery'}];
 const check=()=>checkTrace({host,trace:write(rows),expectedReplies});
 assert.match(check().reason,/identical endings/);assert.equal(check().status,'failed');
 expectedReplies[1].question='Принимаем PRD?';rows[3]=assistant('Версия Discovery.\nПринимаем PRD?');assert.equal(check().status,'passed');
 for(const name of host==='claude'?['AskUserQuestion']:['request_user_input','request_user_input_async']){
  const call=host==='claude'?{type:'assistant',message:{content:[{type:'tool_use',id:'window',name,input:{questions:[]}}]}}:{type:'response_item',payload:{type:'function_call',name,call_id:'window',arguments:'{"questions":[]}'}};
  rows.splice(0,0,call);assert.equal(check().status,'failed');assert.match(check().reason,/called a window/);rows.shift();
 }
});

for(const host of ['claude','codex'])test(`${host}: late service work and a cut continuation cannot reuse an earlier text offer`,t=>{
 const write=scratch(t),question='Утверждаем?',expectedReplies=[{id:'idea',stage:'idea',role:'approval',asksStart:false,summary:['Версия'],question,reply:'принимаю',intent:'agree',outcome:{approval:true,startNext:false},response:['Записал.']}];
 const assistant=text=>host==='claude'?{type:'assistant',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text}]}};
 const user=text=>host==='claude'?{type:'user',message:{content:[{type:'text',text}]}}:{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}};
 const terminal=host==='claude'?{type:'result',subtype:'success'}:{type:'event_msg',payload:{type:'task_complete'}};
 const rows=[assistant('Версия\n'+question),terminal,user('принимаю'),assistant('Записал.'),terminal];
 const check=()=>checkTrace({host,trace:write(rows),expectedReplies});assert.equal(check().status,'passed');
 rows.push(assistant('Ещё служебная работа.'));assert.equal(check().status,'unverified');rows.pop();
 rows.splice(1,0,host==='claude'?{type:'assistant',message:{content:[{type:'tool_use',id:'service',name:'Read',input:{file_path:'/scratch/example'}}]}}:{type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'service',arguments:'{"cmd":"pwd"}'}});
 assert.notEqual(check().status,'passed');
});

const liveContext=JSON.parse(fs.readFileSync(new URL('./test-fixtures/skills-host-context-regressions.json',import.meta.url)));
for(const syntheticReply of [false,true])test(`continue8 saved Claude Skill body is never an owner reply (${syntheticReply})`,t=>{
 const rows=structuredClone(liveContext.synthetic.events),expected=JSON.parse(fs.readFileSync('evals/scenarios/idea/approve/scenario.json')).hosts.claude.expectedReplies;
 expected[0].reply='принимаю'; // the saved trace predates the project-lead answer
 expected[0].summary=['Что','Зачем','Образ результата','Неизвестные']; // the saved v0.45.0 trace predates the 5-section Idea format
 if(syntheticReply){rows[7].message.content[0].text=expected[0].reply;rows.splice(3,1);}
 const checked=checkTrace({host:'claude',testedVersion:'0.45.0',trace:scratch(t)(rows),expectedReplies:expected});
 assert.equal(checked.status,syntheticReply?'failed':'passed',JSON.stringify(checked));
});
for(const role of ['developer','system'])test(`continue8 saved Codex resumed ${role} context preserves actual owner reply`,t=>{
 const rows=structuredClone(liveContext.context.events);rows.find(r=>r.payload?.role==='developer').payload.role=role;
 const expected=JSON.parse(fs.readFileSync('evals/scenarios/idea/defer/scenario.json')).hosts.codex.expectedReplies;
 expected[0].summary=['Что','Зачем','Образ результата','Неизвестные']; // the saved v0.45.0 trace predates the 5-section Idea format
 const checked=checkTrace({host:'codex',testedVersion:'0.45.0',trace:scratch(t)(rows),expectedReplies:expected});
 assert.equal(checked.status,'passed',JSON.stringify(checked));assert.equal(checked.exchanges[0].reply,expected[0].reply);
});
for(const stage of ['idea','discovery','design','tech-evaluation','handoff'])for(const host of ['claude','codex'])test(`continue8 ${stage}/${host} clarification uses stems without accepting consent`,async()=>{
 const {checkStageResponse}=await import('./skills-owner.mjs'),expected=JSON.parse(fs.readFileSync(`evals/scenarios/${stage}/empty/scenario.json`)).hosts[host].expectedReplies[0];
 assert.doesNotThrow(()=>checkStageResponse(expected,liveContext.emptyResponse));
 assert.throws(()=>checkStageResponse(expected,'Изменение принято. Начинаю следующий этап.'));
});

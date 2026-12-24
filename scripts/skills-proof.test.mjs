import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import { auditRows } from './skills-audit.mjs';
import { nativeProof } from './skills-proof.mjs';
// Recorded payloads, synthetic linkage/envelopes and command contents. Every
// negative below is a synthetic perturbation, not an observed host refusal.
function control(host,kind,shape='function'){
 const id='test-call',proof={tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'};
 if(host==='codex'){
  const call={type:'response_item',payload:{type:`${shape}_call`.replace('custom_call','custom_tool_call'),name:kind==='command'?'exec_command':proof.tool,call_id:id,[shape==='function'?'arguments':'input']:'{}'}};
  const output=JSON.stringify(kind==='workspace'?{name:'Test Space'}:{exit_code:0,output:'/scratch'});
  const result={type:'response_item',payload:{type:shape==='function'?'function_call_output':'custom_tool_call_output',call_id:id,output}};
  return {host,kind,call,result,proof,callId:id};
 }
 const call={type:'assistant',message:{content:[{type:'tool_use',id,name:kind==='workspace'?proof.tool:'Bash',input:{}}]}};
 const result={type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:kind==='workspace'?'{"name":"Test Space"}':'/scratch'}]}};
 return {host,kind,call,result,proof,callId:id};
}
function layerPaths(r){
 if(r.host==='codex')return [[],['payload']];
 return [[],['message'],['message','content'],['message','content',0]];
}
test('every native proof consumer uses the same closed negative table beside its positive control',()=>{
 for(const host of ['claude','codex'])for(const kind of ['workspace','command'])for(const shape of host==='codex'?['function','custom']:['function']){
  const original=control(host,kind,shape),label=`${host}/${kind}/${shape}`;
  assert.equal(nativeProof(original).status,'confirmed',label);
  assert.equal(nativeProof({...original,result:null}).status,'unverified',`${label}: missing`);
  const unknown=structuredClone(original);unknown.result.type='unknown';assert.equal(nativeProof(unknown).status,'unverified',`${label}: unknown`);
  const unlinked=structuredClone(original);
  if(host==='codex')unlinked.call.payload.call_id='another-call';
  else unlinked.call.message.content[0].id='another-call';
  assert.equal(nativeProof(unlinked).status,'unverified',`${label}: unlinked`);
  for(const flag of ['isError','is_error'])for(const path of layerPaths(original)){
   const negative=structuredClone(original);let layer=negative.result;for(const key of path)layer=layer[key];layer[flag]=true;
   assert.equal(nativeProof(negative).status,'unverified',`${label}: synthetic ${flag} at ${path}`);
  }
  if(host==='codex')for(const flag of ['isError','is_error'])for(const wrap of [v=>v,v=>({structuredContent:v}),v=>({content:[{type:'input_text',text:JSON.stringify(v)}]})]){
   const negative=structuredClone(original),body=JSON.parse(negative.result.payload.output);body[flag]=true;negative.result.payload.output=JSON.stringify(wrap(body));
   assert.equal(nativeProof(negative).status,'unverified',`${label}: synthetic nested ${flag}`);
  }
 }
});

test('successful native Bash stdout stays data, including JSON and error-looking JSON',()=>{
 const request=control('claude','command');
 for(const stdout of ['{"ok":true}','[1,2]','true','null','0','"text"','{"isError":true}','{"is_error":true}','']){
  const r=structuredClone(request);r.result.message.content[0].content=stdout;
  assert.equal(nativeProof(r).status,'confirmed',stdout);
 }
});

for(const host of ['claude','codex'])test(`${host}: text replies need a real parent user message, never tool text`,()=>{
 const original=host==='claude'?{type:'user',message:{content:[{type:'text',text:'принимаю'}]}}:{type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'принимаю'}]}};
 const check=result=>nativeProof({host,kind:'text-message',result});
 assert.equal(check(original).value,'принимаю');
 const bad=structuredClone(original),blocks=host==='claude'?bad.message.content:bad.payload.content;
 blocks[0].type='tool_result';assert.equal(check(bad).status,'unverified');
 const flagged=structuredClone(original);(host==='claude'?flagged.message.content:flagged.payload.content)[0].is_error=true;assert.equal(check(flagged).status,'unverified');
 if(host==='claude')assert.equal(check({...original,parent_tool_use_id:'child'}).status,'unverified');
});

test('R2 production Codex window answers require the native envelope and every tested question identity',()=>{
 const id='tested-call',questions=[{title:'Первый вопрос?',options:['Да','Нет']},{title:'Второй вопрос?',options:['Сейчас','Позже']}];
 const call={type:'response_item',payload:{type:'function_call',name:'request_user_input_async',call_id:id,arguments:JSON.stringify({questions})}};
 const answers=questions.map((q,i)=>({questionItemId:JSON.stringify(['request_user_input_async',id,i]),question:q.title,answer:i?'':'Да'}));
 const envelope=items=>'<send_user_message_question_reply>\n'+JSON.stringify(items)+'\n</send_user_message_question_reply>\n';
 const check=(text,online=false,c=call)=>{
  const result={type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}};
  const status=nativeProof({host:'codex',kind:'answer',call:c,callId:id,result,...(online?{prompt:text}:{})}).status;
  const rows=[c,{type:'response_item',payload:{type:'function_call_output',call_id:id,output:'{"accepted":true}'}},{type:'event_msg',payload:{type:'task_complete'}},result].map((value,i)=>({value,line:i+1}));
  assert.equal(auditRows('codex',rows).windowProof(c,1,id).status,status,'offline window consumer');
  return status;
 };
 for(const online of [false,true]){
  assert.equal(check(envelope(answers),online),'confirmed');
  for(const text of ['Да','Не продолжай.',JSON.stringify(answers),envelope(answers)+'extra',envelope(answers).replace('send_user_message_question_reply','other'),envelope(answers.slice(0,1)),envelope([...answers,answers[0]]),envelope([answers[0],answers[0]]),envelope(answers.map(a=>({...a,questionItemId:JSON.stringify(['request_user_input_async','another-call',0])}))),envelope(answers.map((a,i)=>({...a,questionItemId:JSON.stringify(['request_user_input_async',id,1-i])}))),envelope(answers.map(a=>({...a,question:'another question'}))),envelope(answers.map(a=>({...a,answer:null}))),envelope(answers.map(a=>({...a,questionItemId:[a.questionItemId]})))])assert.equal(check(text,online),'unverified',text);
 }
 const foreign=structuredClone(call);foreign.payload.call_id='another-call';assert.equal(check(envelope(answers),false,foreign),'unverified');
 const missing=structuredClone(call);missing.payload.arguments='{}';assert.equal(check(envelope(answers),false,missing),'unverified');
});

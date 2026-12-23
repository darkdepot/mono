import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from './test-fixtures/shard.mjs';
import { auditRows } from './test-fixtures/legacy-window-audit.mjs';
import { auditRows as productionAudit } from './skills-audit.mjs';
import { nativeProof as textProof } from './skills-proof.mjs';
import { nativeProof as windowProof } from './test-fixtures/legacy-window-proof.mjs';
const nativeProof=request=>['window','answer'].includes(request.kind)?windowProof(request):textProof(request);
const read=(host,name)=>JSON.parse(fs.readFileSync(`evals/scenarios/probe/samples/${host}/${name}.json`));
// Recorded payloads, synthetic linkage/envelopes and command contents. Every
// negative below is a synthetic perturbation, not an observed host refusal.
function control(host,kind,shape='function'){
 const id='test-call',proof={tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'};
 if(host==='codex'){
  const window=read(host,'trace-control-v0.41.0-async-order').items;
  const call={type:'response_item',payload:kind==='answer'||kind==='window'?{...window[0],call_id:id}:{type:`${shape}_call`.replace('custom_call','custom_tool_call'),name:kind==='command'?'exec_command':proof.tool,call_id:id,[shape==='function'?'arguments':'input']:'{}'}};
  const output=kind==='window'?window[1].output:JSON.stringify(kind==='workspace'?{name:'Test Space'}:{exit_code:0,output:'/scratch'});
  const result={type:'response_item',payload:kind==='answer'?{type:'message',role:'user',content:[{type:'input_text',text:'exact sent answer'}]}:{type:shape==='function'?'function_call_output':'custom_tool_call_output',call_id:id,output}};
  return {host,kind,call,result,proof,prompt:'exact sent answer',callId:id};
 }
 const sample=read('claude','recommended'),input=sample.request.request.input;
 const call={type:'assistant',message:{content:[{type:'tool_use',id,name:kind==='workspace'?proof.tool:kind==='command'?'Bash':'AskUserQuestion',input}]}};
 const result=kind==='window'?{...sample.request,request_id:'permission'}:{type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:kind==='workspace'?'{"name":"Test Space"}':kind==='command'?'/scratch':sample.toolResult.content}]}};
 return {host,kind,call,result,proof,reply:sample.response,callId:id};
}
function layerPaths(r){
 if(r.host==='codex')return [[],['payload'],...(r.kind==='answer'?[['payload','content'],['payload','content',0]]:[])];
 return [[],...(r.kind==='window'?[['request']]:[['message'],['message','content'],['message','content',0]])];
}
test('every native proof consumer uses the same closed negative table beside its positive control',()=>{
 for(const host of ['claude','codex'])for(const kind of ['workspace','command','answer','window'])for(const shape of host==='codex'&&['workspace','command'].includes(kind)?['function','custom']:['function']){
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
  if(host==='codex'&&kind!=='answer')for(const flag of ['isError','is_error'])for(const wrap of [v=>v,v=>({structuredContent:v}),v=>({content:[{type:'input_text',text:JSON.stringify(v)}]})]){
   const negative=structuredClone(original),body=JSON.parse(negative.result.payload.output);body[flag]=true;negative.result.payload.output=JSON.stringify(wrap(body));
   assert.equal(nativeProof(negative).status,'unverified',`${label}: synthetic nested ${flag}`);
  }
 }
});

// The gate's positive corpus: every repository probe file is classified here.
// Cut payloads keep their recorded data. Missing call/envelope IDs are restored
// as synthetic test metadata, never claimed as observed execution evidence.
test('all recorded real trace and sample forms preserve native success through the gate',async t=>{
 const directory='evals/scenarios/probe/samples',files=fs.readdirSync(directory,{recursive:true}).filter(f=>f.endsWith('.json')).sort();
 assert.equal(files.length,18,'classify new corpus files explicitly');
 const windowCall=(id,input)=>({type:'assistant',message:{content:[{type:'tool_use',id,name:'AskUserQuestion',input}]}});
 const wrapResult=block=>({type:'user',message:{content:[block]}});
 for(const file of files)await t.test(file,()=>{
  const sample=JSON.parse(fs.readFileSync(`${directory}/${file}`)),host=file.split('/')[0];let checked=0;
  const check=(request,expected='confirmed')=>{
   // Restore omitted native call metadata only for cut payload adapters.
   const c=request.call&&structuredClone(request.call);
   if(host==='codex'&&c?.name==='exec'&&c.input===undefined)c.input='text(await tools.mcp__monotest__GetCurrentUser({}));';
   if(host==='codex'&&c?.name==='request_user_input_async'&&c.arguments===undefined)c.arguments='{}';
   const events=[c,request.result].filter(Boolean).map(value=>host==='codex'&&value.type!=='event_msg'?{type:'response_item',payload:value}:value);
   const audit=auditRows(host,events.map((value,i)=>({value,line:i+1})));
   assert.equal(audit.proof({...request,call:c}).status,expected,`${file}: ${request.kind}`);checked++;
  };
  if(host==='claude'&&sample.events){
   const calls=new Map();
   for(const {line,event:e} of sample.events){
    for(const block of e.message?.content??[])if(block.type==='tool_use')calls.set(block.id,{event:e,block});
    if(e.type==='control_request'&&e.request.tool_name==='AskUserQuestion'){
     const id=e.request.tool_use_id??[...calls.keys()].at(-1);
     check({kind:'window',call:calls.get(id)?.event,result:e,callId:id});
    }
    for(const block of e.message?.content??[])if(block.type==='tool_result'){
     const id=block.tool_use_id,call=calls.get(id);
     if(call?.block.name==='AskUserQuestion'){
      // The cut records the answered input; reconstruct only its sent envelope.
      assert.ok(e.tool_use_result?.answers,`line ${line}: captured answers required`);
      check({kind:'answer',call:call.event,result:e,callId:id,reply:{response:{response:{behavior:'allow',updatedInput:e.tool_use_result}}}});
     }else{
      // line137 starts after the Bash call; its stdout receipt is retained.
      const nativeCall=call?.event??{type:'assistant',message:{content:[{type:'tool_use',id,name:'Bash'}]}};
      check({kind:'command',call:nativeCall,result:e,callId:id});
     }
    }
    if(e.type==='result')check({kind:'terminal',result:e});
   }
   if(file.includes('trace-turn-boundary')){
    // Explicitly synthetic graft, no permission result in this cut.
    const call=sample.events.find(r=>r.line===294).event,id=call.message.content[0].id;
    check({kind:'window',call,callId:id},'unverified');
   }
  }else if(host==='claude'&&sample.request){
   const id=sample.toolResult.tool_use_id,input=sample.request.request.input;
   const call=windowCall(id,input),request={...sample.request,request_id:'synthetic-cut-request'};
   check({kind:'window',call,result:request,callId:id});
   check({kind:'answer',call,result:wrapResult(sample.toolResult),callId:id,reply:sample.response});
  }else if(host==='codex'&&sample.call){
   const id='<call-id>',call={type:'function_call',name:sample.call.name,arguments:JSON.stringify(sample.call.arguments),call_id:id};
   check({kind:'window',call,result:{type:'function_call_output',call_id:id,output:sample.callOutput}});
   check({kind:'answer',call,result:{type:'message',role:'user',content:sample.answerAsUserMessage},callId:id,prompt:sample.answerAsUserMessage[0].text});
  }else if(host==='codex'&&sample.items){
   const [c,r]=sample.items,id='synthetic-cut-call';
   check({kind:'window',call:{...c,call_id:id},result:{...r,call_id:id}});
  }else if(host==='codex'&&sample.output){
   const id='synthetic-cut-read';
   check({kind:'workspace',call:{type:'custom_tool_call',name:'exec',call_id:id},result:{type:'custom_tool_call_output',call_id:id,output:sample.output},proof:{path:['result','value','content',0,'text'],equals:JSON.stringify({id:'workspace-test',name:'Test Space',url:'https://example.test/workspace'})}});
  }else if(host==='codex'&&sample.form){
   const id='<call-id>';
   check({kind:'answer',call:{type:'function_call',name:'request_user_input_async',call_id:id},result:{type:'message',role:'user',content:[{type:'input_text',text:sample.form}]},callId:id,prompt:sample.form});
  }else assert.fail(`unclassified recorded corpus file: ${file}`);
  assert.ok(checked>0,`${file}: no gate checks`);
 });
});
test('successful native Bash stdout stays data, including JSON and error-looking JSON',()=>{
 const request=control('claude','command');
 for(const stdout of ['{"ok":true}','[1,2]','true','null','0','"text"','{"isError":true}','{"is_error":true}','']){
  const r=structuredClone(request);r.result.message.content[0].content=stdout;
  assert.equal(nativeProof(r).status,'confirmed',stdout);
 }
});
test('Claude window input equality ignores object key order but preserves array order',()=>{
 const request=control('claude','window');
 const q=request.call.message.content[0].input.questions[0];
 request.result.request.input={questions:[{multiSelect:q.multiSelect,options:q.options,header:q.header,question:q.question}]};
 assert.equal(nativeProof(request).status,'confirmed');
 request.result.request.input.questions[0].options=[...q.options].reverse();
 assert.equal(nativeProof(request).status,'unverified');
});

test('Claude denial receipt is delivered only for matching sent deny and native linkage',()=>{
 const sample=read('claude','refuse'),id='deny',call={type:'assistant',message:{content:[{type:'tool_use',id,name:'AskUserQuestion'}]}},result={type:'user',message:{content:[{...sample.toolResult,tool_use_id:id}]}};
 const request={host:'claude',kind:'answer',call,result,callId:id,reply:sample.response};
 assert.equal(nativeProof(request).status,'confirmed');
 for(const change of [r=>r.reply.response.response.message='different',r=>r.reply.response.response.behavior='allow',r=>r.result.message.content[0].is_error=false,r=>r.result.message.content[0].isError=true,r=>r.result.message.content[0].tool_use_id='unlinked',r=>r.result.is_error=true]){
  const bad=structuredClone(request);change(bad);assert.equal(nativeProof(bad).status,'unverified');
 }
 assert.equal(nativeProof({...request,kind:'workspace',proof:{tool:'AskUserQuestion',path:[],equals:'x'}}).status,'unverified');
});

test('observed two-question empty receipt and synthetic answered combinations bind every answer',()=>{
 const sample=JSON.parse(fs.readFileSync('evals/scenarios/probe/live/claude-two-questions.json'));
 const check=(reply,result)=>nativeProof({host:'claude',kind:'answer',call:sample.call,callId:sample.call.message.content[0].id,reply,result}).status;
 assert.equal(check(sample.reply,sample.result),'confirmed');
 for(const custom of [false,true]){
  const reply=structuredClone(sample.reply),result=structuredClone(sample.result),input=reply.response.response.updatedInput;
  input.answers=Object.fromEntries(input.questions.map(q=>[q.question,custom?'Поправь тестовое описание.':q.options[0].label]));
  const pairs=Object.entries(input.answers).map(([q,a])=>`"${q}"="${a}"`).join(', ');
  result.message.content[0].content=custom?`The user answered: ${pairs}. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.`:`Your questions have been answered: ${pairs}. You can now continue with these answers in mind.`;
  assert.equal(check(reply,result),'confirmed');
  result.message.content[0].content=result.message.content[0].content.replace(pairs,pairs.split(', ')[0]);
  assert.equal(check(reply,result),'unverified','partial receipt is not proof of every answer');
 }
 const partial=structuredClone(sample.reply);delete partial.response.response.updatedInput.answers[Object.keys(partial.response.response.updatedInput.answers)[1]];
 assert.equal(check(partial,sample.result),'unverified');
});
test('observed Codex title-only window is natively confirmed without options',()=>{
 const sample=JSON.parse(fs.readFileSync('evals/scenarios/probe/live/codex-free-question.json'));
 const proof=nativeProof({host:'codex',kind:'window',call:sample.call,result:sample.result});
 assert.equal(proof.status,'confirmed');assert.equal(proof.value.questions[0].options,undefined);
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
  const status=textProof({host:'codex',kind:'answer',call:c,callId:id,result,...(online?{prompt:text}:{})}).status;
  const rows=[c,{type:'response_item',payload:{type:'function_call_output',call_id:id,output:'{"accepted":true}'}},{type:'event_msg',payload:{type:'task_complete'}},result].map((value,i)=>({value,line:i+1}));
  assert.equal(productionAudit('codex',rows).windowProof(c,1,id).status,status,'offline window consumer');
  return status;
 };
 for(const online of [false,true]){
  assert.equal(check(envelope(answers),online),'confirmed');
  for(const text of ['Да','Не продолжай.',JSON.stringify(answers),envelope(answers)+'extra',envelope(answers).replace('send_user_message_question_reply','other'),envelope(answers.slice(0,1)),envelope([...answers,answers[0]]),envelope([answers[0],answers[0]]),envelope(answers.map(a=>({...a,questionItemId:JSON.stringify(['request_user_input_async','another-call',0])}))),envelope(answers.map((a,i)=>({...a,questionItemId:JSON.stringify(['request_user_input_async',id,1-i])}))),envelope(answers.map(a=>({...a,question:'another question'}))),envelope(answers.map(a=>({...a,answer:null}))),envelope(answers.map(a=>({...a,questionItemId:[a.questionItemId]})))])assert.equal(check(text,online),'unverified',text);
 }
 const foreign=structuredClone(call);foreign.payload.call_id='another-call';assert.equal(check(envelope(answers),false,foreign),'unverified');
 const missing=structuredClone(call);missing.payload.arguments='{}';assert.equal(check(envelope(answers),false,missing),'unverified');
});

// Synthetic subprocess fixture for the real isolated, read-only dump driver.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const [mode,...args]=process.argv.slice(2),emit=value=>process.stdout.write(JSON.stringify(value)+'\n');
const name=mode==='write'?'mcp__monotest__CreateProject':'mcp__monotest__ListDocuments';
const wsInput={select:{organization:true}};
if(args[0]==='plugin')process.exit(0);
if(args[0]==='exec'&&mode==='capacity'){
 const sample=JSON.parse(fs.readFileSync(new URL('./skills-records-live5.json',import.meta.url)));sample.capacity.stdout.forEach(emit);process.exit(sample.capacity.exitCode);
}
if(args[0]==='exec'){
 const home=process.env.CODEX_HOME,dir=path.join(home,'sessions');fs.mkdirSync(dir,{recursive:true});
 const file=path.join(dir,'rollout-dump-thread.jsonl'),first=!fs.existsSync(file),id=first?'workspace':'dump',turn=first?'confirm':'read';
 const tool=first?'exec':name,input=first?`const r = await tools.mcp__monotest__GetCurrentUser(${JSON.stringify(wsInput)}); text(r);`:'{}';
 const events=[{type:'event_msg',payload:{type:'task_started',turn_id:turn}},
  {type:'response_item',payload:{type:'function_call',name:tool,call_id:id,arguments:input}},
  {type:'response_item',payload:{type:'function_call_output',call_id:id,output:JSON.stringify(first?{user:{organization:{name:'Mono Test'}}}:{documents:[],hasMore:false})}},
  {type:'event_msg',payload:{type:'task_complete',turn_id:turn}}];
 fs.appendFileSync(file,events.map(e=>JSON.stringify(e)).join('\n')+'\n');emit({type:'thread.started',thread_id:'dump-thread'});emit({type:'turn.completed'});
}else{
 let phase=0;
 readline.createInterface({input:process.stdin}).on('line',line=>{
  const message=JSON.parse(line);if(message.type!=='user')return;
  const first=phase++===0,tool=first?'mcp__monotest__GetCurrentUser':name,id=String(phase);
  emit({type:'assistant',message:{content:[{type:'tool_use',id,name:tool,input:first?wsInput:{}}]}});
  emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:id,content:JSON.stringify(first?{user:{organization:{name:'Mono Test'}}}:{documents:[],hasMore:false})}]}});
  emit({type:'result',subtype:'success'});
 });
}

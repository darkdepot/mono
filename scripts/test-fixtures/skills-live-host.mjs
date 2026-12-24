// A terminal host in miniature: it prints to the screen and writes the native journal.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const args=process.argv.slice(2),home=process.env.CODEX_HOME;
if(args[0]==='plugin')process.exit(0);
const answer=prompt=>prompt==='Начни idea'?'Что: колонка Источник.\nУтверждаем?':'Записал утверждение.';
const append=(file,rows)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.appendFileSync(file,rows.map(row=>JSON.stringify({timestamp:new Date().toISOString(),...row})+'\n').join(''));};
let first=true;
if(home){
  const thread=args[0]==='resume'?args.at(-2):'live-thread',prompt=args.at(-1),file=path.join(home,'sessions',`rollout-${thread}.jsonl`),turn_id='turn-'+Date.now();
  const event=payload=>({type:'event_msg',payload}),item=payload=>({type:'response_item',payload});
  append(file,[...(args[0]==='resume'?[]:[{type:'session_meta',payload:{id:thread,source:'cli'}}]),event({type:'task_started',turn_id}),item({type:'message',role:'user',content:[{type:'input_text',text:prompt}]}),
    ...(args[0]==='resume'?[]:[item({type:'function_call',name:'mcp__monotest__GetCurrentUser',call_id:'w',arguments:'{}'}),item({type:'function_call_output',call_id:'w',output:'{"name":"Test Space"}'})]),
    item({type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:answer(prompt)}]}),event({type:'task_complete',turn_id})]);
  console.log(`> ${prompt}\n${answer(prompt)}`);setInterval(()=>{},1000);
}else{
  const session=args[args.indexOf('--session-id')+1],file=path.join(process.env.CLAUDE_CONFIG_DIR,'projects/test',session+'.jsonl');let n=0;
  const turn=prompt=>{
    const row=value=>({uuid:`${Date.now()}-${n++}`,...value}),message=(type,content)=>row({type,message:{role:type,content}});
    append(file,[message('user',prompt),...(first?[message('assistant',[{type:'tool_use',id:'w',name:'mcp__monotest__GetCurrentUser',input:{}}]),message('user',[{type:'tool_result',tool_use_id:'w',content:'{"name":"Test Space"}'}])]:[]),
      message('assistant',[{type:'text',text:answer(prompt)}]),row({type:'system',subtype:'turn_duration'})]);
    console.log(answer(prompt));first=false;
  };
  turn(args.at(-1));readline.createInterface({input:process.stdin}).on('line',turn);
}

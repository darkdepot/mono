// Synthetic host transport around the real MCP envelope shape. No network.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
const [mode,...args]=process.argv.slice(2),emit=e=>process.stdout.write(JSON.stringify(e)+'\n');
if(args[0]==='plugin')process.exit(0);
const id='00000000-0000-4000-8000-000000000001',stamp='2026-11-01T00:00:00Z';
const DOC_ID='00000000-0000-4000-8000-000000000101',ISSUE_ID='00000000-0000-4000-8000-000000000202';
const TEST_TEAM_ID='00000000-0000-4000-8000-000000000301',OTHER_TEAM_ID='00000000-0000-4000-8000-000000000302',FOREIGN_TEAM_ID='00000000-0000-4000-8000-000000000303';
const nativeIssue=mode.startsWith('native-no-team')?{
 entityName:'Issue',id:'00000000-0000-4000-8000-000000000130',identifier:'MON-130',
 project:{id},title:'Stage task',description:'Task without direct team',
 status:{id:'done',name:'Done',type:'completed'},labels:[],
 stateHistory:[{state:{id:'done',name:'Done',type:'completed'}}],
}:null;
function result(tool,input){
 if(tool==='CreateProject')return {entityName:'Project',id:'foreign',url:'https://linear.app/working/issue/x'};
 if(tool==='GetCurrentUser')return {user:{organization:{name:'Mono Test'}}};
 if(tool==='RetrieveEntities'){
  const ent=input.entities?.[0];
  if(ent?.type==='Project'&&input.selectByType?.Project?.comments){
   const offset=input.selectByType.Project.comments.offset??0;
   const more=offset===0;
   return {entities:[{entityName:'Project',id:ent.id,comments:{
    page:{offset,count:1,totalCount:2,hasMore:more},
    items:[{id:more?'c1':'c2',body:'comment',createdAt:stamp,updatedAt:stamp}],
   }}]};
  }
  if(ent?.type==='Issue'&&input.selectByType?.Issue?.comments){
   return {entities:[{entityName:'Issue',id:ent.id,comments:{page:{offset:0,count:0,totalCount:0,hasMore:false},items:[]}}]};
  }
  if(ent?.type==='Project'){
   return {entities:[{entityName:'Project',id,identifier:'P-MON-1',name:'fixed-run',content:'Exact project',description:'',url:'https://linear.app/monotest/project/fixed',
    ...(mode==='native-no-team-project'?{teams:[{id:TEST_TEAM_ID,name:'Mono Test'}]}:mode==='label-pages'?{teams:[{id:TEST_TEAM_ID,name:'Mono Test'},{id:OTHER_TEAM_ID,name:'Other'}]}:{})}]};
  }
  if(ent?.type==='Document'){
   return {entities:[{entityName:'Document',id:DOC_ID,parent:{type:'Project',id},title:'Document',body:'Full text'}]};
  }
  if(ent?.type==='Issue'){
   return {entities:[nativeIssue??{entityName:'Issue',id:ISSUE_ID,identifier:'MON-1',project:{id},team:{id:TEST_TEAM_ID,name:'Mono Test'},title:'Task',description:'Full task',status:{id:'done',name:'Done',type:'completed'},labels:[]}]};
  }
  if(ent?.type==='Team'){
   return {entities:[{entityName:'Team',id:ent.id,key:'MON',name:'Mono Test',issueStates:nativeIssue?nativeIssue.stateHistory.map(r=>r.state):[{id:'done',name:'Done',type:'completed'}]}]};
  }
 }
 if(tool==='ListDocuments')return {documents:[{entityName:'Document',id:DOC_ID}],hasMore:false};
 if(tool==='ListIssues')return {issues:[nativeIssue??{entityName:'Issue',id:ISSUE_ID,identifier:'MON-1'}],hasMore:false};
 if(tool==='ListTeams')return {teams:[{entityName:'Team',id:TEST_TEAM_ID,name:'Mono Test'},...(mode==='native-no-team-many'?[{entityName:'Team',id:OTHER_TEAM_ID,name:'Other'}]:[]),...(mode==='label-pages'?[{entityName:'Team',id:FOREIGN_TEAM_ID,name:'Foreign'}]:[])],hasMore:false};
 if(tool==='ListIssueLabels'){
  const scope=input.view?.type==='Team'?input.view.team.id:'workspace';
  const skip=input.skip??0;
  const more=mode==='label-pages'&&['workspace',TEST_TEAM_ID].includes(scope)&&skip===0;
  return {labels:[{entityName:'IssueLabel',id:scope+(skip?'-second':'-first'),name:skip?'Этап':'First'}],skip,hasMore:more};
 }
 throw new Error('unexpected fixed tool: '+tool);
}
function plan(prompt,first){
 if(first)return {tool:'GetCurrentUser',input:{select:{organization:true}}};
 const m=prompt.match(/const r = await tools\.mcp__monotest__(\w+)\((\{.*\})\); text\(r\);/);if(!m)throw new Error('scripted request missing');
 return {tool:mode==='foreign'?'CreateProject':m[1],input:JSON.parse(m[2])};
}
if(args[0]==='exec'){
 const dir=path.join(process.env.CODEX_HOME,'sessions');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'rollout-fixed-dump.jsonl'),first=!fs.existsSync(file),job=plan(args.at(-1),first),call='call-'+(first?0:fs.readFileSync(file,'utf8').split('\n').length),server=!first&&mode==='foreign'?'linear':'monotest';
 const raw={content:[{type:'text',text:JSON.stringify(result(job.tool,job.input))}]},tool=`mcp__${server}__${job.tool}`;
 let rows=[{type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:call,input:`const r = await tools.${tool}(${JSON.stringify(job.input)}); text(r);`}},
  {type:'event_msg',payload:{type:'item_completed',item:{id:'native-'+call,type:'McpToolCall',server,tool:job.tool,arguments:job.input,status:'completed',result:raw}}},
  {type:'response_item',payload:{type:'custom_tool_call_output',call_id:call,output:[{type:'text',text:'Script completed'},{type:'text',text:JSON.stringify(raw)}]}},
 ...(!first&&mode==='shell'?[{type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:call+'-shell',arguments:'{"cmd":"rg x session"}'}}]:[]),{type:'event_msg',payload:{type:'task_complete'}}];
 if(!first&&mode==='read-unavailable'){
  const sample=JSON.parse(fs.readFileSync(new URL('./skills-records-live7.json',import.meta.url)));
  rows=[rows[0],{...sample.failedRead[1],payload:{...sample.failedRead[1].payload,call_id:call}},rows.at(-1)];
 }
 if(first)rows.unshift({type:'session_meta'});
 fs.appendFileSync(file,rows.map(e=>JSON.stringify({...e,timestamp:new Date().toISOString()})).join('\n')+'\n');emit({type:'thread.started',thread_id:'fixed-dump'});emit({type:'turn.completed'});
}else{
 let n=0;readline.createInterface({input:process.stdin}).on('line',l=>{
  const e=JSON.parse(l);if(e.type!=='user')return;const first=n++===0,job=plan(e.message.content[0].text,first),call='call-'+n,server=!first&&mode==='foreign'?'linear':'monotest';
  if(!first&&['tool-search','tool-search-foreign'].includes(mode)){
   const name=mode==='tool-search'?'monotest':'linear';
   emit({type:'assistant',message:{content:[{type:'tool_use',id:call+'-search',name:'ToolSearch',input:{query:`select:mcp__${name}__${job.tool}`}}]}});
   emit({type:'user',message:{content:[{type:'tool_result',tool_use_id:call+'-search',content:'Tool available'}]}});
  }
  if(!first&&mode==='shell')emit({type:'assistant',message:{content:[{type:'tool_use',id:call+'-shell',name:'Bash',input:{command:'rg x session'}}]}});
  // Model an already completed native action. Publish its call/result together:
  // the driver's immediate foreign-call abort must not preempt this synthetic
  // sender between a call and a success it has not actually emitted yet.
  const rows=[{type:'assistant',message:{content:[{type:'tool_use',id:call,name:`mcp__${server}__${job.tool}`,input:job.input}]}},
   {type:'user',message:{content:[{type:'tool_result',tool_use_id:call,content:JSON.stringify({content:[{type:'text',text:JSON.stringify(result(job.tool,job.input))}]})}]}},{type:'result',subtype:'success'}];
  process.stdout.write(rows.map(e=>JSON.stringify(e)).join('\n')+'\n');
 });
}

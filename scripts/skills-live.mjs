#!/usr/bin/env node
// Live terminal behind the scenario driver. hostProcess starts this adapter in
// place of the headless host: it types the driver's messages into the recorded
// tmux pane and returns the host's own journal as the events the driver reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkQaVideo, convertQaVideo, requireVideoTools } from './qa-video.mjs';
import { codexTerminals } from './skills-audit.mjs';
import { MissingEvidence, shellQuote as quote } from './skills-boundary.mjs';
import {
  extractCommentsPayload,
  normalizeDocumentEntity,
  normalizeIssueEntity,
  normalizeProjectEntity,
  unwrapMcpPayload,
  unwrapSingleEntity,
} from './linear-tools.mjs';
import { childEnv, requestToolViolation, rolloutFiles } from './skills-run.mjs';

const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const pane = ['-t','live'];
function tmux(socket,...args){
  const result=spawnSync('tmux',['-S',socket,...args],{encoding:'utf8'});
  if(result.error||result.status!==0)throw new MissingEvidence(`живой терминал недоступен, tmux ${args[0]}: ${result.error?.code??result.stderr.trim()}`);
  return result.stdout.trimEnd();
}

const signals = ['SIGINT','SIGTERM','SIGHUP'];
const interrupted = signal => process.exit(128+os.constants.signals[signal]);

export async function startRecording(dir){
  requireVideoTools('cast');
  fs.mkdirSync(dir);
  // The socket path must stay short: the system limit is about 104 characters.
  const cast=path.join(dir,'session.cast'),socket=path.join(os.tmpdir(),`mono-live-${randomUUID().slice(0,8)}`);
  // IS_DEMO hides the account and its email on the Claude screen.
  const env={...childEnv(),TERM:'xterm-256color',IS_DEMO:'1'};
  for(const key of ['CLAUDECODE','CLAUDE_CODE_ENTRYPOINT','TMUX','TMUX_PANE'])delete env[key];
  const command=['tmux','-u','-S',socket,'-f','/dev/null','new-session','-s','live','cat',';','set','-g','status','off',';','set','-g','remain-on-exit','on',';','set','-g','remain-on-exit-format',''].map(quote).join(' ');
  const log=fs.openSync(path.join(dir,'recorder.log'),'w');
  const recorder=spawn('asciinema',['rec','--headless','--window-size','120x40','--quiet','-c',command,cast],{env,detached:true,stdio:['ignore',log,log]});
  fs.closeSync(log);
  const closed=new Promise(resolve=>{recorder.on('error',error=>resolve(error.code));recorder.on('exit',(code,signal)=>resolve(code??signal));});
  // Only this recording's own host, terminal and recorder end here, on every way out.
  const close=()=>{
    process.off('exit',close);for(const signal of signals)process.off(signal,interrupted);
    try{stopHost({socket});}catch{}
    spawnSync('tmux',['-S',socket,'kill-server']);fs.rmSync(socket,{force:true});recorder.kill();
  };
  process.on('exit',close);for(const signal of signals)process.on(signal,interrupted);
  for(let n=0;n<100;n++){
    if(spawnSync('tmux',['-S',socket,'has-session',...pane]).status===0)return {dir,cast,socket,closed,close};
    if(await Promise.race([closed.then(()=>true),pause(100)]))break;
  }
  close();
  throw new Error('запись терминала не началась: нужны asciinema и tmux');
}

function readDumpSummary(root, project) {
  if (!project) return { project: null, projectComments: [], documents: [], issues: [] };
  const unwrap = file => unwrapMcpPayload(JSON.parse(fs.readFileSync(file, 'utf8')));
  const rawProject = unwrap(path.join(root, 'project.json'));
  const projNorm = normalizeProjectEntity(unwrapSingleEntity(rawProject, 'Project') ?? rawProject);
  const proj = projNorm ? { ...projNorm.raw, uuid: projNorm.uuid, name: projNorm.name, status: projNorm.status, url: projNorm.url, description: projNorm.body } : null;
  const commentFiles = fs.readdirSync(root).filter(n => /^comments-[1-9][0-9]*\.json$/.test(n)).sort();
  const projectComments = commentFiles.flatMap(n => extractCommentsPayload(unwrap(path.join(root, n)))?.comments ?? []);
  const docsDir = path.join(root, 'documents');
  const documents = fs.existsSync(docsDir) ? fs.readdirSync(docsDir).filter(n => n.endsWith('.json')).sort().map(n => {
    const raw = unwrap(path.join(docsDir, n));
    return normalizeDocumentEntity(unwrapSingleEntity(raw, 'Document') ?? raw);
  }).filter(Boolean) : [];
  const issuesDir = path.join(root, 'issues');
  const issues = fs.existsSync(issuesDir) ? fs.readdirSync(issuesDir).sort().map(entry => {
    const file = path.join(issuesDir, entry, 'issue.json');
    if (!fs.existsSync(file)) return null;
    const raw = unwrap(file);
    const norm = normalizeIssueEntity(unwrapSingleEntity(raw, 'Issue') ?? raw);
    return norm ? { id: norm.key ?? norm.uuid, title: norm.title } : null;
  }).filter(Boolean) : [];
  return { project: proj, projectComments, documents, issues };
}

// The last screen comes from the independent fresh read, not from the session.
export function resultCard(reviewEvidence, review = null){
  if(typeof reviewEvidence!=='string'||!reviewEvidence)throw new Error('reviewEvidence path required');
  const evidence=JSON.parse(fs.readFileSync(reviewEvidence,'utf8'));
  const request=evidence.request??{};
  if(typeof request.dumpDir==='string'&&request.dumpDir){
    const {project,projectComments,documents,issues}=readDumpSummary(request.dumpDir,request.project);
    if(!project)return `Свежее чтение Mono Test\n\nПроекта ${request.projectName} нет.`;
    const excerpt=text=>(text??'').split('\n').filter(line=>line.trim()).slice(0,10).map(line=>'  '+line.slice(0,110)).join('\n');
    const latest=projectComments.toSorted((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt))).at(-1);
    return ['Свежее чтение Mono Test','',`Проект: ${project.name}`,`Статус: ${project.status?.name??project.status}`,`Ссылка: ${project.url}`,'',
      'Описание:',excerpt(project.description),'',`Документы: ${documents.map(d=>d.title).join('; ')||'нет'}`,`Задачи: ${issues.map(i=>`${i.id} ${i.title}`).join('; ').slice(0,300)||'нет'}`,
      ...(latest?['','Последняя запись в проекте:',excerpt(latest.body)]:[])].join('\n');
  }
  const project=evidence.project??request.project??null;
  const verdict=review??evidence.review??null;
  const lines=['Итог прогона Mono Test',''];
  if(project){
    lines.push(`Проект: ${project.name??request.projectName??'без имени'}`);
    if(project.url)lines.push(`Ссылка: ${project.url}`);
  }else{
    lines.push(`Проекта ${request.projectName??'без имени'} нет.`);
  }
  if(verdict){
    lines.push('',`Проверка записей: ${verdict.status}`);
    if(verdict.reason)lines.push(`Причина: ${verdict.reason}`);
    if(verdict.url)lines.push(`Запись: ${verdict.url}`);
  }else{
    lines.push('','Проверка записей: не проверено (читается напрямую в Linear)');
  }
  return lines.join('\n');
}

export async function finishRecording({dir,cast,socket,closed,close},card){
  const end=`Конец записи ${socket.slice(-8)}.`;
  try{
    const file=path.join(dir,'result.txt');fs.writeFileSync(file,card.replace(/[^\P{Cc}\n]/gu,'')+'\n');
    tmux(socket,'set','-g','remain-on-exit','off');
    tmux(socket,'respawn-pane','-k',...pane,`clear; cat ${quote(file)}; sleep 3; echo; echo ${quote(end)}; sleep 3`);
    const code=await Promise.race([closed,new Promise(resolve=>setTimeout(resolve,60_000,'timeout').unref())]);
    if(code!==0)throw new Error(`запись терминала не закрыта: ${code}`);
  }finally{close();}
  // A detached terminal ends the recorder with code 0 while the session goes on.
  const shown=fs.readFileSync(cast,'utf8').split('\n').slice(1).filter(Boolean).map(line=>JSON.parse(line)).filter(event=>event[1]==='o').map(event=>event[2]).join('');
  if(!shown.includes(end))throw new Error('запись оборвалась до карточки результата');
  const video=convertQaVideo({from:cast,to:path.join(dir,'session.mp4'),timeout:1_800_000});
  checkQaVideo(video);return video;
}

// Claude's interactive journal has no init/result rows: a turn ends at
// turn_duration. Only the envelope is translated; messages stay native.
export function claudeJournal(session_id){
  let open=false,failed=false;
  const task=(subtype,task_id,rest)=>({type:'system',subtype,task_id,session_id,...rest});
  return (row,parent=null)=>{
    const {type,timestamp}=row,at={session_id,timestamp};
    if(!row.uuid)return []; // service rows are outside the conversation
    const begin=()=>{if(open)return [];open=true;failed=false;return [{type:'system',subtype:'init',...at}];};
    const notified=(content,run_id)=>{
      const field=name=>new RegExp(`<${name}>([^<]+)<`).exec(content)?.[1],status=field('status');
      return [task('task_notification',field('task-id'),{run_id,status:status==='killed'?'stopped':status,timestamp}),...begin(),
        {type:'user',message:{role:'user',content},origin:{kind:'task-notification',runId:run_id},parent_tool_use_id:null,...at}];
    };
    if(type==='attachment')return !parent&&row.attachment?.commandMode==='task-notification'?notified(row.attachment.prompt,row.attachment.runId):[];
    if(type==='system'){
      if(parent||row.subtype!=='turn_duration'||!open||row.pendingBackgroundAgentCount>0)return [];
      open=false;return [{type:'result',subtype:failed?'error_during_execution':'success',...at}];
    }
    if(!['user','assistant'].includes(type))throw new MissingEvidence(`неизвестная строка журнала Claude: ${type}`);
    const synthetic=row.isMeta||row.isCompactSummary;
    const event={type,message:row.message,parent_tool_use_id:parent,...at,...(synthetic?{isSynthetic:true}:{})};
    if(parent||synthetic)return [event];
    if(row.origin?.kind==='task-notification')return notified(row.message.content,row.origin.runId);
    const events=[...begin(),event],result=row.toolUseResult;
    if(type==='assistant')failed=Boolean(row.isApiErrorMessage);
    const started=result?.backgroundTaskId??(result?.isAsync?result.agentId:undefined);
    if(started)events.push(task('task_started',started,{is_backgrounded:true,timestamp}));
    // A task the parent stops itself gets no notification in the journal.
    if(result?.task_id&&result.task_type)events.push(task('task_notification',result.task_id,{status:'stopped',timestamp}));
    if(row.interruptedMessageId){open=false;events.push({type:'result',subtype:'error_during_execution',...at});}
    return events;
  };
}

const out = event => process.stdout.write(JSON.stringify(event)+'\n');
// Complete new lines only; files present at the start continue from their end.
function reader(existing){
  const offsets=new Map(existing.map(file=>[file,fs.statSync(file).size]));
  return file=>{
    const from=offsets.get(file)??0;if(fs.statSync(file).size===from)return [];
    const data=fs.readFileSync(file).subarray(from),end=data.lastIndexOf(10)+1;offsets.set(file,from+end);
    return data.subarray(0,end).toString('utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
  };
}
function launch({socket,dir},argv){
  const file=path.join(dir,'host.sh'),homes=['HOME','CODEX_HOME'].filter(key=>process.env[key]).map(key=>`export ${key}=${quote(process.env[key])}\n`).join('');
  fs.writeFileSync(file,`cd ${quote(process.cwd())}\nunset TMUX TMUX_PANE\n${homes}exec ${argv.map(quote).join(' ')}\n`);
  tmux(socket,'respawn-pane','-k',...pane,`bash ${quote(file)}`);
}
// A killed host leaves its last screen in the pane; the recording goes on.
function stopHost({socket}){
  const pid=Number(tmux(socket,'display','-p',...pane,'#{pane_pid}'));
  if(pid>1)try{process.kill(-pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
}
function checkHost({socket},started){
  if(tmux(socket,'display','-p',...pane,'#{pane_dead}')==='1')throw new MissingEvidence('хост закрылся до конца хода');
  // A dialog such as the folder trust question keeps the journal from opening.
  if(started&&Date.now()-started>300_000)throw new MissingEvidence('хост не начал журнал сессии: '+tmux(socket,'capture-pane','-p',...pane).split('\n').filter(line=>line.trim()).join(' / ').slice(0,600));
}

async function runClaude(live,argv){
  const id=argv.at(-1),root=path.join(process.env.CLAUDE_CONFIG_DIR??path.join(os.homedir(),'.claude'),'projects'),started=Date.now();
  const journals=()=>{
    const main=fs.existsSync(root)?fs.readdirSync(root).map(dir=>path.join(root,dir,id+'.jsonl')).find(file=>fs.existsSync(file)):undefined;
    if(!main)return [];
    const helpers=main.slice(0,-'.jsonl'.length)+'/subagents';
    return [main,...(fs.existsSync(helpers)?fs.readdirSync(helpers,{recursive:true}).map(name=>path.join(helpers,name)).filter(file=>/agent-[^/]*\.jsonl$/.test(file)&&fs.existsSync(file.replace(/jsonl$/,'meta.json'))):[])];
  };
  const read=reader(journals()),translate=claudeJournal(id),inbox=[];let closed=false,first=true,typed=0,heard=false,rest='',waiting=[];
  process.stdin.setEncoding('utf8').on('data',chunk=>{const lines=(rest+chunk).split('\n');rest=lines.pop();inbox.push(...lines.filter(Boolean).map(line=>JSON.parse(line).message.content[0].text));}).on('end',()=>{closed=true;});
  while(!closed){
    for(const text of inbox.splice(0)){
      if(first){first=false;launch(live,[...argv,text]);continue;}
      // Typed as keys: Claude wraps a bracketed paste into extra text. A final
      // semicolon would end the tmux command.
      for(const part of text.match(/[^]{1,1500}/gu))tmux(live.socket,'send-keys',...pane,'-l','--',part.replace(/;$/,'\\;'));
      await pause(1000);tmux(live.socket,'send-keys',...pane,'Enter');typed=Date.now();
    }
    if(!first)checkHost(live,heard?0:started);
    for(const [index,file] of journals().entries()){
      const parent=index?JSON.parse(fs.readFileSync(file.replace(/jsonl$/,'meta.json'),'utf8')).toolUseId??'unknown':null;
      for(const row of read(file)){heard=true;if(!parent&&row.type==='user'&&!row.isMeta)typed=0;waiting.push({row,parent,at:Date.parse(row.timestamp)||0});}
    }
    // Helper journals arrive separately: a short hold merges them in time order.
    waiting.sort((a,b)=>a.at-b.at);
    const ready=waiting.filter(item=>item.at<Date.now()-1500);waiting=waiting.slice(ready.length);
    for(const {row,parent} of ready)for(const event of translate(row,parent))out(event);
    if(typed&&Date.now()-typed>10_000){tmux(live.socket,'send-keys',...pane,'Enter');typed=Date.now();}
    await pause(200);
  }
  checkHost(live);stopHost(live);
}

// One adapter process per Codex turn, as with codex exec. A long typed message
// does not reach Codex, so every reply opens the same thread through resume.
async function runCodex(live,argv){
  const files=()=>rolloutFiles(process.env.CODEX_HOME),before=files(),read=reader(before),started=Date.now(),own=new Map();
  const id=argv.includes('resume')?argv.at(-2):null,resumed=before.find(name=>id&&name.includes(id));
  if(resumed)own.set(resumed,{id,rows:[]});
  const readThreads=()=>{
    for(const name of files().filter(name=>name===resumed||!before.includes(name)))for(const value of read(name)){
      // Only the interactive client writes source "cli": helpers and nested runs differ.
      if(value.type==='session_meta'&&!own.has(name)&&value.payload.source==='cli')own.set(name,{id:value.payload.id,rows:[]});
      const rows=own.get(name)?.rows;rows?.push({value,line:rows.length+1});
    }
    if(own.size>1)throw new MissingEvidence('поток этого терминала Codex неоднозначен');
  };
  launch(live,argv);
  for(;;){
    readThreads();
    const [turn]=own.values();
    checkHost(live,turn?.rows.length?0:started);
    if(turn?.rows.some(({value})=>value.type==='event_msg'&&value.payload.type==='turn_aborted'))throw new MissingEvidence('ход Codex прерван');
    if(turn&&codexTerminals(turn.rows).length){
      // The host must outlive its answer: from here on only the adapter closes it.
      await pause(1000);checkHost(live);stopHost(live);readThreads();
      out({type:'thread.started',thread_id:turn.id});out({type:'turn.completed'});return;
    }
    await pause(200);
  }
}

// PreToolUse hook: the driver's own rule refuses a call before it runs.
async function gate(file){
  let text='';for await(const chunk of process.stdin)text+=chunk;
  const {tool_name,tool_input}=JSON.parse(text),reason=requestToolViolation(JSON.parse(fs.readFileSync(file,'utf8')),tool_name,tool_input,fs.existsSync(file+'.confirmed'));
  out({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:reason?'deny':'allow',permissionDecisionReason:reason??'allowed by the scenario driver'}});
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const [mode,...args]=process.argv.slice(2);
  if(mode==='gate')await gate(args[0]);
  else{
    const live=JSON.parse(args.shift());
    for(const signal of signals)process.on(signal,()=>{try{stopHost(live);}finally{interrupted(signal);}});
    try{await (mode==='claude'?runClaude:runCodex)(live,args);process.exit(0);}
    catch(error){out({type:'error',message:error.message});try{stopHost(live);}catch{}process.exit(1);}
  }
}

import './test-fixtures/orphan-guard.mjs';
// MONO-1205: the live terminal returns the host's own journal to the driver.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { completedTrace, parentTurns, auditRows } from './skills-audit.mjs';
import { claudeJournal, finishRecording, startRecording } from './skills-live.mjs';
import { runScenario } from './skills-run.mjs';
import { traceRows } from './skills-probe.mjs';

let clock=Date.parse('2026-12-25T10:00:00Z');
const row=value=>({uuid:'u'+clock,timestamp:new Date(clock+=1000).toISOString(),...value});
const user=(content,extra={})=>row({type:'user',message:{role:'user',content},origin:{kind:'human'},...extra});
const said=(text,extra={})=>row({type:'assistant',message:{id:'m'+clock,role:'assistant',content:[{type:'text',text}]},...extra});
const called=(id,name,input={})=>row({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id,name,input}]}});
const result=(id,toolUseResult)=>row({type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:id,content:'ok'}]},toolUseResult});
const end=(extra={})=>row({type:'system',subtype:'turn_duration',...extra});
const notice=(id,status='completed')=>`<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`;
const rowsOf=events=>events.map((value,index)=>({value,line:index+1}));
const translate=(rows,read=claudeJournal('s1'))=>rowsOf(rows.flatMap(item=>Array.isArray(item)?read(...item):read(item)));

test('two turns and an owner reply read as the headless stream does',()=>{
 const rows=translate([{type:'last-prompt'},user('Начни идею'),row({type:'user',isMeta:true,message:{role:'user',content:[{type:'text',text:'Тело скилла'}]}}),row({type:'attachment',attachment:{type:'date'}}),
  called('t1','Skill'),result('t1',{}),said('Утверждаем?'),end(),end(),user('Да'),said('Записал.'),end()]);
 assert(completedTrace('claude',rows));
 const turns=parentTurns('claude',rows);
 assert.deepEqual(turns.map(turn=>[turn.text,turn.reply]),[['Утверждаем?','Да'],['Записал.',undefined]],'a repeated turn end adds no turn');
 assert.deepEqual(auditRows('claude',rows).calls.map(call=>call.name),['Skill']);
 assert(rows.every(({value})=>value.session_id==='s1'&&value.timestamp));
});

test('an interrupted or refused turn is not a completed one',()=>{
 for(const rows of [[user('Начни'),called('t1','Bash'),user([{type:'text',text:'[Request interrupted by user]'}],{interruptedMessageId:'m1'})],
  [user('Начни'),said('API Error',{isApiErrorMessage:true}),end()]]){
  const events=translate(rows);
  assert.equal(events.at(-1).value.subtype,'error_during_execution');assert(!completedTrace('claude',events));
 }
});

test('background helpers and commands keep the turn open until their notice',()=>{
 const agent=[user('Ищи'),called('a1','Agent'),result('a1',{isAsync:true,agentId:'h1'}),[called('h-call','Read'),'a1'],said('Жду.'),end({pendingBackgroundAgentCount:1})];
 const read=claudeJournal('s1'),open=translate(agent,read);
 assert(!completedTrace('claude',open));
 assert.equal(open.find(({value})=>value.message?.content[0]?.id==='h-call').value.parent_tool_use_id,'a1');
 const closed=translate([row({type:'user',isMeta:true,origin:{kind:'peer'},message:{role:'user',content:'отчёт'}}),user(notice('h1'),{origin:{kind:'task-notification',runId:'r1'}}),said('Готово.'),end()],read);
 assert(completedTrace('claude',rowsOf([...open,...closed].map(item=>item.value))));
 // The same notice can arrive inside a running turn, as an attachment.
 const shell=status=>[user('Запусти'),called('b1','Bash'),result('b1',{backgroundTaskId:'b'}),...(status?[row({type:'attachment',attachment:{type:'queued_command',commandMode:'task-notification',prompt:notice('b',status),runId:'r2'}})]:[]),said('Дальше.'),end()];
 assert(!completedTrace('claude',translate(shell())));
 for(const status of ['completed','failed','killed'])assert(completedTrace('claude',translate(shell(status))),status);
 assert(completedTrace('claude',translate([...shell().slice(0,3),called('s1','TaskStop',{task_id:'b'}),result('s1',{task_id:'b',task_type:'local_bash'}),said('Остановил.'),end()])));
});

test('an unknown conversation line is refused, service lines are not',()=>{
 assert.throws(()=>translate([user('Начни'),row({type:'future-kind'})]),/неизвестная строка журнала/);
 assert.deepEqual(translate([{type:'future-service'},row({type:'system',subtype:'stop_hook_summary'})]),[]);
});

const tools=['tmux','asciinema','agg','ffmpeg'].every(tool=>!spawnSync(tool,['--version']).error);
const step={id:'approval',stage:'idea',role:'approval',asksStart:false,summary:['Что:'],question:'Утверждаем?',reply:"принимаю; 'да'",intent:'agree',outcome:{approval:true,startNext:false},response:['Записал утверждение.']};
const live={skip:!tools&&'terminal recording tools are not installed',timeout:120_000};
const alive=(command,...args)=>spawnSync(command,args).status===0;
async function start(t,host,mode='normal'){
 // The folder name breaks any command that is not quoted for the shell.
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mono-live-$HOME "q\' ')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const auth=path.join(root,'auth.json');fs.writeFileSync(auth,'{}');
 const saved=process.env.CLAUDE_CONFIG_DIR;process.env.CLAUDE_CONFIG_DIR=path.join(root,'claude');t.after(()=>{if(saved===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=saved;});
 const recording=await startRecording(path.join(root,'recording'));t.after(recording.close);
 const request={host,cwd:root,packRoot:process.cwd(),authFile:auth,live:{dir:recording.dir,socket:recording.socket},testedVersion:fs.readFileSync('VERSION','utf8').trim(),timeoutMs:60_000,idleMs:100,
  mcpServers:{monotest:{url:'https://example.invalid/mcp'}},workspaceProof:{tool:'mcp__monotest__GetCurrentUser',path:['name'],equals:'Test Space'},
  binary:{command:process.execPath,args:[path.resolve('scripts/test-fixtures/skills-live-host.mjs'),mode]},scenario:{prompt:'Начни idea',allowedTools:['*'],expectedReplies:[step]}};
 return {root,recording,run:name=>runScenario({...request,outputDir:path.join(root,name)}),writable:()=>{const file=path.join(root,'run/codex-home/writable-turns');return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n'):[];}};
}
for(const host of ['claude','codex'])test(`${host}: one recorded session is typed, checked and turned into the video`,live,async t=>{
 const s=await start(t,host),run=await s.run('run'),{recording}=s;
 const video=await finishRecording(recording,'Проект: проверка\nСтатус: Idea');
 assert.equal(run.status,'passed',run.reason);
 assert.deepEqual(parentTurns(host,traceRows(run.trace,host).rows).map(turn=>turn.reply).filter(Boolean).at(-1),step.reply);
 if(host==='codex')assert.equal(s.writable()[0],'Начни idea','the full tool list opens after the workspace turn');
 const cast=fs.readFileSync(recording.cast,'utf8');
 for(const text of ['Утверждаем?','Записал','Проект: проверка'])assert(cast.includes(text),text);
 assert(fs.statSync(video).size>0);assert(!fs.existsSync(recording.socket));
 // Without its terminal the same scenario proves nothing.
 const lost=await s.run('lost');
 assert.equal(lost.status,'unverified');assert.match(lost.reason,/живой терминал недоступен/);
});

for(const [mode,status,reason] of [['foreign','failed',/workspace/],['exec','passed'],...['cli','late','late-reply'].map(mode=>[mode,'unverified',/неоднозначен/]),['crash','unverified',/хост закрылся/],['stale','passed']])test(`codex ${mode}: only this terminal's own finished turn counts`,live,async t=>{
 const s=await start(t,'codex',mode),run=await s.run('run');
 assert.equal(run.status,status,run.reason);if(reason)assert.match(run.reason,reason);
 if(status==='passed')assert.equal(run.session.id,'live-thread');
 if(mode==='foreign')assert.deepEqual(s.writable(),[],'a foreign workspace never sees a write tool');
});

test('a terminal detached before the result card is no recording',live,async t=>{
 const {recording}=await start(t,'codex');
 assert(alive('tmux','-S',recording.socket,'detach-client','-s','live'));assert.equal(await recording.closed,0);
 await assert.rejects(finishRecording(recording,'Проект: проверка'),/оборвалась до карточки/);
 assert(!fs.existsSync(path.join(recording.dir,'session.mp4')));
});

for(const [signal,code] of [['SIGINT',130],['SIGTERM',143],['SIGHUP',129]])test(`${signal} closes this recording and leaves another tmux alone`,live,async t=>{
 const {root,recording:other}=await start(t,'codex'),dir=path.join(root,'interrupted');
 const child=spawn(process.execPath,['--input-type=module','-e',`import {startRecording} from ${JSON.stringify(path.resolve('scripts/skills-live.mjs'))};console.log((await startRecording(${JSON.stringify(dir)})).socket);setInterval(()=>{},1000);`],{stdio:['ignore','pipe','inherit']});
 const socket=String((await once(child.stdout,'data'))[0]).trim();assert(alive('tmux','-S',socket,'has-session'));
 child.kill(signal);assert.equal((await once(child,'exit'))[0],code);
 await new Promise(resolve=>setTimeout(resolve,1000));
 assert(!alive('tmux','-S',socket,'has-session'));assert(!fs.existsSync(socket));
 assert(!spawnSync('ps',['-Ao','command'],{encoding:'utf8'}).stdout.includes(path.join(dir,'session.cast')),'the recorder is gone');
 assert(alive('tmux','-S',other.socket,'has-session'));
});

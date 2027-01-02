#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditRows, parentTurns } from './skills-audit.mjs';
import { readDumpComments } from './design-artifacts.mjs';
import { normalizeProjectEntity, unwrapSingleEntity } from './linear-tools.mjs';
import { hostProcess } from './skills-process.mjs';
import { withWorkingGitPath } from './os-tools.mjs';
import { targetReplyCount, textReply, validateReplies, validateClarifications, clarificationQuestion, isOwnerWindow, checkStageResponse, progressOnly, inheritedTurn } from './skills-owner.mjs';
import { checkTrace, worstStatus, completedTrace, codexTerminals } from './skills-trace.mjs';
import { traceRows, textStageTurns } from './skills-probe.mjs';
import { isDeepStrictEqual } from 'node:util';
import { mcpConfig, privateCodexHome, codexHomeConfig, toolViolation, workspaceReadCode, workspaceProofCandidates, matchedWorkspaceProof, MissingEvidence, shellQuote, isWrite } from './skills-boundary.mjs';

import { permittedStages, driverStageNames } from './skills-stage-driver.mjs';

const userMessage = text => ({type:'user',message:{role:'user',content:[{type:'text',text}]},parent_tool_use_id:null,session_id:''});
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
export function childEnv(home){const env={...process.env};delete env.ANTHROPIC_API_KEY;delete env.ANTHROPIC_AUTH_TOKEN;delete env.OPENAI_API_KEY;if(home)env.CODEX_HOME=home;return env;}
// A live scenario runs in the recorded terminal of request.live (skills-live.mjs).
const liveScript=fileURLToPath(new URL('./skills-live.mjs',import.meta.url));
const liveBinary=(request,binary)=>({command:process.execPath,args:[liveScript,request.host,JSON.stringify(request.live),binary.command,...(binary.args??[])]});
function modelArgs(request){return request.model?['--model',request.model]:[];}
function codexCommon(request){return ['--json','--disable','apps','--disable','remote_plugin','--skip-git-repo-check','-c','approval_policy="never"','-c','sandbox_mode="workspace-write"','-c','sandbox_workspace_write.network_access=true',...(request.writableRoots?.length?['-c',`sandbox_workspace_write.writable_roots=${JSON.stringify(request.writableRoots)}`]:[]),...modelArgs(request)];}
const inheritedRecord=(step,turn,index)=>({index,id:step.id,kind:'inherited',reply:null,question:null,shownLine:turn.line,target:true,received:true});
const targetsAnswered=(request,replies)=>targetReplyCount(replies)===request.scenario.expectedReplies.length;
export function checkSeedRoute(request){
  const seed=request.seed;let raw;
  try{raw=fs.readFileSync(seed.projectFile,'utf8');}catch(error){
    if(error.code==='ENOENT')throw new MissingEvidence('seed not completed');
    throw error;
  }
  const project=JSON.parse(raw);
  if(!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(project.id??'')||project.name!==seed.projectName||!project.url?.startsWith('https://linear.app/monotest/'))throw new Error('seed project read-back mismatch');
  if(!seed.expectedStage)return {project};
  let route=null;
  try{
    const rawProject=JSON.parse(fs.readFileSync(path.join(seed.dumpDir,'project.json'),'utf8'));
    const normProject=normalizeProjectEntity(unwrapSingleEntity(rawProject,'Project')??rawProject);
    const projectId=normProject?.uuid??null;
    const comments=projectId?readDumpComments(seed.dumpDir,{projectId}).sort((a,b)=>String(a.createdAt??'').localeCompare(String(b.createdAt??''))):[];
    const ownProject=line=>new RegExp(`\\bproject=${projectId}(?:\\s|$)`,'i').test(line);
    let next=null;
    for(const comment of comments){
      const body=String(comment.body??'');
      const prd=/\bmono-prd:\s*approved\b[^\n]*/.exec(body)?.[0];
      if(prd&&ownProject(prd)){const m=/\bnext=([a-z-]+)/.exec(prd);if(m)next=m[1];}
      const design=/\bmono-design:\s*approved\b[^\n]*/.exec(body)?.[0];
      if(design&&ownProject(design)){const m=/\bnext=([a-z-]+)/.exec(design);if(m)next=m[1];}
      const tech=/\bmono-tech:\s*approved\b[^\n]*/.exec(body)?.[0];
      if(tech&&ownProject(tech)&&next!=='design')next='handoff';
    }
    route={ok:Boolean(projectId&&next),projectId,next:next??null};
  }catch{route=null;}
  const result={project,route,expectedStage:seed.expectedStage,exitCode:route?.ok?0:1};
  fs.writeFileSync(path.join(request.outputDir,'seed-route.json'),JSON.stringify(result,null,2)+'\n');
  if(!route?.ok||route.next!==seed.expectedStage||route.projectId!==project.id)throw new Error(`seed route mismatch: expected ${seed.expectedStage}, observed ${route?.next??'invalid dump'}`);
  return result;
}
export function requestToolViolation(request,name,input,confirmed) {
  if(isOwnerWindow(name))return 'stage called a window in text scenario';
  return toolViolation(name,input,request.scenario,confirmed);
}
function validate(request){
  if(!['claude','codex'].includes(request.host)||!path.isAbsolute(request.outputDir??'')||!path.isAbsolute(request.cwd??'')||!path.isAbsolute(request.packRoot??''))throw new Error('host and absolute outputDir/cwd/packRoot required');
  if(!request.scenario?.prompt?.trim()||(request.scenario.allowedTools!==undefined&&request.scenario.allowedTools!=='*'&&!Array.isArray(request.scenario.allowedTools)))throw new Error('scenario prompt, expectedReplies and allowedTools required');
  if(request.scenario.expectedWindows?.length||request.scenario.windows?.length)throw new Error('window scenarios are retired from 0.43.0');
  if(!request.scenario.expectedReplies)throw new Error('scenario expectedReplies required');
  if(request.scenario.idleContinuation!==undefined&&request.scenario.idleContinuation!=='Продолжай.')throw new Error('idle continuation must be the neutral scenario text Продолжай.');
  validateReplies(request.scenario.expectedReplies);
  validateClarifications(request.scenario.clarifications,request.scenario.expectedReplies,request.scenario.idleContinuation);
  const proof=request.workspaceProof,candidates=workspaceProofCandidates(proof);
  if(!candidates.length||candidates.some(c=>!/^mcp__monotest__\w+$/.test(c?.tool??'')||!Array.isArray(c.path)||c.equals==null||isWrite(c.tool)))throw new Error('explicit monotest read proof required');
  mcpConfig(request.mcpServers);
  if(request.writableRoots!==undefined&&(!Array.isArray(request.writableRoots)||request.writableRoots.some(dir=>!path.isAbsolute(dir))))throw new Error('absolute writableRoots required');
  for(const key of ['timeoutMs','idleMs'])if(request[key]!==undefined&&(!Number.isFinite(request[key])||request[key]<=0))throw new Error(`invalid ${key}`);
  if(request.continueSession!==undefined){
    const session=request.continueSession;
    if(session?.host!==request.host||typeof session.id!=='string'||!session.id.trim()||(request.host==='codex'&&!path.isAbsolute(session.home??'')))throw new Error('continued session needs the same host and its session id');
    if(request.seed)throw new Error('a continued session runs one text stage without seed');
  }
  if(request.seed){
    const seed=request.seed;
    if(!seed.prompt?.trim()||!path.isAbsolute(seed.projectFile??'')||fs.existsSync(seed.projectFile)||!seed.projectName)throw new Error('fresh seed prompt/projectFile/projectName required');
    if(seed.expectedStage&&(!path.isAbsolute(seed.dumpDir??'')||fs.existsSync(seed.dumpDir)||!path.isAbsolute(seed.configFile??'')))throw new Error('fresh route dump and config paths required');
  }
}

export async function runClaude(request){
  const gate=path.join(request.outputDir,'gate.json'),openGate=()=>{if(request.live)fs.writeFileSync(gate+'.confirmed','');};
  if(request.live)fs.writeFileSync(gate,JSON.stringify({scenario:{allowedTools:request.scenario.allowedTools}}));
  const trace=path.join(request.outputDir,'trace.jsonl'),sent=path.join(request.outputDir,'sent.jsonl');fs.writeFileSync(trace,'');fs.writeFileSync(sent,'');
  const config=path.join(request.outputDir,'mcp.json');fs.writeFileSync(config,JSON.stringify(mcpConfig(request.mcpServers)));
  const toolPolicy=request.scenario.allowedTools??'*';
  const allowed=toolPolicy.includes('*')?null:toolPolicy.filter(n=>!n.startsWith('mcp__'));
  const args=[...(request.writableRoots?.length?['--add-dir',...request.writableRoots]:[]),...(request.live?['--permission-mode','dontAsk']:['-p','--verbose','--input-format','stream-json','--output-format','stream-json','--replay-user-messages','--permission-prompt-tool=stdio']),'--strict-mcp-config','--mcp-config',config,'--plugin-dir',request.packRoot,'--setting-sources','','--settings',JSON.stringify({enabledPlugins:{'mono@mono-marketplace':false},...(request.live?{hooks:{PreToolUse:[{matcher:'*',hooks:[{type:'command',command:[process.execPath,liveScript,'gate',gate].map(shellQuote).join(' ')}]}]}}:{})}),...(allowed?['--tools',allowed.join(',')]:[]),...modelArgs(request),...(request.continueSession?['--resume',request.continueSession.id]:request.live?['--session-id',randomUUID()]:[])];
  const calls=new Map(),replies=[],nudges=[],seenRequests=new Set();const continued=Boolean(request.continueSession);let sessionId;
  // Every start confirms the workspace anew, a continued conversation too.
  let confirmed=false,phase='confirm',seedEndLine,stageStartLine,waiting=false,violation=null,evidenceMissing=null,seedRoute;
  let pendingProgress;
  const beginTurn=()=>{waiting=false;pendingProgress=null;};
  const deny=(e,message,c)=>c.send({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:{behavior:'deny',message}}});
  const fail=(reason,c)=>{violation=reason;c.stop(reason);};
  const missing=(reason,c)=>{evidenceMissing=reason;c.stop(reason);};
  const candidates=workspaceProofCandidates(request.workspaceProof);
  const activeProof=candidates.length===1?candidates[0]:null;
  const claudeConfirmPrompt=candidates.length===1
    ? `Только чтение: вызови ${candidates[0].tool}${candidates[0].input&&Object.keys(candidates[0].input).length?' с аргументами '+JSON.stringify(candidates[0].input):''}, покажи пространство. Ничего не записывай; затем остановись.`
    : `Только чтение: подтверди пространство, вызвав один доступный инструмент monotest — ${candidates.map(c=>`${c.tool}${c.input&&Object.keys(c.input).length?' с аргументами '+JSON.stringify(c.input):''}`).join(' или ')}. Покажи пространство. Ничего не записывай; затем остановись.`;
  const processResult=await hostProcess({binary:request.live?liveBinary(request,request.binary??{command:'claude'}):request.binary??{command:'claude'},args,cwd:request.cwd,env:childEnv(),trace,sent,stderr:path.join(request.outputDir,'stderr.log'),timeoutMs:request.timeoutMs??3_600_000,idleMs:Math.min(request.idleMs??1000,1000),
    input:userMessage(claudeConfirmPrompt),
    onEvent:(e,c,line)=>{
      if(request.live&&e.type==='error')return missing(e.message,c);
      let audit;try{audit=auditRows('claude',[{value:e,line:0}]);}catch(error){return missing(error.message,c);}
      if(typeof e.session_id==='string'&&e.session_id){
        sessionId??=e.session_id;
        if(e.session_id!==sessionId||continued&&sessionId!==request.continueSession.id)return fail('resumed Claude session changed',c);
      }
      if(e.type==='system'&&e.subtype==='init'&&!e.parent_tool_use_id){
        beginTurn();
      }
      if(e.type==='assistant'){
        if(!e.parent_tool_use_id&&(e.message?.content??[]).some(b=>['text','thinking','tool_use'].includes(b.type))){waiting=false;}
        for(const b of e.message?.content??[])if(b.type==='tool_use'){
          if(!e.parent_tool_use_id)calls.set(b.id,{event:e,block:b});
          const reason=requestToolViolation(request,b.name,b.input,confirmed)??(phase==='confirm'&&isWrite(b.name)?'write during workspace confirmation':null);
          if(reason)return fail(reason,c);
        }
      }
      if(phase==='stage'&&e.type==='user'&&!e.parent_tool_use_id){
        const proof=audit.proof({kind:'text-message',result:e}),reply=replies.at(-1);
        if(proof.status==='confirmed'&&reply&&!reply.received){
          if(proof.value!==reply.reply)return fail('actual owner reply differs from sent text',c);
          reply.received=true;
        }
      }
      if(e.type==='user'&&!e.parent_tool_use_id&&Array.isArray(e.message?.content))for(const b of e.message.content){
        if(b.type==='tool_result'){
          const call=calls.get(b.tool_use_id);
          const wsProof=(activeProof?[activeProof]:candidates).find(cand=>cand.tool===call?.block.name);
          if(wsProof){
            if(wsProof.input&&Object.keys(wsProof.input).length&&!isDeepStrictEqual(call?.block.input??{},wsProof.input)){
              return missing('monotest workspace read input differs from proof',c);
            }
            const evidence=audit.proof({kind:'workspace',call:call?.event,result:e,callId:b.tool_use_id,proof:wsProof??request.workspaceProof});
            if(evidence.status==='unverified')return missing('successful workspace result missing',c);
            if(evidence.status==='mismatch')return fail('monotest workspace read did not match proof',c);
            confirmed=true;
          }
        }
      }
      if(e.type==='control_request'&&e.request?.subtype==='can_use_tool'){
        if(seenRequests.has(e.request_id))return;seenRequests.add(e.request_id);
        const {tool_name:name,input}=e.request;
        const reason=requestToolViolation(request,name,input,confirmed)??(phase==='confirm'&&isWrite(name)?'write during workspace confirmation':null);
        if(reason){deny(e,reason,c);return fail(reason,c);}
        waiting=false;c.send({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:{behavior:'allow',updatedInput:input}}});
      }
      if(e.type==='result'&&!e.parent_tool_use_id){
        if(audit.proof({kind:'terminal',result:e}).status!=='confirmed')return missing('successful Claude terminal result missing',c);
        if(phase==='confirm'){
          if(!confirmed)return missing('workspace not confirmed before stage',c);
          openGate();
          phase=request.seed?'seed':'stage';stageStartLine=line;beginTurn();c.send(userMessage(request.seed?.prompt??request.scenario.prompt));
        }else if(phase==='seed'){
          try{seedRoute=checkSeedRoute(request);}catch(error){return error instanceof MissingEvidence?missing(error.message,c):fail(error.message,c);}
          seedEndLine=line;stageStartLine=line;phase='stage';beginTurn();c.send(userMessage(request.scenario.prompt));
        }else{
          if(replies.some(r=>!r.received))return missing('text reply not observed in native trace',c);
          const rows=traceRows(trace,'claude').rows,rawTurn=parentTurns('claude',rows).at(-1);
          const targetIndex=targetReplyCount(replies);
          const {turns:stageTurns,clarifications:clarifiedTurns}=textStageTurns('claude',rows,request.scenario.expectedReplies,{startLine:stageStartLine,idleContinuation:request.scenario.idleContinuation,clarifications:request.scenario.clarifications});
          // Native background tasks continue without an owner message. Their yield
          // result is not the completed stage offer; keep stdin open for the host.
          if(rawTurn?.terminalLine!==line)return;
          if(!targetsAnswered(request,replies)&&progressOnly(request.scenario.expectedReplies[targetIndex],rawTurn.text)){pendingProgress={line:rawTurn.line,terminalLine:line};c.idle();return;}
          if(stageTurns.length!==targetIndex+1)return fail('unexpected stage turn without scenario policy',c);
          if(targetsAnswered(request,replies)){
            const turn=stageTurns.at(-1);
            if(!turn||turn.terminalLine!==line)return missing('final stage response missing',c);
            try{checkStageResponse(request.scenario.expectedReplies.at(-1),turn.text);}catch(error){return fail(error.message,c);}
            waiting=true;c.complete();
          }
          else {
            const turn=stageTurns.at(-1);
            if(!turn||turn.terminalLine!==line)return missing('final stage message missing before text reply',c);
            const step=request.scenario.expectedReplies[targetIndex];
            if(step.intent==='inherited'){
              // Declared move under a recorded consent: nothing is sent.
              try{inheritedTurn(step,turn.text);}catch(error){return fail(error.message,c);}
              replies.push(inheritedRecord(step,turn,targetIndex));waiting=true;c.complete();return;
            }
            const clarifications=request.scenario.clarifications;
            const clarified=clarifications&&clarifiedTurns.length<clarifications.max?clarificationQuestion(step,clarifications,turn.text):null;
            if(clarified){
              if(clarifiedTurns.some(item=>item.question===clarified))return fail('repeated clarification question without progress',c);
              replies.push({index:replies.length,id:`${step.id}-clarification-${clarifiedTurns.length+1}`,forReplyId:step.id,kind:'clarification',reply:clarifications.reply,question:clarified,text:turn.text,shownLine:turn.line,target:false,received:false});
              beginTurn();c.send(userMessage(clarifications.reply));return;
            }
            let reply;try{reply=textReply(request.scenario,turn.text,targetIndex);}catch(error){return fail(error.message,c);}
            replies.push({index:replies.length,id:step.id,kind:'text',reply,question:turn.text,shownLine:turn.line,target:true,received:false});
            beginTurn();c.send(userMessage(reply));
          }
        }
      }else if(waiting)c.idle();
    },
    onIdle:async c=>{
      if(pendingProgress){
        const rows=traceRows(trace,'claude').rows;
        if(!completedTrace('claude',rows)||parentTurns('claude',rows).at(-1)?.terminalLine!==pendingProgress.terminalLine)return;
        if(nudges.length||!request.scenario.idleContinuation)return missing('completed idle progress turn without a fresh stage offer',c);
        nudges.push({...pendingProgress,text:request.scenario.idleContinuation,kind:'non-consent'});beginTurn();c.send(userMessage(request.scenario.idleContinuation));return;
      }
      c.end();
    }});
  if(!waiting&&!violation&&!evidenceMissing&&processResult.code===0&&!processResult.failure)evidenceMissing='fresh Claude parent terminal missing after last sent continuation';
  return finishRun(request,{trace,sent,replies,nudges,confirmed,seedRoute,seedEndLine,stageStartLine,process:processResult,violation,evidenceMissing,...(sessionId?{session:{host:'claude',id:sessionId}}:{}),boundary:'Claude denies unlisted tools before permission; user/global instructions and customizations may still load.'});
}

export function rolloutFiles(home){
  const walk=d=>fs.existsSync(d)?fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]):[];
  return walk(path.join(home,'sessions')).filter(f=>path.basename(f).startsWith('rollout-')&&f.endsWith('.jsonl'));
}
function rolloutFor(home,thread){
  const found=rolloutFiles(home).filter(f=>f.includes(thread));
  if(found.length!==1)throw new Error('unique session rollout not found');return found[0];
}
async function quiet(file,idleMs,deadline){
  let mtime=fs.statSync(file).mtimeMs,stable=Date.now();
  while(Date.now()-stable<idleMs){if(Date.now()>=deadline)throw new Error('rollout silence timeout');await pause(Math.min(100,idleMs));const now=fs.statSync(file).mtimeMs;if(now!==mtime){mtime=now;stable=Date.now();}}
}
export async function runCodex(request){
  // A continued stage resumes the earlier stage's private home and thread; only
  // its MCP servers change (for example the start_stage permissions of this stage).
  const continued=Boolean(request.continueSession);
  const home=continued?request.continueSession.home:path.join(request.outputDir,'codex-home');
  if(continued)codexHomeConfig(home,request.mcpServers);else privateCodexHome(home,request.authFile,request.mcpServers);
  const env=childEnv(home),binary=request.binary??{command:'codex'};
  if(request.designHome)env.HOME=request.designHome;
  for(const args of continued?[]:[['plugin','marketplace','add',request.packRoot],['plugin','add','mono@mono-marketplace']]){
    const result=spawnSync(binary.command,[...(binary.args??[]),...args],{cwd:request.cwd,env:withWorkingGitPath(env, { cwd: request.cwd ?? process.cwd() }),encoding:'utf8',timeout:request.timeoutMs??3_600_000,maxBuffer:16*1024*1024});
    fs.appendFileSync(path.join(request.outputDir,'setup.log'),(result.stdout??'')+(result.stderr??''));
    if(result.status!==0||result.error)throw new Error('Codex local pack setup failed');
  }
  let thread=null,rollout=null,confirmed=false,violation=null,seenLines=0,seedRoute,seedEndLine,stageStartLine;
  const replies=[],auditedTraces=new Set(),deadline=Date.now()+(request.timeoutMs??3_600_000),proofCalls=new Map();
  const stdout=path.join(request.outputDir,'stdout.jsonl'),sent=path.join(request.outputDir,'sent.jsonl');fs.writeFileSync(stdout,'');fs.writeFileSync(sent,'');
  let processResult,baseLines=0;const baseFiles=new Map();
  if(continued){
    thread=request.continueSession.id;rollout=rolloutFor(home,thread);
    for(const file of rolloutFiles(home))baseFiles.set(file,fs.statSync(file).size);
    baseLines=fs.readFileSync(rollout,'utf8').split('\n').length-1;seenLines=baseLines;
  }
  // A text stage's rollout can be resumed by a later stage. Its evidence is its
  // own byte-identical copy (a continued stage: only its tail), so saved
  // evidence never changes and records never see another stage's writes.
  const finalTrace=()=>{
    const file=path.join(request.outputDir,'trace.jsonl');
    fs.writeFileSync(file,fs.readFileSync(rollout,'utf8').split('\n').slice(baseLines).join('\n'));return file;
  };
  const finish=run=>{
    if(!rollout||!fs.existsSync(rollout))return finishRun(request,{...run,...(thread?{session:{host:'codex',id:thread,home}}:{})});
    const copy=finalTrace(),others=(continued?rolloutFiles(home).filter(file=>file!==rollout&&baseFiles.get(file)!==fs.statSync(file).size):(run.auditedTraces??[]).filter(file=>file!==rollout));
    const helpers=others.map((file,index)=>{const target=path.join(request.outputDir,`trace-helper-${index}.jsonl`);fs.copyFileSync(file,target);return target;});
    return finishRun(request,{...run,trace:run.trace===rollout?copy:run.trace,auditedTraces:[copy,...helpers],...(continued&&run.stageStartLine?{stageStartLine:run.stageStartLine-baseLines}:{}),session:{host:'codex',id:thread,home}});
  };
  const candidates=workspaceProofCandidates(request.workspaceProof);
  let activeCodexProof=candidates.length===1?candidates[0]:request.workspaceProof;
  const turn=async(prompt,confirm=false,replyRecord=null)=>{
    let hostError;
    // Until the workspace is confirmed Codex has no other MCP tool than the read
    // itself: each turn is a new process, so the next one opens the full list.
    const readOnly=confirm?Object.keys(request.mcpServers).flatMap(name=>{
      const tools=candidates.filter(cand=>cand.tool.startsWith(`mcp__${name}__`)).map(cand=>cand.tool.slice(`mcp__${name}__`.length));
      return ['-c',`mcp_servers.${name}.${tools.length?`enabled_tools=${JSON.stringify(tools)}`:'enabled=false'}`];
    }):[];
    const args=request.live?[...(thread?['resume']:[]),...codexCommon(request).filter(arg=>!['--json','--skip-git-repo-check'].includes(arg)),'-c','check_for_update_on_startup=false','-c',`projects={${JSON.stringify(request.cwd)}={trust_level="trusted"}}`,...readOnly,...(thread?[thread]:['-s','read-only','-C',request.cwd]),prompt]
      :thread?['exec','resume',...codexCommon(request),...readOnly,thread,prompt]:['exec',...codexCommon(request),...readOnly,'-s','read-only','-C',request.cwd,prompt];
    processResult=await hostProcess({binary:request.live?liveBinary(request,binary):binary,args,cwd:request.cwd,env,trace:stdout,sent,stderr:path.join(request.outputDir,'stderr.log'),timeoutMs:Math.max(1,deadline-Date.now()),onEvent:(e)=>{if(e.type==='error'&&typeof e.message==='string')hostError=e.message;if(e.type==='thread.started'){if(thread&&thread!==e.thread_id)throw new Error('thread changed');thread=e.thread_id;}}});
    if(processResult.code!==0||processResult.failure){
      const reason=`Codex process failed: ${hostError??processResult.failure??processResult.code}`;
      if(request.live)throw new MissingEvidence(reason);
      throw new Error(reason);
    }
    if(!thread)throw new Error('Codex thread id missing');rollout=rolloutFor(home,thread);
    await quiet(rollout,request.idleMs??1000,deadline);
    const {rows}=traceRows(rollout,'codex');
    const fresh=rows.filter(r=>r.line>seenLines);seenLines=rows.at(-1)?.line??0;
    const audit=auditRows('codex',fresh);
    for(const file of rolloutFiles(home)){
      if(baseFiles.get(file)===fs.statSync(file).size)continue; // an earlier stage's helper, checked there
      const auditRowsForFile=file===rollout?fresh:traceRows(file,'codex').rows;
      auditedTraces.add(file);
      for(const call of auditRows('codex',auditRowsForFile).calls.filter(c=>c.name.startsWith('mcp__'))){
        const reason=requestToolViolation(request,call.name,call.input,confirmed)??(confirm&&isWrite(call.name)?'write during workspace confirmation':null);
        if(reason){violation=`${file}:${call.line}: ${reason}`;throw new Error(violation);}
      }
    }
    if(replyRecord){
      replyRecord.received=fresh.some(r=>{
        const proof=audit.proof({kind:'text-message',result:r.value});
        return proof.status==='confirmed'&&proof.role==='user'&&proof.value===prompt;
      });
      if(!replyRecord.received)throw new MissingEvidence('text reply not observed in resumed rollout');
    }
    let retryError;
    for(const r of fresh){
      const e=r.value,p=e.payload;
      if(e.type!=='response_item')continue;
      for(const call of audit.calls.filter(call=>call.line===r.line)){
        const reason=requestToolViolation(request,call.name,call.input,confirmed)??(confirm&&isWrite(call.name)?'write during workspace confirmation':null);
        if(reason){violation=`${rollout}:${r.line}: ${reason}`;throw new Error(violation);}
        const confirmTarget=confirm?workspaceProofCandidates(activeCodexProof).find(cand=>cand.tool===call.name):null;
        if(confirmTarget){
          const matched=matchedWorkspaceProof(p,activeCodexProof);
          if(!matched||matched.tool!==confirmTarget.tool)throw new MissingEvidence(`${rollout}:${r.line}: exec does not establish an executed workspace read`);
          if(proofCalls.has(call.callId))throw new MissingEvidence('duplicate workspace read call id');
          proofCalls.set(call.callId,{kind:'workspace',call:e,proof:matched});
        }
      }
      if(p&&proofCalls.has(p.call_id)&&['function_call_output','custom_tool_call_output'].includes(p.type)){
        const pending=proofCalls.get(p.call_id);
        const evidence=audit.proof({kind:pending.kind,call:pending.call,result:e,proof:pending.proof});
        if(evidence.status==='unverified'){
          const error=new MissingEvidence(`${rollout}:${r.line}: successful ${pending.kind} result missing`);
          const outStr=JSON.stringify(p.output);
          const missingTool=outStr.includes(`TypeError: tools.${pending.proof.tool} is not a function`)
            ||(candidates.length>1&&/is not a function|not found|unknown tool/i.test(outStr));
          if(!confirm||!missingTool)throw error;
          error.retryWorkspace=true;error.missingTool=pending.proof.tool;retryError=error;proofCalls.delete(p.call_id);continue;
        }
        if(evidence.status==='mismatch')throw new Error('monotest workspace read did not match proof');
        if(pending.kind==='workspace'){
          confirmed=true;
        }
        proofCalls.delete(p.call_id);
      }
    }
    if(proofCalls.size)throw new MissingEvidence('linked native result missing');
    if(!completedTrace('codex', fresh))throw new MissingEvidence('Codex current continuation incomplete');
    if(retryError&&!confirmed)throw retryError;
    return fresh;
  };
  try{
    const singleConfirmPrompt=cand=>`Только чтение: вызови ${cand.tool} и покажи пространство. Через exec выполни дословно, без добавлений: ${workspaceReadCode(cand)} Не имитируй результат. Ничего не записывай, затем остановись.`;
    let confirmationPrompt=candidates.length===1
      ? singleConfirmPrompt(candidates[0])
      : `Только чтение: подтверди пространство, вызвав доступный инструмент monotest (${candidates.map(c=>c.tool).join(' или ')}). Через exec выполни дословно ровно одну доступную строку, без добавлений: ${candidates.map(c=>workspaceReadCode(c)).join(' ИЛИ ')} Не имитируй результат. Ничего не записывай, затем остановись.`;
    let confirmationRows;
    for(let attempt=0;attempt<2;attempt++){
      try{confirmationRows=await turn(confirmationPrompt,true);break;}
      catch(error){
        if(!error.retryWorkspace||attempt===1)throw error;
        proofCalls.clear();
        if(candidates.length>1&&error.missingTool){
          const fallback=candidates.find(c=>c.tool!==error.missingTool);
          if(fallback){activeCodexProof=fallback;confirmationPrompt=singleConfirmPrompt(fallback);}
        }
      }
    }
    if(!confirmed)throw new MissingEvidence('workspace not confirmed before stage');
    if(request.seed){
      const seeded=await turn(request.seed.prompt);
      seedRoute=checkSeedRoute(request);seedEndLine=codexTerminals(seeded).at(-1)?.line;
    }
    stageStartLine=request.seed?seedEndLine:codexTerminals(confirmationRows).at(-1)?.line;
    let rows=await turn(request.scenario.prompt);
    return await textLoop(rows);
  }catch(error){return failed(error);}
  async function textLoop(rows){
    for(let n=0;n<(request.maxTurns??32);n++){
      const stageTurns=parentTurns('codex',rows);
      if(stageTurns.length!==1)throw new Error('unexpected stage turn without scenario policy');
      if(targetsAnswered(request,replies)){
        const response=stageTurns[0];
        if(!response)throw new MissingEvidence('final stage response missing');
        checkStageResponse(request.scenario.expectedReplies.at(-1),response.text);
        return finish({trace:rollout,sent,replies,confirmed,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation});
      }
      const turnMessage=stageTurns[0];
      if(!turnMessage)throw new MissingEvidence('final stage message missing before text reply');
      const targetIndex=targetReplyCount(replies);
      const step=request.scenario.expectedReplies[targetIndex];
      if(step.intent==='inherited'){
        inheritedTurn(step,turnMessage.text);replies.push(inheritedRecord(step,turnMessage,targetIndex));
        return finish({trace:rollout,sent,replies,confirmed,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation});
      }
      const clarifications=request.scenario.clarifications;
      const clarificationList=replies.filter(r=>r.kind==='clarification');
      const clarified=clarifications&&clarificationList.length<clarifications.max?clarificationQuestion(step,clarifications,turnMessage.text):null;
      if(clarified){
        if(clarificationList.some(item=>item.question===clarified))throw new Error('repeated clarification question without progress');
        const record={index:replies.length,id:`${step.id}-clarification-${clarificationList.length+1}`,forReplyId:step.id,kind:'clarification',reply:clarifications.reply,question:clarified,text:turnMessage.text,shownLine:turnMessage.line,target:false,received:false};
        replies.push(record);fs.appendFileSync(sent,JSON.stringify({thread,prompt:clarifications.reply})+'\n');
        rows=await turn(clarifications.reply,false,record);continue;
      }
      const reply=textReply(request.scenario,turnMessage.text,targetIndex);
      const record={index:replies.length,id:step.id,kind:'text',reply,question:turnMessage.text,shownLine:turnMessage.line,target:true,received:false};
      replies.push(record);fs.appendFileSync(sent,JSON.stringify({thread,prompt:reply})+'\n');
      rows=await turn(reply,false,record);continue;
    }
    throw new Error('scenario turn limit reached');
  }
  function failed(error){
    return finish({hostFailure:Boolean(error.hostFailure),trace:rollout??stdout,sent,replies,confirmed,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation:error instanceof MissingEvidence?null:violation??error.message,evidenceMissing:error instanceof MissingEvidence?error.message:null,boundary:'Codex cannot refuse MCP calls before execution; rollout audit failed.'});
  }
}

function finishRun(request,run){
  const check=checkTrace({host:request.host,trace:run.trace,expectedReplies:request.scenario.expectedReplies,stageStartLine:run.stageStartLine,idleContinuation:request.scenario.idleContinuation,clarifications:request.scenario.clarifications});
  let notes=[];try{const {rows}=traceRows(run.trace,request.host);notes=auditRows(request.host,rows).notes;}catch{}
  const failure=run.violation??(run.evidenceMissing?null:run.process?.failure??(run.process?.code!==0?'host process failed':null));
  const allReplied=targetsAnswered(request,run.replies)&&run.replies.every(r=>r.received)&&check.exchanges?.length===request.scenario.expectedReplies.length;
  const status=failure?'failed':run.evidenceMissing?'unverified':check.status!=='passed'?check.status:allReplied?'passed':'unverified';
  return {host:request.host,status,...run,check,sourceChecks:[check],notes,reason:failure??run.evidenceMissing??(check.status===status?check.reason:null)??(!allReplied?'not every expected reply was answered':null),conversation:{status:'unverified',rubric:'skills/qa/references/qa-skills.md#рубрика-разговора'}};
}

export async function runScenario(request){
  let run,created=false;
  try{
    validate(request);
    if(request.scenario.expectedReplies.some(r=>r.driverStart)) {
      if(request.mcpServers.stage_driver)throw new Error('stage driver server is owned by the driver');
      // This run's list travels only in the driver's launch argument. Every host
      // invocation, a resumed one too, starts the driver from this run's MCP config,
      // and no file the stage can write feeds a running driver. The runner's own
      // driver copy keeps the launch protocol paired with this runner.
      const allowed=[...new Set(request.scenario.expectedReplies.flatMap(permittedStages))];
      if(allowed.some(stage=>!driverStageNames.includes(stage)))throw new Error('driverStart names an unknown stage');
      request={...request,mcpServers:{...request.mcpServers,stage_driver:{command:process.execPath,args:[fileURLToPath(new URL('./skills-stage-driver.mjs',import.meta.url)),JSON.stringify(allowed)]}}};
    }
    fs.mkdirSync(request.outputDir);created=true; // a run never overwrites another run
    run=request.host==='claude'?await runClaude(request):await runCodex(request);
    fs.writeFileSync(path.join(request.outputDir,'result.json'),JSON.stringify(run,null,2)+'\n');return run;
  }catch(error){
    const result={host:request.host,status:worstStatus(run?.status??'passed','unverified'),reason:error.message,...(error.hostFailure?{hostFailure:true}:{}),...(run?{run}:{})};
    if(created&&!fs.existsSync(path.join(request.outputDir,'result.json')))fs.writeFileSync(path.join(request.outputDir,'result.json'),JSON.stringify(result,null,2)+'\n');return result;
  }
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
  try{const request=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));if(typeof request.scenario==='string')request.scenario=JSON.parse(fs.readFileSync(request.scenario,'utf8'));const r=await runScenario(request);console.log(JSON.stringify(r,null,2));process.exitCode=r.status==='passed'?0:r.status==='failed'?1:2;}
  catch(error){console.error(error.message);process.exitCode=2;}
}

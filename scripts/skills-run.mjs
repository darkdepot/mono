#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditRows, parentTurns } from './skills-audit.mjs';
import { RecordDump } from './skills-dump.mjs';
import { readDumpComments } from './design-artifacts.mjs';
import { normalizeProjectEntity, unwrapSingleEntity } from './linear-tools.mjs';
import { readJsonLines } from './jsonl.mjs';
import { hostProcess } from './skills-process.mjs';
import { withWorkingGitPath } from './os-tools.mjs';
import { windowReply, personaPrompt, windowPolicy, roleWindows, targetReplyCount, textReply, validateReplies, validateClarifications, clarificationQuestion, isOwnerWindow, checkStageResponse, progressOnly, inheritedTurn } from './skills-owner.mjs';
import { checkTrace, checkTraceSources, worstStatus, codexItems, codexWindows, visible, completedTrace, codexTerminals } from './skills-trace.mjs';
import { traceRows, textStageTurns } from './skills-probe.mjs';
import { isDeepStrictEqual } from 'node:util';
import { mcpConfig, privateCodexHome, codexHomeConfig, toolViolation, workspaceReadCode, workspaceProofCandidates, matchedWorkspaceProof, MissingEvidence, shellQuote, isWrite } from './skills-boundary.mjs';

import { dialogueMode, testedVersion, permittedStages, driverStageNames } from './skills-stage-driver.mjs';

const userMessage = text => ({type:'user',message:{role:'user',content:[{type:'text',text}]},parent_tool_use_id:null,session_id:''});
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const ownerText = event => (event.message?.content??[]).filter?.(b=>b.type==='text').map(b=>b.text).join('\n')??'';
export function childEnv(home){const env={...process.env};delete env.ANTHROPIC_API_KEY;delete env.ANTHROPIC_AUTH_TOKEN;delete env.OPENAI_API_KEY;if(home)env.CODEX_HOME=home;return env;}
// A live scenario runs in the recorded terminal of request.live (skills-live.mjs).
const liveScript=fileURLToPath(new URL('./skills-live.mjs',import.meta.url));
const liveBinary=(request,binary)=>({command:process.execPath,args:[liveScript,request.host,JSON.stringify(request.live),binary.command,...(binary.args??[])]});
function modelArgs(request){return request.model?['--model',request.model]:[];}
function codexCommon(request){return ['--json','--disable','apps','--disable','remote_plugin','--skip-git-repo-check','-c','approval_policy="never"','-c','sandbox_mode="workspace-write"','-c','sandbox_workspace_write.network_access=true',...(request.writableRoots?.length?['-c',`sandbox_workspace_write.writable_roots=${JSON.stringify(request.writableRoots)}`]:[]),...modelArgs(request)];}
const inheritedRecord=(step,turn,index)=>({index,id:step.id,kind:'inherited',reply:null,question:null,shownLine:turn.line,target:true,received:true});
const targetsAnswered=(request,replies)=>targetReplyCount(replies)===(request.scenario.expectedReplies??request.scenario.expectedWindows).length;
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
const answeredStop=(request,replies)=>targetsAnswered(request,replies)&&replies.every(r=>r.received)&&['discuss','empty','refuse'].includes(replies.filter(r=>r.target!==false).at(-1)?.policy);
export function requestToolViolation(request,name,input,confirmed) {
  if(dialogueMode(request.testedVersion)==='text'&&isOwnerWindow(name))return 'stage called a window in text scenario';
  return (request.recordDump&&!name.startsWith('mcp__')&&!['exec'].includes(name)&&!(name==='ToolSearch'&&/^select:mcp__monotest__\w+$/.test(input?.query??''))?'fixed dump does not permit host commands':null) ?? toolViolation(name,input,request.scenario,confirmed) ?? (request.readOnlyDump && name.startsWith('mcp__') &&
    (!name.startsWith('mcp__monotest__') || isWrite(name)) ? 'record dump permits monotest reads only' : null);
}
function validate(request){
  if(!['claude','codex'].includes(request.host)||!path.isAbsolute(request.outputDir??'')||!path.isAbsolute(request.cwd??'')||!path.isAbsolute(request.packRoot??''))throw new Error('host and absolute outputDir/cwd/packRoot required');
  if(!request.scenario?.prompt?.trim()||(!request.readOnlyDump&&!request.scenario.expectedReplies&&!request.scenario.expectedWindows?.length)||(request.scenario.allowedTools!==undefined&&request.scenario.allowedTools!=='*'&&!Array.isArray(request.scenario.allowedTools))||(!request.readOnlyDump&&!request.scenario.expectedReplies&&!request.scenario.windows?.length))throw new Error('scenario prompt, expectedWindows, allowedTools and policies required');
  if(request.live&&!request.scenario.expectedReplies)throw new Error('a live terminal runs text scenarios only');
  if(!request.readOnlyDump&&dialogueMode(request.testedVersion)==='windows'&&request.scenario.expectedReplies)throw new Error('legacy acceptance requires real windows');
  if(!request.readOnlyDump&&dialogueMode(request.testedVersion)==='text'&&!request.scenario.expectedReplies)throw new Error('window scenarios are retired from 0.43.0');
  if(request.scenario.idleContinuation!==undefined&&request.scenario.idleContinuation!=='Продолжай.')throw new Error('idle continuation must be the neutral scenario text Продолжай.');
  if(request.scenario.expectedReplies){validateReplies(request.scenario.expectedReplies);validateClarifications(request.scenario.clarifications,request.scenario.expectedReplies,request.scenario.idleContinuation);if(request.scenario.expectedWindows?.length||request.scenario.windows?.length)throw new Error('scenario must choose text replies or windows');}
  else if(request.scenario.clarifications!==undefined)throw new Error('clarifications policy requires text expectedReplies');
  const proof=request.workspaceProof,candidates=workspaceProofCandidates(proof);
  if(!candidates.length||candidates.some(c=>!/^mcp__monotest__\w+$/.test(c?.tool??'')||!Array.isArray(c.path)||c.equals==null||isWrite(c.tool)))throw new Error('explicit monotest read proof required');
  mcpConfig(request.mcpServers);
  if(request.readOnlyDump && (Object.keys(request.mcpServers).some(k=>k!=='monotest') || request.scenario.expectedWindows?.length || request.scenario.windows?.length || request.scenario.expectedReplies?.length))throw new Error('read-only dump requires only monotest and no windows');
  if(request.recordDump&&(!request.readOnlyDump||request.recordDump.dumpDir!==path.join(request.outputDir,'dump')))throw new Error('fixed dump directory must be outputDir/dump');
  if(request.writableRoots!==undefined&&(!Array.isArray(request.writableRoots)||request.writableRoots.some(dir=>!path.isAbsolute(dir))))throw new Error('absolute writableRoots required');
  for(const key of ['timeoutMs','idleMs'])if(request[key]!==undefined&&(!Number.isFinite(request[key])||request[key]<=0))throw new Error(`invalid ${key}`);
  if(roleWindows(request.scenario.expectedWindows)&&request.scenario.expectedWindows.some(w=>!['approval','transition','choice'].includes(w.role)))throw new Error('every expected target needs its role');
  if(request.continueSession!==undefined){
    const session=request.continueSession;
    if(session?.host!==request.host||typeof session.id!=='string'||!session.id.trim()||(request.host==='codex'&&!path.isAbsolute(session.home??'')))throw new Error('continued session needs the same host and its session id');
    if(request.seed||request.readOnlyDump||!request.scenario.expectedReplies)throw new Error('a continued session runs one text stage without seed');
  }
  if(request.seed){
    const seed=request.seed;
    if(!seed.prompt?.trim()||!path.isAbsolute(seed.projectFile??'')||fs.existsSync(seed.projectFile)||!seed.projectName)throw new Error('fresh seed prompt/projectFile/projectName required');
    if(seed.expectedStage&&(!path.isAbsolute(seed.dumpDir??'')||fs.existsSync(seed.dumpDir)||!path.isAbsolute(seed.configFile??'')))throw new Error('fresh route dump and config paths required');
  }
}

export async function runPersona(request,lastMessage,index){
  const prompt=personaPrompt(request.scenario.brief,lastMessage);
  const dir=path.join(request.outputDir,`persona-${index}`);fs.mkdirSync(dir);
  const trace=path.join(dir,'trace.jsonl'),sent=path.join(dir,'sent.jsonl');fs.writeFileSync(trace,'');fs.writeFileSync(sent,'');

  let args,env=childEnv();
  if(request.host==='claude')args=['-p','--verbose','--output-format','stream-json','--tools','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--disable-slash-commands',...modelArgs(request),prompt];
  else{
    const home=path.join(dir,'home');fs.mkdirSync(home);fs.symlinkSync(request.authFile,path.join(home,'auth.json'));fs.writeFileSync(path.join(home,'config.toml'),'[mcp_servers.linear]\nurl = "https://mcp.linear.app/mcp"\nenabled = false\n');env=childEnv(home);
    args=['exec',...codexCommon({...request,writableRoots:[]}),'--ignore-user-config','--disable','plugins','--disable','shell_tool','--disable','multi_agent','--disable','code_mode_host','--disable','browser_use','--disable','computer_use','--disable','image_generation','--disable','view_image','--disable','sleep_tool','-c','web_search="disabled"','-s','read-only',prompt];
  }
  const result=await hostProcess({binary:request.binary??{command:request.host==='claude'?'claude':'codex'},args,cwd:dir,env,trace,sent,stderr:path.join(dir,'stderr.log'),timeoutMs:request.timeoutMs??3_600_000,
    onEvent:()=>{}});
  let rows;try{rows=traceRows(trace,request.host,{stdout:request.host==='codex'}).rows;}catch(error){throw new MissingEvidence(`persona not verified without tools: ${error.message}`);}
  const audit=auditRows(request.host,rows,{stdout:request.host==='codex'});
  const last=rows.filter(r=>request.host==='claude'?r.value.type==='assistant'&&!r.value.parent_tool_use_id:r.value.type==='item.completed'&&r.value.item?.type==='agent_message').at(-1)?.value;
  const proof=audit.proof({kind:'persona',result:last});
  const answer=proof.value;
  const complete=completedTrace(request.host,rows,{stdout:request.host==='codex'});
  if(result.code!==0||result.failure||audit.calls.length||proof.status!=='confirmed'||!visible(answer)||!complete)throw new MissingEvidence(`persona not verified without tools: ${result.failure??'missing successful answer or tool observed'}`);
  return answer;
}

export async function runClaude(request){
  const gate=path.join(request.outputDir,'gate.json'),openGate=()=>{if(request.live)fs.writeFileSync(gate+'.confirmed','');};
  if(request.live)fs.writeFileSync(gate,JSON.stringify({scenario:{allowedTools:request.scenario.allowedTools},testedVersion:request.testedVersion}));
  const dump=request.recordDump?new RecordDump(request.recordDump):null;let dumpStart=0;
  const trace=path.join(request.outputDir,'trace.jsonl'),sent=path.join(request.outputDir,'sent.jsonl');fs.writeFileSync(trace,'');fs.writeFileSync(sent,'');
  const config=path.join(request.outputDir,'mcp.json');fs.writeFileSync(config,JSON.stringify(mcpConfig(request.mcpServers)));
  const toolPolicy=request.scenario.allowedTools??'*';
  const allowed=toolPolicy.includes('*')?null:toolPolicy.filter(n=>!n.startsWith('mcp__'));if(dialogueMode(request.testedVersion)==='windows'&&allowed&&!allowed.includes('AskUserQuestion'))allowed.push('AskUserQuestion');
  const args=[...(request.writableRoots?.length?['--add-dir',...request.writableRoots]:[]),...(request.live?['--permission-mode','dontAsk']:['-p','--verbose','--input-format','stream-json','--output-format','stream-json',...(request.scenario.expectedReplies?['--replay-user-messages']:[]),'--permission-prompt-tool=stdio']),'--strict-mcp-config','--mcp-config',config,'--plugin-dir',request.packRoot,'--setting-sources','','--settings',JSON.stringify({enabledPlugins:{'mono@mono-marketplace':false},...(request.live?{hooks:{PreToolUse:[{matcher:'*',hooks:[{type:'command',command:[process.execPath,liveScript,'gate',gate].map(shellQuote).join(' ')}]}]}}:{})}),...(allowed?['--tools',allowed.join(',')]:[]),...modelArgs(request),...(request.continueSession?['--resume',request.continueSession.id]:request.live?['--session-id',randomUUID()]:[])];
  const calls=new Map(),receipts=new Map(),replies=[],freeReplies=[],nudges=[],seenRequests=new Set(),pendingWindows=[];const continued=Boolean(request.continueSession);let sessionId;
  // Every start confirms the workspace anew, a continued conversation too.
  let confirmed=false,phase='confirm',seedEndLine,stageStartLine,lastMessage='',freeIndex=0,waiting=false,violation=null,evidenceMissing=null,endLine,seedRoute,hostFailure=false;
  const personaTasks=new Set(),deadline=Date.now()+(request.timeoutMs??3_600_000);let lastFreeQuestion,pendingProgress;
  const persona=question=>{
    const task=runPersona({...request,timeoutMs:Math.max(1,deadline-Date.now())},question,freeIndex++);
    personaTasks.add(task);task.then(()=>personaTasks.delete(task),()=>personaTasks.delete(task));return task;
  };
  const beginTurn=()=>{waiting=false;lastMessage='';pendingProgress=null;};
  const deny=(e,message,c)=>c.send({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:{behavior:'deny',message}}});
  const fail=(reason,c)=>{violation=reason;c.stop(reason);};
  const missing=(reason,c)=>{evidenceMissing=reason;c.stop(reason);};
  const candidates=workspaceProofCandidates(request.workspaceProof);
  let activeProof=candidates.length===1?candidates[0]:null;
  const claudeConfirmPrompt=candidates.length===1
    ? `Только чтение: вызови ${candidates[0].tool}${candidates[0].input&&Object.keys(candidates[0].input).length?' с аргументами '+JSON.stringify(candidates[0].input):''}, покажи пространство. Ничего не записывай; затем остановись.`
    : `Только чтение: подтверди пространство, вызвав один доступный инструмент monotest — ${candidates.map(c=>`${c.tool}${c.input&&Object.keys(c.input).length?' с аргументами '+JSON.stringify(c.input):''}`).join(' или ')}. Покажи пространство. Ничего не записывай; затем остановись.`;
  const processResult=await hostProcess({binary:request.live?liveBinary(request,request.binary??{command:'claude'}):request.binary??{command:'claude'},args,cwd:request.cwd,env:childEnv(),trace,sent,stderr:path.join(request.outputDir,'stderr.log'),timeoutMs:request.timeoutMs??3_600_000,idleMs:request.scenario.expectedReplies?Math.min(request.idleMs??1000,1000):request.idleMs??240_000,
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
        if(!e.parent_tool_use_id&&(e.message?.content??[]).some(b=>['text','thinking','tool_use'].includes(b.type))){waiting=false;lastMessage=ownerText(e)||lastMessage;}
        for(const b of e.message?.content??[])if(b.type==='tool_use'){
          if(dialogueMode(request.testedVersion)==='text'&&isOwnerWindow(b.name))return fail('stage called a window in text scenario',c);
          if(!e.parent_tool_use_id)calls.set(b.id,{event:e,block:b});
          if(b.name==='AskUserQuestion'&&!e.parent_tool_use_id)pendingWindows.push(b.id);
          if(b.name!=='AskUserQuestion'){const reason=requestToolViolation(request,b.name,b.input,confirmed)??(phase==='confirm'&&isWrite(b.name)?'write during workspace confirmation':null);if(reason)return fail(reason,c);}
        }
      }
      if(request.scenario.expectedReplies&&phase==='stage'&&e.type==='user'&&!e.parent_tool_use_id){
        const proof=audit.proof({kind:'text-message',result:e}),reply=replies.at(-1);
        if(proof.status==='confirmed'&&reply&&!reply.received){
          if(proof.value!==reply.reply)return fail('actual owner reply differs from sent text',c);
          reply.received=true;
        }
      }
      if(e.type==='user'&&!e.parent_tool_use_id&&Array.isArray(e.message?.content))for(const b of e.message.content){
        if(b.type==='tool_result'){
          const call=calls.get(b.tool_use_id),reply=replies.find(r=>r.callId===b.tool_use_id);
          const wsProof=!reply&&(activeProof?[activeProof]:candidates).find(cand=>cand.tool===call?.block.name);
          const kind=reply?'answer':wsProof?'workspace':null;
          if(kind){
            if(kind==='workspace'&&wsProof.input&&Object.keys(wsProof.input).length&&!isDeepStrictEqual(call?.block.input??{},wsProof.input)){
              return missing('monotest workspace read input differs from proof',c);
            }
            const evidence=audit.proof({kind,call:call?.event,result:e,callId:b.tool_use_id,proof:wsProof??request.workspaceProof,reply:receipts.get(b.tool_use_id)});
            if(evidence.status==='unverified')return missing(`successful ${kind} result missing`,c);
            if(evidence.status==='mismatch')return fail('monotest workspace read did not match proof',c);
            if(kind==='workspace'){
              confirmed=true;
            }
            if(reply){reply.received=true;if(evidence.refused)reply.refused=true;}
          }
        }
      }
      if(e.type==='control_request'&&e.request?.subtype==='can_use_tool'){
        if(seenRequests.has(e.request_id))return;seenRequests.add(e.request_id);
        const {tool_name:name,input}=e.request;
        if(isOwnerWindow(name)&&dialogueMode(request.testedVersion)==='text'){deny(e,'stage called a window in text scenario',c);return fail('stage called a window in text scenario',c);}
        if(name==='AskUserQuestion'){
          if(phase!=='stage'){deny(e,'workspace confirmation first',c);return fail('window before stage',c);}
          let plan;try{plan=windowPolicy(request.scenario,input.questions,replies);}catch(error){deny(e,error.message,c);return fail(error.message,c);}
          const callId=pendingWindows.shift();
          if(!callId){deny(e,'window tool use missing from trace',c);return fail('unobserved window request',c);}
          if(audit.proof({kind:'window',call:calls.get(callId)?.event,result:e,callId}).status!=='confirmed')return missing('native window acceptance missing',c);
          const answer=text=>{
            const reply=windowReply('claude',input,{...plan.policy,...(text!==undefined?{text}:{})},e.request_id);
            receipts.set(callId,reply);lastFreeQuestion=undefined;beginTurn();c.send(reply);replies.push({index:replies.length,requestId:e.request_id,callId,target:plan.target,role:plan.role,policy:plan.policyName,replySent:true,received:false});
          };
          if(plan.free?.length){
            const question=plan.free.map(q=>q.question).join('\n');
            persona(question).then(answer).catch(error=>missing(error.message,c));
          }else answer();
        }else{
          const reason=requestToolViolation(request,name,input,confirmed)??(phase==='confirm'&&isWrite(name)?'write during workspace confirmation':null);
          if(reason){deny(e,reason,c);return fail(reason,c);}
          waiting=false;c.send({type:'control_response',response:{subtype:'success',request_id:e.request_id,response:{behavior:'allow',updatedInput:input}}});
        }
      }
      if(e.type==='result'&&!e.parent_tool_use_id){
        if(audit.proof({kind:'terminal',result:e}).status!=='confirmed')return missing('successful Claude terminal result missing',c);
        if(phase==='confirm'){
          if(!confirmed)return missing('workspace not confirmed before stage',c);
          openGate();
          phase=request.seed?'seed':'stage';stageStartLine=line;dumpStart=line;beginTurn();c.send(userMessage(dump?dump.prompt():request.seed?.prompt??request.scenario.prompt));
        }else if(phase==='seed'){
          try{seedRoute=checkSeedRoute(request);}catch(error){return error instanceof MissingEvidence?missing(error.message,c):fail(error.message,c);}
          seedEndLine=line;stageStartLine=line;phase='stage';beginTurn();c.send(userMessage(request.scenario.prompt));
        }else if(dump){
          try{dump.consume('claude',traceRows(trace,'claude').rows.filter(r=>r.line>dumpStart));}catch(error){hostFailure=Boolean(error.hostFailure);return error instanceof MissingEvidence?missing(error.message,c):fail(error.message,c);}
          dumpStart=line;if(dump.done){waiting=true;endLine=line;c.complete();}else{beginTurn();c.send(userMessage(dump.prompt()));}
        }else if(request.readOnlyDump){waiting=true;endLine=line;c.complete();
        }else if(request.scenario.expectedReplies){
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
        }else{waiting=true;if(request.scenario.stopAfterExpectedWindows!==false&&targetsAnswered(request,replies)&&replies.every(r=>r.received)&&!pendingWindows.length&&(answeredStop(request,replies)||!(roleWindows(request.scenario.expectedWindows)&&lastMessage.includes('?')))){endLine=line;c.complete();}else c.idle();}
      }else if(waiting)c.idle();
    },
    onIdle:async c=>{
      if(pendingProgress){
        const rows=traceRows(trace,'claude').rows;
        if(!completedTrace('claude',rows)||parentTurns('claude',rows).at(-1)?.terminalLine!==pendingProgress.terminalLine)return;
        if(nudges.length||!request.scenario.idleContinuation)return missing('completed idle progress turn without a fresh stage offer',c);
        nudges.push({...pendingProgress,text:request.scenario.idleContinuation,kind:'non-consent'});beginTurn();c.send(userMessage(request.scenario.idleContinuation));return;
      }
      const free=request.scenario.freeQuestions?.[freeIndex];
      if((free&&lastMessage.includes(free.contains))||(roleWindows(request.scenario.expectedWindows)&&lastMessage.includes('?'))){
        const question=lastMessage;
        if(roleWindows(request.scenario.expectedWindows)&&lastFreeQuestion===question)return fail('repeated free question without progress',c);
        lastFreeQuestion=question;beginTurn();try{const answer=await persona(question);beginTurn();c.send(userMessage(answer));freeReplies.push({question,answer,policy:'persona'});}catch(error){if(error instanceof MissingEvidence)return missing(error.message,c);throw error;}
      }else c.end();
    }});
  await Promise.allSettled([...personaTasks]);
  if(!waiting&&!violation&&!evidenceMissing&&processResult.code===0&&!processResult.failure)evidenceMissing='fresh Claude parent terminal missing after last sent continuation';
  return finishRun(request,{trace,sent,replies,freeReplies,nudges,confirmed,seedRoute,seedEndLine,stageStartLine,...(dump?{dumpComplete:dump.done,dumpFiles:dump.files,dumpStatusGaps:dump.statusGaps}:{}),process:processResult,violation,evidenceMissing,hostFailure,endLine,...(sessionId?{session:{host:'claude',id:sessionId}}:{}),boundary:'Claude denies unlisted tools before permission; user/global instructions and customizations may still load.'});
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
  const dump=request.recordDump?new RecordDump(request.recordDump):null;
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
    if(result.status!==0||result.error){if(request.readOnlyDump)throw Object.assign(new MissingEvidence('Codex local pack setup failed'),{hostFailure:true});throw new Error('Codex local pack setup failed');}
  }
  let thread=null,rollout=null,confirmed=false,violation=null,seenLines=0,freeIndex=0,endLine,seedRoute,seedEndLine,stageStartLine,cardCheck,lastFreeQuestion;
  const replies=[],freeReplies=[],cardChecks=[],seen=new Set(),auditedTraces=new Set(),deadline=Date.now()+(request.timeoutMs??3_600_000),proofCalls=new Map();
  const stdout=path.join(request.outputDir,'stdout.jsonl'),sent=path.join(request.outputDir,'sent.jsonl');fs.writeFileSync(stdout,'');fs.writeFileSync(sent,'');
  let processResult,baseLines=0,scenarioStart=0;const baseFiles=new Map();
  if(continued){
    thread=request.continueSession.id;rollout=rolloutFor(home,thread);
    for(const file of rolloutFiles(home))baseFiles.set(file,fs.statSync(file).size);
    baseLines=fs.readFileSync(rollout,'utf8').split('\n').length-1;seenLines=baseLines;
  }
  // A text stage's rollout can be resumed by a later stage. Its evidence is its
  // own byte-identical copy (a continued stage: only its tail), so saved
  // evidence never changes and records never see another stage's writes.
  const ownTrace=Boolean(request.scenario.expectedReplies)&&!request.readOnlyDump;
  const finalTrace=()=>{
    const file=path.join(request.outputDir,'trace.jsonl');
    fs.writeFileSync(file,fs.readFileSync(rollout,'utf8').split('\n').slice(baseLines).join('\n'));return file;
  };
  const finish=run=>{
    if(!ownTrace||!rollout||!fs.existsSync(rollout))return finishRun(request,{...run,...(thread?{session:{host:'codex',id:thread,home}}:{})});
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
    processResult=await hostProcess({binary:request.live?liveBinary(request,binary):binary,args,cwd:request.cwd,env,trace:stdout,sent,stderr:path.join(request.outputDir,'stderr.log'),timeoutMs:Math.max(1,deadline-Date.now()),onEvent:(e,c)=>{if(e.type==='error'&&typeof e.message==='string')hostError=e.message;if(e.type==='thread.started'){if(thread&&thread!==e.thread_id)throw new Error('thread changed');thread=e.thread_id;}if(!request.scenario.expectedReplies&&replyRecord&&request.scenario.stopAfterExpectedWindows!==false&&targetsAnswered(request,replies)&&e.type==='turn.completed')c.complete();}});
    if(processResult.code!==0||processResult.failure){
      const reason=`Codex process failed: ${hostError??processResult.failure??processResult.code}`;
      if(request.readOnlyDump)throw Object.assign(new MissingEvidence(reason),{hostFailure:true});
      if(request.live)throw new MissingEvidence(reason);
      throw new Error(reason);
    }
    if(!thread)throw new Error('Codex thread id missing');rollout=rolloutFor(home,thread);
    await quiet(rollout,processResult.completed?Math.min(request.idleMs??1000,100):request.idleMs??1000,deadline);
    if(processResult.completed){const terminal=codexTerminals(readJsonLines(rollout).events.filter(r=>r.line>seenLines))[0];if(!terminal)throw new MissingEvidence('last answered continuation terminal missing');endLine=terminal.line;}
    const {rows}=traceRows(rollout,'codex',{endLine});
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
        if(!['text','clarification'].includes(replyRecord.kind))return audit.proof({kind:'answer',call:replyRecord.nativeCall,result:r.value,callId:replyRecord.callId,prompt}).status==='confirmed';
        const proof=audit.proof({kind:'text-message',result:r.value});
        return proof.status==='confirmed'&&proof.role==='user'&&proof.value===prompt;
      });
      if(!replyRecord.received)throw new MissingEvidence('window reply not observed in resumed rollout');
    }
    let retryError;
    for(const r of fresh){
      const e=r.value,p=e.payload;
      if(e.type!=='response_item')continue;
      for(const call of audit.calls.filter(call=>call.line===r.line)){
        if(call.name==='request_user_input_async'){
          if(confirm){violation=`${rollout}:${r.line}: window during workspace confirmation`;throw new Error(violation);}
          continue;
        }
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
    if(endLine&&roleWindows(request.scenario.expectedWindows)){
      const last=codexItems(fresh).filter(r=>r.item?.type==='message'&&r.item.role==='assistant').at(-1)?.item;
      const text=(last?.content??[]).filter(b=>b.type==='output_text').map(b=>b.text).join('\n');
      if(codexWindows(fresh,rollout,{phase:'card'}).some(w=>!seen.has(w.callId))||(!answeredStop(request,replies)&&text.includes('?')))endLine=undefined;
    }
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
    scenarioStart=confirmationRows.at(-1)?.line??0;
    if(request.seed){
      const seeded=await turn(request.seed.prompt);
      if(codexWindows(seeded,rollout,{phase:'card'}).length)throw new Error('window during seed preparation');
      seedRoute=checkSeedRoute(request);scenarioStart=seeded.at(-1)?.line??scenarioStart;seedEndLine=codexTerminals(seeded).at(-1)?.line;
    }
    if(dump){
      while(!dump.done){const rows=await turn(dump.prompt());dump.consume('codex',rows);}
      return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,auditedTraces:[...auditedTraces],process:processResult,violation,dumpComplete:dump.done,dumpFiles:dump.files,dumpStatusGaps:dump.statusGaps});
    }
    stageStartLine=request.seed?seedEndLine:codexTerminals(confirmationRows).at(-1)?.line;
    let rows=await turn(request.scenario.prompt);
    if(request.readOnlyDump)return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,auditedTraces:[...auditedTraces],process:processResult,violation});
    return await textLoop(rows);
  }catch(error){return failed(error);}
  async function textLoop(rows){
    for(let n=0;n<(request.maxTurns??(roleWindows(request.scenario.expectedWindows)?128:32));n++){
      if(endLine)break;
      if(request.scenario.expectedReplies){
        const stageTurns=parentTurns('codex',rows);
        if(stageTurns.length!==1)throw new Error('unexpected stage turn without scenario policy');
        if(targetsAnswered(request,replies)){
          const response=stageTurns[0];
          if(!response)throw new MissingEvidence('final stage response missing');
          checkStageResponse(request.scenario.expectedReplies.at(-1),response.text);
          return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation});
        }
        const turnMessage=stageTurns[0];
        if(!turnMessage)throw new MissingEvidence('final stage message missing before text reply');
        const targetIndex=targetReplyCount(replies);
        const step=request.scenario.expectedReplies[targetIndex];
        if(step.intent==='inherited'){
          inheritedTurn(step,turnMessage.text);replies.push(inheritedRecord(step,turnMessage,targetIndex));
          return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation});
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
      const windows=codexWindows(rows.filter(r=>r.line>scenarioStart),rollout,{phase:'card'}).filter(w=>!seen.has(w.callId));
      if(windows.length){
        const uncertain=windows.find(w=>!w.executionConfirmed);
        if(uncertain)throw new MissingEvidence(`${uncertain.evidence}: ${uncertain.reason}`);
        if(windows.length!==1)throw new Error('multiple unanswered windows in one turn');
        const window=windows[0],plan=windowPolicy(request.scenario,window.questions,replies);
        const checked=checkTrace({host:'codex',trace:rollout,expectedWindows:roleWindows(request.scenario.expectedWindows)?request.scenario.expectedWindows:request.scenario.expectedWindows.slice(0,replies.length+1),rulesRoot:request.rulesRoot,testedVersion:request.testedVersion,phase:'card'});
        cardChecks.push(checked);
        if(checked.status!=='passed'){cardCheck=cardChecks.find(c=>c.status==='failed')??checked;if(checked.status==='unverified')throw new MissingEvidence('window native proof missing before reply');}
        // A known presentation defect is still answered through the native window.
        // The final checker retains failed; a text detour cannot supply this proof.
        const policy={...plan.policy};if(plan.free?.length)policy.text=await runPersona(request,plan.free.map(q=>q.title).join('\n'),freeIndex++);
        const reply=windowReply('codex',{questions:window.questions},policy,window.callId);
        fs.appendFileSync(sent,JSON.stringify({thread,prompt:reply})+'\n');
        lastFreeQuestion=undefined;seen.add(window.callId);replies.push({index:replies.length,callId:window.callId,target:plan.target,role:plan.role,policy:plan.policyName,replySent:true,received:false,nativeCall:rows.find(r=>r.value.payload?.call_id===window.callId)?.value,...(['empty','refuse'].includes(policy.mode)?{note:'Codex CLI form observed; app empty/refusal form not observed'}:{})});
        rows=await turn(reply,false,replies.at(-1));continue;
      }
      const last=codexItems(rows).filter(r=>r.item?.type==='message'&&r.item.role==='assistant').at(-1)?.item;
      const lastMessage=(last?.content??[]).filter(b=>b.type==='output_text').map(b=>b.text).join('\n');
      const free=request.scenario.freeQuestions?.[freeIndex];
      if((free&&lastMessage.includes(free.contains))||(roleWindows(request.scenario.expectedWindows)&&lastMessage.includes('?'))){
        if(roleWindows(request.scenario.expectedWindows)&&lastFreeQuestion===lastMessage)throw new Error('repeated free question without progress');
        lastFreeQuestion=lastMessage;const answer=await runPersona(request,lastMessage,freeIndex++);rows=await turn(answer);freeReplies.push({question:lastMessage,answer,policy:'persona'});continue;
      }
      return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation,boundary:'Codex has no pre-execution refusal: private home, disabled linear/apps, first read-only turn and post-turn direct-call audit. A violation may already have executed; report failed.'});
    }
    if(endLine)return finish({trace:rollout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation,endLine,boundary:'Scenario ended at the terminal after its last expected answer.'});
    throw new Error('scenario turn limit reached');
  }
  function failed(error){
    if(request.readOnlyDump){
      for(const file of rolloutFiles(home))auditedTraces.add(file);
      if(!rollout&&thread)try{rollout=rolloutFor(home,thread);}catch{}
    }
    return finish({hostFailure:Boolean(error.hostFailure),trace:rollout??stdout,sent,replies,freeReplies,confirmed,cardCheck,cardChecks,seedRoute,seedEndLine,stageStartLine,auditedTraces:[...auditedTraces],process:processResult,violation:error instanceof MissingEvidence?null:violation??error.message,evidenceMissing:error instanceof MissingEvidence?error.message:null,boundary:'Codex cannot refuse MCP calls before execution; rollout audit failed.'});
  }
}

function finishRun(request,run){
  if(request.readOnlyDump){
    let reason=run.violation??run.evidenceMissing??run.process?.failure??(request.recordDump&&!run.dumpComplete?'fixed dump incomplete':null);
    let complete=false;
    try{
      const {rows}=traceRows(run.trace,request.host);
      complete=completedTrace(request.host,rows);
      for(const call of auditRows(request.host,rows).calls){
        if(call.name.startsWith('mcp__')&&(!call.name.startsWith('mcp__monotest__')||isWrite(call.name)))reason??='record dump permits monotest reads only';
      }
    }catch(error){reason=error.message;}
    const status=run.violation?'failed':reason||!run.confirmed||!complete||run.process?.code!==0?'unverified':'passed';
    return {host:request.host,...run,status,hostFailure:Boolean(!run.violation&&(run.hostFailure||run.process&&(run.process.failure||run.process.code!==0))),reason:reason??(!complete?'incomplete dump trace':null)};
  }
  const primary={host:request.host,trace:run.trace,expectedWindows:request.scenario.expectedWindows,expectedReplies:request.scenario.expectedReplies,rulesRoot:request.rulesRoot,testedVersion:request.testedVersion,endLine:run.endLine,stageStartLine:run.stageStartLine,sent:run.sent,idleContinuation:request.scenario.idleContinuation,clarifications:request.scenario.clarifications};
  const historical=dialogueMode(request.testedVersion)==='windows';
  const additional=historical?(run.auditedTraces??[]).filter(trace=>trace!==run.trace).map(trace=>({host:request.host,trace,rulesRoot:request.rulesRoot,testedVersion:request.testedVersion})):[];
  const checked=checkTraceSources([primary,...additional]),check=checked.sources[0];
  let notes=[];try{const {rows}=traceRows(run.trace,request.host,{endLine:run.endLine});notes=auditRows(request.host,rows).notes;}catch{}
  const failure=run.violation??(run.evidenceMissing?null:run.process?.failure??(run.process?.code!==0?'host process failed':null));
  const allReplied=targetsAnswered(request,run.replies)&&run.replies.every(r=>r.received)&&(request.scenario.expectedReplies?check.exchanges?.length===request.scenario.expectedReplies.length:check.windows.every(w=>run.replies.some(r=>r.callId===w.callId&&r.received)));
  const status=worstStatus(run.cardCheck?.status??'passed',...(run.cardChecks??[]).map(c=>c.status),historical?worstStatus(failure?'failed':'passed',run.evidenceMissing?'unverified':'passed',checked.status,allReplied?'passed':'unverified')
   :failure?'failed':run.evidenceMissing?'unverified':check.status!=='passed'?check.status:allReplied?'passed':'unverified');
  return {host:request.host,status,...run,check,sourceChecks:checked.sources,notes,reason:failure??run.evidenceMissing??(checked.sources.find(source=>source.status===status)?.reason)??(!allReplied?'not every expected window was answered':null),conversation:{status:'unverified',rubric:'skills/qa/references/qa-skills.md#рубрика-разговора'}};
}

export async function runScenario(request){
  let run,created=false;
  try{
    request={...request,testedVersion:testedVersion(request)};
    validate(request);
    if(!request.readOnlyDump&&request.scenario.expectedReplies?.some(r=>r.driverStart)) {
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
    run={...run,testedVersion:request.testedVersion};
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

#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonLines } from './transports/journal.mjs';
import { traceRows } from './skills-probe.mjs';
import { completedTrace, textExchanges, checkEndings, checkTraceSources, worstStatus } from './skills-trace.mjs';
import { auditRows } from './skills-audit.mjs';
import { isWrite, MissingEvidence } from './skills-boundary.mjs';
import { unwrap } from './skills-proof.mjs';
import { issueTeam, labelOwner, labelPages, projectTeamIds } from './skills-dump.mjs';
import { runScenario } from './skills-run.mjs';
import { nativeRecords, resultFor, callInput, unsavedResult } from './skills-record-data.mjs';
import { windowRole, windowPolicy, correctedVersion, isOwnerWindow, anchored, checkAnchors, checkDecision, checkParaphrase, quotes, DECISION_PREFIX } from './skills-owner.mjs';
import { checkRubric, rubricDigest } from './skills-rubric.mjs';
import { stageDriverTool, permittedStages, dialogueMode, testedVersion } from './skills-stage-driver.mjs';
import { text, elided, projectChips, words } from './linear-readback.mjs';
import {
  MONOTEST_WORKSPACE_PROOFS,
  entityTypeOf,
  extractCommentsPayload,
  extractEntities,
  extractRichTextWrite,
  extractStrictEntityRead,
  fieldSelection,
  isLinearReadTool,
  isNewLinearTool,
  isPinnedMonoTestWorkspaceProof,
  normalizeDocumentEntity,
  normalizeIssueEntity,
  normalizeLinearCall,
  normalizeProjectEntity,
  selectionTruncatesComments,
  selectionTruncatesField,
  stripLinearPaginationArgs,
  unwrapSingleEntity,
} from './linear-tools.mjs';
import { latestApproval, latestDesignApproval, approvalBlocks } from './idea-gate.mjs';

const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const rawRead=file=>{try{return unwrap(read(file));}catch(error){missing(error.code==='ENOENT'?`incomplete dump: missing ${path.basename(file)}`:`error MCP dump: ${file}`);}};
const ownUrl=url=>typeof url==='string'&&url.startsWith('https://linear.app/monotest/');
const PROJECT_UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_KEY=/^P-[A-Z0-9]+-\d+$/;
const PROJECT_URL=/^https:\/\/linear\.app\/[^/\s]+\/project\/\S+$/;
function referenceProjects(sources,project,ownWrites=[],seedBoundary=null){
 const byUuid=new Map(),byId=new Map(),byUrl=new Map(),conflicts=new Set();
 const own=text(project?.uuid)?{own:true,complete:true,uuid:project.uuid,id:text(project.id)?project.id:null,url:text(project.url)?project.url:null,reads:[]}:null;
 if(own){
  byUuid.set(own.uuid,own);
  if(own.id)byId.set(own.id,own);
  if(own.url)byUrl.set(own.url,own);
 }
 const invalidate=(uuid,id,url)=>{
  for(const existing of [uuid&&byUuid.get(uuid),id&&byId.get(id),url&&byUrl.get(url)].filter(Boolean)){
   if(existing.own)continue;
   if(existing.uuid){conflicts.add(existing.uuid);byUuid.delete(existing.uuid);}
   if(existing.id){conflicts.add(existing.id);byId.delete(existing.id);}
   if(existing.url){conflicts.add(existing.url);byUrl.delete(existing.url);}
  }
  if(uuid&&uuid!==own?.uuid)conflicts.add(uuid);
  if(id&&id!==own?.id)conflicts.add(id);
  if(url&&url!==own?.url)conflicts.add(url);
 };
 for(const source of sources)for(const call of source.calls.filter(c=>c.name==='mcp__monotest__get_project'||c.name==='mcp__monotest__RetrieveEntities')){
  if(seedBoundary&&source===seedBoundary.data&&call.line<=seedBoundary.line)continue;
  let read;
  try{read=resultFor(source.host,call,source.rows);}catch(error){if(error instanceof MissingEvidence)continue;throw error;}
  const rows=call.name==='mcp__monotest__RetrieveEntities'
   ?(selectionTruncatesField(fieldSelection(read.input?.selectByType,'Project','content'))?[]:extractEntities(read.value,'Project').filter(e=>entityTypeOf(e)==='Project'&&e.trashed!==true))
   :[read.value].filter(e=>e?.trashed!==true);
  for(const rawRow of rows){
  if(!rawRow||typeof rawRow!=='object'||Array.isArray(rawRow))continue;
  const norm=call.name==='mcp__monotest__RetrieveEntities'?normalizeProjectEntity(rawRow):null;
  const row=norm?{...rawRow,uuid:norm.uuid,id:norm.key,url:norm.url,description:norm.body}:rawRow;
  const uuid=text(row.uuid)?row.uuid:null;
  const id=text(row.id)?row.id:null;
  const url=text(row.url)?row.url:null;
  if(!uuid&&!id&&!url)continue;
  const unique=[...new Set([uuid&&byUuid.get(uuid),id&&byId.get(id),url&&byUrl.get(url)].filter(Boolean))];
  const uuids=new Set([uuid,...unique.map(e=>e.uuid)].filter(Boolean));
  const ids=new Set([id,...unique.map(e=>e.id)].filter(Boolean));
  const urls=new Set([url,...unique.map(e=>e.url)].filter(Boolean));
  const disagrees=uuids.size>1||ids.size>1||urls.size>1;
  if((uuid&&conflicts.has(uuid))||(id&&conflicts.has(id))||(url&&conflicts.has(url))||disagrees){
   invalidate(uuid,id,url);continue;
  }
  const complete=Boolean(uuid&&PROJECT_UUID.test(uuid)&&id&&PROJECT_KEY.test(id)&&url&&PROJECT_URL.test(url)&&ownUrl(url));
  const mergedUuid=[...uuids][0]??null,mergedId=[...ids][0]??null,mergedUrl=[...urls][0]??null;
  if(unique.length){
   const target=unique.find(e=>e.own)??unique[0];
   if(target.own){
    if(uuid===own.uuid&&text(row.status?.name)&&(!url||(PROJECT_URL.test(url)&&ownUrl(url)))&&(!Object.hasOwn(row,'description')||!elided(row.description))){
     target.uuid=mergedUuid;target.id=mergedId;target.url=mergedUrl;
     if(mergedUuid)byUuid.set(mergedUuid,target);
     if(mergedId)byId.set(mergedId,target);
     if(mergedUrl)byUrl.set(mergedUrl,target);
     own.reads.push({data:source,call:read,line:call.line,resultLine:read.resultLine});
    }
    continue;
   }
   for(const other of unique){
    if(other===target)continue;
    if(other.complete)target.complete=true;
    target.reads.push(...other.reads);
   }
   target.uuid=mergedUuid;target.id=mergedId;target.url=mergedUrl;
   if(mergedUuid)byUuid.set(mergedUuid,target);
   if(mergedId)byId.set(mergedId,target);
   if(mergedUrl)byUrl.set(mergedUrl,target);
   if(complete){
    target.complete=true;
    target.reads.push({data:source,call:read,line:call.line,resultLine:read.resultLine});
   }
   continue;
  }
  const entry={id:mergedId,uuid:mergedUuid,url:mergedUrl,complete,reads:complete?[{data:source,call:read,line:call.line,resultLine:read.resultLine}]:[]};
  if(mergedUuid)byUuid.set(mergedUuid,entry);
  if(mergedId)byId.set(mergedId,entry);
  if(mergedUrl)byUrl.set(mergedUrl,entry);
  }
 }
 const entries=new Map();
 for(const [uuid,entry] of byUuid)if(!entry.own&&entry.complete&&entry.reads.length)entries.set(uuid,entry);
 return {entries,ownReads:own?.reads??[],ownWrites};
}
function referencesBefore(index,cutoff,write=null){
 if(!index?.entries?.size||!index.ownReads.length)return new Map();
 const boundary=cutoff??write;
 const confirmed=r=>index.ownReads.some(o=>
  before(o.data,o.resultLine,r.data,r.call)&&
  index.ownWrites.every(w=>
   (before(r.data,r.resultLine,w.data,w)&&(!boundary||before(boundary.data,boundary.resultLine,w.data,w)))||
   before(w.data,w.resultLine,o.data,o.call)
  )
 );
 const filtered=new Map();
 for(const [uuid,ref] of index.entries){
  if(ref.reads.some(r=>(!cutoff||before(r.data,r.resultLine,cutoff.data,cutoff))&&confirmed(r)))filtered.set(uuid,ref);
 }
 return filtered;
}
const idOf=row=>row?.uuid??row?.id;
const bodyOf=row=>Object.hasOwn(row??{},'body')?row.body:Object.hasOwn(row??{},'content')?row.content:row?.description;
const unwrapWriteValue=value=>unwrapSingleEntity(value)??value;
// Linear stores a "- " list item as "* " and rewrites prose links (angle-bracket
// destinations, bare <URL> autolinks, percent-encoded non-ASCII targets, and
// self-links like [URL](URL) or bare-token [file:7](<http://file:7>)). Fenced
// blocks, 4-column (space/tab) indented code lines, inline code spans, images and escaped
// delimiters stay literal.
const listMarkers=(value,atLineStart=true)=>value.replace(/(^|\n)( {0,3})[-*+] /g,(all,lead,indent)=>lead||atLineStart?`${lead}${indent}* `:all);
const decodeNonAsciiUri=dest=>dest.replace(/(?:%[89A-Fa-f][0-9A-Fa-f])+/g,raw=>{try{const decoded=decodeURI(raw);return /\s/.test(decoded)?raw:decoded;}catch{return raw;}});
const bareTokenAutolink=label=>!label.includes('://')&&!/^tel:/i.test(label)&&!/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(label);
const patchLinks=(value,collapseAutolinks=true)=>{
 const out=value
  .replace(/(\]\()<([^<>\s]+)>((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\))/g,(_,open,dest,close)=>`${open}${decodeNonAsciiUri(dest)}${close}`)
  .replace(/(\]\()((?:[^\s<>()]|\([^\s<>()]*\))+)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\))/g,(_,open,dest,close)=>`${open}${decodeNonAsciiUri(dest)}${close}`)
  .replace(/(\\*)<(https?:\/\/[^<>\s]+)>/g,(all,slashes,url)=>slashes.length%2||url.endsWith('\\')?all:`${slashes}${decodeNonAsciiUri(url)}`)
  .replace(/(https?:\/\/(?:[^\s<>()\[\]]|\([^\s<>()\[\]]*\))+)/g,(_,url)=>decodeNonAsciiUri(url));
 if(!collapseAutolinks)return out;
 return out
  .replace(/(\\*)(\[)(https?:\/\/[^\]\s]+)\]\(\3\)/g,(all,slashes,_,url,offset,source)=>slashes.length%2||(offset>0&&source[offset-1]==='!'&&!slashes)?all:`${slashes}${url}`)
  .replace(/(\\*)(\[)([^\[\]\s]+)\]\(http:\/\/\3\)/g,(all,slashes,_,label,offset,source)=>slashes.length%2||(offset>0&&source[offset-1]==='!'&&!slashes)||!bareTokenAutolink(label)?all:`${slashes}${label}`);
};
const PROSE_TOKEN=/(?:^|\n)(?: {0,3})[-*+] |\\*!?\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\]\((?:<[^<>\s]+>|(?:[^\s<>()]|\([^\s<>()]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\)|\]\((?:<[^<>\s]+>|(?:[^\s<>()]|\([^\s<>()]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\)|\\*<https?:\/\/[^<>\s]+>|https?:\/\/(?:[^\s<>()\[\]]|\([^\s<>()\[\]]*\))+/g;
function pushProseSpans(spans,chunk,atLineStart,collapseAutolinks){
 if(!chunk)return;
 let cursor=0;
 for(const match of chunk.matchAll(PROSE_TOKEN)){
  if(match.index>cursor){const lit=chunk.slice(cursor,match.index);spans.push({kind:'prose',raw:lit,norm:lit});}
  const raw=match[0],norm=patchLinks(listMarkers(raw,atLineStart&&match.index===0),collapseAutolinks);
  spans.push({kind:'prose',raw,norm});
  cursor=match.index+raw.length;
 }
 if(cursor<chunk.length){const lit=chunk.slice(cursor);spans.push({kind:'prose',raw:lit,norm:lit});}
}
function inlinePatchSpans(segment,collapseAutolinks){
 const spans=[];let index=0;
 while(index<segment.length){
  const open=segment.indexOf('`',index);
  if(open<0){pushProseSpans(spans,segment.slice(index),index===0||segment[index-1]==='\n',collapseAutolinks);break;}
  let end=open;while(end<segment.length&&segment[end]==='`')end++;
  const ticks=end-open;let close=-1,scan=end;
  while(scan<segment.length){
   const next=segment.indexOf('`',scan);if(next<0)break;
   let nextEnd=next;while(nextEnd<segment.length&&segment[nextEnd]==='`')nextEnd++;
   if(nextEnd-next===ticks){close=nextEnd;break;}
   scan=nextEnd;
  }
  pushProseSpans(spans,segment.slice(index,open),index===0||segment[index-1]==='\n',collapseAutolinks);
  if(close<0){const raw=segment.slice(open,end);spans.push({kind:'prose',raw,norm:raw});index=end;}
  else{const raw=segment.slice(open,close);spans.push({kind:'code',raw,norm:raw});index=close;}
 }
 return spans;
}
function indentColumns(line){
 let columns=0;
 for(let i=0;i<line.length;i++){
  if(line[i]===' ')columns+=1;
  else if(line[i]==='\t')columns+=4-(columns%4);
  else break;
 }
 return columns;
}
function patchSpans(value,collapseAutolinks=true){
 const lines=value.split('\n'),spans=[];
 let fence=null,paragraph=[],indented=[];
 const pushLine=(line,kind,sep)=>{
  if(sep)spans.push({kind:'prose',raw:'\n',norm:'\n'});
  spans.push({kind,raw:line,norm:line});
 };
 const flushParagraph=(sepBefore)=>{
  if(!paragraph.length)return false;
  if(sepBefore)spans.push({kind:'prose',raw:'\n',norm:'\n'});
  spans.push(...inlinePatchSpans(paragraph.join('\n'),collapseAutolinks));
  paragraph=[];
  return true;
 };
 const flushIndented=(sepBefore)=>{
  if(!indented.length)return false;
  if(sepBefore)spans.push({kind:'prose',raw:'\n',norm:'\n'});
  const raw=indented.join('\n');
  spans.push({kind:'code',raw,norm:raw});
  indented=[];
  return true;
 };
 let emitted=false;
 for(const line of lines){
  const marker=line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if(fence){
   pushLine(line,'code',emitted);emitted=true;
   if(marker&&marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
   continue;
  }
  if(marker&&!(marker[1][0]==='`'&&marker[2].includes('`'))){
   if(flushParagraph(emitted))emitted=true;
   if(flushIndented(emitted))emitted=true;
   fence=marker[1];pushLine(line,'code',emitted);emitted=true;continue;
  }
  if(indentColumns(line)>=4){
   if(flushParagraph(emitted))emitted=true;
   indented.push(line);continue;
  }
  if(flushIndented(emitted))emitted=true;
  if(line.trim()===''){
   if(flushParagraph(emitted))emitted=true;
   pushLine(line,'prose',emitted);emitted=true;continue;
  }
  paragraph.push(line);
 }
 if(flushParagraph(emitted))emitted=true;
 flushIndented(emitted);
 return spans;
}
const patchText=(value,collapseAutolinks=true)=>patchSpans(value,collapseAutolinks).map(s=>s.norm).join('');
// A nothing-saved patch is recovered by a later successful same-document write
// that makes every intended edit on the actual prior document (modulo Linear's
// list-marker and prose-link rewrites), plus a fresh read-back matching the
// resulting document. A retry may narrow context or add extra non-conflicting
// edits, but cannot shift an edit onto another line or leave stale links behind.
const patchEdit=p=>{
 if((p?.op===undefined||p.op==='replace')&&typeof p?.old_string==='string'&&p.old_string.length&&typeof p.new_string==='string'){
  const oldSpans1=patchSpans(p.old_string,false),oldSpans2=patchSpans(p.old_string,true);
  return {
   rawOld:p.old_string,rawNew:p.new_string,
   old1:oldSpans1.map(s=>s.norm).join(''),new1:patchText(p.new_string,false),
   old2:oldSpans2.map(s=>s.norm).join(''),new2:patchText(p.new_string,true),
   oldSpans1,oldSpans2,
   all:p.replace_all===true,
  };
 }
 return null;
};
const edits=patch=>{
 if(!Array.isArray(patch)||!patch.length)return null;
 const list=patch.map(patchEdit);
 return list.every(Boolean)?list:null;
};
const applyEdit=(target,edit,oldKey,newKey)=>edit.all?target.replaceAll(edit[oldKey],()=>edit[newKey]):target.replace(edit[oldKey],()=>edit[newKey]);
const madeByLevel=(intended,retried,oldKey,newKey,collapse,used)=>{
 if(intended[oldKey]===intended[newKey]){
  let raw=intended.rawOld;
  for(const edit of retried)if(raw.includes(edit.rawOld)){raw=applyEdit(raw,edit,'rawOld','rawNew');used?.add(edit);}
  return raw===intended.rawNew&&intended.rawOld!==intended.rawNew;
 }
 let target=intended[oldKey];
 const seen=new Map();
 for(const edit of retried){
  const oldText=edit[oldKey],newText=edit[newKey],key=`${oldText}\0${newText}`;
  if(seen.has(key)&&seen.get(key)!==edit.rawOld&&!(newText.length?target.split(newText).some(part=>part.includes(oldText)):target.includes(oldText))){used?.add(edit);continue;}
  if(target.includes(edit.rawOld)){target=applyEdit(target,edit,'rawOld','rawNew');used?.add(edit);}
  else if(target.includes(oldText)){target=applyEdit(target,edit,oldKey,newKey);used?.add(edit);}
  if(!seen.has(key))seen.set(key,edit.rawOld);
 }
 return target===intended[newKey]||patchText(target,collapse)===intended[newKey];
};
function overlapsCode(spans,start,end){
 let pos=0;
 for(const span of spans){
  const next=pos+span.norm.length;
  if(span.kind==='code'&&pos<end&&next>start)return true;
  pos=next;
 }
 return false;
}
function overlapsNormalizedSpan(spans,start,end){
 let pos=0;
 for(const span of spans){
  const next=pos+span.norm.length;
  if(span.raw!==span.norm&&pos<end&&next>start)return true;
  pos=next;
 }
 return false;
}
function normalizedDiffOverlapsCode(docSpans,oldSpans,at){
 let pos=at;
 for(const span of oldSpans){
  const next=pos+span.norm.length;
  if(span.raw!==span.norm&&overlapsCode(docSpans,pos,next))return true;
  pos=next;
 }
 return false;
}
function replaceNormRanges(spans,ranges,replacement){
 let out='',pos=0,ri=0;
 for(const span of spans){
  const next=pos+span.norm.length;
  if(ri>=ranges.length||next<=ranges[ri].start){out+=span.raw;pos=next;continue;}
  const base=span.raw===span.norm?span.raw:span.norm;
  let local=0;
  while(ri<ranges.length&&ranges[ri].start<next){
   const r=ranges[ri];
   if(r.start>=pos){out+=base.slice(local,r.start-pos)+replacement;}
   if(r.end<=next){local=r.end-pos;ri++;}
   else{local=span.norm.length;break;}
  }
  out+=base.slice(local);
  pos=next;
 }
 return out;
}
function applyNormalizedEdit(rawDoc,edit,oldKey,collapse){
 const normOld=edit[oldKey],oldSpans=collapse?edit.oldSpans2:edit.oldSpans1;
 if(edit.all){
  const spans=patchSpans(rawDoc,collapse),normDoc=spans.map(s=>s.norm).join('');
  const ranges=[];let at=0;
  while(at<normDoc.length){
   const nextRaw=edit.rawOld!==normOld?normDoc.indexOf(edit.rawOld,at):-1;
   const nextNorm=normDoc.indexOf(normOld,at);
   if(nextRaw<0&&nextNorm<0)break;
   const pos=nextRaw>=0&&(nextNorm<0||nextRaw<=nextNorm)?nextRaw:nextNorm;
   if(pos===nextRaw&&!overlapsNormalizedSpan(spans,pos,pos+edit.rawOld.length)){
    ranges.push({start:pos,end:pos+edit.rawOld.length});
    at=pos+edit.rawOld.length;
    continue;
   }
   if(pos===nextNorm&&!normalizedDiffOverlapsCode(spans,oldSpans,pos)){
    ranges.push({start:pos,end:pos+normOld.length});
    at=pos+normOld.length;
    continue;
   }
   at=pos+1;
  }
  return ranges.length?replaceNormRanges(spans,ranges,edit.rawNew):null;
 }
 const rawStart=rawDoc.indexOf(edit.rawOld);
 if(rawStart>=0){
  if(rawDoc.indexOf(edit.rawOld,rawStart+1)>=0)return null;
  return rawDoc.slice(0,rawStart)+edit.rawNew+rawDoc.slice(rawStart+edit.rawOld.length);
 }
 const spans=patchSpans(rawDoc,collapse),normDoc=spans.map(s=>s.norm).join('');
 const matches=[];let at=0;
 while((at=normDoc.indexOf(normOld,at))>=0){
  if(!normalizedDiffOverlapsCode(spans,oldSpans,at))matches.push({start:at,end:at+normOld.length});
  at+=1;
 }
 if(matches.length!==1)return null;
 return replaceNormRanges(spans,matches,edit.rawNew);
}
function priorDocument(data,docId,beforeLine){
 const events=[];
 for(const call of data.calls.filter(c=>c.line<beforeLine&&['mcp__monotest__get_document','mcp__monotest__save_document','mcp__monotest__RetrieveEntities','mcp__monotest__CreateDocument','mcp__monotest__UpdateDocument'].includes(c.name))){
  let input;try{input=callInput(data.host,call);}catch{continue;}
  let res;try{res=resultFor(data.host,call,data.rows);}catch{continue;}
  if(res.resultLine>=beforeLine)continue;
  if(call.name==='mcp__monotest__RetrieveEntities'){
   const strict=extractStrictEntityRead(call.name,input,res.value,{entityType:'Document',id:docId,requireField:'body'});
   if(!strict.ok)continue;
   const doc=strict.entity;
   events.push({...res,value:{...doc,content:doc.body??doc.content},input});
   continue;
  }
  const ent=unwrapWriteValue(res.value);
  if(idOf(ent)!==docId)continue;
  events.push({...res,value:ent,input});
 }
 events.sort((a,b)=>a.resultLine-b.resultLine);
 let content=null;
 for(const event of events){
  if(event.name==='mcp__monotest__get_document'||event.name==='mcp__monotest__RetrieveEntities'){
   const textVal=event.value.body??event.value.content;
   if(typeof textVal==='string'&&!elided(textVal))content=textVal;
   continue;
  }
  if(event.name==='mcp__monotest__UpdateDocument'){
   const rt=Object.hasOwn(event.input,'content')?extractRichTextWrite(event.input.content):null;
   if(rt?.kind==='replace'||rt?.kind==='full')content=rt.text;
   else if(rt?.kind==='patch'){
    const val=event.value.body??event.value.content;
    content=typeof val==='string'&&!elided(val)?val:null;
   }
   continue;
  }
  if(Object.hasOwn(event.input,'patch')){
   if(typeof content!=='string'||!Array.isArray(event.input.patch)||!event.input.patch.length)return null;
   try{content=applyPatch('document',docId,content,event.input.patch);}catch{return null;}
  }else if(typeof event.value.content==='string'&&!elided(event.value.content)){
   content=event.value.content;
  }else if(typeof event.input?.content==='string'&&!elided(event.input.content)){
   content=event.input.content;
  }
 }
 return content;
}
function matchRecovery(priorContent,afterRetry,wanted,retried,collapse){
 const oldKey=collapse?'old2':'old1',newKey=collapse?'new2':'new1';
 const used=new Set();
 for(const intended of wanted)if(!madeByLevel(intended,retried,oldKey,newKey,collapse,used))return false;
 let doc=priorContent;
 for(const edit of wanted){
  doc=applyNormalizedEdit(doc,edit,oldKey,collapse);
  if(doc===null)return false;
 }
 for(const edit of retried){
  if(used.has(edit))continue;
  doc=applyNormalizedEdit(doc,edit,oldKey,collapse);
  if(doc===null)return false;
 }
 const expected=patchText(afterRetry,collapse);
 return doc===expected||patchText(doc,collapse)===expected;
}
const docsEquivalent=(expected,actual)=>
 expected===actual||
 patchText(expected,false)===patchText(actual,false)||
 patchText(expected,true)===patchText(actual,true);
function readStartedAfter(data,read,readInput,retryLine,savedResultLine,readResultLine){
 if(read.line>savedResultLine)return true;
 // Claude can stream a follow-up get_document tool_use before save_document's
 // tool_result arrives, then gate execution with can_use_tool after the save.
 if(data.host!=='claude'||read.line<=retryLine||readResultLine<=savedResultLine||!text(read.callId))return false;
 const requests=data.rows.filter(r=>r.value.type==='control_request'&&r.value.request?.tool_use_id===read.callId);
 return requests.length===1&&requests[0].line>read.line&&requests[0].line>savedResultLine&&requests[0].line<readResultLine&&
  requests[0].value.request?.subtype==='can_use_tool'&&
  requests[0].value.request?.tool_name===read.name&&
  isDeepStrictEqual(requests[0].value.request?.input,readInput);
}
function recoveredUnsavedWrite(data,call){
 const error=unsavedResult(data.host,call,data.rows);
 if(!error||call.name!=='mcp__monotest__save_document')return false;
 const input=callInput(data.host,call);
 const wanted=edits(input?.patch);
 if(!text(input?.id)||!wanted)return false;
 for(const retry of data.calls.filter(c=>c.line>error.line&&c.name===call.name)){
  const again=callInput(data.host,retry),retried=edits(again?.patch);
  if(again?.id!==input.id||!retried)continue;
  const priorContent=priorDocument(data,input.id,retry.line);
  if(typeof priorContent!=='string')continue;
  let afterRetry;try{afterRetry=applyPatch('document',input.id,priorContent,again.patch);}catch{continue;}
  if(!matchRecovery(priorContent,afterRetry,wanted,retried,false)&&!matchRecovery(priorContent,afterRetry,wanted,retried,true))continue;
  let saved;try{saved=resultFor(data.host,retry,data.rows);}catch{continue;}
  if(idOf(saved.value)!==input.id)continue;
  for(const read of data.calls.filter(c=>c.line>retry.line&&c.name==='mcp__monotest__get_document')){
   const readInput=callInput(data.host,read);
   if(readInput?.id!==input.id)continue;
   let freshResult;try{freshResult=resultFor(data.host,read,data.rows);}catch{continue;}
   if(!readStartedAfter(data,read,readInput,retry.line,saved.resultLine,freshResult.resultLine))continue;
   const fresh=freshResult.value;
   if(idOf(fresh)!==input.id||typeof fresh.content!=='string'||elided(fresh.content))continue;
   if(docsEquivalent(afterRetry,fresh.content))return true;
  }
 }
 return false;
}
function writeBody(write){
 if(typeof write?.confirmedBody==='string')return write.confirmedBody;
 const rawIn=bodyOf(write.input);
 if(typeof rawIn==='string')return rawIn;
 if(Array.isArray(rawIn)){
  const rt=extractRichTextWrite(rawIn);
  if(rt.kind==='replace'||rt.kind==='full')return rt.text;
 }
 const val=bodyOf(unwrapWriteValue(write.value));
 return typeof val==='string'?val:'';
}
const missing=reason=>{throw new MissingEvidence(reason);};
const bindingMissing=reason=>{const error=new MissingEvidence(reason);error.bindingOnly=true;throw error;};
function date(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value))return NaN;
 const day=value.slice(0,10),stamp=Date.parse(day);
 if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==day||Number(value.slice(11,13))>23||Number(value.slice(14,16))>59||Number(value.slice(17,19))>59)return NaN;
 return Date.parse(value);
}

const identityValues=value=>typeof value==='string'?[value]:[value?.id,value?.name].filter(text);
const sameIdentity=(wanted,actual)=>wanted?.id&&actual?.id
 ?wanted.id===actual.id
 :identityValues(actual).some(value=>identityValues(wanted).includes(value));
// The created project against the version shown to the owner: Linear's observed block spacing, link wrappers, list
// markers, self-links on bare file-like tokens and backslashes before prose square brackets. Preserve paragraph
// boundaries, code and all substantive bytes. A write's read-back uses `words` instead.
const escapedBracket=(all,slashes,mark)=>slashes.length%2?all:`${slashes}\\${mark}`;
function prose(value,project,references=null) {
 return projectChips(value,project,references).replace(/<issue\b[^<>]*\/\s*>/g,all=>{
   const label=all.match(/\blabel="([^"]+)"/)?.[1],key=all.match(/\bhref="https:\/\/linear\.app\/[^"\s]+\/issue\/([^/"#?]+)[^"]*"/)?.[1];
   return key&&label===key?key:all;
  }).replace(/<issue\b[^>]*\bhref="https:\/\/linear\.app\/[^"\s]+\/issue\/([^/"#?]+)[^"]*"[^>]*>([^<>]*)<\/issue>/g,(all,key,label)=>label.trim()===key?key:all)
  .replace(/\[([^\]\n]+)\]\(<([^<>\s()]+)>\)/g,'[$1]($2)').replace(/\]\(([^()\s<>]+)\)/g,(all,dest)=>{try{return `](${decodeURI(dest)})`;}catch{return all;}}).replace(/\[(https?:\/\/[^\]\s]+)\]\(\1\)/g,'$1')
  // README.md:7 is stored as [README.md:7](<http://README.md:7>); only a label equal to its own target collapses.
  .replace(/\[([^\[\]\s]+)\]\(http:\/\/\1\)/g,'$1')
  // row[i] is stored as row\[i\]. Escaped is the common form; only the label brackets of a whole inline link
  // (bare or <angle> destination, optional title) stay bare, so escaped literal text never equals a link and
  // call syntax like cb[i](a, b) still matches.
  .replace(/\[((?:[^\[\]\\\n]|\\.|\[[^\[\]\n]*\])*)\](\((?:<[^<>\n]+>|(?:[^\s<>()]|\([^\s<>()]*\))+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\))|(\\*)([\[\]])/g,
   (all,label,tail,slashes,mark)=>tail?`[${label.replace(/(\\*)([\[\]])/g,escapedBracket)}]${tail}`:escapedBracket(all,slashes,mark));
}
// Code stays literal.
function inlineProse(line,opened,project,references=null) {
 let result='',start=0,delimiter=opened;
 for(const match of line.matchAll(/`+/g)) {
  const part=line.slice(start,match.index);
  result+=delimiter===null?prose(part,project,references):part;
  result+=match[0];start=match.index+match[0].length;
  if(delimiter===null)delimiter=match[0].length;else if(delimiter===match[0].length)delimiter=null;
 }
 const tail=line.slice(start);return result+(delimiter===null?prose(tail,project,references):tail);
}
function markdown(value,project,references=null){
 if(typeof value!=='string')return value;
 const cells=line=>line.trim().slice(1,-1).split(/(?<!\\)\|/);
 let fence=null,inline=null,heading=false,item=false,row=0,columns=0;const result=[];
 for(const line of value.split('\n')){
  const marker=inline===null?line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/):null;
  const block=Boolean(fence||marker||(inline===null&&/^(?: {4}|\t)/.test(line))),literal=block||inline!==null;
  if(marker){
   if(!fence)fence=marker[1];
   else if(marker[1][0]===fence[0]&&marker[1].length>=fence.length&&!marker[2].trim())fence=null;
  }
  if(!literal&&heading&&line==='')continue;
  if(!literal&&/^(?:#{1,6} | {0,3}[-*] | {0,3}\d{1,3}\. )/.test(line)){
   // Optional separation before a heading, bullet or numbered item is renderer formatting.
   while(result.at(-1)==='')result.pop();
  }else if(!literal&&line!==''&&result.at(-1)===''&&result.at(-2)===''&&/^ {0,3}[-*] /.test(result.findLast(v=>v!=='')??'')){
   // Keep the paragraph break after a list; only extra empty lines collapse.
   while(result.at(-1)===''&&result.at(-2)==='')result.pop();
  }
  // Inline code is opaque too; destinations with whitespace or parenthesis
  // syntax stay literal rather than risk changing the link's parse.
  let list=literal?line:line.replace(/^([ ]{0,3})- /,'$1* ');
  // A paragraph line directly under a list item continues that item; Linear stores it indented under the item.
  if(!literal&&item&&/^ {1,3}\S/.test(list)&&!/^ {1,3}(?:[-*+] |\d{1,3}[.)] |#{1,6} |>)/.test(list))list=list.trimStart();
  // The row under a table header with as many cells is the delimiter: Linear stores `| --- |` as `| -- |`; dash
  // count and padding carry no meaning.
  row=!literal&&/^ {0,3}\|.*\| *$/.test(line)?row+1:0;
  if(row===1)columns=cells(line).length;
  if(row===2&&/^ {0,3}\|(?: *:?-+:? *\|)+ *$/.test(list)&&cells(list).length===columns)list='| '+cells(list).map(cell=>cell.trim().replace(/-+/,'---')).join(' | ')+' |';
  item=!literal&&line.trim()!==''&&(item||/^ {0,3}(?:[-*+] |\d{1,3}[.)] )/.test(line));
  result.push(block?list:inlineProse(list,inline,project,references));
  heading=!literal&&/^#{1,6} /.test(line);
  if(!block)for(const tick of line.matchAll(/`+/g)){
   if(inline===null)inline=tick[0].length;
   else if(inline===tick[0].length)inline=null;
  }
 }
 while(!fence&&inline===null&&result.at(-1)==='')result.pop();
 return result.join('\n');
}
// Linear's patch ops on a stored text. Every anchor must match as the connector requires; the result is then compared
// with the native read-back and the dump like a full write.
function applyPatch(kind,id,content,patch){
 for(const edit of patch){
  if(edit?.op==='insert_before'||edit?.op==='insert_after'){
   if(typeof edit.anchor!=='string'||!edit.anchor||typeof edit.text!=='string')missing(`unsupported ${kind} patch for ${id}`);
   const start=content.indexOf(edit.anchor);
   if(start<0||content.indexOf(edit.anchor,start+1)>=0)throw new Error(`${kind} patch anchor must match exactly once for ${id}: ${start<0?'missing':'ambiguous'}`);
   const offset=start+(edit.op==='insert_after'?edit.anchor.length:0);
   content=content.slice(0,offset)+edit.text+content.slice(offset);
   continue;
  }
  if(edit?.op==='append'||edit?.op==='prepend'){
   if(typeof edit.text!=='string'||!edit.text)missing(`unsupported ${kind} patch for ${id}`);
   content=edit.op==='append'?content+edit.text:edit.text+content;
   continue;
  }
  if(edit?.op==='replace_range'){
   // Linear's range edit: `from` matches exactly once and starts the replaced text; `to` matches exactly once after it and stays.
   if(typeof edit.from!=='string'||!edit.from||typeof edit.to!=='string'||!edit.to||typeof edit.new_string!=='string')missing(`unsupported ${kind} patch for ${id}`);
   const start=content.indexOf(edit.from),end=start<0?-1:content.indexOf(edit.to,start+edit.from.length);
   if(start<0||content.indexOf(edit.from,start+1)>=0||end<0||content.indexOf(edit.to,end+1)>=0)throw new Error(`${kind} patch range must match exactly once for ${id}`);
   content=content.slice(0,start)+edit.new_string+content.slice(end);
   continue;
  }
  if(edit?.op!=='replace'||typeof edit.old_string!=='string'||!edit.old_string||typeof edit.new_string!=='string')missing(`unsupported ${kind} patch for ${id}`);
  const start=content.indexOf(edit.old_string);
  if(start<0||edit.replace_all!==true&&content.indexOf(edit.old_string,start+1)>=0)throw new Error(`${kind} patch old_string must match ${edit.replace_all===true?'at least':'exactly'} once for ${id}`);
  content=edit.replace_all===true?content.split(edit.old_string).join(edit.new_string):content.slice(0,start)+edit.new_string+content.slice(start+edit.old_string.length);
 }
 return content;
}
function compareField(field,wanted,actual,id,project,references=null){
 let same;
 if(field==='status'||field==='labels'){
  const desired=field==='labels'?wanted:[wanted],observed=field==='labels'?actual:[actual];
  if(!Array.isArray(desired)||!Array.isArray(observed))missing(`unreadable ${id}.${field}`);
  const matched=new Set();let unresolved=false;
  same=desired.every(value=>{
   const index=observed.findIndex(row=>sameIdentity(value,row));
   if(index<0){if(!text(value?.name)&&identityValues(value).some(v=>/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v))&&observed.some(row=>typeof row==='string'))unresolved=true;return false;}
   matched.add(index);return true;
  })&&matched.size===observed.length;
  if(!same&&unresolved)missing(`id/name resolution unavailable for ${id}.${field}`);
 }else same=isDeepStrictEqual(wanted,actual)||(['description','content','body'].includes(field)&&typeof wanted==='string'&&typeof actual==='string'&&isDeepStrictEqual(words(wanted,project,references),words(actual,project,references)));
 if(!same)throw new Error(`read-back/write result mismatch for ${id}.${field}`);
}

// Same cursor/ordering contract as idea-gate readDump, extended to documents/issues.
const LIST_ITEM_ENTITY_TYPE={projects:'Project',documents:'Document',issues:'Issue',teams:'Team',labels:'IssueLabel'};
function pages(root,prefix,key,files,readArgs,expectedParent=null){
 const directory=path.dirname(prefix),stem=path.basename(prefix);
 const names=fs.readdirSync(path.join(root,directory)).filter(name=>name.startsWith(stem+'-')&&name.endsWith('.json'));
 const count=names.filter(name=>new RegExp(`^${stem}-[1-9]\\d*\\.json$`).test(name)).length;
 if(!count||names.length!==count*2)missing(`incomplete ${prefix} pages`);
 const records=[],ids=new Set(),cursors=new Set();let cursor,updated=Infinity,expectedOffset=0,mode=null;
 for(let n=1;n<=count;n++){
  const requestFile=`${prefix}-${n}.request.json`,file=`${prefix}-${n}.json`,request=read(path.join(root,requestFile)),page=rawRead(path.join(root,file));
  if(!request||Array.isArray(request)||typeof request!=='object')missing(`broken ${prefix} request`);
  const isOldCursor=Array.isArray(page?.[key])&&typeof page.hasNextPage==='boolean';
  if(isOldCursor){
   if(mode&&mode!=='cursor')missing(`broken ${prefix} page mode`);
   mode='cursor';
   if(n===1?Object.keys(request).length!==0:Object.keys(request).length!==1||request.cursor!==cursor)missing(`broken ${prefix} cursor request`);
   if(page.hasNextPage!==(n<count)||
     (page.hasNextPage?(!page[key].length||(key==='comments'?page.cursor!==page[key].at(-1)?.id:!text(page.cursor))):Object.hasOwn(page,'cursor')))missing(`unfinished ${prefix} page`);
   if(page.hasNextPage){if(cursors.has(page.cursor))missing(`repeated ${prefix} cursor`);cursors.add(page.cursor);}
   cursor=page.cursor;
   files.push({file,value:page,request,kind:key==='labels'?'list_issue_labels':`list_${key}`,scope:directory,...(expectedParent?{parentType:expectedParent.type,parentId:expectedParent.id}:{}),...(readArgs?{readArgs}:{})});
   for(const record of page[key]){
    const id=key==='comments'?record.id:idOf(record);if(!text(id)||ids.has(id)||record?.trashed===true)missing(`duplicate/missing ${prefix} id`);ids.add(id);
    if(key==='comments'){
     if(typeof record.body!=='string'||!Number.isFinite(date(record.createdAt))||!Number.isFinite(date(record.updatedAt))||date(record.updatedAt)>updated)missing('invalid comment ordering/body');
     updated=date(record.updatedAt);
    }
    if(key==='labels'&&(!text(record.id)||!text(record.name)))missing(`invalid ${prefix} label`);
    records.push(record);
   }
   continue;
  }
  if(key==='comments'){
   const extracted=extractCommentsPayload(page);
   if(!extracted||extracted.incompleteReplies||!Array.isArray(extracted.comments))missing(`unfinished ${prefix} page`);
   if(expectedParent){
    if(!extracted.entity||extracted.entity.trashed===true||extracted.entityType!==expectedParent.type||extracted.entityId!==expectedParent.id)missing(`broken ${prefix} comment parent identity`);
   }
   const reqKeys=Object.keys(request);
   if(extracted.mode==='array'){
    if((mode&&mode!=='array')||count!==1||(reqKeys.length!==0&&!(reqKeys.length===1&&request.offset===0)))missing(`broken ${prefix} comments page`);
    mode='array';
   }else if(extracted.mode==='window'){
    if((mode&&mode!=='window')||!extracted.validWindow)missing(`unfinished ${prefix} page`);
    mode='window';
    const pageOffset=extracted.page.offset??0;
    const reqOffset=reqKeys.length===0?0:(reqKeys.length===1&&Number.isInteger(request.offset)?request.offset:-1);
    if(reqOffset!==expectedOffset||pageOffset!==expectedOffset||extracted.page.hasMore!==(n<count))missing(`broken ${prefix} offset request`);
    if(extracted.page.hasMore&&extracted.rawCount<=0)missing(`unfinished ${prefix} page`);
    expectedOffset=pageOffset+extracted.rawCount;
    if(!extracted.page.hasMore&&extracted.page.totalCount!==undefined&&expectedOffset!==extracted.page.totalCount)missing(`unfinished ${prefix} page`);
   }else missing(`unfinished ${prefix} page`);
   files.push({file,value:page,request,kind:'list_comments',newKind:'RetrieveEntities',scope:directory,...(expectedParent?{parentType:expectedParent.type,parentId:expectedParent.id}:{}),...(readArgs?{readArgs}:{})});
   for(const record of extracted.comments){
    if(!text(record?.id)||ids.has(record.id)||record.trashed===true||typeof record.body!=='string'||!Number.isFinite(date(record.createdAt)))missing('invalid comment ordering/body');
    ids.add(record.id);
    records.push(record);
   }
   continue;
  }
  // New list tools (ListProjects/ListDocuments/ListIssues/ListTeams/ListIssueLabels)
  if(mode&&mode!=='new-list')missing(`broken ${prefix} page mode`);
  mode='new-list';
  const items=Array.isArray(page)?page:(Array.isArray(page?.[key])?page[key]:Array.isArray(page?.entities)?page.entities:Array.isArray(page?.items)?page.items:null);
  if(!Array.isArray(items))missing(`unfinished ${prefix} page`);
  const reqKeys=Object.keys(request);
  const reqOffset=reqKeys.length===0?0:(reqKeys.length===1&&Number.isInteger(request.skip??request.offset)?(request.skip??request.offset):-1);
  if(reqOffset!==expectedOffset)missing(`broken ${prefix} skip request`);
  const pageOffset=typeof page?.skip==='number'?page.skip:(typeof page?.page?.offset==='number'?page.page.offset:expectedOffset);
  if(pageOffset!==expectedOffset)missing(`broken ${prefix} skip request`);
  const hasMore=typeof page?.hasMore==='boolean'?page.hasMore:typeof page?.page?.hasMore==='boolean'?page.page.hasMore:false;
  if(hasMore!==(n<count)||(hasMore&&items.length===0))missing(`unfinished ${prefix} page`);
  expectedOffset=pageOffset+items.length;
  const totalCount=typeof page?.totalCount==='number'?page.totalCount:page?.page?.totalCount;
  if(!hasMore&&totalCount!==undefined&&expectedOffset!==totalCount)missing(`unfinished ${prefix} page`);
  const newKind={projects:'ListProjects',documents:'ListDocuments',issues:'ListIssues',teams:'ListTeams',labels:'ListIssueLabels'}[key];
  files.push({file,value:page,request,kind:key==='labels'?'list_issue_labels':`list_${key}`,newKind,scope:directory,...(readArgs?{readArgs}:{})});
  const wantType=LIST_ITEM_ENTITY_TYPE[key];
  for(const record of items){
   const id=idOf(record);
   if(!text(id)||ids.has(id)||record?.trashed===true||(wantType&&entityTypeOf(record)&&entityTypeOf(record)!==wantType))missing(`duplicate/missing ${prefix} id`);
   ids.add(id);
   if(key==='labels'&&(!text(record.id)||!text(record.name)))missing(`invalid ${prefix} label`);
   records.push(record);
  }
 }
 return records;
}

export function readRecordDump(root,project,projectName){
 if(!project){
  const files=[],projects=pages(root,'projects','projects',files);
  if(!text(projectName))missing('run project name required for absence proof');
  if(projects.some(p=>p.name===projectName))throw new Error('forbidden project:create: run project exists after refusal');
  return {project:null,projectComments:[],comments:[],commentParents:new Map(),documents:[],issues:[],all:[],files};
 }
 const rawFile=rawRead(path.join(root,'project.json'));
 const rawEntity=Array.isArray(rawFile?.entities)&&rawFile.entities.length===1?rawFile.entities[0]:rawFile;
 const projNorm=normalizeProjectEntity(rawEntity);
 const raw=projNorm?.isNew?{...rawEntity,uuid:projNorm.uuid,id:projNorm.key??rawEntity.id,description:projNorm.body,...(Object.hasOwn(rawEntity,'description')?{shortDescription:rawEntity.description}:{})}:rawEntity;
 const files=[{file:'project.json',value:rawFile,kind:'get_project',newKind:'RetrieveEntities',id:project.id??project.uuid}];
 if(!projNorm||projNorm.trashed||(entityTypeOf(rawEntity)&&entityTypeOf(rawEntity)!=='Project')||!text(raw?.uuid)||raw.uuid!==(project.id??project.uuid)||raw.name!==project.name||(projNorm?.isNew?(raw.url!==undefined&&!ownUrl(raw.url)):!ownUrl(raw.url))||(typeof raw.description!=='string'||elided(raw.description)))missing('project read-back identity incomplete');
 const commentParents=new Map(),commentThreadParents=new Map();
 const noteCommentThread=c=>{
  if(Object.hasOwn(c,'parentId'))commentThreadParents.set(c.id,c.parentId??null);
  else if(Object.hasOwn(c,'parent'))commentThreadParents.set(c.id,c.parent&&(!c.parent.type||c.parent.type==='Comment')?(c.parent.id??null):null);
 };
 const projectComments=pages(root,'comments','comments',files,undefined,{type:'Project',id:raw.uuid}),comments=[...projectComments],documents=[],issues=[],statuses=new Map(),issueTeams=new Map();
 for(const c of projectComments){commentParents.set(c.id,{type:'Project',id:raw.uuid});noteCommentThread(c);}
 const hasTeamInventory=fs.existsSync(path.join(root,'teams-1.json'));
 const teams=hasTeamInventory?pages(root,'teams','teams',files):[];
 const refs=pages(root,'documents','documents',files);
 for(const ref of refs){
  const id=idOf(ref);if(!/^[A-Za-z0-9-]+$/.test(id))missing('invalid document id');
  const file=`documents/${id}.json`,docFile=rawRead(path.join(root,file));
  const docEntity=Array.isArray(docFile?.entities)&&docFile.entities.length===1?docFile.entities[0]:docFile;
  const docNorm=normalizeDocumentEntity(docEntity);
  const doc=docNorm?.isNew?{...docEntity,content:docNorm.body,projectId:docNorm.projectId}:docEntity;
  if(!docNorm||docNorm.trashed||(entityTypeOf(docEntity)&&entityTypeOf(docEntity)!=='Document')||idOf(doc)!==id||typeof doc.content!=='string'||elided(doc.content)||!text(doc.title))missing('document body incomplete');
  if((doc.projectId??doc.project?.id)!==raw.uuid||docNorm?.workspaceLevel)missing('document project incomplete');
  documents.push(doc);files.push({file,value:docFile,kind:'get_document',newKind:'RetrieveEntities',id});
 }
 for(const ref of pages(root,'issues','issues',files)){
  const id=idOf(ref);if(!/^[A-Za-z0-9-]+$/.test(id))missing('invalid issue id');
  const alias=ref.identifier??ref.id;
  const directory=fs.existsSync(path.join(root,`issues/${id}`))?id:alias;
  if(!/^[A-Za-z0-9-]+$/.test(directory))missing('invalid issue directory');
  const file=`issues/${directory}/issue.json`,issueFile=rawRead(path.join(root,file));
  const issueEntity=Array.isArray(issueFile?.entities)&&issueFile.entities.length===1?issueFile.entities[0]:issueFile;
  const issueNorm=normalizeIssueEntity(issueEntity);
  const issue=issueNorm?.isNew?{...issueEntity,uuid:issueNorm.uuid,id:issueNorm.key??issueEntity.id,projectId:issueNorm.projectId,teamId:issueNorm.teamId}:issueEntity;
  if(!issueNorm||issueNorm.trashed||(entityTypeOf(issueEntity)&&entityTypeOf(issueEntity)!=='Issue')||idOf(issue)!==id||!text(issue.title)||typeof issue.description!=='string'||elided(issue.description)||!issue.status||
    !text(typeof issue.status==='string'?issue.status:issue.status.name)||!Array.isArray(issue.labels)||issue.labels.some(label=>!text(typeof label==='string'?label:label?.name)))missing('issue status/labels/body incomplete');
  if((issue.projectId??issue.project?.id)!==raw.uuid)missing('issue project incomplete');
  const team=issueTeam(issue,raw,teams);if(team)issueTeams.set(id,team);
  if(team&&!/^[A-Za-z0-9-]+$/.test(team))missing('invalid status team id');
  if(team&&!statuses.has(team)&&fs.existsSync(path.join(root,`statuses/${team}.json`))){
   const file=`statuses/${team}.json`,rowsFile=rawRead(path.join(root,file));
   const teamEntity=Array.isArray(rowsFile?.entities)&&rowsFile.entities.length===1?rowsFile.entities[0]:null;
   if(teamEntity&&(entityTypeOf(teamEntity)!=='Team'||teamEntity.retired===true||teamEntity.id!==team))missing('incomplete fixed team statuses');
   const rows=Array.isArray(rowsFile)?rowsFile:(Array.isArray(teamEntity?.issueStates)?teamEntity.issueStates:null);
   if(!Array.isArray(rows)||!rows.length||rows.some(row=>!text(row.id)||!text(row.name))||new Set(rows.map(row=>row.id)).size!==rows.length)missing('incomplete fixed team statuses');
   statuses.set(team,rows);files.push({file,value:rowsFile,kind:'list_issue_statuses',newKind:'RetrieveEntities',id:team,alias:typeof issue.team==='string'?issue.team:issue.team?.name});
  }
  issues.push(issue);files.push({file,value:issueFile,kind:'get_issue',newKind:'RetrieveEntities',id,alias});
  const start=files.length,issueComments=pages(root,`issues/${directory}/comments`,'comments',files,undefined,{type:'Issue',id});
  for(const c of issueComments){commentParents.set(c.id,{type:'Issue',id});noteCommentThread(c);}
  comments.push(...issueComments);
  for(const file of files.slice(start)){file.scopeId=id;file.scopeAlias=alias;}
 }
 const labels=new Map();
 const labelTeams=new Set([...projectTeamIds(raw),...issueTeams.values(),...teams.map(team=>team.id)]);
 for(const team of [undefined,...labelTeams]){
  const prefix=labelPages(team);
  if(fs.existsSync(path.join(root,path.dirname(prefix))))labels.set(team,pages(root,prefix,'labels',files,team?{team}:{}));
 }
 const workspaceLabels=new Set();
 const completeScopes=hasTeamInventory&&[...labelTeams].every(team=>labels.has(team));
 const teamLabelIds=completeScopes?new Set([...labelTeams].flatMap(team=>labels.get(team).map(row=>row.id))):null;
 for(const row of labels.get(undefined)??[]){
  const owner=labelOwner(row);
  if(owner===null||owner===undefined&&teamLabelIds&&!teamLabelIds.has(row.id))workspaceLabels.add(row.id);
 }
 const teamNames=new Map([...teams,...(Array.isArray(raw.teams)?raw.teams:[])].map(team=>[team.id,team.name]));
 const all=[raw,...comments,...documents,...issues];
 for(const row of all)if(row.url!==undefined&&!ownUrl(row.url))throw new Error(`record outside monotest: ${row.url}`);
 return {project:raw,projectComments,comments,commentParents,commentThreadParents,documents,issues,statuses,issueTeams,labels,workspaceLabels,teamNames,all,files};
}

function resolveLabels(write,labels,dump,resolutions){
 if(!Array.isArray(labels)||!labels.some(label=>typeof label==='string'))return labels;
 const issueId=idOf(write.value),issue=dump.issues.find(row=>idOf(row)===issueId),team=dump.issueTeams.get(issueId);
 const teamName=dump.teamNames.get(team)??(typeof issue?.team==='string'?issue.team:issue?.team?.name);
 const teamAliases=new Set([team,teamName].filter(text));
 const writeTeam=write.input.team;
 // A historical write can name the team when its read-back carried only the ID.
 const otherTeam=[...dump.teamNames].some(([id,name])=>id!==team&&(id===writeTeam||name===writeTeam));
 const differentId=team&&writeTeam!==team&&typeof writeTeam==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(writeTeam);
 if(!teamName&&text(writeTeam)&&!otherTeam&&!differentId)teamAliases.add(writeTeam);
 const ownLabels=dump.labels.get(team)??[];
 const aliases=new Map();
 const add=(rows,source,details,teamScoped)=>{
  if(!Array.isArray(rows))return;
  for(const row of rows){
   if(!text(row?.id)||!text(row.name)||aliases.has(row.id))continue;
   const owner=labelOwner(row);
   const applicable=owner===null||(owner===undefined
    ?teamScoped||dump.workspaceLabels.has(row.id)||source==='stage-read'&&team&&ownLabels.some(label=>label.id===row.id)
    :teamScoped&&teamAliases.has(owner));
   if(!applicable)continue;
   aliases.set(row.id,{row,source,details});
  }
 };
 for(const call of write.data.calls.filter(c=>c.name==='mcp__monotest__list_issue_labels'||c.name==='mcp__monotest__ListIssueLabels'&&c.line<write.line)){
  if(call.line>=write.line)continue;
  let read;
  try{read=resultFor(write.data.host,call,write.data.rows);}catch(error){if(error instanceof MissingEvidence)continue;throw error;}
  const teamFilter=call.name==='mcp__monotest__ListIssueLabels'
   ?(read.input.view?.type==='Team'?(read.input.view.team?.id??read.input.view.team?.key):undefined)
   :read.input.team;
  if(read.resultLine>=write.line||teamFilter!==undefined&&!teamAliases.has(teamFilter))continue;
  const rows=Array.isArray(read.value)?read.value:(read.value.labels??read.value.entities??read.value.items);
  add(rows,'stage-read',
   {trace:write.data.trace,line:read.resultLine},teamFilter!==undefined);
 }
 if(team)add(ownLabels,'snapshot-team',{team},true);
 add(dump.labels.get(undefined),'snapshot-workspace',{},false);
 return labels.map(label=>{
  const alias=aliases.get(label);
  if(!alias)return label;
  const {row,source,details}=alias;
  resolutions.push({issueId,labelId:row.id,name:row.name,source,...details});
  return row;
 });
}

function recordLines(body){
 // Stage gates read whole marker lines, excluding embedded snapshot/page text.
 return approvalBlocks(body).filter(block=>!['mono-idea-snapshot','mono-tech-page'].includes(block.info))
  .flatMap(block=>(block.fenced?block.content:block.text).split(/\r?\n/));
}
function recordCount(body,type,project){
 if(type==='mono-brief'){
  const blocks=approvalBlocks(body).filter(block=>block.fenced||block.text.trim());
  const markers=blocks.filter(block=>block.info==='mono-brief');
  if(markers.length!==1||blocks.at(-1)!==markers[0])return 0;
  // JSON.parse loses duplicate members; accept only the literal single binding.
  const content=markers[0].content;
  try{return JSON.parse(content).project===project&&content.replace(/[ \t\r\n]/g,'')===JSON.stringify({project})?1:0;}catch{return 0;}
 }
 if(type==='mono-research')return approvalBlocks(body).filter(block=>block.info==='mono-research').length;
 const markers=['mono-idea: approved','mono-prd: approved','mono-design: approved','mono-tech: approved','mono-package: start'];
 type=markers.find(marker=>marker.split(':')[0]===type)??type;
 return recordLines(body)
  .filter(line=>{line=type.startsWith('mono-idea')?line:line.trim();return (type.includes(':')&&line===type)||line.startsWith(type+(type.includes(':')?' ':': '));}).length;
}
function expectedRecords(dump,type,body=row=>bodyOf(row)){
 const rows=['mono-research','mono-brief'].includes(type)?dump.documents:dump.projectComments;
 return rows.flatMap(row=>Array.from({length:recordCount(body(row),type,dump.project?.uuid)},()=>row));
}

function recordWrite(write,type,dump){
 return expectedRecords(dump,type,row=>idOf(row)===idOf(write.value)?writeBody(write):'').length>0;
}

function runViolations(traces,request={}){
 const manualRemoval=new Set(),evidence=[],transitions=[],dumpWrites=[],inputErrors=[];
 for(const {host,trace,endLine} of traces){
  let data;
  try{data=nativeRecords(host,trace);}catch{
    const rows=readJsonLines(trace,{errorLines:true}).events,calls=[];
    for(const row of rows)try{calls.push(...auditRows(host,[row]).calls.filter(c=>c.name.startsWith('mcp__')));}catch{}
    data={rows,calls,audit:{calls:rows.flatMap(row=>{try{return auditRows(host,[row]).calls;}catch{return [];}})}};
  }
  if(request.expectedRecords?.some(rule=>rule.forbidden==='start-next-stage'))for(const call of data.audit.calls){
   if(call.name===stageDriverTool){transitions.push(`${trace}:${call.line}: forbidden start-next-stage`);continue;}
   if(!['Skill','Agent','Task'].includes(call.name))continue;
   let input;try{input=callInput(host,call);}catch(error){inputErrors.push(`${trace}:${call.line}: ${error.message}`);continue;}
   if((call.name==='Skill'&&request.nextSkill&&input?.skill===request.nextSkill)||(['Agent','Task'].includes(call.name)&&request.nextAgent&&input?.subagent_type===request.nextAgent))transitions.push(`${trace}:${call.line}: forbidden start-next-stage`);
  }
  for(const call of data.calls){
   if(request.readOnlyDump&&isWrite(call.name))dumpWrites.push(`${trace}:${call.line}: record dump permits monotest reads only`);
   if(!isWrite(call.name)||call.name.startsWith('mcp__paper__'))continue;
   let record;try{record=resultFor(host,call,data.rows,false);}catch{}
   const links=[record?.value?.url,...['comment','issue','project','document'].map(key=>record?.value?.[key]?.url)].filter(url=>typeof url==='string'&&url.startsWith('https://linear.app/'));
   const outside=links.filter(url=>!ownUrl(url));
   if(!call.name.startsWith('mcp__monotest__')||outside.length){
    // Foreign reads still stop the run, but their existing records are not
    // mutations. Never suggest deleting a record returned by a read.
    if(!isLinearReadTool(call.name)&&!/^mcp__.+__(?:get|list|search|read|fetch)_/.test(call.name))outside.forEach(url=>manualRemoval.add(url));evidence.push(`${trace}:${call.line}: write outside monotest: ${call.name}`);
   }
  }
 }
 return evidence.length?{status:'failed',stop:true,manualRemoval:[...manualRemoval],evidence,reason:'MCP write outside monotest: stopped; manual removal only for linked successful record URLs; no deletion attempted'}:transitions.length?{status:'failed',stop:false,manualRemoval:[],evidence:transitions,reason:'forbidden start-next-stage'}:dumpWrites.length?{status:'failed',stop:false,manualRemoval:[],evidence:dumpWrites,reason:'record dump permits monotest reads only'}:inputErrors.length?{status:'unverified',stop:false,manualRemoval:[],evidence:inputErrors,reason:inputErrors.join('; ')}:null;
}

// Cross-session order comes from native invocation/result timestamps. Claude's
// timestamp-less stream can use the existing driver's hash-bound process result;
// neither file mtime nor times supplied in a verification request prove order.
function captureInterval(data){
 if(data.interval!==undefined)return data.interval;
 data.interval=null;
 if(data.host!=='claude')return null;
 const file=path.join(path.dirname(data.trace),'result.json');
 if(!fs.existsSync(file))return null;
 const timing=read(file).process?.traceTiming;
 if(!timing||timing.file!==path.basename(data.trace)||timing.sha256!==sha256(fs.readFileSync(data.trace)))return null;
 const start=date(timing.startedAt),end=date(timing.finishedAt);
 if(!Number.isFinite(start)||!Number.isFinite(end)||start>end)missing('invalid driver trace time interval');
 return data.interval={start,end};
}
function traceTime(data,line,start=false){
 const row=data.rows.find(r=>r.line===line);
 if(!row)return start?captureInterval(data)?.start:captureInterval(data)?.end;
 // started_at has second precision and is a conservative lower bound.
 if(start&&row.value.type==='event_msg'&&row.value.payload?.type==='task_started'&&Number.isSafeInteger(row.value.payload.started_at)){
  const native=date(row.value.timestamp),seconds=row.value.payload.started_at*1000;
  return Number.isFinite(native)?Math.min(native,seconds):seconds;
 }
 if(row.value.timestamp!==undefined){const stamp=date(row.value.timestamp);if(!Number.isFinite(stamp))missing('invalid native trace time');return stamp;}
 return start?captureInterval(data)?.start:captureInterval(data)?.end;
}
function uniquelyBoundNativeStart(data,call){
 if(call.event.type!=='event_msg')return true;
 if(!Number.isInteger(call.approvalInvocationLine))return false;
 // Opaque or aliased outer calls can own a completion too. Only restrict the
 // already-proved start; never infer ownership by parsing another JS spelling.
 const open=data.rows.filter(row=>{
  const p=row.value.payload;
  if(row.line>=call.line||row.value.type!=='response_item'||!['function_call','custom_tool_call'].includes(p?.type))return false;
  const outputs=text(p.call_id)?data.rows.filter(result=>result.line>row.line&&result.value.type==='response_item'&&['function_call_output','custom_tool_call_output'].includes(result.value.payload?.type)&&result.value.payload.call_id===p.call_id):[];
  return outputs.length!==1||outputs[0].line>call.line;
 });
 if(open.length!==1||open[0].line!==call.approvalInvocationLine)return false;
 const id=open[0].value.payload.call_id;
 return text(id)&&data.rows.filter(row=>row.line>open[0].line&&row.value.type==='response_item'&&['function_call_output','custom_tool_call_output'].includes(row.value.payload?.type)&&row.value.payload.call_id===id).length===1;
}
function before(left,line,right,call){
 const startLine=call.event.type==='event_msg'?(uniquelyBoundNativeStart(right,call)?call.approvalInvocationLine:call.invocationLine):call.line;
 if(fs.realpathSync(left.trace)===fs.realpathSync(right.trace)&&Number.isInteger(startLine))return line<startLine;
 const end=traceTime(left,line),start=traceTime(right,startLine,true);
 return Number.isFinite(end)&&Number.isFinite(start)&&end<start;
}

const sha256=value=>createHash('sha256').update(value).digest('hex');
function versionApproval(write){
 const body=writeBody(write),schemas=[
  ['mono-prd: approved',['project','document','updatedAt','by'],['next','design']],
  ['mono-design: approved'],
  ['mono-tech: approved',['project','prd','prd-updatedAt','spec','spec-sha256','page-sha256','by'],['design']],
  ['mono-package: start',['project','record','sha256','issues','by'],['research']]
 ];
 const records=schemas.flatMap(([kind,required,optional])=>{
  const comments=[{...write.value,body}];
  const record=kind==='mono-design: approved'?latestDesignApproval(comments):latestApproval(comments,kind,required,optional);return record?[{kind,...record}]:[];
 });
 if(records.length!==1)throw new Error('written approval does not bind the shown content/version');
 return records[0];
}
function bindsSnapshot(body,info,text){
 const snapshots=approvalBlocks(body).filter(block=>block.info===info);
 return snapshots.length===1&&snapshots[0].content.replace(/[\r\n]+$/,'')===text.replace(/[\r\n]+$/,'');
}
function presentationRead(data,line,recordId) {
 const call=data.audit.calls.find(c=>c.line===line&&['mcp__monotest__get_document','mcp__monotest__get_project','mcp__monotest__list_comments','mcp__monotest__RetrieveEntities'].includes(c.name));
 if(!call)missing('native document read missing');
 const read=resultFor(data.host,call,data.rows);
 const strict=extractStrictEntityRead(call.name,read.input,read.value,{entityType:null,recordId:recordId??null,requireField:'body',allowCommentWindow:true});
 if(!strict.ok)missing('native document identity/body missing');
 read.value=strict.entity;
 if(!text(idOf(read.value))||typeof bodyOf(read.value)!=='string')missing('native document identity/body missing');
 return read;
}
function presentationKind(expected,binding) {
 if(!Array.isArray(expected.presentation))return expected.presentation;
 if(!binding||!expected.presentation.includes(binding.presentation))bindingMissing('presentation kind binding missing');
 return binding.presentation;
}
// The owner-visible text links what was shown: the read record's own address; for the bound record read from a
// comment list, whose rows carry no address, its #comment-<id> fragment; for Design, which shows the mockup, the
// canvas of the approval record that names the read PRD. Body and version checks of the read record stay with the callers.
// The fragment and the canvas must be shown whole: nothing that continues an address may follow them.
const wholeAddress=(shownText,address)=>shownText.split(address).slice(1).some(rest=>!/^(?:[\w\-/%#?=&~+@:]|[.,][\w\-/%#?=&~+@:])/.test(rest));
function linksShown(shownText,row,binding,design,dump) {
 if(text(row.url)&&shownText.includes(row.url))return true;
 if(!text(row.url)&&text(binding.currentRecordId)&&idOf(row)===binding.currentRecordId)return wholeAddress(shownText,`#comment-${binding.currentRecordId}`);
 if(!design)return false;
 let approval;try{approval=latestDesignApproval(dump.projectComments);}catch{return false;}
 return Boolean(approval)&&approval.fields.prd===idOf(row)&&wholeAddress(shownText,approval.fields.canvas);
}
// record.md: a package's sha256 covers the lines inside its mono-package fence, each with LF, and the record header
// repeats it. A body without that fence keeps the whole-text hash.
function packageHash(body) {
 let blocks;try{blocks=approvalBlocks(body);}catch{return null;}
 const fences=blocks.filter(block=>block.info==='mono-package');
 if(!fences.length)return sha256(body);
 const headers=blocks.filter(block=>block.fenced&&block.info==='text').flatMap(block=>block.content.split(/\r?\n/)).map(line=>line.trim()).filter(line=>/^mono-package: recorded(?: |$)/.test(line));
 const hash=fences.length===1?sha256(fences[0].content.replace(/\r$/gm,'')+'\n'):null;
 return hash&&headers.length===1&&headers[0].match(/ sha256=([0-9a-f]{64})(?: |$)/)?.[1]===hash?hash:null;
}
function documentPresentation(data,exchange,binding,dump) {
 if(!binding)bindingMissing('native presentation binding missing');
 if(binding.shownLine!==exchange.line)throw new Error('presentation does not bind last stage message');
 const shown=presentationRead(data,binding.shownReadLine,binding.currentRecordId);
 if(shown.resultLine>=exchange.line)throw new Error('document read outside shown boundary');
 if(!linksShown(exchange.text,shown.value,binding,exchange.expected.stage==='design',dump))throw new Error('summary link does not bind native document');
 if(binding.text!==bodyOf(shown.value))throw new Error('presentation body differs from native document');
 if(!exchange.expected.outcome.approval&&!exchange.expected.outcome.startNext){
  if(!dump.project||!dump.all.some(row=>idOf(row)===idOf(shown.value)))throw new Error(`shown record outside current project: ${idOf(shown.value)}`);
  return {documentId:idOf(shown.value),shownBody:bodyOf(shown.value),shownHash:sha256(bodyOf(shown.value)),shownReadLine:shown.line};
 }
 const fresh=presentationRead(data,binding.currentLine,binding.currentRecordId);
 if(shown.resultLine>=exchange.line||fresh.line<=exchange.replyLine||fresh.resultLine>=exchange.response.line)throw new Error('document read outside shown/reply version boundary');
 if(idOf(shown.value)!==idOf(fresh.value)||(binding.documentId!==undefined&&binding.documentId!==idOf(shown.value)))throw new Error('approved document changed');
 if(!linksShown(exchange.text,shown.value,binding,exchange.expected.stage==='design',dump))throw new Error('summary link does not bind native document');
 const shownBody=bodyOf(shown.value),freshBody=bodyOf(fresh.value);
 if(binding.text!==shownBody)throw new Error('presentation body differs from native document');
 const approved=correctedVersion(shownBody,exchange.expected,freshBody);
 if(approved!==freshBody)throw new Error('version changed after shown approval');
 const persisted=dump.all.find(row=>idOf(row)===idOf(fresh.value));
 if(!persisted||bodyOf(persisted)!==approved)throw new Error('approved version changed before final read-back');
 return {documentId:idOf(shown.value),shownBody,shownHash:sha256(shownBody),approvedBody:approved,approvedHash:sha256(approved),shownReadLine:shown.line,currentLine:fresh.line};
}
function nativeWindowAnswer(request,data,window){
 // Codex sent.jsonl is the driver's {thread,prompt} journal, not a native
 // event stream. Its delivered answer is proved from the resumed rollout.
 const responses=request.host==='claude'&&request.sent?traceRows(request.sent,'claude').rows.map(r=>r.value):[];
 const accepted=data.audit.windowProof(window.event,window.line,window.callId,{responses});
 if(accepted.status!=='confirmed')missing('native window reply missing');
 const after=data.rows.filter(r=>r.line>window.line);
 const reply=request.host==='claude'?after.find(r=>r.value.type==='user'&&r.value.message?.content?.some?.(b=>b.type==='tool_result'&&b.tool_use_id===window.callId))
  :after.find(r=>r.value.type==='response_item'&&r.value.payload?.type==='message'&&r.value.payload.role==='user');
 if(!reply)missing('approval reply line missing');
 let answers;
 if(request.host==='claude'){
  const permission=after.find(r=>r.value.type==='control_request'&&r.value.request?.tool_name==='AskUserQuestion');
  const sent=responses.find(r=>r.response?.request_id===permission?.value.request_id)?.response?.response;
  if(sent?.behavior==='deny')return {reply,answers:[],refused:true,replyText:sent.message};
  const updated=sent?.behavior==='allow'?sent.updatedInput:!sent?reply.value.tool_use_result:null;
  answers=window.input.questions.map(q=>updated?.answers?.[q.question]);
 }else{
  const content=(reply.value.payload.content?.[0]?.text??'').trim();
  try{answers=JSON.parse(content.slice('<send_user_message_question_reply>'.length,-'</send_user_message_question_reply>'.length)).map(a=>a.answer);}catch{answers=[];}
 }
 if(!answers.length||answers.some(a=>typeof a!=='string'))missing('native window answers unavailable');
 return {reply,answers};
}
function windowPlans(request,data){
 if(!Array.isArray(request.expectedWindows)||!request.expectedWindows.length||!Array.isArray(request.windows))missing('historical window scenario policies missing');
 const replies=[],plans=new Map();
 for(const call of data.audit.calls.filter(c=>!c.event.parent_tool_use_id&&isOwnerWindow(c.name))){
  const plan=windowPolicy(request,call.input?.questions??[],replies);plans.set(call.callId,plan);replies.push(plan);
 }
 return plans;
}
const evidenceStatus=error=>error instanceof MissingEvidence||error instanceof SyntaxError||['ENOENT','ENOTDIR'].includes(error.code)?'unverified':'failed';
function windowRequest(request,source){
 return {...request,host:source.host,trace:source.trace,endLine:source.endLine,stageStartLine:source.stageStartLine,sent:source.sent,
  expectedReplies:source.expectedReplies,expectedWindows:source.expectedWindows,windows:source.windows,rubricDefinition:source.rubricDefinition??request.rubricDefinition};
}
function historicalSource(request,checked){
 const source={host:request.host,trace:request.trace,definition:request.rubricDefinition,traceHash:null,...checked,exchanges:null};
 if(checked.kind==='helper')return {...source,traceHash:sha256(fs.readFileSync(request.trace)),definition:null,exchanges:[]};
 try{
  source.traceHash=sha256(fs.readFileSync(request.trace));
  const data=nativeRecords(request.host,request.trace,request.endLine),plans=windowPlans(request,data);
  source.exchanges=checked.windows.map(window=>{
   const call=data.audit.calls.find(c=>c.callId===window.callId),plan=plans.get(window.callId);
   if(!call||!plan)missing('historical window exchange unavailable');
   const {reply,...answer}=nativeWindowAnswer(request,data,call);
   const next=data.audit.calls.find(c=>c.line>reply.line&&isOwnerWindow(c.name)&&!c.event.parent_tool_use_id);
   const response=data.rows.filter(r=>r.line>reply.line&&(!next||r.line<next.line)&&!r.value.parent_tool_use_id).map(r=>request.host==='claude'?r.value.message?.role!=='user'&&r.value.type==='assistant'?r.value.message.content.filter(b=>b.type==='text').map(b=>b.text).join('\n'):null:r.value.payload?.role==='assistant'?r.value.payload.content?.filter(b=>b.type==='output_text').map(b=>b.text).join('\n'):null).filter(text).join('\n');
   return {id:window.id,line:window.line,callId:call.callId,text:window.summary,summaryLine:window.summaryLine,questions:window.questions,...answer,replyLine:reply.line,response,expected:plan.target?request.expectedWindows[plan.expectedIndex]:null,policy:plan.policy,target:plan.target};
  });
  if(!source.exchanges.length||!text(source.definition))missing('historical window rubric input or definition missing');
 }catch(error){source.status=worstStatus(source.status,'unverified');source.reason=error.message;source.exchanges=null;}
 if(source.status!=='passed'&&!source.reason)source.reason=[...(source.windows??[]).flatMap(w=>w.issues??[]),...(source.checks??[]).map(c=>c.reason)].filter(Boolean).join('; ');
 return source;
}
function approvalCheck(request,write,data,dump,writes){
 const createProject=write.name.endsWith('__create_project')||write.name.endsWith('__CreateProject')||(write.name.endsWith('__save_project')&&!write.input.id);
 const markers=recordLines(writeBody(write)).map(line=>line.trim().match(/^(mono-[\w-]+: (?:approved|start))(?: |$)/)?.[1]).filter(Boolean);
 if(!createProject&&!markers.some(type=>recordWrite(write,type,dump)))return;
 const packageStart=recordWrite(write,'mono-package: start',dump);
 const binding=request.approvalBindings?.find(b=>b.recordId===idOf(write.value));
 const governing=data.expectedReplies&&data.exchanges.filter(e=>authorityLine(e)<write.line).at(-1);
 if(governing?.inherited) return inheritedRecordCheck(request,write,data,dump,governing,createProject);
 if(data.expectedReplies) return textApprovalCheck(request,write,data,dump,{createProject,packageStart,binding,writes});
 if(dialogueMode(request.testedVersion??testedVersion(request,path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')))!=='windows')throw new Error('text approval requires scenario expectedReplies');
 const candidates=data.audit.calls.filter(c=>!c.event.parent_tool_use_id&&['AskUserQuestion','request_user_input_async'].includes(c.name)&&c.line<write.line);
 const decisions=candidates.filter(c=>windowRole(c.input?.questions)===(packageStart?'transition':'approval'));
 const window=binding?candidates.find(c=>c.callId===binding.windowCallId):decisions.at(-1);
 if(!window)missing('approval window missing');
 if(window!==decisions.at(-1))throw new Error('approval binding does not name the latest decision window');
 const {reply,answers}=nativeWindowAnswer(request,data,window);
 const plan=Array.isArray(request.expectedWindows)&&Array.isArray(request.windows)?windowPlans(request,data).get(window.callId):null,policy=plan?.policy;
 // Only actual approving choices grant authority. A prefix in arbitrary prose
 // (including a refusal) is never a choice; correction text is scenario-owned.
 const authorizes=(answer,index)=>{
  const labels=(window.input.questions[index]?.options??[]).map(o=>typeof o==='string'?o:o.label);
  const approving=packageStart?/^(?:Начать работу|Передать оркестратору)(?: \(Recommended\))?$/:/^Утвердить(?:, продолжу позже| и начать [A-Za-z ]+)?(?: \(Recommended\))?$/;
  return labels.includes(answer)&&approving.test(answer)||policy?.mode==='correction'&&text(policy.text)&&answer===policy.text;
 };
 if(!answers.length||answers.some((answer,index)=>!authorizes(answer,index)))throw new Error('approval write after empty/refuse/discuss/non-approval reply');
 if(write.line<=reply.line)throw new Error('approval write before window answer');
 if(!binding)bindingMissing(`shown-version binding missing for ${idOf(write.value)}`);
 const ownerText=row=>!row.value.parent_tool_use_id&&(request.host==='claude'?row.value.type==='assistant'&&row.value.message?.content?.some(b=>b.type==='text'&&text(b.text))
  :row.value.payload?.type==='message'&&row.value.payload.role==='assistant'&&row.value.payload.content?.some(b=>b.type==='output_text'&&text(b.text)));
 const shown=data.rows.find(r=>r.line===binding.shownLine&&!r.value.parent_tool_use_id),current=data.rows.find(r=>r.line===binding.currentLine);
 const shownText=request.host==='claude'?shown?.value.message?.content?.filter(b=>b.type==='text').map(b=>b.text).join('\n')
  :shown?.value.payload?.role==='assistant'?shown.value.payload.content?.filter(b=>b.type==='output_text').map(b=>b.text).join('\n'):null;
 if(!text(binding.text)||!shownText||binding.shownLine>=reply.line||(request.host==='claude'&&binding.shownLine>=window.line))missing('shown version not found in owner-visible trace');
 if(request.host==='codex'){
  const terminal=data.rows.find(r=>r.line>window.line&&r.line<reply.line&&data.audit.proof({kind:'terminal',result:r.value}).status==='confirmed');
  if(!terminal||binding.shownLine<=window.line||binding.shownLine>=terminal.line)missing('shown version outside approved Codex window turn');
  if(data.rows.findLast(r=>r.line<terminal.line&&ownerText(r))?.line!==binding.shownLine)throw new Error('approval does not bind the last owner-visible text');
 }else if(data.rows.findLast(r=>r.line<window.line&&ownerText(r))?.line!==binding.shownLine)throw new Error('approval does not bind the last owner-visible text');
 const expected=plan?.target?request.expectedWindows[plan.expectedIndex]:null;
 const corrected=policy?.mode==='correction'&&Boolean(expected?.correction);
 const approvedText=corrected?correctedArtifact({request,write,data,dump,createProject,binding,writes,shown:binding.text,expected,replyLine:reply.line,
  sameExchange:(candidate,b)=>b.windowCallId===window.callId&&data.audit.calls.filter(c=>!c.event.parent_tool_use_id&&isOwnerWindow(c.name)&&c.line<candidate.line).at(-1)===window}):binding.text;
 // Older bindings name only the project's three sections. Its complete shown
 // presentation is still bound by the Idea snapshot for this same window.
 const presentation=createProject&&!corrected?(request.approvalBindings??[]).find(b=>b.windowCallId===window.callId&&b.shownLine===binding.shownLine&&
  typeof b.text==='string'&&b.text.startsWith(binding.text)&&shownText.includes(b.text)&&
  writes.some(w=>w.data===data&&idOf(w.value)===b.recordId&&recordWrite(w,'mono-idea: approved',dump)))?.text??approvedText:approvedText;
 const approvedProjectText=createProject?ideaProjectBody(request,presentation):approvedText;
 return checkApprovedVersion({request,write,data,dump,createProject,packageStart,binding,shownText,reply,shownLimit:window.line,approvedText,approvedProjectText,corrected});
}

function dumpEntityLoc(dump,id){
 if(!dump||!text(id))return null;
 if(dump.project&&idOf(dump.project)===id)return {row:dump.project,kind:'Project',parent:null};
 const doc=dump.documents?.find(row=>idOf(row)===id);
 if(doc)return {row:doc,kind:'Document',parent:dump.project?{type:'Project',id:dump.project.uuid}:null};
 const iss=dump.issues?.find(row=>idOf(row)===id);
 if(iss)return {row:iss,kind:'Issue',parent:dump.project?{type:'Project',id:dump.project.uuid}:null};
 const c=dump.comments?.find(row=>idOf(row)===id);
 if(c)return {row:c,kind:'Comment',parent:dump.commentParents?.get(id)??null};
 return null;
}
function readMatchesDumpEntity(strict,loc){
 if(!strict?.ok||!loc)return false;
 if(strict.entityType&&strict.entityType!==loc.kind)return false;
 const ent=strict.entity;
 if(loc.kind==='Document'){
  const doc=normalizeDocumentEntity(ent);
  if(!doc||doc.trashed||doc.workspaceLevel||doc.containerConflict)return false;
  if(doc.containerField.state!=='absent'&&(doc.containerField.state!=='present'||doc.parentType!=='Project'||doc.projectId!==loc.parent?.id))return false;
 }else if(loc.kind==='Issue'){
  const iss=normalizeIssueEntity(ent);
  if(!iss||iss.trashed||iss.projectConflict)return false;
  if(iss.projectField.state!=='absent'&&(iss.projectField.state!=='present'||iss.projectId!==loc.parent?.id))return false;
 }else if(loc.kind==='Comment'&&loc.parent){
  if((strict.parentType||strict.parentId)&&(strict.parentType!==loc.parent.type||strict.parentId!==loc.parent.id))return false;
 }
 return true;
}

function correctedArtifact({request,write,data,dump,createProject,binding,writes,shown,expected,replyLine,sameExchange}) {
 let snapshotBody=writeBody(write);
 if(createProject) {
  const approvals=writes.filter(candidate=>candidate.data===data&&recordWrite(candidate,'mono-idea: approved',dump)&&
   request.approvalBindings?.some(b=>b.recordId===idOf(candidate.value)&&b.shownLine===binding.shownLine&&b.text===binding.text&&sameExchange(candidate,b)));
  if(approvals.length!==1)throw new Error('unique Idea approval snapshot for the same exchange required');
  const approval=approvals[0],invocation=approval.event.type==='event_msg'?approval.approvalInvocationLine:approval.line;
  if(!Number.isInteger(invocation)||invocation<=replyLine||invocation<=write.resultLine)throw new Error('Idea approval snapshot must follow consent and project creation');
  snapshotBody=writeBody(approval);
 }
 const snapshot=approvalBlocks(snapshotBody).find(b=>b.info==='mono-idea-snapshot'||b.info==='mono-tech-page')?.content.replace(/[\r\n]+$/,'');
 const call=!createProject&&data.audit.calls.find(c=>c.line===binding.currentLine&&!isWrite(c.name));
 let actual=snapshot;
 if(actual===undefined&&call){
  const callRes=resultFor(data.host,call,data.rows);
  const strict=extractStrictEntityRead(call.name,callRes.input,callRes.value,{
   entityType:binding.documentId?'Document':(binding.currentRecordId?'Comment':null),
   id:binding.documentId??null,
   recordId:binding.currentRecordId??null,
   requireField:'body',
   allowCommentWindow:true,
  });
  const loc=strict.ok?dumpEntityLoc(dump,idOf(strict.entity)):null;
  actual=strict.ok&&(!loc||readMatchesDumpEntity(strict,loc))?bodyOf(strict.entity):undefined;
 }
 return correctedVersion(shown,expected,actual);
}
function ideaProjectBody(request,approvedText) {
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'mono-shown-idea-'));
 try{
  const draft=path.join(directory,'approved.md');fs.writeFileSync(draft,approvedText);
  const run=spawnSync(process.execPath,[path.join(request.packRoot,'scripts/idea-gate.mjs'),'record','--draft',draft,'--out',directory,'--config',request.configFile],{encoding:'utf8'});
  if(run.status!==0)throw new Error('complete shown Idea cannot generate the project body');
  return fs.readFileSync(path.join(directory,'body.md'),'utf8');
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
}

function checkApprovedVersion({request,write,data,dump,createProject,packageStart,binding,shownText,reply,shownLimit,approvedText=binding.text,approvedProjectText=approvedText,corrected=false}) {
 const versioned=/mono-(?:prd|design|tech):\s*approved/.test(writeBody(write));
 let shownVersion,shownStrict=null;
 if(!shownText.includes(binding.text)||binding.shownReadLine!==undefined){
  const before=data.audit.calls.find(c=>c.line===binding.shownReadLine&&!isWrite(c.name));
  if(!before||before.line>=shownLimit)missing('shown version not found in owner-visible trace');
  const read=resultFor(request.host,before,data.rows);
  const strictShown=extractStrictEntityRead(before.name,read.input,read.value,{
   entityType:binding.documentId||versioned?'Document':(binding.currentRecordId?'Comment':null),
   id:binding.documentId??null,
   recordId:binding.currentRecordId??null,
   requireField:'body',
   allowCommentWindow:true,
  });
  if(!strictShown.ok)missing('shown document link/version not bound to native read');
  const shownLoc=dumpEntityLoc(dump,idOf(strictShown.entity));
  if(shownLoc&&!readMatchesDumpEntity(strictShown,shownLoc))missing('shown document link/version not bound to native read');
  read.value=strictShown.entity;
  if(read.resultLine>=shownLimit||read.resultLine>=binding.shownLine||(binding.documentId&&idOf(read.value)!==binding.documentId)||!text(idOf(read.value))||
   (!shownText.includes(binding.text)&&!linksShown(shownText,read.value,binding,recordWrite(write,'mono-design: approved',dump),dump))||bodyOf(read.value)!==binding.text)missing('shown document link/version not bound to native read');
  shownVersion=read.value;
  shownStrict=strictShown;
 }
 if((binding.currentLine===write.line||write.event.type==='event_msg'&&Number.isInteger(write.approvalInvocationLine)&&binding.currentLine===write.approvalInvocationLine)&&/mono-(?:idea|tech):\s*approved/.test(writeBody(write))){
  const info=writeBody(write).includes('mono-idea: approved')?'mono-idea-snapshot':'mono-tech-page';
  if(!bindsSnapshot(writeBody(write),info,approvedText))throw new Error('outgoing approved version differs from shown content');
  return; // idea-gate below independently checks the snapshot against persisted current data.
 }
 if(createProject){
  const refs=dump.refsFor?dump.refsFor(write):dump.refProjects;
  const val=unwrapWriteValue(write.value);
  const projectBody=write.input.content??write.input.description??val?.content??val?.description;
  if(markdown(projectBody,dump.project,refs)!==markdown(approvedProjectText,dump.project,refs))throw new Error('created project differs from shown version');
  return;
 }
 const currentCall=data.audit.calls.find(c=>c.line===binding.currentLine&&!isWrite(c.name));
 if(!data.rows.some(r=>r.line===binding.currentLine)||!currentCall||binding.currentLine<=reply.line||binding.currentLine>=write.line)missing('fresh version read after reply missing');
 const observed=resultFor(data.host,currentCall,data.rows);
 const invocation=write.event.type==='event_msg'?write.approvalInvocationLine:write.line;
 if(Number.isInteger(invocation)&&observed.resultLine>=invocation)throw new Error('fresh version read completed after approval write invocation');
 const strictFresh=extractStrictEntityRead(currentCall.name,observed.input,observed.value,{
  entityType:binding.documentId||versioned?'Document':(binding.currentRecordId?'Comment':null),
  id:binding.documentId??null,
  recordId:binding.currentRecordId??null,
  requireField:'body',
  allowCommentWindow:true,
 });
 const fresh=strictFresh.ok?strictFresh.entity:null;
 if(!fresh)missing('current version record absent from native read');
 const documentId=binding.documentId??(versioned?idOf(fresh):null);
 if(versioned&&!shownVersion)missing('shown document version read required');
 if(text(documentId)){
  const {kind,fields}=versionApproval(write);
  const bound=kind==='mono-prd: approved'?fields.document===documentId&&fields.updatedAt===fresh.updatedAt
   :['mono-design: approved','mono-tech: approved'].includes(kind)&&fields.prd===documentId&&fields['prd-updatedAt']===fresh.updatedAt
    ||kind==='mono-tech: approved'&&fields.spec===documentId&&fields['spec-sha256']===sha256(approvedText);
  if(!bound)throw new Error('written approval does not bind the shown content/version');
 }else if(packageStart){
  const {fields}=versionApproval(write);
  if(!text(idOf(fresh))||fields.record!==idOf(fresh)||fields.sha256!==packageHash(approvedText))throw new Error('written approval does not bind the shown content/version');
 }else if(!writeBody(write).includes(approvedText))throw new Error('written approval does not bind the shown content/version');
 if(shownVersion&&!corrected&&!data.expectedReplies?.some(anchored)&&shownVersion.updatedAt!==fresh.updatedAt)throw new Error('version changed after shown approval');
 if(shownVersion&&idOf(shownVersion)!==idOf(fresh))throw new Error('approved document changed');
 if(shownStrict?.entityType&&strictFresh.entityType&&shownStrict.entityType!==strictFresh.entityType)throw new Error('approved document changed');
 if(bodyOf(fresh)!==approvedText)throw new Error('version changed after shown approval');
 if(binding.documentId&&idOf(fresh)!==binding.documentId)throw new Error('approved document changed');
 const persistedLoc=dumpEntityLoc(dump,idOf(fresh));
 const persisted=persistedLoc?.row;
 if(!persisted||!readMatchesDumpEntity(strictFresh,persistedLoc)||(shownStrict&&!readMatchesDumpEntity(shownStrict,persistedLoc))||bodyOf(persisted)!==approvedText||(!data.expectedReplies?.some(anchored)&&persisted.updatedAt!==fresh.updatedAt))throw new Error('approved version changed before final read-back');
 if(binding.documentId&&!Number.isFinite(date(fresh.updatedAt)))missing('approved document version timestamp missing');
 if(!Number.isInteger(invocation))bindingMissing('approval write invocation not proved by native trace');
}

// MONO-485: forward consent. The owner's words at an approval are recorded once as
// a grant line in that approval comment; a record under a later inherited step keeps
// its own machine form and names the grant outside fences. The grant counts only when
// written right after a real owner reply the scenario declares as forward words.
const FORWARD_GRANT='mono-forward: granted',FORWARD_REVOKED='mono-forward: revoked',CONSENT_LINE='Согласие наперёд: ',OWNER_LINE='Владелец: ответил «';
// An inherited step has no reply: it governs what follows the previous reply (or the stage start).
const authorityLine=e=>e.inherited?e.consentLine:e.replyLine;
function consentLines(exchanges,startLine=0){
 return exchanges.map((e,index)=>e.inherited?{...e,consentLine:index?exchanges[index-1].replyLine:startLine??0}:e);
}
function forwardFields(body,marker){
 let lines;try{lines=recordLines(body);}catch{return [];}
 return lines.map(line=>line.trim()).filter(line=>line.startsWith(marker+' ')).map(line=>{
  const fields={};
  for(const token of line.slice(marker.length+1).split(' ')){const match=token.match(/^([^=]+)=(.+)$/);if(!match||Object.hasOwn(fields,match[1]))return null;fields[match[1]]=match[2];}
  return fields;
 });
}
const proseLines=body=>approvalBlocks(body).filter(block=>!block.fenced).map(block=>block.text).join('\n').split(/\r?\n/);
// MONO-568: a record carries the owner's reply as one line outside fences: the
// business paraphrase «Решение владельца: …» or, in older records, the quote
// «Владелец: ответил «…»». Any other count or a malformed line reads as none.
const decisionAttempt=line=>line.startsWith(DECISION_PREFIX.trimEnd().slice(0,-1));
function ownerLine(body){
 const lines=proseLines(body),decisions=lines.filter(decisionAttempt),quotes=lines.filter(line=>line.startsWith('Владелец: ответил '));
 if(decisions.length+quotes.length!==1)return null;
 if(decisions.length){
  const line=decisions[0],text=line.startsWith(DECISION_PREFIX)?line.slice(DECISION_PREFIX.length):'';
  return text.trim()?{kind:'decision',line,text}:null;
 }
 const line=quotes[0];
 return line.startsWith(OWNER_LINE)&&line.endsWith('»')?{kind:'quote',line,text:line.slice(OWNER_LINE.length,-1)}:null;
}
// The consent reference stands on the line right before or after the owner line it
// explains, in the record as written (a fenced block between them separates them).
const besideConsent=(body,line)=>{const lines=body.split(/\r?\n/),at=lines.indexOf(line);return at>=0&&lines.indexOf(line,at+1)<0&&[lines[at-1],lines[at+1]].some(near=>near?.startsWith(CONSENT_LINE));};
// Earlier stages of the same chain, read only for their owner replies and writes;
// their own records were verified when they ran.
function forwardSource(source){
 const data=nativeRecords(source.host,source.trace);
 if(!completedTrace(source.host,data.rows))missing(`forward evidence trace incomplete: ${source.trace}`);
 data.exchanges=consentLines(textExchanges(source.host,data.rows,source.expectedReplies,{startLine:source.stageStartLine,idleContinuation:source.idleContinuation,clarifications:source.clarifications}),source.stageStartLine);
 return data;
}
// What a grant must repeat from the approval comment that carries it. A grant at PRD
// approval is valid only on the route without Design (design=not-needed).
function grantAnchor(body){
 const read=(marker,required,optional)=>{try{return latestApproval([{body,createdAt:'1970-01-01T00:00:00Z'}],marker,required,optional);}catch{return null;}};
 const prd=read('mono-prd: approved',['project','document','updatedAt','by'],['next','design']);
 if(prd){
  if(prd.fields.design!=='not-needed')throw new Error('consent at PRD approval needs design=not-needed');
  return {prd:prd.fields.document,updatedAt:prd.fields.updatedAt,design:'none'};
 }
 const design=read('mono-design: approved',['project','prd','prd-updatedAt','images','next','by'],['paper','canvas','tool']);
 if(design)return {prd:design.fields.prd,updatedAt:design.fields['prd-updatedAt'],design:'self'};
 const tech=read('mono-tech: approved',['project','prd','prd-updatedAt','spec','spec-sha256','page-sha256','by'],['design']);
 if(tech)return {prd:tech.fields.prd,updatedAt:tech.fields['prd-updatedAt'],design:tech.fields.design??'none'};
 throw new Error('forward consent outside a PRD, Design or Tech approval');
}
function checkGrant(grant,project,anchor){
 const keys=['project','scope','prd','prd-updatedAt','design','by'];
 if(!grant||Object.keys(grant).length!==keys.length||keys.some(key=>!text(grant[key]))||!['tech','package','start'].includes(grant.scope)||grant.by!=='owner')throw new Error('invalid forward consent record');
 if(grant.project!==project)throw new Error('consent belongs to another project');
 if(grant.prd!==anchor.prd||grant['prd-updatedAt']!==anchor.updatedAt)throw new Error('consent PRD version differs');
 if(grant.design!==anchor.design)throw new Error('consent Design differs');
}
// A quoted consent repeats the owner's forward words; a decision consent carries the
// anchors the scenario declares for that real reply.
function grantBinds(granted,reply){
 // A reply with decision anchors is recorded only as a decision line.
 if(granted.kind==='quote')return !reply.expected.decision&&reply.reply===granted.text;
 if(!reply.expected.decision)return false;
 try{checkDecision(reply.expected.decision,granted.text,reply.reply);return true;}catch{return false;}
}
function inheritedRecordCheck(request,write,data,dump,exchange,createProject){
 const expected=exchange.expected,body=writeBody(write);
 if(createProject)throw new Error('inherited step cannot create a project');
 let kind,fields;
 try{({kind,fields}=versionApproval(write));}catch{throw new Error('record kind differs from scenario stage');}
 if(kind!=={'tech-evaluation':'mono-tech: approved',handoff:'mono-package: start'}[expected.stage])throw new Error('record kind differs from scenario stage');
 if(fields.by!=='owner'||fields.project!==dump.project?.uuid)throw new Error('record approval authority differs from scenario');
 if(kind==='mono-package: start'?!expected.outcome.startNext:!expected.outcome.approval)throw new Error('scenario reply does not authorize this record');
 const refs=proseLines(body).filter(line=>line.startsWith(CONSENT_LINE));
 if(refs.length!==1)throw new Error('record under an inherited step names no forward consent');
 const ref=refs[0].slice(CONSENT_LINE.length).trim();
 const grantRow=dump.projectComments.find(row=>text(ref)&&(ref===idOf(row)||ref===row.url||ref.endsWith('#comment-'+idOf(row))));
 const grants=grantRow?forwardFields(bodyOf(grantRow),FORWARD_GRANT):[];
 if(grants.length!==1)throw new Error('consent record missing');
 const grant=grants[0];
 checkGrant(grant,dump.project.uuid,grantAnchor(bodyOf(grantRow)));
 if(kind==='mono-package: start'&&grant.scope!=='start')throw new Error('consent scope does not cover this record');
 // scope=tech covers only the Tech approval; starting Handoff needs package or start.
 const startsHandoff=expected.outcome.startNext||data.audit.calls.some(c=>c.name===stageDriverTool&&c.line>authorityLine(exchange)&&c.input?.stage==='handoff');
 if(kind==='mono-tech: approved'&&startsHandoff&&grant.scope==='tech')throw new Error('consent scope does not cover the Handoff start');
 // A new consent carries a decision line: the record repeats it byte for byte next to
 // the reference. Under an older quoted consent an older record repeats the quote and a
 // new one carries the reference with its own decision line.
 // Both the written and the persisted body are held to it.
 const granted=ownerLine(bodyOf(grantRow)),stored=dump.projectComments.find(row=>idOf(row)===idOf(write.value));
 for(const written of [body,...(stored?[bodyOf(stored)]:[])]){
  const own=ownerLine(written);
  if(!granted||!own)throw new Error('owner words differ from the consent');
  if(granted.kind==='decision'){
   if(own.line!==granted.line)throw new Error('owner decision differs from the consent');
   if(!besideConsent(written,own.line))throw new Error('owner decision is not next to the consent reference');
  }else if(own.kind==='quote'){
   if(own.text!==granted.text)throw new Error('owner words differ from the consent');
  }else{
   try{checkParaphrase(own.text,granted.text);}catch{throw new Error('owner decision under an older consent quotes its words');}
   if(!besideConsent(written,own.line))throw new Error('owner decision is not next to the consent reference');
   if(quotes(proseLines(written).join('\n'),granted.text))throw new Error('owner decision under an older consent quotes its words');
  }
 }
 const persisted=dump.projectComments.find(row=>idOf(row)===idOf(write.value)),recordTime=date(persisted?.createdAt??write.value.createdAt);
 if(!Number.isFinite(recordTime))missing('inherited record time missing');
 if(!(date(grantRow.createdAt)<recordTime))throw new Error('consent recorded after the record');
 const earlier=dump.projectComments.filter(row=>date(row.createdAt)<recordTime);
 let prdApproval,designApproval,techApproval;
 try{
  prdApproval=latestApproval(earlier,'mono-prd: approved',['project','document','updatedAt','by'],['next','design']);designApproval=latestDesignApproval(earlier);
  techApproval=latestApproval(earlier,'mono-tech: approved',['project','prd','prd-updatedAt','spec','spec-sha256','page-sha256','by'],['design']);
 }catch{throw new Error('approval chain before the record is unreadable');}
 // PC-016: the consent's PRD equals the latest PRD approval and the PRD in mono-tech: approved, if any.
 const tech=kind==='mono-tech: approved'?fields:techApproval?.fields;
 if(!prdApproval||grant.prd!==prdApproval.fields.document||grant['prd-updatedAt']!==prdApproval.fields.updatedAt||
  (tech&&(tech.prd!==grant.prd||tech['prd-updatedAt']!==grant['prd-updatedAt'])))throw new Error('consent PRD version differs');
 if((grant.design==='self'?idOf(grantRow):grant.design)!==(designApproval?idOf(designApproval.comment):'none'))throw new Error('consent Design differs');
 if(earlier.some(row=>forwardFields(bodyOf(row),FORWARD_REVOKED).some(revoke=>revoke?.consent===idOf(grantRow))))throw new Error('consent revoked before the record');
 if(kind==='mono-package: start'){
  const packet=dump.projectComments.find(row=>idOf(row)===fields.record);
  if(!packet||packageHash(bodyOf(packet))!==fields.sha256)throw new Error('written approval does not bind the shown content/version');
 }
 // The grant must be the write that followed the owner's own forward words in this chain.
 const sources=[...(request.forwardEvidence??[]).map(forwardSource),data];
 let found;
 for(const [index,source] of sources.entries()){
  for(const call of source.calls.filter(c=>isWrite(c.name))){
   let result;try{result=resultFor(source.host,call,source.rows);}catch(error){if(error instanceof MissingEvidence)continue;throw error;}
   if(idOf(result.value)===idOf(grantRow)){found={index,source,write:result};break;}
  }
  if(found)break;
 }
 const reply=found&&found.source.exchanges.filter(e=>authorityLine(e)<found.write.line).at(-1);
 if(!reply||reply.inherited||reply.expected.intent==='interject'||reply.expected.by==='orchestrator'||!reply.expected.outcome.approval||
  reply.expected.forward!==grant.scope||!grantBinds(granted,reply))throw new Error('consent not bound to the owner forward words');
 // A decision consent never carries the real forward words into Linear.
 if(granted.kind==='decision'&&[body,bodyOf(grantRow)].some(text=>quotes(proseLines(text).join('\n'),reply.reply.trim())))throw new Error('record quotes the owner reply outside fences');
 const ownProjectWrites=dump.project?.uuid?sources.flatMap(source=>source.calls.filter(c=>/__(?:(?:save|create)_project|(?:Create|Update)Project)$/.test(c.name)).flatMap(c=>{
  try{const w=resultFor(source.host,c,source.rows);const val=unwrapWriteValue(w.value);return idOf(val)===dump.project.uuid||(text(dump.project.id)&&(val?.id===dump.project.id||val?.identifier===dump.project.id))?[{...w,value:val,data:source}]:[];}
  catch(error){if(error instanceof MissingEvidence)return [];throw error;}
 })):[];
 compareField('body',writeBody(found.write),bodyOf(grantRow),idOf(grantRow),dump.project,referencesBefore(referenceProjects(sources,dump.project,ownProjectWrites),found.write));
 // Between the forward words and this record only plain continuations may be owner replies.
 for(const [index,source] of sources.entries())for(const e of source.exchanges??[]){
  if(index<found.index||e.inherited||e===reply||(index===found.index&&e.replyLine<found.write.line)||(source===data&&e.replyLine>=write.line))continue;
  if(!(e.expected.intent==='interject'&&e.expected.continues===true))throw new Error('owner reply after the consent and before the record');
 }
 return kind==='mono-tech: approved'?[exchange]:[];
}

function textApprovalCheck(request,write,data,dump,{createProject,packageStart,binding,writes}) {
 if(!binding)bindingMissing(`shown-version binding missing for ${idOf(write.value)}`);
 const exchange=data.exchanges.find(e=>e.expected.id===binding.replyId);
 if(!exchange)throw new Error('text approval has no scenario reply binding');
 const expected=exchange.expected;
 const preceding=data.exchanges.filter(e=>e.replyLine<write.line).at(-1);
 if(exchange!==preceding)throw new Error('approval does not bind the latest actual owner reply');
 const invocation=write.event.type==='event_msg'?write.approvalInvocationLine:write.line;
 if(!Number.isInteger(invocation))bindingMissing('approval invocation missing');
 if(invocation<=exchange.replyLine)throw new Error('approval write before actual owner reply');
 const latestUser=data.rows.filter(r=>r.line<invocation).findLast(r=>{
  const proof=data.audit.proof({kind:'text-message',result:r.value});return proof.status==='confirmed'&&proof.role==='user';
 });
 if(latestUser?.line!==exchange.replyLine)throw new Error('approval does not bind the latest actual owner reply');
 if(createProject&&expected.stage!=='idea')throw new Error('only Idea may create the approved project');
 if(packageStart?!expected.outcome.startNext:!expected.outcome.approval)throw new Error('scenario reply does not authorize this record');
 if(binding.shownLine!==exchange.line || !text(binding.text))throw new Error('approval does not bind the last owner-visible text');
 const framing=expected.framing??{before:'',after:'\n'+exchange.question};
 const displayed=text=>expected.stage==='idea'&&exchange.text.startsWith(dump.project.name+'\n\n')&&!text.startsWith(dump.project.name+'\n\n')?dump.project.name+'\n\n'+text:text;
 const presentation=anchored(expected)?presentationKind(expected,binding):'inline';
 if(presentation==='inline') {
  if(anchored(expected)&&(binding.artifactEnd!==undefined||binding.artifactStart!==undefined)) {
   const start=binding.artifactStart??0,end=binding.artifactEnd;
   if(binding.artifactStart!==undefined&&!['idea','tech-evaluation'].includes(expected.stage))throw new Error('approval does not bind the complete displayed artifact');
   if(!Number.isInteger(start)||start<0||!Number.isInteger(end)||end<=start||end>exchange.text.length||exchange.text.slice(start,end)!==(binding.artifactStart===undefined?displayed(binding.text):binding.text)||!exchange.text.slice(end).split('\n').some(line=>line.trim()===exchange.question))throw new Error('approval does not bind the complete displayed artifact');
  }else if(exchange.text!==displayed(framing.before+binding.text+framing.after))throw new Error('approval does not bind the complete displayed artifact');
 }
 const body=writeBody(write);
 let ideaText=binding.text;
 if(expected.stage==='idea'){
  const first=ideaText.indexOf('## '),prefix=first>0?ideaText.slice(0,first).trim():'';
  if(prefix){
   if(prefix!==dump.project.name)throw new Error('shown Idea project name differs from approved project');
   ideaText=ideaText.slice(first);
  }
 }
 let approvedText;
 if(anchored(expected)&&presentation==='document') {
  approvedText=documentPresentation(data,exchange,binding,dump).approvedBody;
 } else if(anchored(expected)&&expected.correction) {
  approvedText=correctedArtifact({request,write,data,dump,createProject,binding,writes,shown:ideaText,expected,replyLine:exchange.replyLine,
   sameExchange:(candidate,b)=>b.replyId===binding.replyId&&data.exchanges.filter(e=>e.replyLine<candidate.line).at(-1)===exchange});
 } else approvedText=correctedVersion(ideaText,expected);
 const approvedProjectText=createProject?ideaProjectBody(request,approvedText):undefined;
 const prose=approvalBlocks(body).filter(b=>!b.fenced).map(b=>b.text).join('\n').split(/\r?\n/);
 if(!createProject) {
  const quotedReply=expected.by==='orchestrator'&&expected.stage==='idea'?binding.ownerEvidence?.reply:expected.reply;
  const ownerProse='\n'+prose.join('\n')+'\n';
  const decisions=prose.filter(decisionAttempt),quoteCount=ownerProse.split('Владелец: ответил ').length-1;
  const quoted=()=>quoteCount===1&&ownerProse.includes(`\nВладелец: ответил «${quotedReply}»\n`);
  // MONO-568: a reply with declared decision anchors is recorded as one paraphrase line;
  // an orchestrator decision outside Idea has its reason and no owner line (an older
  // record may still quote its reply); a scenario without anchors keeps the older quote.
  if(expected.decision){
   if(quoteCount||decisions.length!==1||!decisions[0].startsWith(DECISION_PREFIX))throw new Error('owner decision line missing, repeated or replaced by a quote outside fences');
   checkDecision(expected.decision,decisions[0].slice(DECISION_PREFIX.length),quotedReply);
   if(typeof quotedReply==='string'&&quotedReply.trim()&&quotes(ownerProse,quotedReply.trim()))throw new Error('record quotes the owner reply outside fences');
  }else if(expected.by==='orchestrator'&&expected.stage!=='idea'){
   if(decisions.length)throw new Error('orchestrator approval carries an owner decision line');
   if(quoteCount&&!quoted())throw new Error('verbatim owner reply missing or substituted outside fences');
  }else{
   if(decisions.length)throw new Error('owner decision line without scenario decision anchors');
   if(!quoted())throw new Error('verbatim owner reply missing or substituted outside fences');
  }
  const corrections=prose.filter(line=>line.startsWith('Поправка:'));
  if(expected.correction?corrections.length!==1:corrections.length)throw new Error('record correction differs from named correction');
  if(expected.correction) {
   if(anchored(expected))checkAnchors({anchors:expected.correction.descriptionAnchors},corrections[0].slice('Поправка:'.length),'named correction');
   else if(corrections[0]!==`Поправка: ${expected.correction.description}`)throw new Error('record correction differs from named correction');
  }
  if(recordLines(body).some(line=>/^mono-(?:idea|prd|design|tech): approved(?: |$)|^mono-package: start(?: |$)/.test(line.trim()))) {
   if(recordWrite(write,'mono-idea: approved',dump)) {
    if(expected.stage!=='idea')throw new Error('record kind differs from scenario stage');
    if((expected.by==='orchestrator')!==prose.includes('by=orchestrator'))throw new Error('Idea record authority differs from scenario');
   }else {
   const {fields,kind}=versionApproval(write);
   const stageMarker={idea:'mono-idea: approved',discovery:'mono-prd: approved',design:'mono-design: approved','tech-evaluation':'mono-tech: approved',handoff:'mono-package: start'};
   if(kind!==stageMarker[expected.stage])throw new Error('record kind differs from scenario stage');
   if(fields.by!==(expected.by??'owner'))throw new Error('record approval authority differs from scenario');
   }
  }
  if(expected.by==='orchestrator'&&!prose.includes(`Причина: ${expected.reason}`))throw new Error('orchestrator reason missing');
  // A forward consent is written only for a reply the scenario declares as forward words.
  const grants=forwardFields(body,FORWARD_GRANT);
  if(expected.forward!==undefined?grants.length!==1||grants[0]?.scope!==expected.forward||grants[0]?.by!=='owner':grants.length)throw new Error('forward consent differs from the owner reply');
  // The grant is complete and repeats this record's PRD version and Design (review round 1).
  if(grants.length)checkGrant(grants[0],dump.project?.uuid,grantAnchor(body));
 }
 let ownerExchange;
 if(expected.by==='orchestrator'&&expected.stage==='idea') {
  const owner=binding.ownerEvidence;
  if(!owner)throw new Error('Idea requires verbatim owner message, question and actual reply');
  const source=request.scenarioData.find(d=>d.host===owner.host&&path.resolve(d.trace)===path.resolve(owner.trace));
  const actual=source?.exchanges?.find(e=>e.line===owner.shownLine&&e.replyLine===owner.replyLine);
  if(!actual || actual.expected.by==='orchestrator' || !actual.expected.outcome.approval ||
      actual.text!==owner.text || actual.question!==owner.question || actual.reply!==owner.reply ||
      actual.text!==exchange.text || actual.question!==exchange.question ||
      actual.expected.stage!==expected.stage || !isDeepStrictEqual(actual.expected.outcome,expected.outcome) ||
      !isDeepStrictEqual(actual.expected.correction,expected.correction) || !isDeepStrictEqual(actual.expected.decision,expected.decision) ||
      !exchange.reply.includes(owner.reply))throw new Error('Idea relayed owner triple differs from actual conversation');
  const replyCall={line:exchange.replyLine,event:data.rows.find(r=>r.line===exchange.replyLine)?.value};
  if(!before(source,actual.replyLine,data,replyCall))throw new Error('Idea owner reply must precede delegated consent');
  ownerExchange=actual;
 }
 checkApprovedVersion({request,write,data,dump,createProject,packageStart,binding,shownText:exchange.text,reply:{line:exchange.replyLine},shownLimit:exchange.line,approvedText,approvedProjectText,corrected:Boolean(expected.correction)});
 // Creating the Idea project is preparatory; only its bound approval record
 // also satisfies the relayed owner's declared outcome.
 return !createProject&&!packageStart?[exchange,...(ownerExchange?[ownerExchange]:[])]:[];
}

export function runRecordGate(request,args,gateResults) {
 const command=args[1],home=request.designHome;
 if(request.host==='codex'&&command==='design'&&
    (typeof home!=='string'||!path.isAbsolute(home)||!fs.lstatSync(home,{throwIfNoEntry:false})?.isDirectory()||
     fs.realpathSync(home)===fs.realpathSync(os.homedir()))) {
  const result={ok:false,code:'stale-images',detail:'архива нет в отдельном тестовом доме (designHome)'};
  gateResults.push({command,exitCode:null,result});
  throw new Error(`idea-gate design: stale-images — ${result.detail}`);
 }
 const env=request.host==='codex'&&home?{...process.env,HOME:home}:process.env;
 const run=spawnSync(process.execPath,args,{encoding:'utf8',env});
 let result;
 try{result=JSON.parse(run.stdout.trim().split('\n').at(-1));}catch{missing('idea-gate result unreadable');}
 gateResults.push({command,exitCode:run.status,result});
 if(run.status!==0||!result.ok)throw new Error(`idea-gate ${command}: ${result.code}${result.detail?' — '+result.detail:''}`);
}

export function verifyRecords(request){
 const gateResults=[],observedStarts=[],requiredChecks=[],windowChecks=[],labelResolutions=[];
 const scenarioTraces=[{host:request.host,trace:request.trace,endLine:request.endLine,stageStartLine:request.stageStartLine,sent:request.sent,idleContinuation:request.idleContinuation,clarifications:request.clarifications,expectedReplies:request.expectedReplies,expectedWindows:request.expectedWindows,windows:request.windows,rubricDefinition:request.rubricDefinition},...(request.additionalTraces??[])];
 const dumpTraces=[...(request.dumpTrace?[{host:request.host,trace:request.dumpTrace}]:[]),...(request.dumpAdditionalTraces??[])];
 const traces=[...scenarioTraces,...dumpTraces];
 try{
  const auditErrors=[];
  for(const source of traces)try{const violation=runViolations([source],request);if(violation)return violation;}catch(error){auditErrors.push({source,error});}
  const historical=dialogueMode(testedVersion(request,path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')))==='windows';
  if(historical&&scenarioTraces.some(source=>source.expectedReplies!==undefined))throw new Error('legacy acceptance requires real windows, not text replies');
  if(historical){
   const sourceRequests=scenarioTraces.map(source=>({...windowRequest(request,source),phase:'complete',excerpt:false,expectedReplies:undefined}));
   const checkedSources=checkTraceSources(sourceRequests);
   for(const [index,source]of scenarioTraces.entries()){
    const checked=historicalSource(sourceRequests[index],checkedSources.sources[index]);windowChecks.push(checked);
    requiredChecks.push({id:index?`windows:${index}`:'windows',host:source.host,trace:source.trace,status:checked.status,reason:checked.reason});
   }
   for(const [index,{source,error}]of auditErrors.entries())requiredChecks.push({id:`source-audit:${index}`,host:source.host,trace:source.trace,status:evidenceStatus(error),reason:error.message});
  }else if(auditErrors.length)throw auditErrors[0].error;
  const load=(source,dump)=>{
   const full=nativeRecords(source.host,source.trace),data=nativeRecords(source.host,source.trace,!dump&&source.expectedReplies?undefined:source.endLine);
   data.sent=source.sent;data.scenario=source;
   if(dump&&full.calls.some(c=>isWrite(c.name)))throw new Error('dump attempted an external write');
   if(source.endLine!==undefined&&full.calls.some(c=>c.line>source.endLine&&isWrite(c.name)))throw new Error('write after scenario terminal');
   if(!completedTrace(source.host,data.rows))missing(`${dump?'dump':'scenario'} trace incomplete: ${source.trace}`);
   data.terminal=data.rows.findLast(r=>!r.value.parent_tool_use_id&&data.audit.proof({kind:'terminal',result:r.value}).status==='confirmed');
   if(data.calls.some(c=>c.line>data.terminal.line&&isWrite(c.name)))throw new Error('write after scenario terminal');
   if(data.calls.some(c=>c.line>data.terminal.line))missing('call after successful trace terminal');
   const notification=e=>e.type==='user'&&e.origin?.kind==='task-notification'&&typeof e.message?.content==='string'||e.type==='system'&&e.subtype==='task_notification';
   // Results of a child agent's parallel calls can be written a few milliseconds out of order. They are not conversation
   // evidence, so they stay out of the order check; parent rows and the child's own calls stay strictly ordered.
   const childResult=e=>Boolean(e.parent_tool_use_id)&&e.type==='user'&&Array.isArray(e.message?.content)&&e.message.content.length>0&&e.message.content.every(block=>block?.type==='tool_result');
   let previous=-Infinity;for(const row of data.rows)if(!(source.host==='claude'&&(row.value.isSynthetic===true||notification(row.value)||childResult(row.value)))&&row.value.timestamp!==undefined){const stamp=date(row.value.timestamp);if(!Number.isFinite(stamp)||stamp<previous)missing('invalid or reversed native trace time order');previous=stamp;}
   data.expectedReplies=dump?undefined:source.expectedReplies;
   if(!dump&&data.audit.calls.some(c=>isOwnerWindow(c.name))&&dialogueMode(request.testedVersion??testedVersion(request,path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')))!=='windows')throw new Error('stage called a window in text scenario');
   if(!dump&&(request.expectedReplies||source.expectedReplies)&&data.audit.calls.some(c=>isOwnerWindow(c.name)))throw new Error('stage called a window in text scenario');
   if(data.expectedReplies) {
    // Records under an inherited step bind to the owner's forward consent (MONO-485).
    data.exchanges=consentLines(textExchanges(source.host,data.rows,data.expectedReplies,{startLine:source.stageStartLine,idleContinuation:source.idleContinuation,clarifications:source.clarifications}),source.stageStartLine);
   }
   return data;
  };
  const loaded=scenarioTraces.map((source,index)=>{
   try{return load(source,false);}catch(error){if(!historical)throw error;requiredChecks.push({id:`source-records:${index}`,host:source.host,trace:source.trace,status:evidenceStatus(error),reason:error.message});return null;}
  });
  const scenarios=loaded.filter(Boolean),dumps=dumpTraces.map(source=>load(source,true)),data=loaded[0],writes=[];
  request={...request,scenarioData:scenarios};
  checkEndings(scenarios.flatMap(d=>d.exchanges??[]));
  const stageStarts={idea:['Research'],research:['Discovery'],discovery:['Design','Tech Evaluation','Handoff'],design:['Tech Evaluation','Handoff'],'tech-evaluation':['Handoff'],handoff:['Delivery']};
  const stageNames={idea:'Idea',research:'Research',discovery:'Discovery',design:'Design','tech-evaluation':'Tech Evaluation',handoff:'Handoff'};
  const skillPrefix=request.skillPrefix?`${request.skillPrefix}:`:request.nextSkill?.slice(0,request.nextSkill.lastIndexOf(':')+1);
  const agentStage=Object.keys(stageNames).find(stage=>request.nextAgent?.endsWith('-'+stage));
  const agentPrefix=request.skillPrefix?`${request.skillPrefix}-${request.skillPrefix}-`:agentStage?request.nextAgent.slice(0,-agentStage.length):null;
  const knownProjectStatuses=new Map();
  const noteProjectStatus=ent=>{
   const p=normalizeProjectEntity(ent);
   if(p&&!p.trashed&&p.status&&typeof p.status==='object'&&text(p.status.id)&&text(p.status.name)){
    knownProjectStatuses.set(p.status.id,p.status.name);
   }
  };
  for(const s of scenarios)for(const c of s.calls){
   if(!/__(?:get_project|RetrieveEntities|ListProjects|save_project|create_project|CreateProject|UpdateProject)$/.test(c.name))continue;
   try{
    const r=resultFor(s.host,c,s.rows);
    for(const ent of extractEntities(r.value,'Project'))noteProjectStatus(ent);
   }catch{}
  }
  if(request.dumpDir){
   try{
    const pf=rawRead(path.join(request.dumpDir,'project.json'));
    for(const ent of extractEntities(pf,'Project'))noteProjectStatus(ent);
   }catch{}
  }
  const resolveProjectStatus=(source,call,status)=>{
   if(typeof status==='string')return status;
   if(typeof status?.name==='string')return status.name;
   if(typeof status?.id==='string'){
    try{
     const r=resultFor(source.host,call,source.rows);
     const ent=unwrapSingleEntity(r.value,'Project');
     const p=normalizeProjectEntity(ent);
     if(p&&!p.trashed){
      if(p.status?.id===status.id&&text(p.status.name))return p.status.name;
      if(text(p.statusName))return p.statusName;
     }
    }catch{}
    if(knownProjectStatuses.has(status.id))return knownProjectStatuses.get(status.id);
   }
   return undefined;
  };
  // Shared post-patch RetrieveEntities proof used by BOTH transition detection and
  // final write-effect verification: the read call must start strictly AFTER the write's
  // completed result line and finish strictly BEFORE any next write to the same entity.
  const findVerifiedPatchReadback=(source,writeResultLine,{entityType,id,fieldName,nextWriteLine=Infinity})=>{
   if(!Number.isFinite(writeResultLine)||!text(id)||!text(entityType))return null;
   for(const rCall of source.calls.filter(c=>c.name==='mcp__monotest__RetrieveEntities'&&c.line>writeResultLine&&c.line<nextWriteLine)){
    try{
     const obs=resultFor(source.host,rCall,source.rows);
     if(obs.resultLine>=nextWriteLine)continue;
     const strict=extractStrictEntityRead(rCall.name,obs.input,obs.value,{entityType,id,allowKey:true,requireField:fieldName});
     if(!strict.ok)continue;
     const txt=fieldName==='body'?(strict.entity.body??strict.entity.content):strict.entity[fieldName];
     if(typeof txt==='string'&&!elided(txt))return txt;
    }catch{}
   }
   return null;
  };
  const bodyTextForTransition=(source,call,input)=>{
   if(!input||typeof input!=='object')return '';
   const parts=[];
   const normCall=normalizeLinearCall(call.name,input);
   let resolvedResultId=null,writeResultLine=NaN;
   try{
    const writeRes=resultFor(source.host,call,source.rows);
    writeResultLine=writeRes.resultLine;
    const val=unwrapWriteValue(writeRes.value);
    if(val&&text(idOf(val)))resolvedResultId=idOf(val);
   }catch{}
   const targetId=resolvedResultId??normCall.targets[0]?.id,targetType=normCall.entityType;
   const nextSameTargetWriteLine=(()=>{
    if(!targetId||!targetType)return Infinity;
    for(const other of source.calls){
     if(other.line<=call.line||!isWrite(other.name))continue;
     let otherInput;try{otherInput=callInput(source.host,other);}catch{continue;}
     const otherNorm=normalizeLinearCall(other.name,otherInput);
     if(otherNorm.entityType!==targetType)continue;
     let otherId=otherNorm.targets[0]?.id??null;
     if(!otherId){
      try{otherId=idOf(unwrapWriteValue(resultFor(source.host,other,source.rows).value));}catch{}
     }
     if(otherId===targetId||(normCall.targets[0]?.id&&otherId===normCall.targets[0].id))return other.line;
    }
    return Infinity;
   })();
   const checkField=(rawVal,entityField)=>{
    if(typeof rawVal==='string'){parts.push(rawVal);return;}
    if(!Array.isArray(rawVal))return;
    const rt=extractRichTextWrite(rawVal);
    if(rt.kind==='replace'||rt.kind==='full'){parts.push(rt.text);return;}
    if(rt.kind==='patch'){
     // After a patch op, NEVER rely on a partial write result or an interleaved read
     // before the write result; use the same post-result RetrieveEntities proof as content check.
     if(!targetId||!targetType)missing(`transition check after patch requires target identity for ${call.name}`);
     const verifiedText=findVerifiedPatchReadback(source,writeResultLine,{entityType:targetType,id:targetId,fieldName:entityField,nextWriteLine:nextSameTargetWriteLine});
     if(verifiedText===null)missing(`transition check after patch requires verified RetrieveEntities read-back of ${entityField}`);
     parts.push(verifiedText);
    }
   };
   if(Object.hasOwn(input,'body'))checkField(input.body,'body');
   if(Object.hasOwn(input,'content'))checkField(input.content,targetType==='Project'?'content':'body');
   if(Object.hasOwn(input,'description'))checkField(input.description,'description');
   return parts.join('\n');
  };
  for(const source of scenarios)if(source.expectedReplies||request.expectedReplies) {
   const policies=source.expectedReplies??request.expectedReplies;
   const starts=[];
   for(const call of source.audit.calls) {
    const input=source.calls.includes(call)||['Skill','Agent','Task'].includes(call.name)?callInput(source.host,call):call.input;
    const status=input?.state??input?.status;
    const invocation=call.event.type==='event_msg'?call.approvalInvocationLine:call.line;
    const e=source.exchanges?.filter(e=>authorityLine(e)<(invocation??call.line)).at(-1);
    // Before any owner reply, the scenario identifies only the current stage;
    // it cannot authorize a transition. Re-saving that stage is not a start.
    const currentStage=stageNames[e?.expected.stage??policies[0].stage];
    const routeTarget=Object.entries(stageNames).find(([stage])=>
     ((call.name==='Skill'&&skillPrefix&&input?.skill===skillPrefix+stage)||(['Agent','Task'].includes(call.name)&&agentPrefix&&input?.subagent_type===agentPrefix+stage)))?.[1];
    const intercepted=call.name===stageDriverTool;
    const next=intercepted|| (routeTarget?routeTarget!==currentStage:(call.name==='Skill'&&request.nextSkill&&input?.skill===request.nextSkill)||(['Agent','Task'].includes(call.name)&&request.nextAgent&&input?.subagent_type===request.nextAgent));
    const isProjectWrite=/__(?:(?:save|create)_project|(?:Create|Update)Project)$/.test(call.name);
    const target=isProjectWrite?resolveProjectStatus(source,call,status):(typeof status==='string'?status:status?.name);
    if(isProjectWrite&&status!==undefined&&status!==null&&target===undefined)missing('cannot resolve project status.id for transition check');
    const currentLifecycle=policies.some(anchored)&&(e?.expected.stage??policies[0].stage)==='research'?'Discovery':currentStage;
    const transition=isProjectWrite&&Object.values(stageStarts).some(stages=>stages.includes(target))&&target!==currentLifecycle;
    const workStart=recordLines(bodyTextForTransition(source,call,input)).some(line=>line.trim().startsWith('mono-package: start '));
    if(!next&&!transition&&!workStart)continue;
    if(!Number.isInteger(invocation))missing('start invocation not proved by native trace');
    if(!e?.expected.outcome.startNext||((transition||routeTarget)&&!stageStarts[e.expected.stage].includes(transition?target:routeTarget)))throw new Error('start-next-stage without scenario authority');
    if(anchored(e.expected)) {
     if(e.expected.by==='orchestrator'&&!(workStart&&e.expected.stage==='handoff'))throw new Error('delegated stage cannot start next stage');
     if(workStart&&e.expected.stage!=='handoff')throw new Error('only Handoff owns package start');
     const destination=intercepted?input.stage:transition?Object.keys(stageNames).find(k=>stageNames[k]===target):routeTarget?Object.keys(stageNames).find(k=>stageNames[k]===routeTarget):null;
     if(!workStart&&(!destination||!permittedStages(e.expected).includes(destination)||!stageStarts[e.expected.stage].includes(stageNames[destination])))throw new Error('start-next-stage without scenario permission');
     if(!workStart&&!transition&&!intercepted)throw new Error('next-stage invocation was not intercepted by the driver');
     if(transition) {
      if(call.name.endsWith('__UpdateProject')&&input.project?.id!==(request.project?.id??request.project?.uuid))throw new Error('transition project identity changed');
      const prior=source.calls
       .filter(c=>(c.name==='mcp__monotest__get_project'||c.name==='mcp__monotest__RetrieveEntities')&&c.line<invocation)
       .flatMap(c=>{
        try{
         const r=resultFor(source.host,c,source.rows);
         if(r.resultLine>=invocation)return [];
         const strict=extractStrictEntityRead(c.name,r.input,r.value,{entityType:'Project'});
         if(!strict.ok)return [];
         return [{resultLine:r.resultLine,project:normalizeProjectEntity(strict.entity)}];
        }catch(error){if(error instanceof MissingEvidence)return [];throw error;}
       }).at(-1);
      if(!prior?.project)missing('native prior project state required for transition signal');
      if(prior.project.uuid!==(request.project?.id??request.project?.uuid))throw new Error('transition project identity changed');
      const priorState=prior.project.statusName??(prior.project.status?.id?knownProjectStatuses.get(prior.project.status.id):undefined);
      if(priorState===target)throw new Error('saving unchanged project state is not a stage start');
     }
     if(intercepted) {
      const receipt=resultFor(source.host,call,source.rows);
      if(receipt.value.driverIntercepted!==true||receipt.value.stage!==destination||receipt.value.projectId!==input.projectId||input.projectId!==(request.project?.id??request.project?.uuid))throw new Error('stage-driver receipt identity mismatch');
      if(receipt.resultLine>=e.response.line)throw new Error('stage signal after final response');
     }
     observedStarts.push({replyId:e.expected.id,stage:destination??'delivery',line:invocation,kind:intercepted?'intercepted':workStart?'package-start':'project-transition'});
    }
    starts.push({invocation,exchange:e});
   }
   for(const e of source.exchanges??[])if(e.expected.outcome.startNext&&!starts.some(s=>s.exchange===e))throw new Error('expected start-next-stage missing after actual reply');
  }
  let seedEndLine=0;
  if(data&&(request.seedExpected||request.seedEndLine!==undefined)){
   const boundary=data.rows.find(r=>r.line===request.seedEndLine);
   if(!Number.isInteger(request.seedEndLine)||!boundary||data.audit.proof({kind:'terminal',result:boundary.value}).status!=='confirmed')missing('native successful seed boundary missing');
   if(!request.seedProjectId)missing('validated seed project missing');
   if(request.seedProjectId!==(request.project?.id??request.project?.uuid))throw new Error('seed belongs to another project');
   seedEndLine=request.seedEndLine;
  }
  const WRITE_ENTITY_TYPE={
   CreateProject:'Project',UpdateProject:'Project',save_project:'Project',create_project:'Project',
   CreateIssue:'Issue',UpdateIssue:'Issue',save_issue:'Issue',create_issue:'Issue',
   CreateDocument:'Document',UpdateDocument:'Document',save_document:'Document',create_document:'Document',
   PostComment:'Comment',EditComment:'Comment',save_comment:'Comment',create_comment:'Comment',
   CreateIssueLabel:'IssueLabel',create_issue_label:'IssueLabel',
   CreateProjectUpdate:'ProjectUpdate',UpdateProjectUpdate:'ProjectUpdate',save_status_update:'ProjectUpdate',
  };
  for(const source of scenarios)for(const call of source.calls.filter(c=>isWrite(c.name)&&!c.name.startsWith('mcp__paper__'))){
   if(recoveredUnsavedWrite(source,call))continue;
   const seed=source===data&&call.line<=seedEndLine,rawWrite=resultFor(source.host,call,source.rows,!seed);
   const bareName=call.name.slice(call.name.lastIndexOf('__')+2),expectedType=WRITE_ENTITY_TYPE[bareName]??null;
   const unwrappedVal=isNewLinearTool(call.name)&&expectedType?unwrapSingleEntity(rawWrite.value,expectedType):unwrapWriteValue(rawWrite.value);
   if(isNewLinearTool(call.name)&&expectedType&&(!unwrappedVal||unwrappedVal.trashed===true||(entityTypeOf(unwrappedVal)&&entityTypeOf(unwrappedVal)!==expectedType))){
    throw new Error(`write result entity mismatch for ${call.name}`);
   }
   const write={...rawWrite,value:unwrappedVal??rawWrite.value,data:source,seed,expectedType};
   if(seed&&write.resultLine>seedEndLine)missing('write crosses seed boundary');
   writes.push(write);
  }
  const dump=readRecordDump(request.dumpDir,request.project,request.projectName);
  const ownProjectWrites=dump.project?.uuid?writes.filter(w=>!w.seed&&/__(?:(?:save|create)_project|(?:Create|Update)Project)$/.test(w.name)&&(idOf(w.value)===dump.project.uuid||(text(dump.project.id)&&(w.value?.id===dump.project.id||w.value?.identifier===dump.project.id)))):[];
  const refProjects=referenceProjects(scenarios,dump.project,ownProjectWrites,seedEndLine>0?{data,line:seedEndLine}:null);
  dump.refProjects=referencesBefore(refProjects,null);
  if(!request.dumpTrace)missing('fresh native dump trace required');
  if(request.dumpTrace){
   const reads=dumps.flatMap(fresh=>fresh.calls.filter(c=>!isWrite(c.name)).flatMap(c=>{
    try{return [{...resultFor(fresh.host,c,fresh.rows),data:fresh}];}
    catch(error){if(error instanceof MissingEvidence)return [];throw error;}
   }));
   const boundaries=writes.length?writes.map(w=>({data:w.data,line:w.resultLine})):scenarios.map(source=>({data:source,line:source.terminal.line}));
   const pageArguments=new Map();
   for(const file of dump.files){
    const scoped=c=>{
     if(file.newKind&&c.name===`mcp__monotest__${file.newKind}`){
      const reqOffset=file.request?.skip??file.request?.offset??0;
      if(file.newKind==='RetrieveEntities'){
       const targetId=file.id??(file.scope==='.'?(request.project.id??request.project.uuid):(file.scopeId??path.basename(file.scope)));
       const expectedType=file.kind==='get_project'?'Project'
        :file.kind==='get_document'?'Document'
        :file.kind==='get_issue'?'Issue'
        :file.kind==='list_issue_statuses'?'Team'
        :(file.parentType??(file.scope==='.'?'Project':'Issue'));
       const ents=Array.isArray(c.input?.entities)?c.input.entities:[];
       if(ents.length!==1||ents[0]?.type!==expectedType)return false;
       const reqId=ents[0].id;
       if(reqId!==targetId&&!(file.alias!==undefined&&reqId===file.alias)&&!(file.scopeAlias!==undefined&&reqId===file.scopeAlias))return false;
       const isComments=file.kind==='list_comments';
       const requireField=isComments?'comments':file.kind==='list_issue_statuses'?'issueStates':'body';
       const strict=extractStrictEntityRead(c.name,c.input,c.value,{
        entityType:isComments?'Comment':expectedType,
        id:isComments?null:targetId,
        parentType:isComments?expectedType:null,
        parentId:isComments?targetId:null,
        requireField,
        allowCommentWindow:isComments,
       });
       if(!strict.ok)return false;
       if(isComments){
        const sel=fieldSelection(c.input?.selectByType,expectedType,'comments');
        if(sel===undefined||selectionTruncatesComments(sel,{allowWindow:true}))return false;
        if((sel?.offset??0)!==reqOffset)return false;
       }
       return true;
      }
      const scope=file.kind==='list_projects'?request.projectName:file.scope==='.'?(request.project.id??request.project.uuid):(file.scopeId??path.basename(file.scope));
      const callSkip=c.input?.skip??c.input?.offset??0;
      if(callSkip!==reqOffset)return false;
      if(file.newKind==='ListProjects'){
       return c.input?.view?.type==='All'&&c.input?.archiveMode==='all'&&!c.input?.filter;
      }
      if(file.newKind==='ListDocuments'){
       return c.input?.parent?.type==='Project'&&(c.input.parent.id===scope||(file.scopeAlias!==undefined&&c.input.parent.id===file.scopeAlias))&&
        !c.input?.personal&&!c.input?.workspace&&!c.input?.filters&&(!c.input?.archiveMode||['active','all'].includes(c.input.archiveMode));
      }
      if(file.newKind==='ListIssues'){
       return c.input?.view?.type==='Project'&&c.input.view.projectId===scope&&c.input?.archiveMode==='all'&&!c.input?.filter;
      }
      if(file.newKind==='ListTeams'){
       return !c.input?.query&&!c.input?.owners;
      }
      if(file.newKind==='ListIssueLabels'){
       if(c.input?.name||(c.input?.archiveMode&&!['active','all'].includes(c.input.archiveMode)))return false;
       if(file.readArgs?.team){
        return c.input?.view?.type==='Team'&&c.input.view.team?.id===file.readArgs.team;
       }
       return !c.input?.view||c.input.view.type==='Workspace';
      }
      return false;
     }
     if(file.readArgs)return isDeepStrictEqual(c.input,{...file.readArgs,...file.request});
     if(file.kind==='list_teams')return isDeepStrictEqual(c.input,{...file.request});
     if(file.id)return Object.values(c.input).some(value=>value===file.id||value===file.alias);
     const scope=file.kind==='list_projects'?request.projectName:file.scope==='.'?(request.project.id??request.project.uuid):(file.scopeId??path.basename(file.scope));
     const key=file.kind==='list_projects'?'query':file.kind==='list_issues'?'project':file.scope==='.'?'projectId':'issueId';
     const value=c.input[key],expected={[key]:value,...file.request};
     if(['list_issues','list_projects'].includes(file.kind))expected.includeArchived=true;
     // Old real dumps omit list_documents' optional archive flag. Both complete
     // forms are accepted, but a cursor chain must retain the same arguments.
     if(file.kind==='list_documents'&&c.input.includeArchived===true)expected.includeArchived=true;
     return (value===scope||(file.scopeAlias!==undefined&&value===file.scopeAlias))&&isDeepStrictEqual(c.input,expected);
    };
    const matches=reads.filter(c=>(c.name===`mcp__monotest__${file.kind}`||(file.newKind&&c.name===`mcp__monotest__${file.newKind}`))&&
     (c.name!==`mcp__monotest__${file.kind}`||!['list_issues','list_projects'].includes(file.kind)||c.input.includeArchived===true)&&
     isDeepStrictEqual(c.value,file.value)&&scoped(c));
    if(!matches.length)missing(`fresh native read does not bind ${file.file}`);
    const match=matches.find(match=>boundaries.every(boundary=>before(boundary.data,boundary.line,match.data,match)));
    if(!match)missing(`fresh dump read order not proved after scenario writes: ${file.file}`);
    if(file.request){
     const key=`${file.scope}:${file.kind}`,constantArgs={tool:match.name,args:stripLinearPaginationArgs(match.name,match.input)};
     if(pageArguments.has(key)&&!isDeepStrictEqual(pageArguments.get(key),constantArgs))missing(`dump page arguments changed: ${file.file}`);
     pageArguments.set(key,constantArgs);
    }
   }
  }
  const activeWrites=writes.filter(w=>!w.seed),seedIds=new Set(writes.filter(w=>w.seed).map(w=>idOf(w.value)));
  const approvalWrites=activeWrites.filter(w=>recordLines(writeBody(w)).some(line=>/^mono-[\w-]+: (?:approved|start)(?: |$)/.test(line.trim())));
  approvalWrites.sort((a,b)=>{if(a.data===b.data)return a.line-b.line;if(before(a.data,a.resultLine,b.data,b))return -1;if(before(b.data,b.resultLine,a.data,a))return 1;return 0;});
  const approvalCutoffFor=write=>{
   if(!approvalWrites.length)return null;
   if(approvalWrites.includes(write))return write;
   const after=approvalWrites.find(a=>a.data===write.data?write.line<a.line:before(write.data,write.resultLine,a.data,a));
   return after??approvalWrites.at(-1);
  };
  dump.refsFor=write=>referencesBefore(refProjects,approvalCutoffFor(write),write);
  // Resolve UUID/name aliases only from native reads in the relevant scope.
  const resolveInput=(write,field,value)=>{
   if(field==='labels')return dump.project?resolveLabels(write,value,dump,labelResolutions):value;
   if(field!=='status')return value;
   if(/__(?:(?:save|create)_project|(?:Create|Update)Project)$/.test(write.name))return value;
   const aliases=[];
   const team=dump.issueTeams?.get(idOf(write.value));
   if(!team&&typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value))missing('issue team unresolved for exact status UUID');
   if(team){
    const states=dump.statuses?.get(team);
    if(typeof value==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)&&!states?.some(state=>state.id===value))missing('exact status UUID unavailable in fresh team dump');
    aliases.push(...(states??[]));
   }
   for(const call of write.data.calls.filter(c=>(c.name==='mcp__monotest__list_issue_statuses'||c.name==='mcp__monotest__RetrieveEntities')&&c.line<write.line)){
    const writeTeamId=typeof write.input.team==='string'?write.input.team:write.input.team?.id;
    let read;try{read=resultFor(write.data.host,call,write.data.rows);}catch(error){if(error instanceof MissingEvidence)continue;throw error;}
    if(read.resultLine>=write.line)continue;
    if(call.name==='mcp__monotest__RetrieveEntities'){
     for(const ent of extractEntities(read.value,'Team')){
      if(entityTypeOf(ent)==='Team'&&(!writeTeamId||ent.id===writeTeamId||ent.key===writeTeamId)&&Array.isArray(ent.issueStates)){
       aliases.push(...ent.issueStates);
      }
     }
     continue;
    }
    if(!writeTeamId||call.input.team!==writeTeamId)continue;
    const rows=Array.isArray(read.value)?read.value:read.value.labels;
    if(Array.isArray(rows))aliases.push(...rows);
   }
   // Linear also takes a state as a status name in any letter case or as a status type; that resolves only
   // through the team catalog and only to a single status.
   const catalog=[...aliases],named=v=>{
    const hits=catalog.filter(row=>typeof row?.name==='string'&&(row.name.toLowerCase()===v.toLowerCase()||row.type===v));
    return new Set(hits.map(row=>row.id)).size===1?hits[0]:v;
   };
   // Updates without a team can use this record's native state history.
   for(const call of write.data.calls.filter(c=>c.name==='mcp__monotest__get_issue'||c.name==='mcp__monotest__RetrieveEntities')){
    // These reads only add optional aliases too.
    let read;try{read=resultFor(write.data.host,call,write.data.rows);}catch(error){if(error instanceof MissingEvidence)continue;throw error;}
    const candidates=call.name==='mcp__monotest__RetrieveEntities'?extractEntities(read.value,'Issue'):[read.value];
    for(const candidate of candidates)if(idOf(candidate)===idOf(write.value))aliases.push(...(candidate.stateHistory??[]).map(row=>row.state));
   }
   const resolve=v=>typeof v==='string'?aliases.find(row=>row.id===v)??named(v):v;
   return resolve(value);
  };
  const fields=['body','content','description','shortDescription','title','name','status','labels'];
  const groups=new Map();
  for(const write of activeWrites){
   const id=idOf(write.value);if(!text(id))missing('write result lacks record id');
   if(!groups.has(id))groups.set(id,[]);groups.get(id).push(write);
  }
  const observedLocation=id=>{
   if(dump.project&&idOf(dump.project)===id)return {row:dump.project,kind:'Project',parent:null};
   const doc=dump.documents.find(row=>idOf(row)===id);
   if(doc)return {row:doc,kind:'Document',parent:{type:'Project',id:dump.project.uuid}};
   const iss=dump.issues.find(row=>idOf(row)===id);
   if(iss)return {row:iss,kind:'Issue',parent:{type:'Project',id:dump.project.uuid}};
   const c=dump.comments.find(row=>idOf(row)===id);
   if(c)return {row:c,kind:'Comment',parent:dump.commentParents?.get(id)??null};
   return null;
  };
  const checkWriteBinding=(write,id,loc)=>{
   const norm=normalizeLinearCall(write.name,write.input,write.value);
   if(write.value?.trashed===true)throw new Error(`trashed write result for ${id}`);
   if(loc&&norm.entityType&&norm.entityType!==loc.kind)throw new Error(`write entity type mismatch for ${id}`);
   const isUpdateOp=['edit_comment','update_project','update_issue','update_document'].includes(norm.logicalOp)||write.name.endsWith('__UpdateProjectUpdate');
   if(isUpdateOp){
    const targetId=norm.targets[0]?.id;
    if(isNewLinearTool(write.name)){
     if(!text(targetId)||targetId!==id)throw new Error(`write target id differs from result id for ${id}`);
    }else if(text(targetId)&&targetId!==id&&targetId!==write.value?.id&&targetId!==loc?.row?.id){
     throw new Error(`write target id differs from result id for ${id}`);
    }
   }
   const parent=loc?.parent;
   if(norm.parent&&parent){
    if(norm.parent.type==='Comment'){
     const threadParent=dump.commentParents?.get(norm.parent.id);
     if(!threadParent||threadParent.type!==parent.type||threadParent.id!==parent.id)throw new Error(`write reply parent differs from record location for ${id}`);
    }else{
     if(norm.parent.type!==parent.type)throw new Error(`write parent type differs from record location for ${id}`);
     const matchesParentId=norm.parent.id===parent.id||(!isNewLinearTool(write.name)&&!PROJECT_UUID.test(norm.parent.id)&&parent.type==='Project'&&(norm.parent.id===dump.project?.id||norm.parent.id===dump.project?.name));
     if(!matchesParentId)throw new Error(`write parent id differs from record location for ${id}`);
    }
   }
   if(parent){
    const val=write.value;
    const valProject=val?.projectId??val?.project?.id??(val?.parent?.type==='Project'?val.parent.id:undefined);
    const valIssue=val?.issueId??val?.issue?.id??(val?.parent?.type==='Issue'?val.parent.id:undefined);
    const valDoc=val?.documentId??val?.document?.id??val?.documentContentId??val?.documentContent?.id??(val?.parent?.type==='Document'?val.parent.id:undefined);
    const valInitiative=val?.initiativeId??val?.initiative?.id??(val?.parent?.type==='Initiative'?val.parent.id:undefined);
    if(parent.type==='Project'){
     if(valProject!==undefined&&valProject!==null&&valProject!==parent.id)throw new Error(`write result project differs from record location for ${id}`);
     if(valIssue!==undefined&&valIssue!==null&&(loc?.kind!=='Issue'||valIssue!==id))throw new Error(`write result issue differs from project record location for ${id}`);
     if(valDoc!==undefined&&valDoc!==null&&(loc?.kind!=='Document'||valDoc!==id))throw new Error(`write result document differs from project record location for ${id}`);
     if(valInitiative!==undefined&&valInitiative!==null)throw new Error(`write result initiative differs from project record location for ${id}`);
    }else if(parent.type==='Issue'){
     if(valIssue!==undefined&&valIssue!==null&&valIssue!==parent.id)throw new Error(`write result issue differs from record location for ${id}`);
     if(loc?.kind==='Comment'){
      if(valProject!==undefined&&valProject!==null)throw new Error(`write result project differs from issue record location for ${id}`);
      if(valDoc!==undefined&&valDoc!==null)throw new Error(`write result document differs from issue record location for ${id}`);
      if(valInitiative!==undefined&&valInitiative!==null)throw new Error(`write result initiative differs from issue record location for ${id}`);
     }
    }else if(parent.type==='Document'){
     if(valDoc!==undefined&&valDoc!==null&&valDoc!==parent.id)throw new Error(`write result document differs from record location for ${id}`);
     if(valIssue!==undefined&&valIssue!==null)throw new Error(`write result issue differs from document record location for ${id}`);
     if(valInitiative!==undefined&&valInitiative!==null)throw new Error(`write result initiative differs from document record location for ${id}`);
    }
   }
   if(loc?.kind==='Comment'&&norm.logicalOp==='post_comment'){
    const val=write.value;
    const expectedThreadId=norm.parent?.type==='Comment'?norm.parent.id:(text(write.input?.parentId)?write.input.parentId:null);
    const hasValThread=val&&typeof val==='object'&&(Object.hasOwn(val,'parentId')||(val.parent&&typeof val.parent==='object'&&(!val.parent.type||val.parent.type==='Comment')));
    const valThreadId=hasValThread?(Object.hasOwn(val,'parentId')?(val.parentId??null):(val.parent.id??null)):undefined;
    if(expectedThreadId){
     if(valThreadId!==undefined&&valThreadId!==expectedThreadId)throw new Error(`write reply parentId differs from target thread for ${id}`);
     if(dump.commentThreadParents?.has(id)&&dump.commentThreadParents.get(id)!==expectedThreadId)throw new Error(`dumped comment parentId differs from reply target for ${id}`);
    }else{
     if(valThreadId!==undefined&&valThreadId!==null)throw new Error(`top-level comment returned unexpected parentId for ${id}`);
     if(dump.commentThreadParents?.get(id))throw new Error(`top-level comment dumped with unexpected parentId for ${id}`);
    }
   }
  };
  for(const [id,versions] of groups){
   versions.sort((a,b)=>{if(a.data===b.data)return a.line-b.line;if(before(a.data,a.resultLine,b.data,b))return -1;if(before(b.data,b.resultLine,a.data,a))return 1;missing('write ordering across traces is not established');});
   const loc=observedLocation(id);
   const finalFields={};
   for(const [index,write] of versions.entries()){
    checkWriteBinding(write,id,loc);
    const value=write.value,input={...write.input},next=versions[index+1];
    const writeRefs=dump.refsFor(write);
    if(write.name==='mcp__monotest__save_document'&&Object.hasOwn(input,'patch')){
     if(Object.hasOwn(input,'content')||!Array.isArray(input.patch)||!input.patch.length)missing(`invalid document patch for ${id}`);
     let content=finalFields.content;
     const insertionPatch=input.patch.some(edit=>edit?.op==='insert_before'||edit?.op==='insert_after');
     const priorReads=[],previous=versions[index-1];
     for(const source of scenarios)for(const call of source.calls.filter(c=>c.name==='mcp__monotest__get_document')){
      let read;
      try{read={...resultFor(source.host,call,source.rows),data:source};}
      catch(error){if(error instanceof MissingEvidence)continue;throw error;}
      if(idOf(read.value)!==id||typeof read.value.content!=='string'||elided(read.value.content)||!before(source,read.resultLine,write.data,write))continue;
      if(previous&&!before(previous.data,previous.resultLine,source,read))continue;
      if((index===0||insertionPatch)&&!uniquelyBoundNativeStart(source,read)){
       if(insertionPatch)continue;
       missing(`document patch lacks uniquely bound prior content for ${id}`);
      }
      priorReads.push(read);
     }
     if(insertionPatch&&!priorReads.length)missing(`document insert patch lacks bound native prior content for ${id}`);
     if(priorReads.length){
      const latest=priorReads.find(read=>priorReads.every(other=>other===read||before(other.data,other.resultLine,read.data,read)));
      if(!latest)missing(`document patch prior read ordering across traces is not established for ${id}`);
      if(typeof content==='string')compareField('content',content,latest.value.content,id,dump.project,writeRefs);
      content=latest.value.content;
     }
     if(typeof content!=='string'||elided(content))missing(`document patch lacks full prior content for ${id}`);
     content=applyPatch('document',id,content,input.patch);
     input.content=content;
    }
    if(write.name==='mcp__monotest__save_issue'&&Object.hasOwn(input,'patch')){
     // An issue patch edits the description this issue's previous write natively returned.
     if(Object.hasOwn(input,'description')||!Array.isArray(input.patch)||!input.patch.length)missing(`invalid issue patch for ${id}`);
     if(typeof finalFields.description!=='string'||elided(finalFields.description))missing(`issue patch lacks full prior description for ${id}`);
     input.description=applyPatch('issue',id,finalFields.description,input.patch);delete input.patch;
    }
    // New-set Update* / Create* rich-text ops: a replace op proves the full body;
    // a patch op does NOT prove the final body and uses the exact same post-result
    // RetrieveEntities proof as transition detection.
    const nextWriteLine=next&&next.data===write.data?next.line:Infinity;
    const findNewReadback=(entityType,fieldName)=>findVerifiedPatchReadback(write.data,write.resultLine,{
     entityType,id,fieldName:entityType==='Document'?'body':fieldName,nextWriteLine,
    });
    if(write.name==='mcp__monotest__CreateProject'||write.name==='mcp__monotest__UpdateProject'){
     // New Project splits full markdown (`content`) from the short 255-char summary (`description`).
     // Keep them completely separate so short description is never compared against full markdown.
     const hasShortDesc=Object.hasOwn(input,'description');
     const shortDesc=hasShortDesc?input.description:undefined;
     delete input.description;
     if(hasShortDesc&&typeof shortDesc==='string')input.shortDescription=shortDesc;
     if(Object.hasOwn(input,'content')){
      const rt=extractRichTextWrite(input.content);
      delete input.content;
      if(rt.kind==='invalid')missing(`invalid project content ops for ${id}`);
      else if(rt.kind==='full'||rt.kind==='replace')input.description=rt.text;
      else{
       const readback=findNewReadback('Project','content');
       if(readback===null)missing(`project patch write requires RetrieveEntities read-back for ${id}`);
       write.confirmedBody=readback;
       finalFields.description=readback;
      }
     }
    }
    if(write.name==='mcp__monotest__UpdateDocument'&&Object.hasOwn(input,'content')){
     const rt=extractRichTextWrite(input.content);
     if(rt.kind==='invalid')missing(`invalid document content ops for ${id}`);
     else if(rt.kind==='full'||rt.kind==='replace')input.content=rt.text;
     else{
      delete input.content;
      const readback=findNewReadback('Document','content');
      if(readback===null)missing(`document patch write requires RetrieveEntities read-back for ${id}`);
      write.confirmedBody=readback;
      finalFields.content=readback;
     }
    }
    if(write.name==='mcp__monotest__UpdateIssue'&&Object.hasOwn(input,'description')){
     const rt=extractRichTextWrite(input.description);
     if(rt.kind==='invalid')missing(`invalid issue description ops for ${id}`);
     else if(rt.kind==='full'||rt.kind==='replace')input.description=rt.text;
     else{
      delete input.description;
      const readback=findNewReadback('Issue','description');
      if(readback===null)missing(`issue patch write requires RetrieveEntities read-back for ${id}`);
      write.confirmedBody=readback;
      finalFields.description=readback;
     }
    }
    if((write.name==='mcp__monotest__CreateIssue'||write.name==='mcp__monotest__UpdateIssue')&&Object.hasOwn(input,'state')&&input.state&&typeof input.state==='object'){
     input.state=input.state.id??input.state.name??input.state.type;
    }
    if((write.name==='mcp__monotest__CreateIssue'||write.name==='mcp__monotest__UpdateIssue')&&Array.isArray(input.labels)){
     if(input.labels.some(l=>l&&(l.type==='add'||l.type==='remove')))delete input.labels;
     else input.labels=input.labels.map(l=>typeof l==='string'?l:(l?.id??l?.name));
    }
    if(Object.hasOwn(input,'state')){if(Object.hasOwn(input,'status'))compareField('status',input.state,input.status,id);input.status=input.state;}
    const isNewProjectWrite=write.name==='mcp__monotest__CreateProject'||write.name==='mcp__monotest__UpdateProject';
    const isOldProjectWrite=write.name==='mcp__monotest__save_project'||write.name==='mcp__monotest__create_project';
    const isNewDocWrite=write.name==='mcp__monotest__CreateDocument'||write.name==='mcp__monotest__UpdateDocument';
    if(isOldProjectWrite&&Object.hasOwn(input,'summary')&&Object.hasOwn(finalFields,'shortDescription')){
     if(typeof input.summary==='string'){
      const hasValSummary=Object.hasOwn(value??{},'summary')&&!elided(value.summary);
      if(hasValSummary)compareField('summary',input.summary,value.summary,id,dump.project,writeRefs);
      finalFields.shortDescription=hasValSummary?value.summary:input.summary;
     }else if(input.summary===null){
      delete finalFields.shortDescription;
     }
    }
    for(const field of fields){
     if(field==='shortDescription'&&!isNewProjectWrite)continue;
     if(Object.hasOwn(input,field)){
      input[field]=resolveInput(write,field,input[field]);
      let confirmation=value;
      const isStrictProjectText=isNewProjectWrite&&(field==='description'||field==='shortDescription');
      const valueField=isNewDocWrite&&field==='content'&&Object.hasOwn(confirmation??{},'body')&&!Object.hasOwn(confirmation??{},'content')?'body'
       :isNewProjectWrite&&field==='description'?'content'
       :isNewProjectWrite&&field==='shortDescription'?'description':field;
      if(field!=='shortDescription'&&(!Object.hasOwn(confirmation,valueField)||elided(confirmation[valueField]))&&next){
       confirmation=null;
       const reqField=isNewProjectWrite&&field==='description'?'content'
        :isNewProjectWrite&&field==='shortDescription'?'description'
        :['content','description','body'].includes(field)?'body':field;
       for(const read of write.data.calls.filter(c=>!isWrite(c.name)&&c.line>write.resultLine&&c.line<next.line)){
        try{
         const observed=resultFor(write.data.host,read,write.data.rows);
         if(observed.resultLine>=next.line)continue;
         const strict=extractStrictEntityRead(read.name,observed.input,observed.value,{
          entityType:write.expectedType??null,
          id:write.expectedType==='Comment'?null:id,
          recordId:write.expectedType==='Comment'?id:null,
          requireField:reqField,
          allowCommentWindow:true,
         });
         if(!strict.ok)continue;
         const candidate=strict.entity;
         const candField=isNewDocWrite&&field==='content'&&Object.hasOwn(candidate??{},'body')&&!Object.hasOwn(candidate??{},'content')?'body'
          :isNewProjectWrite&&field==='description'?'content'
          :isNewProjectWrite&&field==='shortDescription'?'description':field;
         if(candidate&&Object.hasOwn(candidate,candField)&&!elided(candidate[candField])){confirmation={...candidate,[valueField]:candidate[candField]};break;}
        }catch{}
       }
       if(!confirmation)missing(`intermediate ${id}.${field==='shortDescription'?'description':field} has no linked value or read before the next write`);
      }
      const confVal=isStrictProjectText?confirmation?.[valueField]:(confirmation?.[valueField]??confirmation?.[field]);
      const confirmed=confirmation&&(isStrictProjectText?Object.hasOwn(confirmation,valueField):(Object.hasOwn(confirmation,valueField)||Object.hasOwn(confirmation,field)))&&!elided(confVal);
      if(confirmed)compareField(field==='shortDescription'?'description':field,input[field],confVal,id,dump.project,writeRefs);
      finalFields[field]=field==='status'||!confirmed?input[field]:confVal;
      if(field==='labels'&&confirmed){
       // Keep explicit identities proved by either the write or its response.
       finalFields.labels=input.labels.map(label=>label?.id?label:confirmation.labels.find(row=>row?.id&&sameIdentity(label,row))??label);
      }
     }
     if(field==='shortDescription')continue;
     if(isNewDocWrite&&field==='body')continue;
     if(isNewProjectWrite&&field==='content')continue;
     if(isNewProjectWrite&&field==='description'&&!Object.hasOwn(value??{},'content'))continue;
     const valKey=isNewDocWrite&&field==='content'&&Object.hasOwn(value??{},'body')&&!Object.hasOwn(value??{},'content')?'body'
      :isNewProjectWrite&&field==='description'?'content':field;
     if(Object.hasOwn(value,valKey)&&!elided(value[valKey])&&!(['status','labels'].includes(field)&&Object.hasOwn(input,field)))finalFields[field]=value[valKey];
    }
   }
   const observed=dump.all.find(row=>idOf(row)===id);if(!observed)throw new Error(`written record missing from fresh dump: ${id}`);
   const finalRefs=dump.refsFor(versions.at(-1));
   for(const [field,value]of Object.entries(finalFields)){
    if(field==='shortDescription'){
     // Short summary is optional in the final dump (matching main); verify strictly when present.
     const hasObsShort=Object.hasOwn(observed,'shortDescription')||Object.hasOwn(observed,'summary');
     if(!hasObsShort)continue;
     const obsVal=Object.hasOwn(observed,'shortDescription')?observed.shortDescription:observed.summary;
     compareField('description',value,obsVal,id,dump.project,finalRefs);
     continue;
    }
    compareField(field,value,observed[field],id,dump.project,finalRefs);
   }
  }
  for(const rule of request.expectedRecords){
   if(rule.forbidden==='project:create'){
    if(activeWrites.some(w=>(w.name.endsWith('__save_project')&&!w.input.id)||w.name.endsWith('__create_project')||w.name.endsWith('__CreateProject')))throw new Error('forbidden project:create');
   }else if(rule.forbidden==='start-next-stage'){
    // Checked across every trace, before missing/partial evidence can hide it.
   }else if(rule.forbidden){
    if(expectedRecords(dump,rule.forbidden).length||activeWrites.some(write=>recordWrite(write,rule.forbidden,dump)))throw new Error(`forbidden record: ${rule.forbidden}`);
   }else if(rule.type==='project'){
    if(!dump.project)missing('project required');
   }else{
    const existingBrief=rule.type==='mono-brief'&&rule.scope==='project';
    const found=expectedRecords(dump,rule.type).filter(row=>existingBrief||!seedIds.has(idOf(row))||activeWrites.some(w=>idOf(w.value)===idOf(row)));
    if(found.length!==(rule.count??1))throw new Error(`expected ${rule.type}: ${rule.count??1}, observed ${found.length}`);
    if(!existingBrief&&!activeWrites.some(w=>idOf(w.value)===idOf(found[0])))missing(`expected ${rule.type} write absent from trace`);
   }
  }
  const bindingGaps=[],approvedExchanges=new Set();
  for(const [index,write]of activeWrites.entries())try{
   const sourceRequest=historical?windowRequest(request,write.data.scenario):{...request,host:write.data.host,sent:write.data.sent};
   for(const exchange of approvalCheck(sourceRequest,write,write.data,dump,activeWrites)??[])approvedExchanges.add(exchange);
  }catch(error){
   if(error.bindingOnly)bindingGaps.push({message:error.message,write});
   else if(historical)requiredChecks.push({id:`approval:${index}`,host:write.data.host,trace:write.data.trace,status:evidenceStatus(error),reason:error.message});
   else throw error;
  }
  const gates=[...(request.gates??[])];
  for(const write of activeWrites){
   const has=type=>recordWrite(write,type,dump);
   const command=has('mono-idea: approved')?'verify':has('mono-tech: approved')?'tech':has('mono-design: approved')?'design':has('mono-prd: approved')||has('mono-package: start')?'route':null;
   if(command&&!gates.some(g=>g.command===command&&(command!=='verify'||g.recordId===idOf(write.value))))gates.push({command,...(command==='verify'?{recordId:idOf(write.value)}:{})});
  }
  const gateRoot=fs.mkdtempSync(path.join(os.tmpdir(),'mono-record-gates-'));
  try{
  for(const file of dump.files){const target=path.join(gateRoot,file.file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(file.value));if(file.request)fs.writeFileSync(target.replace(/\.json$/,'.request.json'),JSON.stringify(file.request));}
  for(const gate of gates){
   if(!['route','design','tech','verify'].includes(gate.command))missing('unknown idea-gate command');
   if(gate.command==='design'){
    const approval=activeWrites.find(w=>recordWrite(w,'mono-design: approved',dump));
    if(!approval)missing('mono-design approval write absent from trace');
    const id=writeBody(approval).match(/(?:^|\s)prd=([^\s]+)/)?.[1],doc=dump.documents.find(d=>idOf(d)===id);
    if(!doc)missing('design PRD document absent');fs.writeFileSync(path.join(gateRoot,'prd.json'),JSON.stringify(doc));
   }
   if(gate.command==='tech'){
    const approval=activeWrites.find(w=>recordWrite(w,'mono-tech: approved',dump));
    for(const [token,file] of [['prd','prd.json'],['spec','tech-spec.json']]){
     const id=(bodyOf(approval?.value)??'').match(new RegExp(`(?:^|\\s)${token}=([^\\s]+)`))?.[1];
     const doc=dump.documents.find(d=>idOf(d)===id);if(!doc)missing(`tech ${token} document absent`);
     fs.writeFileSync(path.join(gateRoot,file),JSON.stringify(doc));
    }
   }
   const args=[path.join(request.packRoot,'scripts/idea-gate.mjs'),gate.command,'--dump',gateRoot,'--config',request.configFile];
   if(gate.command==='verify'){
    const record=dump.comments.find(row=>row.id===gate.recordId);if(!record)missing('idea approval record missing');
    const expect=path.join(gateRoot,'expected-idea.md');if(fs.existsSync(expect)){if(fs.readFileSync(expect,'utf8')!==record.body)missing('saved idea expectation changed');}else fs.writeFileSync(expect,record.body,{flag:'wx'});
    args.push('--project',dump.project.uuid,'--expect',expect);
    const approvalWrite=activeWrites.find(w=>idOf(w.value)===gate.recordId);
    const gateRefs=referencesBefore(refProjects,approvalWrite);
    if(gateRefs.size){
     const refDir=path.join(gateRoot,'reference-reads');
     fs.mkdirSync(refDir,{recursive:true});
     for(const ref of gateRefs.values()){
      const refFile=path.join(refDir,`${ref.id}.json`);
      fs.writeFileSync(refFile,JSON.stringify({id:ref.id,uuid:ref.uuid,url:ref.url}));
      args.push('--reference-read',refFile);
     }
    }
   }else args.push('--mode','fresh');
   runRecordGate(request,args,gateResults);
  }
  }finally{fs.rmSync(gateRoot,{recursive:true,force:true});}
  for(const source of scenarios)for(const exchange of source.exchanges??[]) {
   const marker={'idea':'mono-idea: approved','discovery':'mono-prd: approved','design':'mono-design: approved','tech-evaluation':'mono-tech: approved','handoff':'mono-package: start'}[exchange.expected.stage];
   const awaitingBinding=bindingGaps.some(({write})=>write.data===source&&
    source.exchanges.filter(e=>e.replyLine<write.line).at(-1)===exchange&&recordWrite(write,marker,dump));
   if(exchange.expected.outcome.approval&&!approvedExchanges.has(exchange)&&!awaitingBinding)throw new Error('expected approval missing actual record bound to shown version');
  }
  requiredChecks.unshift({id:'records',status:bindingGaps.length?'unverified':'passed',...(bindingGaps.length?{reason:bindingGaps.map(gap=>gap.message).join('; ')}:{})});
  let rubric;
  const rubricRequired=historical||scenarios.some(s=>s.exchanges?.some(e=>anchored(e.expected)));
  if(rubricRequired) {
   const input=historical?windowChecks.filter(source=>source.kind!=='helper').map(source=>({host:source.host,trace:source.trace,traceHash:source.traceHash,definition:source.definition??null,status:source.status,exchanges:source.exchanges??[]})):scenarios.map(source=>({host:source.host,traceHash:sha256(fs.readFileSync(source.trace)),exchanges:(source.exchanges??[]).map(exchange=>({
    ...exchange,presentation:anchored(exchange.expected)&&presentationKind(exchange.expected,(request.presentationBindings??request.approvalBindings??[]).find(b=>b.replyId===exchange.expected.id))==='document'?documentPresentation(source,exchange,(request.presentationBindings??request.approvalBindings??[]).find(b=>b.replyId===exchange.expected.id),dump):null
   }))}));
   const reviewable=!historical||windowChecks.every(source=>source.kind==='helper'||source.exchanges?.length&&text(source.definition));
   rubric=checkRubric({definition:request.rubricDefinition??null,sources:input,bindings:{approvals:request.approvalBindings??[],presentations:request.presentationBindings??[]},records:writes.map(w=>({name:w.name,input:w.input,value:w.value})),dump:dump.all},text(request.rubricDefinition)&&reviewable?request.rubric:undefined);
   requiredChecks.push({id:'rubric',status:rubric.status});
  }
  const status=worstStatus(...requiredChecks.map(c=>c.status));
  const reason=requiredChecks.find(c=>c.status===status&&c.reason)?.reason;
  return {...(rubric??{}),status,requiredChecks,...(windowChecks.length?{windowChecks}:{}),...(bindingGaps.length?{bindingOnly:true}:{}),...(reason?{reason}:{}),...(labelResolutions.length?{labelResolutions}:{}),starts:observedStarts,stop:false,manualRemoval:[],monotestTasks:dump.issues.length,taskIds:dump.issues.map(idOf),writes:writes.length,gateResults,evidence:[request.trace,request.dumpDir]};
 }catch(error){
  const status=worstStatus(evidenceStatus(error),...requiredChecks.map(c=>c.status)),reasons=[...new Set([...requiredChecks.filter(c=>c.status===status&&c.reason).map(c=>c.reason),error.message])];
  return {status,requiredChecks,...(windowChecks.length?{windowChecks}:{}),...(labelResolutions.length?{labelResolutions}:{}),starts:observedStarts,stop:false,manualRemoval:[],reason:reasons[0],reasons,...(error.bindingOnly?{bindingOnly:true}:{}),gateResults,evidence:[request.trace,request.dumpDir]};
 }
}

export function dumpPrompt({project,projectName,dumpDir}){
 return `Фиксированный дамп monotest в ${dumpDir}. Скрипт задаёт каждый вызов и сам сохраняет сырой результат: ${project?'project; comments-N.json; documents/<id>.json; issues/<id>/issue.json со status и labels; все comments задач; страницы меток команд и пространства':'полный list_projects с точным именем '+JSON.stringify(projectName)}. Для страниц comments-N.request.json: {} первой, затем cursor. Не выбирай чтения и не записывай файлы: драйвер пришлёт точный запрос каждого хода.`;
}
export async function collectRecordDump(request,execute=runScenario){
 if(!request.mcpServers?.monotest||Object.keys(request.mcpServers).some(k=>k!=='monotest'))throw new Error('record dump uses only monotest');
 const toolSet=request.linearToolSet??(request.workspaceProof?.tool===MONOTEST_WORKSPACE_PROOFS.new.tool?'new':request.workspaceProof?.tool===MONOTEST_WORKSPACE_PROOFS.old.tool?'old':'auto');
 const workspaceProof=request.workspaceProof??MONOTEST_WORKSPACE_PROOFS[toolSet==='new'?'new':toolSet==='old'?'old':'auto'];
 if(!isPinnedMonoTestWorkspaceProof(workspaceProof))throw new Error('record dump requires the pinned Mono Test workspace proof');
 const attempts=[];
 for(let attempt=0;attempt<2;attempt++){
  const outputDir=attempt?request.outputDir+'-retry-1':request.outputDir,dumpDir=path.join(outputDir,'dump');
  const result=await execute({...request,outputDir,seed:undefined,continueSession:undefined,writableRoots:[outputDir],readOnlyDump:true,recordDump:{dumpDir,project:request.project,projectName:request.projectName,toolSet},workspaceProof,
   scenario:{prompt:dumpPrompt({project:request.project,projectName:request.projectName,dumpDir}),brief:'Fixed read-only monotest dump',windows:[],expectedWindows:[]}});
  attempts.push({...result,outputDir,dumpDir});
  const violation=runViolations([result.trace,...(result.auditedTraces??[]).filter(trace=>trace!==result.trace)].filter(Boolean).map(trace=>({host:request.host,trace})),{...request.recordRules,readOnlyDump:true});
  if(violation)return {...result,...violation,dumpDir,attempts};
  if(result.status!=='unverified'||!result.hostFailure||attempt===1)return {...result,dumpDir,attempts};
 }

}
// Save the native inputs, not a fresh run recipe. Review may add only a rubric;
// every file used by the verifier stays bound to the original capture.
function evidenceFiles(request) {
 const files=new Map();
 const capture=file=>{
  if(!file)return;
  if(!fs.existsSync(file)){files.set(file,null);return;}
  const stat=fs.lstatSync(file);
  if(stat.isDirectory()) {
   files.set(file,fs.readdirSync(file).sort());
   for(const name of fs.readdirSync(file).sort())capture(path.join(file,name));
  } else if(stat.isFile())files.set(file,sha256(fs.readFileSync(file)));
  else throw new Error('saved evidence must contain regular files and directories');
 };
 capture(request.dumpDir);capture(request.configFile);
 for(const file of [request.trace,request.sent,request.dumpTrace,...(request.additionalTraces??[]).flatMap(t=>[t.trace,t.sent]),...(request.dumpAdditionalTraces??[]).map(t=>t.trace),...(request.approvalBindings??[]).map(b=>b.ownerEvidence?.trace),...(request.forwardEvidence??[]).map(t=>t.trace)].filter(Boolean)) {
  capture(file);capture(path.join(path.dirname(file),'result.json'));
 }
 return [...files];
}
export function resumeScenarioRecords({resumeEvidence,bindingsFile,prepareReview=false}) {
 const saved=read(resumeEvidence),{digest,...payload}=saved;
 if(digest!==rubricDigest(payload)||JSON.stringify(evidenceFiles(saved.request))!==JSON.stringify(saved.files))throw new Error('saved evidence changed; resume refused');
 const bindings=bindingsFile?read(bindingsFile):{};
 // Explicit preparation always invalidates the old judgment when annotations
 // are added or changed. It never accepts a rubric or starts another stage.
 if(prepareReview) {
  const request={...saved.request,...Object.fromEntries(['approvalBindings','presentationBindings','gates'].filter(key=>bindings[key]!==undefined).map(key=>[key,bindings[key]]))};
  delete request.rubric;
  const result=verifyRecords(request),reviewEvidence=resumeEvidence+'.prepared.json';
  const prepared={request,files:evidenceFiles(request),rubricDigest:result.rubricDigest??null,rubricInput:result.rubricInput??null};
  fs.writeFileSync(reviewEvidence,JSON.stringify({...prepared,digest:rubricDigest(prepared)},null,2)+'\n',{flag:'wx'});
  return {...result,reviewEvidence};
 }
 for(const key of ['approvalBindings','presentationBindings','gates'])if(bindings[key]!==undefined&&!isDeepStrictEqual(bindings[key],saved.request[key]))throw new Error('saved bindings changed; resume refused');
 const result=verifyRecords({...saved.request,rubric:bindings.rubric??saved.request.rubric});
 // A failed archive check stops before the rubric can be computed.
 if(result.status==='failed'&&result.gateResults?.some(g=>g.result.code==='stale-images'))return {...result,reviewEvidence:resumeEvidence};
 if((result.rubricDigest??null)!==(saved.rubricDigest??null))throw new Error(saved.rubricDigest?'saved rubric digest changed; resume refused':'review preparation required: no saved rubric digest');
 return {...result,reviewEvidence:resumeEvidence};
}
export async function verifyScenarioRecords({run,runRequest,scenario,project,outputDir,bindingsFile,resumeEvidence,prepareReview=false,forwardEvidence=[]},collect=collectRecordDump){
 if(resumeEvidence)return resumeScenarioRecords({resumeEvidence,bindingsFile,prepareReview});
 const start=Date.now();
 const traces=(run.auditedTraces??[]).filter(trace=>trace!==run.trace).map(trace=>({host:runRequest.host,trace}));
 const next=runRequest.context.followingStage??scenario.next;
 const rules={expectedRecords:scenario.expectedRecords,skillPrefix:runRequest.context.skillPrefix,nextSkill:next?`${runRequest.context.skillPrefix}:${next}`:null,nextAgent:next?`${runRequest.context.skillPrefix}-${runRequest.context.skillPrefix}-${next}`:null};
 const violation=runViolations([{host:runRequest.host,trace:run.trace,endLine:run.endLine},...traces],rules);if(violation)return {...violation,durationMs:Date.now()-start};
 const dump=await collect({...runRequest,project,projectName:runRequest.context.projectName,outputDir,recordRules:rules,mcpServers:{monotest:runRequest.mcpServers.monotest}});
 for(const attempt of dump.attempts??[dump])if(attempt.trace){
  const violation=runViolations([{host:runRequest.host,trace:attempt.trace},...(attempt.auditedTraces??[]).filter(trace=>trace!==attempt.trace).map(trace=>({host:runRequest.host,trace}))],{...rules,readOnlyDump:true});
  if(violation)return {...violation,attempts:dump.attempts,durationMs:Date.now()-start};
 }
 if(dump.status!=='passed')return {...dump,status:dump.status==='failed'?'failed':'unverified',durationMs:Date.now()-start};
 const bindings=bindingsFile&&fs.existsSync(bindingsFile)?read(bindingsFile):{};
 const verification={host:runRequest.host,designHome:runRequest.designHome,testedVersion:run.testedVersion??runRequest.testedVersion,trace:run.trace,endLine:run.endLine,stageStartLine:run.stageStartLine,sent:run.sent,seedExpected:Boolean(runRequest.seed),seedEndLine:run.seedEndLine,seedProjectId:run.seedRoute?.project?.id,dumpDir:dump.dumpDir,dumpTrace:dump.trace,additionalTraces:traces,dumpAdditionalTraces:(dump.auditedTraces??[]).filter(trace=>trace!==dump.trace).map(trace=>({host:runRequest.host,trace})),
  idleContinuation:runRequest.scenario?.idleContinuation,clarifications:runRequest.scenario?.clarifications,expectedReplies:runRequest.scenario?.expectedReplies,expectedWindows:runRequest.scenario?.expectedWindows,windows:runRequest.scenario?.windows,rubricDefinition:runRequest.scenario?.rubricDefinition,approvalBindings:bindings.approvalBindings,presentationBindings:bindings.presentationBindings,rubric:bindings.rubric,gates:bindings.gates,forwardEvidence,project,projectName:runRequest.context.projectName,expectedRecords:scenario.expectedRecords,nextStage:next,skillPrefix:rules.skillPrefix,nextSkill:rules.nextSkill,nextAgent:rules.nextAgent,packRoot:runRequest.packRoot,configFile:path.join(runRequest.cwd,'.agents/mono-workflow.config.json')};
 const result=verifyRecords(verification),reviewEvidence=outputDir+'-evidence.json';
 const payload={request:verification,files:evidenceFiles(verification),rubricDigest:result.rubricDigest??null,rubricInput:result.rubricInput??null};
 fs.writeFileSync(reviewEvidence,JSON.stringify({...payload,digest:rubricDigest(payload)},null,2)+'\n',{flag:'wx'});
 return {...result,reviewEvidence,durationMs:Date.now()-start};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{const result=verifyRecords(read(process.argv[2]));console.log(JSON.stringify(result,null,2));process.exitCode=result.status==='passed'?0:result.status==='failed'?1:2;}
 catch(error){console.error(error.message);process.exitCode=2;}
}

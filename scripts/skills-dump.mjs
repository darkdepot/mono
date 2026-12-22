import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { nativeData, resultFor } from './skills-record-data.mjs';
import { MissingEvidence, isWrite } from './skills-boundary.mjs';
import {
  extractStrictEntityRead,
  normalizeIssueEntity,
  normalizeProjectEntity,
} from './linear-tools.mjs';

const PAGE_LIMIT = 50;
const SELECT = Object.freeze({
  Project: Object.freeze({
    identifier: true, name: true, description: true, content: true, status: true,
    teams: true, leadTeam: true, url: true, createdAt: true, updatedAt: true,
  }),
  Document: Object.freeze({
    title: true, body: true, parent: true, url: true, createdAt: true, updatedAt: true, workspaceLevel: true,
  }),
  Issue: Object.freeze({
    identifier: true, title: true, description: true, status: true, labels: true,
    project: true, team: true, url: true, createdAt: true, updatedAt: true,
  }),
  Team: Object.freeze({ key: true, name: true, issueStates: true }),
});

const idOf=row=>row?.uuid??row?.id;
const missing=reason=>{throw new MissingEvidence(reason);};
const safeId=id=>{if(typeof id!=='string'||!/^[A-Za-z0-9-]+$/.test(id))missing('invalid dump record id');return id;};
export const labelPages=team=>team?`labels/teams/${safeId(team)}/labels`:'labels/workspace/labels';
export const projectTeamIds=project=>[project.teamId??project.team?.id??project.leadTeam?.id,...(Array.isArray(project.teams)?project.teams.map(team=>team.id):[])].filter(Boolean);
export function labelOwner(row){
 return row?.teamId??row?.team?.id??row?.team?.name??row?.team??
  (row?.teamId===null||row?.team===null?null:undefined);
}
export function issueTeam(issue,project,teams=[]){
 const direct=issue.teamId??issue.team?.id??project?.teamId??project?.team?.id??project?.leadTeam?.id;
 if(direct)return safeId(direct);
 const candidates=Array.isArray(project?.teams)&&project.teams.length?project.teams:teams;
 const matching=typeof issue.team==='string'?candidates.filter(t=>t.id===issue.team||t.name===issue.team):candidates;
 return matching.length===1?safeId(matching[0].id):undefined;
}
// The script owns both the closed read list and every saved filename. The host
// only transports one exact MCP request per turn, never writes or chooses files.
export class RecordDump {
 constructor({dumpDir,project,projectName}){
  this.root=dumpDir;this.project=project;this.projectName=projectName;
  this.files=[];this.queue=[];this.offsets=new Map();this.teams=new Set();this.labelTeams=new Set();this.teamRows=[];this.unresolvedIssues=[];this.statusGaps=[];this.started=false;
  fs.mkdirSync(dumpDir);
  this.initQueue();
 }
 initQueue(){
  this.queue=[];
  if(this.project){
   const id=this.project.id??this.project.uuid;
   this.queue.push({tool:'RetrieveEntities',op:'project',entityId:id,input:{entities:[{type:'Project',id}],selectByType:{Project:SELECT.Project}},file:'project.json'});
  }else{
   if(!this.projectName)missing('run name required for dump');
   this.listPage('projects','projects','ListProjects',{view:{type:'All'},archiveMode:'all',limit:PAGE_LIMIT});
  }
 }
 listPage(prefix,key,tool,scope,n=1,skip=0){
  const request=n===1?{}:{skip};
  this.queue.push({tool,op:'list',input:{...scope,skip},file:`${prefix}-${n}.json`,request,prefix,key,n,scope,expectedOffset:skip});
 }
 commentPage(prefix,parentType,parentId,n=1,offset=0){
  const request=n===1?{}:{offset};
  this.queue.push({tool:'RetrieveEntities',op:'comments',parentType,parentId,input:{entities:[{type:parentType,id:parentId}],selectByType:{[parentType]:{comments:{offset,limit:PAGE_LIMIT}}}},file:`${prefix}-${n}.json`,request,prefix,key:'comments',n,expectedOffset:offset});
 }
 get done(){return this.queue.length===0;}
 teamLabels(team){
  if(this.labelTeams.has(team))return;
  this.labelTeams.add(team);
  this.listPage(labelPages(team),'labels','ListIssueLabels',{view:{type:'Team',team:{id:team}},archiveMode:'all',limit:PAGE_LIMIT});
 }
 lookupTeams(){
  if(this.teamLookupStarted)return;
  this.teamLookupStarted=true;
  this.listPage('teams','teams','ListTeams',{limit:PAGE_LIMIT});
 }
 issueStatuses(issue){
  const team=issueTeam(issue,this.projectData,this.teamRows);
  if(team){
   if(!this.teams.has(team)){
    this.teams.add(team);
    this.queue.push({tool:'RetrieveEntities',op:'statuses',entityId:team,input:{entities:[{type:'Team',id:team}],selectByType:{Team:SELECT.Team}},file:`statuses/${team}.json`});
   }
   this.teamLabels(team);
   return;
  }
  if(this.teamLookupComplete){this.statusGaps.push({issue:idOf(issue),reason:'issue team unresolved by native project/team reads'});return;}
  this.unresolvedIssues.push(issue);
  this.lookupTeams();
 }
 prompt(){const job=this.queue[0];return `Только чтение monotest. Выполни ровно один MCP ${job.tool} с аргументами ${JSON.stringify(job.input)}. Через exec строго: const r = await tools.mcp__monotest__${job.tool}(${JSON.stringify(job.input)}); text(r); Никаких других вызовов, команд, записи файлов или этапов. Сырой ответ сохранит драйвер из нативного следа. Заверши ход после результата.`;}
 consume(host,rows){
  this.started=true;
  const job=this.queue[0],data=nativeData(host,rows);
  if(data.calls.some(c=>isWrite(c.name)||!c.name.startsWith('mcp__monotest__')))throw new Error('record dump permits monotest reads only');
  if(data.calls.length!==1)missing('dump needs exactly one native MCP read for its fixed request');
  let record;
  try{record=resultFor(host,data.calls[0],rows);}
  catch(error){if(error instanceof MissingEvidence)error.hostFailure=true;throw error;}
  if(record.name!==`mcp__monotest__${job.tool}`||!isDeepStrictEqual(record.input,job.input))throw new Error('dump read differs from fixed request');
  const value=record.value;
  if(record.raw===undefined)missing('raw native MCP response missing');
  let nextPage=null,items=null,projectNorm=null,issueObj=null;
  if(job.op==='project'){
   const strict=extractStrictEntityRead(record.name,record.input,value,{entityType:'Project',id:job.entityId,requireField:'body'});
   if(!strict.ok)throw new Error('dump project identity mismatch');
   projectNorm=normalizeProjectEntity(strict.entity);
   if(!projectNorm||projectNorm.trashed||projectNorm.uuid!==job.entityId||projectNorm.name!==this.project.name||(projectNorm.url!==undefined&&!projectNorm.url.startsWith('https://linear.app/monotest/')))throw new Error('dump project identity mismatch');
  }else if(job.op==='comments'){
   const strict=extractStrictEntityRead(record.name,record.input,value,{entityType:'Comment',parentType:job.parentType,parentId:job.parentId,requireField:'comments',allowCommentWindow:true});
   if(!strict.ok||!strict.extracted)missing(`incomplete ${job.prefix} native page`);
   const ex=strict.extracted;
   if(ex.mode==='array'){
    if(job.n!==1)missing(`incomplete ${job.prefix} native page`);
   }else if(ex.mode==='window'){
    if(!ex.validWindow||(ex.page.offset??0)!==job.expectedOffset)missing(`incomplete ${job.prefix} native page`);
    if(ex.page.hasMore){
     if(ex.rawCount<=0)missing(`incomplete ${job.prefix} native page`);
     const nextOffset=job.expectedOffset+ex.rawCount;
     const seen=this.offsets.get(job.prefix)??new Set();if(seen.has(nextOffset))missing('dump offset loop');seen.add(nextOffset);this.offsets.set(job.prefix,seen);
     nextPage=()=>this.commentPage(job.prefix,job.parentType,job.parentId,job.n+1,nextOffset);
    }
   }else missing(`incomplete ${job.prefix} native page`);
  }else if(job.op==='document'){
   const strict=extractStrictEntityRead(record.name,record.input,value,{entityType:'Document',id:job.entityId,parentType:'Project',parentId:this.projectData.uuid,requireField:'body'});
   if(!strict.ok)missing('incomplete native document read');
  }else if(job.op==='issue'){
   const strict=extractStrictEntityRead(record.name,record.input,value,{entityType:'Issue',id:job.entityId,parentType:'Project',parentId:this.projectData.uuid,requireField:'body'});
   if(!strict.ok)missing('incomplete native issue read');
   const norm=normalizeIssueEntity(strict.entity);
   issueObj={...strict.entity,uuid:norm.uuid,id:norm.key??strict.entity.id,projectId:norm.projectId,teamId:norm.teamId};
  }else if(job.op==='statuses'){
   const strict=extractStrictEntityRead(record.name,record.input,value,{entityType:'Team',id:job.entityId,requireField:'issueStates'});
   const rows=strict.ok&&Array.isArray(strict.entity.issueStates)?strict.entity.issueStates:null;
   if(!rows||!rows.length||rows.some(row=>typeof row?.id!=='string'||typeof row?.name!=='string')||new Set(rows.map(row=>row.id)).size!==rows.length)missing('incomplete fixed team statuses');
  }else if(job.op==='list'){
   items=Array.isArray(value)?value:(Array.isArray(value?.[job.key])?value[job.key]:Array.isArray(value?.entities)?value.entities:Array.isArray(value?.items)?value.items:null);
   if(!Array.isArray(items))missing(`incomplete ${job.prefix} native page`);
   const pageMeta=value?.page;
   const hasMore=typeof value?.hasMore==='boolean'?value.hasMore:(typeof pageMeta?.hasMore==='boolean'?pageMeta.hasMore:false);
   if(hasMore){
    if(!items.length)missing(`incomplete ${job.prefix} native page`);
    const nextOffset=job.expectedOffset+items.length;
    const seen=this.offsets.get(job.prefix)??new Set();if(seen.has(nextOffset))missing('dump offset loop');seen.add(nextOffset);this.offsets.set(job.prefix,seen);
    nextPage=()=>this.listPage(job.prefix,job.key,job.tool,job.scope,job.n+1,nextOffset);
   }
  }
  const target=path.join(this.root,job.file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(record.raw)+'\n',{flag:'wx'});
  if(job.request)fs.writeFileSync(target.replace(/\.json$/,'.request.json'),JSON.stringify(job.request)+'\n',{flag:'wx'});
  this.files.push(job.file);this.queue.shift();
  if(job.op==='project'){
   const id=projectNorm.uuid;
   this.projectData={...projectNorm.raw,uuid:id,id:projectNorm.key??projectNorm.raw.id,description:projectNorm.body};
   this.commentPage('comments','Project',id);
   this.listPage('documents','documents','ListDocuments',{parent:{type:'Project',id},archiveMode:'all',limit:PAGE_LIMIT});
   this.listPage('issues','issues','ListIssues',{view:{type:'Project',projectId:id},archiveMode:'all',limit:PAGE_LIMIT});
   this.listPage(labelPages(),'labels','ListIssueLabels',{view:{type:'Workspace'},archiveMode:'all',limit:PAGE_LIMIT});
   for(const team of projectTeamIds(this.projectData))this.teamLabels(team);
  }
  if(job.op==='issue')this.issueStatuses(issueObj);
  if(job.op==='list'&&job.key==='labels'&&job.scope.view?.type==='Workspace'&&items.some(row=>labelOwner(row)===undefined)){
   this.workspaceLabelScopes=true;
   this.lookupTeams();
   if(this.teamLookupComplete)for(const {id} of this.teamRows)this.teamLabels(id);
  }
  if(job.op==='list'&&job.key==='teams'){
   for(const team of items){safeId(team.id);if(typeof team.name!=='string'||this.teamRows.some(t=>t.id===team.id))missing('incomplete native team list');this.teamRows.push(team);}
   if(!nextPage){
    this.teamLookupComplete=true;
    if(this.workspaceLabelScopes)for(const {id} of this.teamRows)this.teamLabels(id);
    for(const issue of this.unresolvedIssues.splice(0))this.issueStatuses(issue);
   }
  }
  if(job.op==='list'&&job.key==='documents'){
   for(const ref of items){const id=safeId(idOf(ref));this.queue.push({tool:'RetrieveEntities',op:'document',entityId:id,input:{entities:[{type:'Document',id}],selectByType:{Document:SELECT.Document}},file:`documents/${id}.json`});}
  }
  if(job.op==='list'&&job.key==='issues'){
   for(const ref of items){
    const id=safeId(idOf(ref));
    this.queue.push({tool:'RetrieveEntities',op:'issue',entityId:id,input:{entities:[{type:'Issue',id}],selectByType:{Issue:SELECT.Issue}},file:`issues/${id}/issue.json`});
    this.commentPage(`issues/${id}/comments`,'Issue',id);
   }
  }
  if(nextPage){nextPage();this.queue.unshift(this.queue.pop());}
 }
}

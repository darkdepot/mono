#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MissingEvidence } from './skills-boundary.mjs';
import { auditRows, completedTrace } from './skills-audit.mjs';
import { traceRows, visibleText, textExchanges, checkEndings } from './skills-probe.mjs';
import { validateReplies, isOwnerWindow } from './skills-owner.mjs';

export const visible = visibleText;
export { completedTrace, codexTerminals } from './skills-audit.mjs';
export { textExchanges, checkEndings } from './skills-probe.mjs';
export const worstStatus=(...statuses)=>statuses.includes('failed')?'failed':statuses.some(status=>status!=='passed')?'unverified':'passed';

export function checkTrace(request) {
  if(request.expectedWindows?.length)return {host:request.host,trace:request.trace,status:'failed',windows:[],checks:[],reason:'window scenarios forbidden from 0.43.0'};
  return checkTextTrace(request);
}
// Shared with the probe and record verifier; expected words/outcomes stay in the
// scenario. No approval is inferred from a Russian phrase or a model's verdict.
function checkTextTrace({host,trace,expectedReplies,expectedWindows,phase='complete',stageStartLine,idleContinuation,clarifications}) {
  const checks=[],exchanges=[];
  let rows;
  try{({rows}=traceRows(trace,host));}catch(error){return {host,trace,status:'unverified',windows:[],checks,reason:error.message};}
  try {
    validateReplies(expectedReplies);
    if (expectedWindows?.length) throw new Error('scenario must choose text replies or windows');
    const audit=auditRows(host,rows);
    const windows=audit.calls.filter(c=>isOwnerWindow(c.name));
    if (windows.length) throw new Error(`stage called a window: ${windows[0].name} at ${trace}:${windows[0].line}`);
    exchanges.push(...textExchanges(host,rows,expectedReplies,{startLine:stageStartLine,idleContinuation,clarifications}));
    checkEndings(exchanges);
    if (phase!=='excerpt'&&!completedTrace(host,rows)) return {host,trace,status:'unverified',windows:[],exchanges,checks,reason:'successful terminal event missing'};
    return {host,trace,status:'passed',windows:[],exchanges,checks,boundary:'mechanical checks; predetermined outcomes and exact native replies, conversation quality still requires rubric'};
  } catch(error) {return {host,trace,status:error instanceof MissingEvidence?'unverified':'failed',windows:[],exchanges,checks,reason:error.message};}
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); const r = checkTrace(request); console.log(JSON.stringify(r,null,2)); process.exitCode = r.status === 'passed' ? 0 : r.status === 'failed' ? 1 : 2; }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}

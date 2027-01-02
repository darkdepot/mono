import { codexToolCalls, MissingEvidence } from './skills-boundary.mjs';
import { nativeProof } from './skills-proof.mjs';

// Tool actions are audited; informational host events remain open.
export function auditRows(host, rows) {
  const calls = [], notes = [];
  const reject = (line, reason) => { throw new MissingEvidence(`line ${line}: ${reason}`); };
  if (!['claude','codex'].includes(host)) throw new MissingEvidence('unknown trace host');
  for (const {value:e,line} of rows) {
    if (!e || typeof e.type !== 'string') reject(line,'invalid native event');
    if (host === 'codex') {
      if(e.type==='event_msg'&&e.payload?.type==='item_completed'&&e.payload.item?.type==='McpToolCall'){
        const item=e.payload.item;
        if(typeof item.server==='string'&&typeof item.tool==='string')calls.push({name:`mcp__${item.server}__${item.tool}`,input:item.arguments,callId:item.id,event:e,line});
      } else if (e.type === 'response_item') {
        try {
          for (const call of codexToolCalls(e.payload)) calls.push({...call,event:e,line});
          const p=e.payload;
          if(!['message','reasoning','function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(p?.type))notes.push(`line ${line}: host item ${p?.type}`);
          if(['custom_tool_call','function_call'].includes(p?.type)&&p.name==='exec'&&(/\bALL_TOOLS\b|tools\s*\[/.test(p.input??p.arguments)||!codexToolCalls(p).length))notes.push(`line ${line}: dynamic exec access; isolation relies on test home/MCP`);
        }
        catch (error) { reject(line,error.message); }
      }
    } else {
      if (['assistant','user'].includes(e.type)) {
        const content=e.message?.content;
        if (e.type==='user' && typeof content==='string') continue;
        if (!Array.isArray(content)) reject(line,'invalid Claude content');
        for (const block of content) {
          if(!block||typeof block.type!=='string')reject(line,'invalid Claude content block');
          if (block.type==='tool_use') {
            if (typeof block.id!=='string'||!block.id||typeof block.name!=='string'||!block.name) reject(line,'invalid Claude tool call');
            calls.push({name:block.name,input:block.input,callId:block.id,event:e,line});
          }
        }
      }
    }
  }
  const proof=request=>nativeProof({...request,host});
  return {calls,notes,proof};
}

// A turn closes at its native successful parent terminal (Codex: the active
// turn_id). A session is complete only when its last parent activity is such a
// terminal. Text policy is separate: a completed tool-only scout is legitimate.
function turnState(host, rows) {
  const audit=auditRows(host,rows),terminals=[],activityLines=new Set();
  const calls=new Set(audit.calls.map(c=>c.line));
  let turnId,lastActivity,identified=false;const background=new Set(),backgroundTasks=new Set(),notifications=new Set(),stopped=new Set();
  for(const row of rows) {
    const e=row.value,p=e.payload;
    if(e.parent_tool_use_id)continue;
    // A task the parent stops itself reports "stopped" inside the same turn; no notification turn follows it.
    if(host==='claude'&&e.type==='assistant'&&Array.isArray(e.message?.content))for(const block of e.message.content){
      const id=block?.type==='tool_use'&&block.name==='TaskStop'?block.input?.task_id??block.input?.shell_id:undefined;
      if(typeof id==='string')stopped.add(id);
    }
    if(host==='claude'&&e.type==='system'){
      if(e.subtype==='init')notifications.clear();
      if(e.subtype==='background_tasks_changed'&&Array.isArray(e.tasks)){
        background.clear();for(const task of e.tasks)if(typeof task.task_id==='string'){background.add(task.task_id);backgroundTasks.add(task.task_id);}
      }else if(e.subtype==='task_started'&&e.is_backgrounded&&typeof e.task_id==='string'){background.add(e.task_id);backgroundTasks.add(e.task_id);}
      else if(e.subtype==='task_notification'&&['completed','failed','stopped'].includes(e.status)){background.delete(e.task_id);if(backgroundTasks.has(e.task_id)&&!(e.status==='stopped'&&stopped.has(e.task_id)))notifications.add(e.run_id??e.task_id);}
    }
    if(host==='claude'&&e.type==='user'&&e.origin?.kind==='task-notification')notifications.delete(e.origin.runId);
    if(host==='codex'&&e.type==='event_msg'){
      if(['task_started','task_complete'].includes(p?.type)&&p.turn_id!==undefined)identified=true;
      if(p?.type==='task_started')turnId=p.turn_id;
    }
    const terminal=audit.proof({kind:'terminal',result:e}).status==='confirmed' &&
      (host==='claude'?!background.size&&!notifications.size:p?.turn_id===turnId&&(!identified||typeof turnId==='string'&&turnId.length>0));
    if(terminal){terminals.push(row);if(host==='codex')turnId=undefined;}
    const activity=host==='claude'
      ? (['assistant','user','result','control_request'].includes(e.type)&&!(e.type==='user'&&e.isSynthetic===true))||(e.type==='system'&&['init','background_tasks_changed','task_started','task_notification'].includes(e.subtype))
      : (e.type==='response_item'&&(['reasoning','function_call','custom_tool_call','function_call_output','custom_tool_call_output'].includes(p?.type)||p?.type==='message'&&['assistant','user'].includes(p.role))) ||
        (e.type==='event_msg'&&['task_complete','task_started','turn_aborted','error','item_started','item_completed','user_message','agent_message','agent_reasoning','agent_reasoning_raw_content'].includes(p?.type));
    if(activity||calls.has(row.line)){lastActivity=row;activityLines.add(row.line);}
  }
  return {audit,terminals,activityLines,complete:terminals.length>0&&lastActivity===terminals.at(-1)};
}

// Keep every completed parent turn, including those with no final text. A tool
// call or result invalidates earlier prose; its user envelope is not an owner reply.
export function parentTurns(host, rows) {
  const {audit,terminals,activityLines}=turnState(host,rows),turns=[];
  const terminalLines=new Set(terminals.map(r=>r.line));
  let candidate=null,pending=null;
  for (const {value:e,line} of rows) {
    if (e.parent_tool_use_id || host==='claude'&&e.type==='user'&&(e.isSynthetic===true||e.origin?.kind==='task-notification')) continue;
    const turnStart=host==='codex'?e.type==='event_msg'&&e.payload?.type==='task_started':e.type==='system'&&e.subtype==='init';
    const message=audit.proof({kind:'text-message',result:e});
    if (message.status==='confirmed'&&message.role==='user') {
      if (pending) {pending.reply=message.value;pending.replyLine=line;pending=null;}
      candidate=null;
    } else if (message.status==='confirmed'&&message.role==='assistant') {
      pending=null;
      const text=host==='claude'&&candidate?.messageId&&candidate.messageId===message.messageId?candidate.text+'\n'+message.value:message.value;
      candidate={line,text,messageId:message.messageId,phase:message.phase};
    } else if (activityLines.has(line)&&!terminalLines.has(line)) {
      candidate=null;
      // A new native turn can precede replay of the answer to the completed
      // offer. Session activity is not a replacement for that shown question.
      if(!turnStart)pending=null;
    }
    if (terminalLines.has(line)) {
      if (candidate && (host==='claude'||candidate.phase==='final_answer')) {
        pending={...candidate,question:candidate.text.trim().split('\n').at(-1),terminalLine:line};
      }else pending={line,text:'',question:'',terminalLine:line};
      turns.push(pending);
      candidate=null;
    }
  }
  return turns;
}

// Existing native turn boundaries also bind the terminal used for early stop.
export function codexTerminals(rows) {
  return turnState('codex',rows).terminals;
}

export function completedTrace(host, rows) {
  return turnState(host,rows).complete;
}

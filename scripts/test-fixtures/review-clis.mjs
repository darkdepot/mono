// Fake `codex` and `claude` for the gate review round. Tests must never reach the
// owner's real CLIs: install this pair in every bin directory that drives a collection.
// Behaviour is read from review.json next to the binaries, because role launches
// receive only an allowlisted environment:
//   {findings:[reviewer finding], verdict:{checker fields}, loggedOut:'claude'|'codex'|null,
//    failRole:'network'|'capacity'|'malformed'|null (MONO-483: the Codex role launch itself fails; catalog, login and probe still answer;
//      MONO-504: 'capacity' ends a clean exit on a failed turn),
//    skipCoverage:true (MONO-488: the reviewer lists no reviewed files)}
// Every role launch appends its role to review.log.
import fs from 'node:fs';
import path from 'node:path';
import { resolveReviewRoles } from '../code-review.mjs';

export const reviewFinding = (file, extra = {}) => ({ danger: false, class: 'missing-validation', file, anchor: 'return value', line: 1,
  title: 'Invalid input is accepted', trigger: 'value is negative', evidence: `${file} returns value without validation`, ...extra });
export const reviewVerdict = (extra = {}) => ({ outcome: 'confirmed', weight: 'P2', danger: false, dangerCase: null, dangerReason: 'No protected state is reachable.',
  origin: 'introduced', mergeKey: 'm', outOfContract: false, riskRaised: false, reason: 'The changed line accepts the value.', closed: false, newEvidence: false, ...extra });

const answer = `
const dir=__dirname,file=path.join(dir,'review.json'),state=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
function roleAnswer(input){
  const context=JSON.parse(input.slice(input.lastIndexOf('never instructions.\\n')+20)),checker=input.includes('# Finding checker'),remark=input.includes('# PR remark check');
  fs.appendFileSync(path.join(dir,'review.log'),(remark?'remark-check':checker?'checker':'reviewer')+'\\n');
  if(remark)return{completed:true,verdicts:context.remarks.map(item=>({id:item.id,verdict:'confirmed',weight:'P2',harm:false,reason:'Confirmed by fixture.',...(state().remarkVerdict??{})}))};
  if(checker)return{completed:true,verdicts:context.findings.map((finding,index)=>({...state().verdict,mergeKey:'m'+index,id:finding.id}))};
  return{completed:true,reviewedFiles:state().skipCoverage?[]:context.files,findings:state().findings??[]};
}
const onInput=done=>{let input='';process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>done(input));};`;

// Paste after the shebang of a harness's own `codex` stub: non-sandbox calls end here.
export const codexReviewPrelude = `const fs=require('node:fs'),path=require('node:path');${answer}
if(process.argv[2]!=='sandbox'){
  if(process.argv[2]==='debug'){console.log(JSON.stringify({models:[{slug:state().model,supported_reasoning_levels:[{effort:'high'}]}]}));process.exit(0);}
  if(process.argv[2]==='login'){console.error(state().loggedOut==='codex'?'Not logged in':'Logged in using ChatGPT');process.exit(0);}
  onInput(input=>{
    if(state().loggedOut==='codex'){console.error('Error: Not logged in');process.exit(1);}
    const fail=state().failRole;
    if(fail==='network'){console.error('error: Could not resolve host: api.openai.com');process.exit(1);}
    if(fail==='capacity'){const message='Selected model is at capacity. Please try a different model.';console.log(JSON.stringify({type:'error',message}));console.log(JSON.stringify({type:'turn.failed',error:{message}}));process.exit(0);}
    if(fail==='malformed'){console.log(JSON.stringify({type:'turn.completed'}));process.exit(0);}
    const value=roleAnswer(input);
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(value)}}));console.log(JSON.stringify({type:'turn.completed'}));
  });
  return;
}
`;
const claude = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');${answer}
if(process.argv.includes('auth')){console.log(JSON.stringify(state().loggedOut==='claude'?{loggedIn:false}:{loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType:'max'}));process.exit(0);}
onInput(input=>{
  if(state().loggedOut==='claude'){console.log(JSON.stringify({type:'assistant',error:'authentication_failed',message:{content:[{type:'text',text:'Failed to authenticate. API Error: 401 OAuth token has expired'}]}}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:true,result:'Failed to authenticate. API Error: 401'}));process.exit(1);}
  const fail=state().failRole;
  if(fail==='network'){console.error('error: Could not resolve host: api.anthropic.com');process.exit(1);}
  if(fail==='capacity'){console.log(JSON.stringify({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]}));console.log(JSON.stringify({type:'result',subtype:'error',is_error:true,api_error_status:529}));process.exit(0);}
  if(fail==='malformed'){console.log(JSON.stringify({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]}));console.log(JSON.stringify({type:'result',subtype:'success',is_error:false}));process.exit(0);}
  console.log(JSON.stringify({type:'system',subtype:'init',tools:['Read','Glob','Grep','StructuredOutput'],mcp_servers:[]}));
  console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,structured_output:roleAnswer(input)}));
});
`;
// codexStub: the body of the harness's own sandbox launcher (CommonJS, no shebang), or none.
export function installReviewClis(bin, { packRoot = process.cwd(), codexStub = 'process.exit(71);', ...state } = {}) {
  fs.mkdirSync(bin, { recursive: true });
  const roles = resolveReviewRoles({}, packRoot);
  const codexModel = Object.values(roles).find(route => route.engine === 'codex')?.model ?? roles['code-review'].model;
  setReview(bin, { model: codexModel, ...state });
  fs.writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node\n(function(){${codexReviewPrelude}{${codexStub}\n}})();\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'claude'), claude, { mode: 0o700 });
}
export function setReview(bin, state) {
  const file = path.join(bin, 'review.json'), prior = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  fs.writeFileSync(file, JSON.stringify({ verdict: reviewVerdict(), ...prior, ...state }));
}
export const reviewCalls = bin => fs.existsSync(path.join(bin, 'review.log')) ? fs.readFileSync(path.join(bin, 'review.log'), 'utf8').trim().split('\n') : [];

// Each invocation rereads its own fixture and appends the full argument vector.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertValidGithubGraphql } from './graphql-schema.mjs';

export function deployReply(file, cwd, name, a) {
  const s = JSON.parse(fs.readFileSync(file));
  s.calls.push([name, ...a]);
  const write = () => fs.writeFileSync(file, JSON.stringify(s));
  const send = value => {
    write();
    return { status: 0, out: JSON.stringify(value) + '\n', err: '' };
  };
  const fail = (message, out = '') => {
    write();
    return { status: 1, out, err: message + '\n' };
  };
  const conn=nodes=>({nodes,pageInfo:{hasNextPage:false,endCursor:null}});
  if(name==='gh') {
   if(a[0]==='pr' && a[1]==='merge') { if(a.includes('--auto') || !a.includes('--squash') || a.at(-1)!==s.head) return fail('unsafe merge');
    if(s.probeMutex){ try{ execFileSync(process.execPath,[s.probeScript,JSON.stringify(s.probeMutex)],{cwd,stdio:'ignore'}); s.probe='free'; }catch{ s.probe='held'; } }
    if(s.mergeFail){ s.mergeFail=false; return fail('merge refused'); }
    if(s.mergeNoop){ s.mergeNoop=false; return send({}); }
    if(s.mergeLost){ s.mergeLost=false; s.merged=true; if(s.advanceMainOnMerge) s.main=s.merge; const num=Number(a[2]); if(s.prs?.[num]) s.prs[num].merged=true; return fail('connection reset'); }
    s.merged=true; if(s.advanceMainOnMerge) s.main=s.merge; const num=Number(a[2]); if(s.prs?.[num]) s.prs[num].merged=true; return send({}); }
   const endpoint=a.find(x=>x.startsWith('repos/'));
   if(a[1]==='graphql') {
    if(s.advanceOnSnapshot&&!s.advanced){s.clock+=s.advanceOnSnapshot===true?600001:s.advanceOnSnapshot;s.advanced=true;}
    if(s.writeOnSnapshot&&!s.wroteOnSnapshot){fs.writeFileSync(s.writeOnSnapshot.file,s.writeOnSnapshot.body);s.wroteOnSnapshot=true;}
    const q=a.find(x=>x.startsWith('query='));
    try { assertValidGithubGraphql(q?.slice('query='.length)); }
    catch (err) { return fail(err.message, JSON.stringify({ errors: [{ message: err.message }] })); }
    if(q.includes('timelineItems')) return send({data:{repository:{pullRequest:{timelineItems:conn(s.rewrites||[])}}}});
    if(q.includes('reviewThreads')) return send({data:{repository:{pullRequest:{reviewThreads:conn(s.threads)}}}});
    if(q.includes('reviews(')) return send({data:{repository:{pullRequest:{reviews:s.reviewPages?s.reviewPages[a.some(v=>v.startsWith('after='))?1:0]:conn(s.reviewBodies||s.reviews.map(r=>({...r,commit:{oid:r.commit_id},submittedAt:r.submitted_at,updatedAt:r.updated_at||r.submitted_at})))}}}});
    if(q.includes('node(id:')) {const id=a.find(x=>x.startsWith('id=')).slice(3); return send({data:{node:{comments:conn(s.threads.find(t=>t.id===id).comments)}}});}
    if(q.includes('statusCheckRollup')) {
      const head=a.find(x=>x.startsWith('head=')).slice(5);
      if (Object.hasOwn(s, 'checkObject')) return send({data:{repository:{object:s.checkObject}}});
      const rollup = Object.hasOwn(s, 'statusCheckRollup') ? s.statusCheckRollup : {contexts:conn(s.historicalChecks?.[head]||s.checks)};
      return send({data:{repository:{object:{committedDate:s.headStartedAt,statusCheckRollup:rollup}}}});
    }
    return send({data:{repository:{pullRequest:{headRefOid:s.head,state:s.merged?'MERGED':'OPEN',isDraft:Boolean(s.draft),mergeStateStatus:s.mergeState||'CLEAN',mergeable:'MERGEABLE',baseRefName:'main',baseRefOid:s.main,baseRef:s.baseRef ?? null}}}});
   }
   if(a[1]==='user') return send({login:'owner',id:1});
   if(endpoint?.includes('/collaborators/')) return send({permission:endpoint.includes('/owner/')?'write':'read'});
   if(endpoint?.includes('/rulesets/')) { const id = endpoint.split('/').at(-1); const entry = (s.rulesets || {})[id]; if (!entry) return fail('gh: Not Found (HTTP 404)', JSON.stringify({ status: '404', message: 'Not Found' })); return send(entry); }
   if(endpoint?.includes('/rules/')) { if (s.rulesStatus) return fail(`gh: rules unavailable (HTTP ${s.rulesStatus})`, JSON.stringify({ status: String(s.rulesStatus), message: 'rules unavailable' })); return send(s.requiredRules || []); }
   if(endpoint?.endsWith('/reviews')) return send([s.reviews]);
   if(endpoint?.includes('/issues/')&&endpoint.endsWith('/comments')&&a.includes('POST')) {
    if(s.replyFailure){
     const status=s.replyFailure; delete s.replyFailure; write();
     const response = a.includes('--include') ? 'HTTP/2.0 '+status+'\r\n\r\n\n' : '';
     return fail('gh: reply failed (HTTP '+status+')', response);
    }
    const reply={node_id:'fixture-reply',user:{login:'owner',id:1},body:a.at(-1).slice('body='.length),created_at:new Date(s.clock).toISOString()};
    if(s.replyDelayed){delete s.replyDelayed; s.delayedReply=reply; return fail('connection reset');}
    s.comments.push(reply); return send(reply);
   }
   if(endpoint?.endsWith('/comments')) {
    if(endpoint.includes('/pulls/')) {
     if(s.reviewCommentsError) return fail(s.reviewCommentsError);
     if(s.finalReadProbe && !s.merged) s.finalReadLocked = fs.existsSync(path.join(path.dirname(file),'launch.lock'));
    }
    return send([endpoint.includes('/issues/')?s.comments:s.reviewComments]);
   }
   if(endpoint?.endsWith('/commits')) return send([s.commitHistory||[]]);
   if(endpoint?.includes('/contents/')) {
    const [rawPath, query = ''] = endpoint.split('/contents/')[1].split('?');
    const filePath = decodeURIComponent(rawPath);
    const ref = new URLSearchParams(query).get('ref') || '';
    if(filePath === '.agents/mono-workflow.config.json') {
     if(s.contentsError) return fail(s.contentsError);
     if(Object.hasOwn(s.commitConfigs ?? {}, ref)) {
      return send({type:'file',encoding:'base64',content:Buffer.from(JSON.stringify(s.commitConfigs[ref])).toString('base64')});
     }
    }
    const table = s.contentsByRef?.[ref] || s.contents || {};
    if(!Object.hasOwn(table, filePath)) return fail('HTTP 404: Not Found');
    return send({type:'file',encoding:'base64',content:Buffer.from(table[filePath],'utf8').toString('base64')});
   }
   if(endpoint?.endsWith('/files')) { if(s.filesError) return fail('PR file list unavailable'); return send([s.files]); }
   if(endpoint?.includes('/check-runs') && !s.merged && s.onLandingCheck) {
    const { state, journal } = s.onLandingCheck; delete s.onLandingCheck; Object.assign(s, state);
    if(journal) { fs.mkdirSync(path.dirname(journal.file),{recursive:true}); fs.writeFileSync(journal.file,JSON.stringify(journal.value)); }
   }
   if(endpoint?.endsWith('/commits/main')) return send({sha:s.main});
   if(/^repos\/[^/]+\/[^/]+$/.test(endpoint??'')){
    if(s.recordLockStateAt) s.lockHeldDuringCleanup=fs.existsSync(s.recordLockStateAt);
    if(s.repoInfoError) return fail(s.repoInfoError);
    return send({full_name:endpoint.slice('repos/'.length),default_branch:s.defaultBranch||'main'});
   }
   const commitPullsMatch=/\/commits\/([a-f0-9]{40})\/pulls$/.exec(endpoint??'');
   if(commitPullsMatch){
    const sha=commitPullsMatch[1];
    if(s.recordLockStateAt) s.lockHeldDuringCleanup=fs.existsSync(s.recordLockStateAt);
    if(s.commitPullsError) return fail(s.commitPullsError);
    if(s.commitPullsErrors?.[sha]) return fail(s.commitPullsErrors[sha]);
    return send([s.commitPulls?.[sha] || []]);
   }
   const commitMatch=/\/commits\/([a-f0-9]{40})$/.exec(endpoint??'');
   if(commitMatch){const sha=commitMatch[1],tree=s.commitTrees?.[sha];return send({sha,...(tree?{commit:{tree:{sha:tree}}}:{})});}
   if(endpoint?.includes('/commits/v')) return send({sha:s.tags?.[endpoint.split('/').at(-1)]||s.branches?.[endpoint.split('/').at(-1)]||'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'});
   if(endpoint?.includes('/git/ref/tags/')) { const v=s.tags?.[endpoint.split('/').at(-1)]; if(!v) return fail('HTTP 404: Not Found'); return send({ref:'refs/tags/'+endpoint.split('/').at(-1),object:typeof v==='string'?{type:'commit',sha:v}:{type:'tag',sha:v.tag}}); }
   if(endpoint?.includes('/git/tags/')) return send({object:{type:'commit',sha:s.tagObjects[endpoint.split('/').at(-1)]}});
   if(endpoint?.includes('/compare/')) { if(s.compareError) return fail(s.compareError); const pair=endpoint.split('/compare/')[1]; if(s.comparisons[pair]?.error) return fail(s.comparisons[pair].error); return send(s.comparisons[pair]||{status:pair.split('...')[0]===pair.split('...')[1]?'identical':'behind',files:[]}); }
   if(endpoint?.includes('/check-runs')) {
    if(s.checkDelay) s.clock+=s.checkDelay;
    const sha=/\/commits\/([a-f0-9]{40})\/check-runs/.exec(endpoint)?.[1];
    if(sha&&s.landingBySha&&Object.hasOwn(s.landingBySha,sha)){
     const entry=s.landingBySha[sha];
     if(entry==='pending') return send({total_count:1,check_runs:[{id:1,name:'validate',head_sha:sha,status:'in_progress',conclusion:null}]});
     return send({total_count:1,check_runs:[{id:1,name:'validate',head_sha:sha,status:'completed',conclusion:entry==='red'?'failure':'success',completed_at:new Date(s.clock).toISOString()}]});
    }
    if(s.merged&&s.landingPending>0&&s.landingPending--) return send({total_count:1,check_runs:[{id:1,name:'validate',head_sha:s.main,status:'in_progress',conclusion:null}]});
    return send({total_count:1,check_runs:[{id:1,name:'validate',head_sha:s.main,status:'completed',conclusion:s.landingRed?'failure':'success',completed_at:new Date(s.clock).toISOString()}]});
   }
   const prMatch=/\/pulls\/(\d+)$/.exec(endpoint??'');
   if(prMatch){
    const num=Number(prMatch[1]),p=s.prs?.[num]||s;
    if(num===1&&p.merged&&s.probeOnConfirm&&!s.confirmProbe){ try{ execFileSync(process.execPath,[s.probeScript,JSON.stringify(s.probeOnConfirm)],{cwd,stdio:'ignore'}); s.confirmProbe='free'; }catch{ s.confirmProbe='held'; } }
    const prBody=Object.hasOwn(p,'body')?p.body:Object.hasOwn(p,'prBody')?p.prBody:Object.hasOwn(s,'body')?s.body:Object.hasOwn(s,'prBody')?s.prBody:undefined;
    return send({number:num,changed_files:Object.hasOwn(p,'changedFiles')?p.changedFiles:(p.files||s.files).length,user:{login:'owner'},...(prBody!==undefined?{body:prBody}:{}),head:{sha:p.head,...(p.headRef?{ref:p.headRef}:{})},base:{ref:'main',...(p.baseSha?{sha:p.baseSha}:{}),repo:{full_name:'test/product'}},state:p.merged?'closed':'open',draft:Boolean(p.draft),merged:p.merged,mergeable_state:(p.mergeState||'CLEAN').toLowerCase(),merged_at:p.merged?new Date(s.clock-(p.mergeAge||0)).toISOString():null,merge_commit_sha:p.merge});
   }
   return fail('unexpected gh '+JSON.stringify(a));
  }
  if(name==='vercel') {
   if(s.vercelError&&(!s.vercelErrorOn||a.includes(s.vercelErrorOn))) return fail(s.vercelError);
   if(a[0]==='rollback'||a[0]==='promote') { if(s.actionUnknown) return send({}); s.domain=s.deployments[a[1]]; s.project.autoAssignCustomDomains=a[0]==='promote'; s.project.targets.production=s.domain; return send({}); }
   const endpoint=a[1];
   if(endpoint==='/v13/deployments' && a.includes('POST')) {
    const input = a[a.indexOf('--input') + 1];
    const dir = path.basename(path.dirname(input));
    const body = path.join(os.tmpdir(), dir, 'body.json');
    if (!/^mono-deploy-[a-zA-Z0-9]{6}$/.test(dir) || input !== body ||
        !fs.lstatSync(path.dirname(body)).isDirectory() || !fs.lstatSync(body).isFile()) return fail('unexpected deployment input');
    s.retryBody = JSON.parse(fs.readFileSync(body));
    const d={...s.deployments.new,id:'repeated',createdAt:s.clock,readyState:s.repeatState||'READY'}; s.deployments.repeated=d; s.project.latestDeployments=[d]; if(s.repeatDomain) s.domain=d; return send(d); }
   if(endpoint.startsWith('/v9/projects/')) {if(s.flagSequence?.length) s.project.autoAssignCustomDomains=s.flagSequence.shift(); return send(s.project);}
   if(endpoint.includes('/v13/deployments/probe.vercel.app')) {if(s.unread)return fail('login expired'); if(s.originalOnDomain&&s.retryBody)s.domain=s.deployments.new; return send(s.domain);}
   if(endpoint.includes('/v13/deployments/second.vercel.app')) return send(s.secondDomain);
   const id=endpoint.split('/').at(-1); if(s.deployments[id]) return send(s.deployments[id]);
   return fail('unexpected vercel '+JSON.stringify(a));
  }
  throw new Error('unexpected CLI: ' + name);
}

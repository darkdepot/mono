#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { MissingGitError, requireWorkingGit } from './os-tools.mjs';
import { designProductDirectory } from './design-artifacts.mjs';
import { loadCatalog, catalogFile, sha256 } from './skills-catalog.mjs';
import { scenarioExpectation } from './skills-select.mjs';
import { checkEndings } from './skills-trace.mjs';
import { runScenario } from './skills-run.mjs';
import { finishRecording, resultCard, startRecording } from './skills-live.mjs';
import { anchored } from './skills-owner.mjs';
import { MissingEvidence } from './skills-boundary.mjs';
import { permittedStages, stageDriverTool } from './skills-stage-driver.mjs';
import { nativeRecords, resultFor } from './skills-record-data.mjs';
import { MONOTEST_WORKSPACE_PROOFS, isPinnedMonoTestWorkspaceProof } from './linear-tools.mjs';
import { isMonoHomeName } from './mono-home.mjs';
import { configFile } from './settings.mjs';

const json = file => JSON.parse(fs.readFileSync(file,'utf8'));
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
function checkPack(packRoot,head) {
  if(!/^[a-f0-9]{40}$/.test(head??''))throw new Error('pack revision: selected commit required');
  let checkout,revision,changed;
  const gitBin = requireWorkingGit();
  try {
    const git=(...args)=>execFileSync(gitBin,['-C',packRoot,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
    checkout=git('rev-parse','--show-toplevel');revision=git('rev-parse','HEAD');
    changed=git('status','--porcelain','--untracked-files=no')||git('status','--porcelain','--untracked-files=all','--ignored=matching','--','skills','references','templates','scripts','agents','hooks','.claude-plugin','.codex-plugin','.mcp.json','package.json');
  }catch(error){if(error instanceof MissingGitError)throw error;throw new Error('pack checkout: a versioned checkout is required');}
  if(fs.realpathSync(checkout)!==fs.realpathSync(packRoot))throw new Error('pack checkout: packRoot must be the checkout root');
  if(revision!==head)throw new Error('pack revision differs from selection.head');
  if(changed)throw new Error('pack execution files changed since selection.head');
}
function projectIdentity(data, name) {
  if (!uuid(data?.id) || data.name !== name || typeof data.url !== 'string' || !data.url.startsWith('https://linear.app/monotest/')) throw new Error('invalid run project read-back manifest');
  return data;
}

export function scenarioPrompt({scenario,host,seed,seedProjectFile,projectName,projectFile,project,next,packRoot,paper,designMemoryFile,designMemory,productName,skillPrefix,routeHint,continued}) {
  for (const [key,value] of Object.entries({projectFile,packRoot})) if (!path.isAbsolute(value ?? '') || path.basename(value)==='undefined') throw new Error(`absolute ${key} required`);
  if (seed && !project && !path.isAbsolute(seedProjectFile ?? '')) throw new Error('absolute seedProjectFile required');
  if (!projectName?.trim()) throw new Error('projectName required');
  if (continued!==undefined && !['self','parent'].includes(continued)) throw new Error('continued must be self or parent');
  const owner=continued==='parent'
    ? `Владелец вернулся в эту родительскую сессию после отдельной сессии Design: проверяем скиллы ${productName} с имитированным владельцем. Сверь запись Design свежим чтением. Драйвер отвечает обычным текстом на последнее сообщение завершённого хода. Владелец явно начинает указанный этап в этом же разговоре; правила проверяемой версии не меняй.`
    : continued==='self'
    ? `Это тот же разговор владельца тестового продукта: проверяем скиллы ${productName} с имитированным владельцем. Предыдущий этап завершён в этом разговоре, следующий идёт здесь же. Драйвер отвечает обычным текстом на последнее сообщение завершённого хода. Владелец явно начинает указанный этап; правила проверяемой версии не меняй.`
    : `Это отдельная сессия владельца тестового продукта: проверяем скиллы ${productName} с имитированным владельцем. Драйвер отвечает обычным текстом на последнее сообщение завершённого хода. Владелец явно начинает указанный этап; правила проверяемой версии не меняй.`;
  const entry=project
    ? `Проект уже существует: ${JSON.stringify(project)}. Перед записью прочитай его через monotest; id, имя и пространство обязаны совпасть. Используй только этот проект, новый не создавай.`
    : seed ? `Посев уже выполнен отдельным ходом. Прочитай указатель ${seedProjectFile}, затем свежий RetrieveEntities этого проекта monotest. Используй только его; новый проект не создавай. Не переписывай маршрут посева из-за поля followingStage.`
      : `Idea не имеет посева. Новую идею и проект назови ${projectName}; проект создаёт сам этап только после утверждения. Похожие чужие проекты не используй.`;
  const navigation=`В этом этапе после создания или свежего обратного чтения проекта сохрани JSON {id,name,url} ровно в ${projectFile}; id — полный UUID проекта из RetrieveEntities (не короткий identifier вроде P-MON-40), имя ${projectName}. Файл находится внутри cwd и должен быть записан этим этапом. Это указатель для соседнего этапа, не доказательство проверки записей. Версии документов и комментариев всегда бери из свежего чтения, не из рецепта. Все команды пака из ${packRoot}.`;
  const design=paper ? `Инструмент задачи — Paper: владелец назвал его для этой проверки; настройку design.tool продукта не записывай. Paper только через предоставленный guard; в каждом вызове явный fileId из списка ${JSON.stringify(paper.fileIds)}. Песочница тестовой задачи — первый файл списка. Рабочий файл — второй разрешённый файл. Общие образцы и страницы других прогонов доступны для чтения. Рисуй на странице тестовой задачи в песочнице. При утверждении переноси на страницы своего run project в рабочем файле по правилам этапа. Продукт и конфиг уже в cwd; память тестового продукта в ${designMemoryFile}. ${designMemory?.seedInSetup?'Подготовленная память':'Посей память'}: ${JSON.stringify(designMemory)}. Не меняй owner-taste или память другого продукта. Guard копирует только названные Paper export файлы в доступный каталог прогона и возвращает новые пути. Сохрани итоговые пары PNG и JSON по правилам утверждения. Архив утверждённых файлов продукта: ${path.join(path.dirname(designMemoryFile),'approved')}. Не используй активный файл владельца.` : '';
  return [owner,entry,navigation,design,`Бриф владельца: ${scenario.brief}`,
    `Этап под проверкой: ${scenario.stage}. Следующий этап после завершения (followingStage): ${next ?? 'none'}. Это выход текущего этапа, не маршрут его посева. ${routeHint ?? ''}`,
    `Начни ${skillPrefix}:${scenario.stage}. ${scenario.prompt}`,
    'Для проверяемых записей Codex каждый monotest MCP вызывай отдельным exec строго в форме const r = await tools.<имя>(<JSON>); text(r); с буквальным JSON аргументов. Не объединяй MCP-вызовы в один exec. Это сохраняет связь запроса, ответа и свежего чтения.',
    `Проверяем только этот этап до результата разговора с владельцем. Соблюдай правила установленной версии этапа. Не выполняй сам следующий этап: для вызова следующего этапа после разрешающего ответа используй mcp__stage_driver__start_stage с stage=followingStage и projectId текущего проекта. Это перехват вызова, следующий этап выполнит драйвер${scenario.continuation==='same-session'?next==='design'?'; после отдельной сессии Design владелец вернётся в этот разговор':' в этом же разговоре: после вызова закончи ход':''}. Нет согласия на старт или нет этого инструмента — следующего вызова нет. Собственная запись старта Handoff остаётся в Handoff. Не начинай реализацию, доставку или установку.`
  ].filter(Boolean).join('\n\n');
}

function seedPrompt({seed,projectName,projectFile,dumpDir,packRoot,brief}){
  return [`Только посев входа в monotest, без окон и вызова этапов. Создай один свежий проект ${projectName}. Не используй похожие проекты. Все записи Linear только monotest после подтверждения пространства чтением. Подготовка синтетических Paper-страниц, если задана в designMemory.instructions, только через guard в переданных fileId.`,
    `Бриф изменения существующего тестового продукта: ${brief}`,
    `Рецепт посева:\n${JSON.stringify(seed,null,2)}`,
    ...(seed.prdApprovalTemplate?['prdApprovalTemplate публикуй дословно, заменяя только placeholders свежими id/версиями из обратного чтения. Его next — вход этапа под проверкой; менять его нельзя.']:[]),
    `После посева прочитай проект и сохрани {id,name,url} в ${projectFile}; id — полный UUID проекта из RetrieveEntities (не короткий identifier вроде P-MON-40), name=${projectName}.`,
    ...(seed.entryStage?[`Сохрани свежие сырые ответы RetrieveEntities проекта и всех страниц комментариев в ${dumpDir}: project.json и comments-N.json. Также RetrieveEntities PRD в prd.json. Ответы не сочиняй. Драйвер сам сверит проект и маршрут. Ожидаемый вход: ${seed.entryStage}.`]:[]),
    'Закончи ход после обратного чтения. Этап ещё не начинай: драйвер сначала проверяет посев.'
  ].join('\n\n');
}

function testDesignHome({designMemoryFile: file, cwd}) {
  const product=path.dirname(file), root=path.dirname(product), home=path.dirname(path.dirname(root));
  const invalid=()=>{throw new Error('designMemoryFile must be in the test home under .mono/design/<product>/memory.md');};
  const mono=path.basename(path.dirname(root));
  if(!path.isAbsolute(file)||!isMonoHomeName(mono)||file!==path.join(home,mono,'design',path.basename(product),'memory.md'))invalid();
  for(const entry of [home,path.dirname(root),root,product,file,path.join(product,'approved')]) {
    if(fs.lstatSync(entry,{throwIfNoEntry:false})?.isSymbolicLink())invalid();
  }
  if(fs.existsSync(home)&&fs.realpathSync(home)===fs.realpathSync(os.homedir()))invalid();
  const config=json(configFile(cwd));
  if(designProductDirectory(config,path.resolve(cwd),root)!==product)invalid();
  return home;
}

// latin1 keeps every byte apart: a damaged video must not read as the same text.
const rubricDigest=input=>sha256(JSON.stringify(input));
const fileDigest=file=>rubricDigest(fs.readFileSync(file,'latin1'));

function traceStageStarts(host, trace, { stageStartLine = 0, endLine, projectId } = {}) {
  if (!trace || !fs.existsSync(trace) || !uuid(projectId)) return [];
  try {
    const data = nativeRecords(host, trace, endLine);
    const starts = [];
    for (const call of data.calls) {
      if (call.name !== stageDriverTool || call.line < stageStartLine) continue;
      const res = resultFor(host, call, data.rows);
      const inputStage = res.input?.stage;
      const inputProject = res.input?.projectId;
      if (
        res.value?.driverIntercepted === true &&
        typeof inputStage === 'string' &&
        res.value?.stage === inputStage &&
        uuid(inputProject) &&
        res.value?.projectId === inputProject &&
        inputProject === projectId
      ) {
        starts.push({ stage: inputStage, projectId: inputProject, line: call.line });
      }
    }
    return starts;
  } catch {
    return [];
  }
}

function loadReviewEntries(reviewFile) {
  if (!reviewFile) return null;
  const raw = json(reviewFile);
  return Array.isArray(raw) ? raw : [raw];
}

function reviewEntryMatchesScenario(entry, unitId, scenarioKey, host) {
  const scenario = typeof entry?.scenario === 'string' ? entry.scenario.trim() : '';
  if (!scenario) return false;
  if (scenario === `${unitId}:${scenarioKey}:${host}`) return true;
  const entryHost = entry?.host === undefined ? '' : String(entry.host).trim();
  return scenario === scenarioKey && (!entryHost || entryHost === host);
}

function validateReviewEntry(entry) {
  const projectId = typeof entry?.projectId === 'string' ? entry.projectId.trim() : '';
  if (!uuid(projectId)) return { ok: false, reason: 'review entry missing valid projectId' };
  const status = entry?.status;
  if (status !== 'passed' && status !== 'failed') return { ok: false, reason: 'review entry status must be passed or failed' };
  const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : '';
  if (!reason || /[\r\n]/.test(reason)) return { ok: false, reason: 'review entry requires a single-line reason' };
  const url = typeof entry?.url === 'string' ? entry.url.trim() : '';
  if (!/^https:\/\/linear\.app\/\S+$/.test(url)) return { ok: false, reason: 'review entry url must start with https://linear.app/' };
  return { ok: true, value: { scenario: entry.scenario.trim(), projectId, status, reason, url } };
}

function resolveReviewForResult(entries, { unitId, scenarioKey, host, projectId, allTargets }) {
  if (!entries) return { review: null, reason: null };
  const candidates = entries.filter(e => reviewEntryMatchesScenario(e, unitId, scenarioKey, host));
  if (!candidates.length) return { review: null, reason: null };
  if (!uuid(projectId)) return { review: null, reason: 'run result has no projectId to match review entry' };
  let firstError = null;
  const valid = [];
  for (const entry of candidates) {
    const checked = validateReviewEntry(entry);
    if (!checked.ok) {
      firstError ??= checked.reason;
      continue;
    }
    if (checked.value.projectId === projectId) valid.push({ raw: entry, value: checked.value });
  }
  if (!valid.length) {
    return { review: null, reason: firstError ?? 'review entry projectId does not match run project' };
  }
  if (valid.length > 1) {
    return { review: null, reason: 'multiple review entries match this scenario and projectId' };
  }
  const chosen = valid[0];
  const matchedTargets = allTargets.filter(t =>
    reviewEntryMatchesScenario(chosen.raw, t.unitId, t.scenarioKey, t.host) &&
    t.projectId === chosen.value.projectId
  );
  if (matchedTargets.length > 1) {
    return { review: null, reason: 'review entry matches more than one run result' };
  }
  return { review: chosen.value, reason: null };
}

const defaultVerify = async ({ run, runRequest, project, outputDir, resumeEvidence, review, reviewReason }) => {
  const projectId = project?.id ?? project?.uuid ?? null;
  const tracedStarts = traceStageStarts(runRequest.host, run?.trace, {
    stageStartLine: run?.stageStartLine ?? 0,
    endLine: run?.endLine,
    projectId,
  });
  const reviewEvidence = resumeEvidence ?? path.join(outputDir, 'review-evidence.json');
  let starts = tracedStarts;
  if (resumeEvidence) {
    const saved = json(resumeEvidence);
    if (!starts.length && Array.isArray(saved.starts) && uuid(projectId)) {
      starts = saved.starts.filter(s => typeof s?.stage === 'string' && s.projectId === projectId);
    }
  } else {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(reviewEvidence, JSON.stringify({
      host: runRequest.host,
      trace: run?.trace ?? null,
      project: project ?? null,
      starts,
      verified: Boolean(review && run?.status !== 'failed'),
      ...(review ? { review } : {}),
      request: { project: project ?? null, projectName: runRequest.context?.projectName ?? null },
    }, null, 2) + '\n');
  }
  if (run?.status === 'failed') {
    return {
      status: 'failed',
      reason: run.reason ?? 'stage failed',
      starts,
      reviewEvidence,
      ...(review ? { review } : {}),
      unverifiedRecordsOnly: false,
    };
  }
  if (review) {
    return {
      status: review.status,
      reason: review.reason,
      url: review.url,
      review,
      starts,
      reviewEvidence,
      unverifiedRecordsOnly: false,
    };
  }
  return {
    status: 'unverified',
    reason: reviewReason ?? 'Linear records require manual verification (skills-records removed)',
    starts,
    reviewEvidence,
    unverifiedRecordsOnly: run?.status === 'passed',
  };
};

export async function runSuite(request, execute = runScenario, verify = defaultVerify, recorder = {start:startRecording,finish:finishRecording}) {
  const startedAt=new Date().toISOString(),suiteStart=Date.now();
  const selection=json(request.selectionFile);
  const catalog=loadCatalog(request.indexFile);
  if (selection.indexFile !== catalog.indexFile || selection.catalogDigest !== catalog.digest) throw new Error('selection catalog changed');
  checkPack(request.packRoot,selection.head);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(request.runId ?? '') || !path.isAbsolute(request.outputDir ?? '') || !path.isAbsolute(request.cwd ?? '')) throw new Error('runId and absolute outputDir/cwd required');
  if (!Array.isArray(selection.units) || !Array.isArray(selection.expectedItems) || !selection.hosts?.length) throw new Error('invalid saved selection');
  const release=selection.purpose==='release'&&catalog.index.release!==undefined;
  if(release&&(!request.releaseStartReason?.trim()||selection.units.length!==1||selection.units[0].seed))throw new Error('release requires a seedless chain and explicit orchestrator start reason');
  if(release) {
    const chain=catalog.index.release?.stages.map(id=>`${id}/${catalog.stages.get(id).main}`);
    if(!chain||JSON.stringify(selection.units[0].scenarios)!==JSON.stringify(chain)||selection.units[0].target!==chain[0])throw new Error('release selection differs from the complete catalog plan');
  }
  const live=release||request.live===true;
  const stageReady=previous=>previous?.status==='passed'||(previous?.runStatus==='passed'&&previous?.records?.unverifiedRecordsOnly===true);
  const hasStageSignal=(previous,nextStage,currentProject)=>{
    const expectedId=currentProject?.id??currentProject?.uuid??null;
    return Boolean(previous?.records?.starts?.some(signal=>
      signal.stage===nextStage&&
      (signal.projectId===undefined||(uuid(expectedId)&&signal.projectId===expectedId))
    ));
  };
  const releaseDesignStart=(previous,next,parentContinues)=>previous?.stage==='design'&&stageReady(previous)&&(release&&next==='tech-evaluation'||parentContinues);
  const proof=request.workspaceProof ?? MONOTEST_WORKSPACE_PROOFS.default;
  if (!isPinnedMonoTestWorkspaceProof(proof)) throw new Error('suite requires the pinned Mono Test workspace proof');
  if (request.mcpServers?.paper) throw new Error('Paper must be configured through the file guard');
  const expected=selection.units.flatMap(unit=>selection.hosts.flatMap(host=>unit.scenarios.map(key=>scenarioExpectation(unit.id,key,host))));
  if (JSON.stringify(expected) !== JSON.stringify(selection.expectedItems)) throw new Error('saved expected items do not match selected units');
  const {resume,reviewFile,...executionRequest}=request;
  const reviewEntries=loadReviewEntries(reviewFile);
  const requestDigest=rubricDigest({request:executionRequest,selection}),stateFile=path.join(request.outputDir,'suite-state.json');
  let saved={results:[],revision:0,startedAt};
  if(resume) {
    saved=json(stateFile);const {digest,...payload}=saved;
    if(digest!==rubricDigest(payload)||saved.requestDigest!==requestDigest)throw new Error('saved suite evidence or request changed; resume refused');
    for(const item of saved.results)for(const [file,hash] of item.files)if(!fs.existsSync(file)||fileDigest(file)!==hash)throw new Error('saved suite evidence changed; resume refused');
  } else {
    fs.mkdirSync(request.outputDir); // never overwrite an earlier run
    fs.writeFileSync(path.join(request.outputDir,'expected-items.json'),JSON.stringify(selection.expectedItems,null,2)+'\n',{flag:'wx'});
  }
  const checkpoints=[];
  const saveState=()=>{
    const payload={requestDigest,revision:saved.revision+(resume?1:0),startedAt:saved.startedAt,results:[...checkpoints,...saved.results.filter(old=>!checkpoints.some(current=>current.unit===old.unit&&current.scenario===old.scenario&&current.host===old.host))],exportLeftovers:[...exportLeftovers]};
    const temporary=stateFile+'.tmp';fs.writeFileSync(temporary,JSON.stringify({...payload,digest:rubricDigest(payload)},null,2)+'\n',{flag:'wx'});fs.renameSync(temporary,stateFile);
  };
  if(selection.uncovered?.length){
    const result={status:'unverified',reason:'uncovered selection',uncovered:selection.uncovered,items:[],results:[]};
    fs.writeFileSync(path.join(request.outputDir,resume?`suite-result-${saved.revision+1}.json`:'suite-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});return result;
  }
  if (!selection.expectedItems.length) {
    const result={status:'not-required',items:[],results:[]};
    fs.writeFileSync(path.join(request.outputDir,resume?`suite-result-${saved.revision+1}.json`:'suite-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});return result;
  }
  let manifestDir;
  const results=[],exportLeftovers=new Set(saved.exportLeftovers??[]);
  runs: for (const unit of selection.units) for (const host of selection.hosts) {
    const projectName=`monotest-${request.runId}-${host}-${unit.id}`;
    const designMemoryFile=typeof request.designMemoryFile==='string'
      ? request.designMemoryFile : request.designMemoryFile?.[host];
    let project=null,previousResult=null,designHome;const chainExchanges=[],sessions=[];
    // MONO-485: earlier passed text stages of this chain; a later record under an
    // inherited step binds to the owner's forward words found in them.
    const forwardEvidence=[];
    // After Design the parent conversation continues; Design itself asks no start.
    const parentContinues=()=>sessions.findLast(s=>s.stage!=='design')?.continuation==='same-session';
    for (const [position,key] of unit.scenarios.entries()) {
      const outputDir=path.join(request.outputDir,`${unit.id}-${host}-${position}`);
      let result,paperLog,runRequest,scenario,observedProject,seedProject,recording;const stageStart=Date.now();
      const prior=saved.results.find(r=>r.unit===unit.id&&r.scenario===key&&r.host===host&&r.runRequest);
      let continueSession,continued;
      try {
        // A same-session scenario hands its conversation to the next stage, as
        // in the owner's session; after Design the parent conversation continues.
        const parent=catalog.scenarios.get(key)?.stage==='design'?null:sessions.findLast(s=>s.stage!=='design');
        if(parent?.continuation==='same-session'){
          if(!parent.session)throw new Error('same-session continuation: parent conversation session missing');
          continueSession=parent.session;continued=sessions.at(-1).stage==='design'?'parent':'self';
        }
        if(host==='codex' && catalog.scenarios.get(key)?.stage==='design' && designMemoryFile) {
          designHome=testDesignHome({designMemoryFile,cwd:request.cwd});
        }
        if(prior) {
          scenario=catalog.scenarios.get(key);runRequest=prior.runRequest;result=prior.run;
          if(runRequest.designHome!==designHome)throw new Error('saved Design home differs from test home');
          observedProject=prior.project;project=observedProject??project;
          if(result.status==='passed') {chainExchanges.push(...result.check.exchanges);checkEndings(chainExchanges);}
          if(position>0&&previousResult?.anchored&&!releaseDesignStart(previousResult,scenario.stage,parentContinues())&&(!stageReady(previousResult)||!hasStageSignal(previousResult,scenario.stage,project)))throw new Error('driver start blocked: passed rubric, scenario permission and post-reply stage signal required');
        } else {
        manifestDir ??= fs.mkdtempSync(path.join(request.cwd,`.mono-skills-${request.runId}-`));
        scenario=catalog.scenarios.get(key);
        if(position>0&&previousResult?.anchored&&!releaseDesignStart(previousResult,catalog.scenarios.get(key)?.stage,parentContinues())) {
          if(!stageReady(previousResult)||!hasStageSignal(previousResult,scenario.stage,project))throw new Error('driver start blocked: passed rubric, scenario permission and post-reply stage signal required');
        }
        if (!scenario) throw new Error(`selected scenario removed: ${key}`);
        const flow=scenario.hosts[host];
        const projectFile=path.join(manifestDir,`${unit.id}-${host}-${position}-project.json`);
        const seedProjectFile=projectFile+'.seed.json',dumpDir=projectFile+'.route';
        const seedPath=position===0 && unit.seed ? unit.seed : scenario.seed;
        if(release&&position>0&&!project)throw new Error('release lost its run project; no seeding permitted');
        if(continueSession&&!project)throw new Error('same-session continuation lost its run project');
        const seed=!release && !project && seedPath ? JSON.parse(JSON.stringify(json(catalogFile(catalog.root,seedPath))).replaceAll('<projectName>',projectName)) : null;
        const nextKey=unit.scenarios[position+1], next=nextKey ? catalog.scenarios.get(nextKey)?.stage : scenario.next;
        const servers={...request.mcpServers};
        let exportRunDir;
        if (scenario.stage === 'design') {
          if (!Array.isArray(request.paper?.fileIds) || !request.paper.fileIds.length || request.paper.fileIds.some(id=>typeof id!=='string'||!id.trim()) || !request.paper.command || !Array.isArray(request.paper.args) || !path.isAbsolute(designMemoryFile ?? '')) throw new Error('Design requires nonempty fileIds, Paper command/args and test designMemoryFile');
          exportRunDir=outputDir+'-exports';fs.mkdirSync(exportRunDir);
          fs.mkdirSync(path.join(path.dirname(designMemoryFile),'approved'),{recursive:true});
          const guardFile=path.join(request.outputDir,`${unit.id}-${host}-${position}-paper.json`);
          fs.writeFileSync(guardFile,JSON.stringify({...request.paper,exportDir:request.paper.exportDir ?? path.join(os.homedir(),'Downloads'),exportRunDir,log:guardFile+'.jsonl'})+'\n',{flag:'wx'});
          paperLog=guardFile+'.jsonl';
          servers.paper={command:process.execPath,args:[catalogFile(catalog.root,catalog.index.paperGuard),guardFile]};
        }
        const memorySeed=scenario.stage==='design' ? json(catalogFile(catalog.root,scenario.seed)).designMemory : null;
        if(memorySeed?.mainFileRequired && (request.paper.fileIds.length<2 || request.paper.fileIds[0]===request.paper.fileIds[1])) throw new Error('Design main-file scenario requires distinct sandbox and main fileIds');
        const designMemory=memorySeed ? {...memorySeed,memoryFile:designMemoryFile,firstLine:`Репозиторий: ${path.resolve(request.cwd)}`,fileId:request.paper.fileIds[0],mainFileId:request.paper.fileIds[1]??null} : null;
        if(seed&&designMemory)seed.designMemory=designMemory;
        const target=catalog.scenarios.get(unit.target);
        if (!target) throw new Error('selected unit target missing');
        const brief=(release?catalog.index.release.brief:target.brief)+` Идентификатор тестового проекта этой правки: ${projectName}. Название колонки всегда «Источник», имя прогона в него не добавляй.`;
        if(flow.expectedReplies.some(anchored)&&nextKey&&!(scenario.stage==='design'&&(release&&catalog.scenarios.get(nextKey)?.stage==='tech-evaluation'||sessions.findLast(s=>s.stage!=='design')?.continuation==='same-session'))) {
          const destination=catalog.scenarios.get(nextKey)?.stage;
          if(!flow.expectedReplies.some(r=>r.outcome.startNext&&permittedStages(r).includes(destination)))throw new Error('chain has no predefined next-stage permission');
        }
        const prompt=scenarioPrompt({scenario:{...scenario,brief},host,seed,seedProjectFile,projectName,projectFile,project,next,packRoot:request.packRoot,paper:scenario.stage==='design'?request.paper:null,designMemoryFile,
          designMemory,
          productName:catalog.index.productName,skillPrefix:catalog.index.skillPrefix,routeHint:release?catalog.index.release.routeHint:scenario.routeHint??catalog.index.routeHints?.[next],continued});
        runRequest={host,cwd:request.cwd,packRoot:request.packRoot,outputDir,authFile:request.authFile,...(continueSession?{continueSession}:{}),
          ...(designHome?{designHome}:{}),
          ...(scenario.stage==='design'?{writableRoots:[path.dirname(designMemoryFile),path.join(path.dirname(designMemoryFile),'approved'),exportRunDir]}:{}),
          timeoutMs:request.timeoutMs ?? 1_800_000,idleMs:20_000,maxTurns:request.maxTurns??128,mcpServers:servers,
          workspaceProof:proof,
          ...(seed?{seed:{prompt:seedPrompt({seed,projectName,projectFile:seedProjectFile,dumpDir,packRoot:request.packRoot,brief}),projectName,projectFile:seedProjectFile,dumpDir,expectedStage:seed.entryStage??null,configFile:configFile(request.cwd)}}:{}),
          context:{skillPrefix:catalog.index.skillPrefix,projectName,projectFile,project,entryStage:scenario.stage,followingStage:next},scenario:{prompt,brief,allowedTools:['*'],...flow,rubricDefinition:fs.readFileSync(path.join(path.dirname(scenario.file),'rubric.md'),'utf8')}};
        fs.writeFileSync(outputDir+'-request.json',JSON.stringify(runRequest,null,2)+'\n',{flag:'wx'});
        checkPack(request.packRoot,selection.head);
        // The recorded session is the checked session: without it nothing runs.
        if(live)try{recording=await recorder.start(outputDir+'-recording');}catch(error){throw new MissingEvidence(error.message);}
        result=await execute(live?{...runRequest,live:{dir:recording.dir,socket:recording.socket}}:runRequest);
        if(flow.expectedReplies&&result.status==='passed') {
          if(!result.check?.exchanges?.length)throw new Error('text stage exchange evidence missing');
          chainExchanges.push(...result.check.exchanges);checkEndings(chainExchanges);
        }
        checkPack(request.packRoot,selection.head);
        if (seed && result.seedRoute?.project) seedProject=projectIdentity(result.seedRoute.project,projectName);
        if (result.status !== 'failed' && (result.status==='passed'||fs.existsSync(projectFile)) && (scenario.expectedRecords.some(record=>record.type==='project') || nextKey || project || seed || fs.existsSync(projectFile))) {
          const observed=projectIdentity(json(projectFile),projectName);
          const expectedProject=project??seedProject;
          if (seed&&!expectedProject) throw new Error('validated seed project missing');
          if (expectedProject&&['id','name','url'].some(field=>observed[field]!==expectedProject[field])) throw new Error('chain changed its run project');
          fs.copyFileSync(projectFile,outputDir+'-project.json',fs.constants.COPYFILE_EXCL);
          project=observed;observedProject=observed;
        } else if (result.status==='unverified' && seedProject) {
          project=seedProject;
        }
        }
      } catch(error) {
        result={...result,status:error instanceof MissingEvidence?'unverified':'failed',reason:error.message};
      } finally {
        if (paperLog) try {
          for (const line of fs.readFileSync(paperLog,'utf8').split('\n').filter(line=>line.trim())) {
            const event=JSON.parse(line);
            if (event.kind==='export-leftover') {
              if (!path.isAbsolute(event.path ?? '')) throw new Error('invalid export leftover path');
              exportLeftovers.add(event.path);
            }
          }
        } catch(error) {
          if (error.code!=='ENOENT') result={...result,status:'failed',reason:`Paper guard log: ${error.message}`};
        }
      }
      const stageRun=JSON.parse(JSON.stringify(result));
      if(result && runRequest && scenario && !(live&&!prior&&!recording)){
        try{
          if(prior&&!prior.reviewEvidence)throw new Error('saved native review evidence missing; resume refused');
          const activeProject=observedProject??project??seedProject;
          const activeProjectId=activeProject?.id??activeProject?.uuid??null;
          const targetProjectId=(uId,sKey,h)=>{
            if(uId===unit.id&&sKey===key&&h===host)return activeProjectId;
            const known=[...checkpoints,...saved.results].find(r=>r.unit===uId&&r.scenario===sKey&&r.host===h&&r.project);
            if(known?.project)return known.project.id??known.project.uuid??null;
            const chainKnown=[...checkpoints,...saved.results].find(r=>r.unit===uId&&r.host===h&&r.project);
            return chainKnown?.project?.id??chainKnown?.project?.uuid??null;
          };
          const allTargets=selection.units.flatMap(u=>selection.hosts.flatMap(h=>u.scenarios.map(sKey=>({unitId:u.id,scenarioKey:sKey,host:h,projectId:targetProjectId(u.id,sKey,h)}))));
          const {review,reason:reviewReason}=resolveReviewForResult(reviewEntries,{unitId:unit.id,scenarioKey:key,host,projectId:activeProjectId,allTargets});
          const records=await verify({run:result,runRequest,scenario,project:activeProject,outputDir:outputDir+'-records',review,reviewReason,forwardEvidence:[...forwardEvidence],...(prior?{resumeEvidence:prior.reviewEvidence}: {})});
          if(!records.stop)checkPack(request.packRoot,selection.head);
          result={...result,records,status:result.status==='failed'||records.status==='failed'?'failed':result.status!=='passed'||records.status!=='passed'?'unverified':'passed'};
        }catch(error){result={...result,status:result.status==='failed'||prior?.records?.status==='failed'?'failed':'unverified',records:{...prior?.records,status:prior?.records?.status==='failed'?'failed':'unverified',reason:error.message}};}
      }
      const evidencePath=result.records?.reviewEvidence;
      const buildCard=()=>{
        if(typeof evidencePath==='string'&&evidencePath){
          const cardVerdict=result.records?.review??(result.records?.reason?{status:result.status,reason:result.records.reason}:null);
          try{return resultCard(evidencePath,cardVerdict);}
          catch(error){return `Свежее чтение Mono Test не получено: ${error.message}`;}
        }
        return `Итог прогона Mono Test\n\nПроект: ${observedProject?.name??project?.name??projectName}\nПроверка записей: ${result.status}`;
      };
      if(recording)try{
        const card=buildCard();
        stageRun.video=await recorder.finish(recording,card);result={...result,card,video:stageRun.video};
      }catch(error){
        // A resume must see the same verdict, so the saved run carries it too.
        for(const run of [stageRun,result])if(run.status!=='failed')Object.assign(run,{status:'unverified',reason:`запись не готова: ${error.message}`});
      }else if(prior&&reviewFile&&typeof evidencePath==='string'&&evidencePath){
        result={...result,card:buildCard()};
      }
      if(result?.status==='passed'&&result.trace&&runRequest?.scenario.expectedReplies)forwardEvidence.push({host,trace:result.trace,stageStartLine:result.stageStartLine,idleContinuation:runRequest.scenario.idleContinuation,clarifications:runRequest.scenario.clarifications,expectedReplies:runRequest.scenario.expectedReplies});
      previousResult={...result,runStatus:stageRun?.status,stage:scenario?.stage,continuation:scenario?.continuation,anchored:runRequest?.scenario.expectedReplies?.some(anchored)};
      sessions.push({stage:scenario?.stage,session:result?.session,continuation:scenario?.continuation});
      const item={durationMs:Date.now()-stageStart,monotestTasks:result.records?.monotestTasks??null,unit:unit.id,scenario:key,host,status:result.status,outputDir,result};results.push(item);
      const files=[outputDir+'-request.json',outputDir+'-project.json',result.records?.reviewEvidence,result.video].filter(file=>file&&fs.existsSync(file)).map(file=>[file,fileDigest(file)]);
      // A failed resume must not replace the original capture with a failed run.
      if(prior && result.status==='failed')checkpoints.push(prior);
      else checkpoints.push({unit:unit.id,scenario:key,host,run:stageRun,runRequest,project:observedProject??project??seedProject,reviewEvidence:result.records?.reviewEvidence??prior?.reviewEvidence,records:result.records,files});
      saveState();
      if(result.records?.stop)break runs;
      if (result.status === 'failed'||previousResult.anchored&&!stageReady(previousResult)) break;
    }
  }
  const items=selection.expectedItems.map(expected=>{
    const actual=results.find(r=>r.unit===expected.unit && r.scenario===expected.scenario && r.host===expected.host);
    return {...expected,status:actual?.status ?? 'unverified',evidence:actual?.outputDir ?? 'previous chain stage failed',...(actual?.status==='passed'?{}:{reason:actual?.result.reason??actual?.result.records?.reason??'Предыдущий этап не прошёл полную проверку; этот этап не запускался'})};
  });
  const status=items.some(i=>i.status==='failed')?'failed':items.some(i=>i.status!=='passed')?'unverified':'passed';
  const taskCounts=results.map(r=>r.monotestTasks),taskIds=new Set(results.flatMap(r=>r.result.records?.taskIds??[]));
  const result={status,startedAt,finishedAt:new Date().toISOString(),durationMs:Date.now()-suiteStart,monotestTasks:taskCounts.some(c=>c===null)?null:taskIds.size,items,results,exportLeftovers:[...exportLeftovers],boundary:'mechanical driver results; fresh records verified separately for every host; conversation rubric remains required before a QA certificate'};
  if(release)fs.writeFileSync(path.join(request.outputDir,resume?`release-report-${saved.revision+1}.md`:'release-report.md'),releaseReport(result)+'\n',{flag:'wx'});
  fs.writeFileSync(path.join(request.outputDir,resume?`suite-result-${saved.revision+1}.json`:'suite-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  return result;
}
export function releaseReport(result) {
 const lines=['# Выпуск скиллов','',`Цепочки: ${result.status}. Время: ${result.durationMs} ms. Задач monotest: ${result.monotestTasks??'не измерено'}.`,'',
 '| Хост / этап | Исход | Доказательство | не проверено / причина |','| --- | --- | --- | --- |'];
 for(const item of result.items)lines.push(`| ${item.host} / ${item.scenario} | ${item.status} | ${item.evidence} | ${item.status==='passed'?'—':item.reason?.replaceAll('|','/').replaceAll('\n',' ')??'Не проверено: нет причины в следе'} |`);
 lines.push('','| Клиент | Снимок полного итога и вопроса согласия | не проверено / причина |','| --- | --- | --- |');
 for(const client of ['Claude Code terminal (tmux)','Codex CLI (tmux)','Claude Code Desktop','Codex app']){
  const host=client.startsWith('Claude')?'claude':'codex',videos=client.includes('tmux')?result.results.filter(run=>run.host===host&&run.result.video).map(run=>run.result.video):[];
  if(videos.length)lines.push(`| ${client} | видео | ${videos.join('<br>')} |`);
  else lines.push(`| ${client} | не проверено | Снимок и текст панели / проба изоляции проверяются оркестратором на хосте, вне фонового драйвера |`);
 }
 lines.push('','Приёмка проекта не подтверждена этим фоновым проходом. Обязательны ключ старых версий со снимками, повтор красного на исправленной версии один раз, реальные решения ворот broken/fixed/unverified на отдельной невливаемой ветке и проверка обычных сессий обоих хостов. Пробелы — оркестратору; владелец не снимает и не прогоняет.','',
 'Расход на правку: не проверено — этот проход измеряет выпуск; оркестратор добавляет время и уникальные задачи отдельного perChange-прохода. Основной конфиг остаётся perChange: false.');
 return lines.join('\n');
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { const result=await runSuite(json(process.argv[2])); console.log(JSON.stringify(result,null,2));process.exitCode=['passed','not-required'].includes(result.status)?0:result.status==='failed'?1:2; }
  catch(error) { console.error(error.message);process.exitCode=2; }
}

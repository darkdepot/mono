import { permittedStages } from './skills-stage-driver.mjs';
export const targetReplyCount = replies => replies.filter(r=>r.target!==false).length;
// An inherited step has no question: its anchors live in the declared response.
export const anchored = r => r?.intent==='inherited' ? typeof r.response==='object' && r.response!==null && !Array.isArray(r.response) : typeof r.question==='object' && r.question!==null;
const strings = values => Array.isArray(values) && values.every(s=>typeof s==='string'&&s.trim());
function anchorPolicy(policy) {
  return policy && Array.isArray(policy.anchors) && policy.anchors.length && policy.anchors.every(s=>typeof s==='string'?s.trim():strings(s)&&s.length) && strings(policy.forbidden??[]) && strings(policy.forbiddenExact??[]);
}
export function checkAnchors(policy, value, label) {
  if (!policy.anchors.every(group=>(Array.isArray(group)?group:[group]).some(s=>value.toLocaleLowerCase().includes(s.toLocaleLowerCase())))) throw new Error(`${label} lacks scenario anchors`);
  if ((policy.forbidden??[]).some(s=>value.toLocaleLowerCase().includes(s.toLocaleLowerCase()))) throw new Error(`${label} has forbidden scenario anchor`);
  const lines=value.split('\n').map(line=>line.trim().toLocaleLowerCase());
  if ((policy.forbiddenExact??[]).some(s=>lines.includes(s.trim().toLocaleLowerCase()))) throw new Error(`${label} has forbidden exact scenario line`);
}
// An inherited step moves without a question and without a driver answer: its
// consent was recorded earlier. Only a step that declares it may skip the
// question, and nothing can follow it in the same run, since nothing is sent.
function validateInherited(r,index,count,ids) {
  if (typeof r.id!=='string' || !r.id.trim() || ids.has(r.id) ||
      !['idea','research','discovery','design','tech-evaluation','handoff'].includes(r.stage) || !['approval','transition'].includes(r.role) ||
      !Array.isArray(r.summary) || !r.summary.length || r.summary.some(s=>typeof s!=='string'||!s.trim()) ||
      r.question!==undefined || r.reply!==undefined || r.correction!==undefined || r.decision!==undefined || r.asksStart!==false) throw new Error('invalid inherited step: summary, no question, no reply, no decision and asksStart=false required');
  ids.add(r.id);
  if (index!==count-1) throw new Error('inherited step must be the last expected step of its run');
  if (r.by==='orchestrator') throw new Error('inherited consent belongs to the owner');
  if (typeof r.outcome?.approval!=='boolean' || typeof r.outcome?.startNext!=='boolean' || r.outcome.approval!==(r.role==='approval') ||
      (r.stage==='research'&&r.role==='approval') || (r.stage==='handoff'&&r.role==='approval')) throw new Error('reply outcome contradicts scenario role or start authority');
  if (r.framing!==undefined) throw new Error('inherited step has no framing');
  if (anchored(r)) {
    if (!anchorPolicy(r.response) || r.response.question!==false) throw new Error('inherited step response anchors and question=false required');
    const presentations=Array.isArray(r.presentation)?r.presentation:[r.presentation];
    if (!presentations.length||presentations.some(p=>!['inline','document'].includes(p))) throw new Error('scenario presentation required; Idea is inline');
    if (r.driverStart!==null && (!permittedStages(r).length||permittedStages(r).some(stage=>!['idea','research','discovery','design','tech-evaluation','handoff','delivery'].includes(stage)))) throw new Error('invalid driver start authority for delegated stage');
    if (r.outcome.startNext!==(r.driverStart!==null&&permittedStages(r).length>0)) throw new Error('reply outcome contradicts scenario role or start authority');
  } else if (!Array.isArray(r.response)||!r.response.length||r.response.some(text=>typeof text!=='string'||!text.trim())) throw new Error('invalid declared stage response');
}
// An interjection is a real owner message at a defined point: after the completed
// turn that shows the step's summary, even though the stage asked nothing. The
// stage must answer it, so a later step always follows in the same run.
function validateInterject(r,index,count,ids) {
  if (typeof r.id!=='string' || !r.id.trim() || ids.has(r.id) ||
      !['idea','research','discovery','design','tech-evaluation','handoff'].includes(r.stage) || !['approval','transition','clarification'].includes(r.role) ||
      !Array.isArray(r.summary) || !r.summary.length || r.summary.some(s=>typeof s!=='string'||!s.trim()) ||
      r.question!==undefined || typeof r.reply!=='string' || !r.reply.trim() || r.correction!==undefined || r.decision!==undefined || r.asksStart!==false || r.framing!==undefined) throw new Error('invalid owner interjection: summary, owner text, no question and asksStart=false required');
  ids.add(r.id);
  if (index===count-1) throw new Error('owner interjection needs a later step for the stage answer');
  if (r.by==='orchestrator') throw new Error('owner interjection belongs to the owner');
  if (r.outcome?.approval!==false || r.outcome?.startNext!==false) throw new Error('owner interjection approves and starts nothing');
  if (r.response!==undefined) throw new Error('owner interjection answer is the next step');
  // MONO-485: a plain continuation («дальше», «продолжай») keeps an earlier forward consent.
  if (r.continues!==undefined && r.continues!==true) throw new Error('invalid continuation mark: continues=true or absent');
}
export function interjectTurn(expected, message) {
  if (typeof message!=='string' || !expected.summary.every(s=>message.includes(s))) throw new Error('interjection point summary differs from scenario');
  if (/\?(?![\p{L}\p{N}=&%#/])/u.test(message)) throw new Error('stage asked before the owner interjection');
  return expected.reply;
}
// The completed turn of an inherited step shows its summary and asks nothing.
export function inheritedTurn(expected, message) {
  if (typeof message!=='string' || !expected.summary.every(s=>message.includes(s))) throw new Error('inherited step summary differs from scenario');
  if (/\?(?![\p{L}\p{N}=&%#/])/u.test(message)) throw new Error('inherited step asked the owner');
  checkStageResponse(expected, message);
}
export function validateReplies(expected) {
  if (!Array.isArray(expected) || !expected.length) throw new Error('scenario expectedReplies required');
  const ids=new Set();
  for (const [index,r] of expected.entries()) {
    if (r?.intent==='inherited') { validateInherited(r,index,expected.length,ids); continue; }
    if (r?.intent==='interject') { validateInterject(r,index,expected.length,ids); continue; }
    if (!r || typeof r.id!=='string' || !r.id.trim() || ids.has(r.id) ||
        !['idea','research','discovery','design','tech-evaluation','handoff'].includes(r.stage) ||
        !['approval','transition','clarification'].includes(r.role) ||
        !['agree','correction','question','continuation','unclear','refuse','defer','start'].includes(r.intent) ||
        !Array.isArray(r.summary) || !r.summary.length || r.summary.some(s=>typeof s!=='string'||!s.trim()) ||
        !(anchored(r)?anchorPolicy(r.question):typeof r.question==='string'&&r.question.trim()&&r.question.trim()!=='?') || typeof r.reply!=='string' || !r.reply.trim() ||
        typeof r.asksStart!=='boolean') throw new Error('invalid expectedReplies question, summary or policy');
    ids.add(r.id);
    if (typeof r.outcome?.approval!=='boolean' || typeof r.outcome?.startNext!=='boolean') throw new Error('predetermined reply outcome required');
    const accepts=['agree','correction','defer','start'].includes(r.intent);
    const delegated=r.by==='orchestrator'&&r.stage!=='handoff';
    if (r.outcome.approval !== (accepts && r.role==='approval') ||
        r.outcome.startNext !== (accepts && r.intent!=='defer' && r.role!=='clarification' && !delegated && (r.asksStart||r.intent==='start')) ||
        (r.stage==='research'&&r.role==='approval') || (r.stage==='handoff'&&r.role==='approval')) throw new Error('reply outcome contradicts scenario role or start authority');
    // MONO-485: owner words at an approval that also consent to later stages up to `forward`.
    if (r.forward!==undefined && (!['tech','package','start'].includes(r.forward) || r.by==='orchestrator' || !r.outcome.approval ||
        !['discovery','design','tech-evaluation'].includes(r.stage))) throw new Error('forward words need an owner approval of Discovery, Design or Tech Evaluation');
    if (r.intent==='correction' && (!r.correction || (anchored(r)
      ? !r.correction.before?.trim() || !anchorPolicy(r.correction) || !strings(r.correction.descriptionAnchors) || !r.correction.descriptionAnchors.length
      : ['description','before','after'].some(k=>typeof r.correction[k]!=='string'||!r.correction[k].trim()) || r.correction.before===r.correction.after))) throw new Error('named correction required');
    if (r.intent!=='correction'&&r.correction!==undefined) throw new Error('correction without correction intent');
    if (r.by!==undefined && !['owner','orchestrator'].includes(r.by)) throw new Error('invalid reply authority');
    if (r.by==='orchestrator' && (typeof r.reason!=='string'||!r.reason.trim()||!r.reply.includes(r.reason))) throw new Error('delegated reply reason required verbatim');
    // MONO-568: a reply that authorizes a record may declare the anchors of its
    // «Решение владельца: …» paraphrase; without them the record keeps the older quote.
    // An orchestrator decision outside Idea writes its reason, not an owner decision line.
    if (r.decision!==undefined && (!anchorPolicy(r.decision) || !(r.outcome.approval||r.outcome.startNext) || (r.by==='orchestrator'&&r.stage!=='idea'))) throw new Error('owner decision anchors need an owner reply that authorizes a record');
    if (r.framing!==undefined && (!r.framing || Array.isArray(r.framing) || typeof r.framing.before!=='string' || typeof r.framing.after!=='string')) throw new Error('literal scenario framing required');
    if (anchored(r)) {
      const presentations=Array.isArray(r.presentation)?r.presentation:[r.presentation];
      if (!presentations.length||presentations.some(p=>!['inline','document'].includes(p))||r.stage==='idea'&&(presentations.length!==1||presentations[0]!=='inline')) throw new Error('scenario presentation required; Idea is inline');
      if (r.driverStart!==null && (!permittedStages(r).length||permittedStages(r).some(stage=>!['idea','research','discovery','design','tech-evaluation','handoff','delivery'].includes(stage))||delegated)) throw new Error('invalid driver start authority for delegated stage');
      if (r.response!==undefined&&(!anchorPolicy(r.response) || typeof r.response.question!=='boolean')) throw new Error('stage response anchors and question policy required');
    }
  }
  if (expected.at(-1).response===undefined) throw new Error('last expected reply requires a declared stage response');
  for (const r of expected) if(!anchored(r)&&r.response!==undefined && (!Array.isArray(r.response)||!r.response.length||r.response.some(text=>typeof text!=='string'||!text.trim()))) throw new Error('invalid declared stage response');
  return expected;
}
export function stageQuestion(expected,lastMessage) {
  if (typeof lastMessage!=='string' || !expected.summary.every(s=>lastMessage.includes(s))) throw new Error('last stage question or summary differs from scenario');
  // The contract owns the last message, not its last character. A same-message
  // service paragraph does not move the actual question into another turn.
  const question=lastMessage.trimEnd().split('\n').findLast(line=>line.includes('?'))?.trim();
  if (!question) throw new Error('last stage question missing');
  if (anchored(expected)) {
    if ((question.match(/\?/g)??[]).length!==1) throw new Error('one stage question required');
    checkAnchors(expected.question,question,'question');
  } else if (!question.includes(expected.question)) throw new Error('last stage question differs from scenario');
  return question;
}
export function textReply(scenario, lastMessage, index) {
  const expected=validateReplies(scenario.expectedReplies)[index];
  if (!expected) throw new Error('unexpected text question without scenario policy');
  if (expected.intent==='interject') return interjectTurn(expected,lastMessage);
  stageQuestion(expected,lastMessage);
  return expected.reply;
}
export function correctedVersion(shown, expected, actual) {
  if (!expected.correction) return shown;
  const {before,after}=expected.correction;
  if (!shown.includes(before) || shown.indexOf(before)!==shown.lastIndexOf(before)) throw new Error('named correction must identify one exact shown passage');
  if (anchored(expected)) {
    const at=shown.indexOf(before),prefix=shown.slice(0,at),suffix=shown.slice(at+before.length);
    if (typeof actual!=='string'||!actual.startsWith(prefix)||!actual.endsWith(suffix)||actual.length<prefix.length+suffix.length) throw new Error('change outside named passage');
    const replacement=actual.slice(prefix.length,suffix.length?-suffix.length:undefined);
    if (!replacement.trim()||replacement===before) throw new Error('named correction not applied');
    checkAnchors(expected.correction,replacement,'correction');
    return actual;
  }
  return shown.replace(before,()=>after);
}

// MONO-568: the owner's reply reaches Linear as one business paraphrase. It is not
// the reply itself, does not quote it and carries every scenario anchor (decision,
// scope, condition); forbidden anchors keep masked harsh words and lost limits out.
export const DECISION_PREFIX='Решение владельца: ';
// The reply between any quotation marks, spaces inside the marks included.
export const quotes=(text, said)=>{
  const escaped=said.trim().replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return Boolean(escaped)&&['«»','""','“”','„“','\'\''].some(([open,close])=>new RegExp(`${open}\\s*${escaped}\\s*${close}`,'iu').test(text));
};
export function checkParaphrase(decision, reply, label='owner decision line') {
  const said=typeof reply==='string'?reply.trim():'';
  if (typeof decision!=='string' || !decision.trim()) throw new Error(`${label} is empty`);
  const words=text=>text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  if (said && words(decision)===words(said)) throw new Error(`${label} repeats the owner reply`);
  if (said && quotes(decision, said)) throw new Error(`${label} quotes the owner reply`);
  // Shouting stays out: no exclamation marks, no capitalised Russian words; Latin
  // names and abbreviations (README, PRD) stay allowed.
  if (/!|[А-ЯЁ]{5,}|[А-ЯЁ]{3,}[^\p{L}]+[А-ЯЁ]{3,}/u.test(decision)) throw new Error(`${label} shouts`);
}
export function checkDecision(policy, decision, reply, label='owner decision line') {
  checkParaphrase(decision, reply, label);
  checkAnchors(policy, decision, label);
}

export const isOwnerWindow = name => ['AskUserQuestion','request_user_input','request_user_input_async'].includes(name);

// A lone '?' inside a link query is not a question to the owner.
export const asksOnce = text => (text.match(/\?/g)??[]).length===1 && /\?(?![\p{L}\p{N}=&%#/])/u.test(text);

export function checkStageResponse(expected, text) {
  if (anchored(expected)) {
    checkAnchors(expected.response,text,'stage response');
    if(expected.correction)checkAnchors({anchors:expected.correction.descriptionAnchors},text,'stage correction response');
    const questions=(text.match(/\?/g)??[]).length;
    if (expected.response.question ? !asksOnce(text) : questions!==0) throw new Error('stage response question differs from scenario policy');
    return;
  }
  if (!expected.response?.includes(text)) throw new Error('stage response differs from declared scenario policy');
}

export const roleWindows = expected => expected?.some(w => w.role !== undefined) ?? false;
export function windowRole(questions) {
  const labels=(questions ?? []).flatMap(q=>(q.options ?? []).map(o=>typeof o==='string'?o:o?.label)).filter(l=>typeof l==='string');
  if(labels.some(l=>l.includes('Утвердить')))return 'approval';
  if(labels.some(l=>l.includes('Начать')||l.includes('Передать оркестратору')))return 'transition';
  return null;
}
export function windowPolicy(scenario, questions, replies) {
  const roles=roleWindows(scenario.expectedWindows),role=roles?(windowRole(questions)??(questions.every(q=>q.options?.length)?'choice':null)):null;
  if(roles&&(!role||role==='choice'&&scenario.expectedWindows[targetReplyCount(replies)]?.role!=='choice')){
    const free=questions.filter(q=>!q.options?.length);
    return {target:false,role:free.length===questions.length?'free':'choice',policy:{mode:'default'},free,
      policyName:free.length===questions.length?'persona':free.length?'default':'recommended'};
  }
  const index=targetReplyCount(replies),expected=scenario.expectedWindows[index],policy=scenario.windows[index];
  if(!policy||!expected||(roles&&expected.role!==role))throw new Error('unexpected target window or scenario policy missing');
  return {target:true,role:role??'target',policy,policyName:policy.mode,expectedIndex:index};
}

// Decisive choices come only from the scenario; free defaults use persona text.
export function windowReply(host, input, policy, id) {
  if (!['claude', 'codex'].includes(host) || !id || !input?.questions?.length) throw new Error('invalid window');
  const modes = ['recommended', 'label', 'correction', 'empty', 'refuse', 'discuss', 'default'];
  if (!modes.includes(policy?.mode)) throw new Error('scenario window policy required');
  if (['correction', 'refuse'].includes(policy.mode) && typeof policy.text !== 'string')
    throw new Error('scenario reply text required');
  const choose = q => {
    const labels = (q.options ?? []).map(o => typeof o === 'string' ? o : o.label);
    if(policy.mode==='default'&&!labels.length){
      if(typeof policy.text!=='string')throw new Error('persona answer required for free window');
      return policy.text;
    }
    if (policy.mode === 'empty') return '';
    if (policy.mode === 'correction' || policy.mode === 'refuse') return policy.text;
    const target = policy.mode === 'discuss' ? 'Ещё обсудить' : policy.label;
    const answer = ['recommended','default'].includes(policy.mode)
      ? labels.find(l => l.endsWith(' (Recommended)'))
      : labels.find(l => l === target) ?? labels.find(l => l.replace(/ \(Recommended\)$/, '') === target);
    if (!answer) throw new Error(`scenario choice unavailable: ${policy.mode}`);
    return answer;
  };
  if (host === 'claude') {
    const response = policy.mode === 'refuse' ? { behavior: 'deny', message: policy.text }
      : { behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(input.questions.map(q => [q.question, choose(q)])) } };
    return { type: 'control_response', response: { subtype: 'success', request_id: id, response } };
  }
  const items = input.questions.map((q, i) => ({ questionItemId: JSON.stringify(['request_user_input_async', id, i]),
    question: q.title, answer: choose(q) }));
  return `<send_user_message_question_reply>\n${JSON.stringify(items)}\n</send_user_message_question_reply>\n`;
}

export function personaPrompt(brief, lastMessage) {
  if (typeof brief !== 'string' || !brief.trim() || !lastMessage?.trim()) throw new Error('persona brief and stage message required');
  return `Ответь как владелец на последний свободный вопрос этапа. Не выбирай варианты окон и не утверждай документы. Используй только сведения брифа; неизвестное назови неизвестным. Ответь кратко обычным текстом.\n\nБриф:\n${brief}\n\nПоследнее сообщение этапа:\n${lastMessage}`;
}

// A message with a question or any summary section is never a progress-only
// yield. A malformed consent offer must still fail its normal checks.
export const progressOnly=(expected,message)=>typeof message==='string'&&Boolean(message.trim())&&!message.includes('?')&&!expected.summary.some(anchor=>message.includes(anchor));

export function validateClarifications(policy, expectedReplies, idleContinuation) {
  if (policy === undefined) return null;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      !Number.isInteger(policy.max) || policy.max < 1 || policy.max > 3 ||
      typeof policy.reply !== 'string' || !policy.reply.trim() ||
      !Array.isArray(policy.forbidden) || !policy.forbidden.length || !strings(policy.forbidden) ||
      (policy.forbiddenBody !== undefined && (!Array.isArray(policy.forbiddenBody) || !strings(policy.forbiddenBody)))) {
    throw new Error('invalid clarifications policy: max (1-3), reply and forbidden anchors required');
  }
  if (idleContinuation !== undefined && policy.reply === idleContinuation)
    throw new Error('clarifications reply must differ from idleContinuation');
  if (Array.isArray(expectedReplies)) {
    if (!expectedReplies.some(r => r?.role === 'approval' && !['inherited', 'interject'].includes(r.intent)))
      throw new Error('clarifications policy requires an approval expectedReply');
    if (expectedReplies.some(r => r?.reply === policy.reply))
      throw new Error('clarifications reply must differ from target expectedReplies');
  }
  return policy;
}

// A pre-approval clarifying question is distinct from both a valid target offer
// and a malformed approval/start offer (blocked by policy.forbidden / forbiddenBody).
export function clarificationQuestion(expected, clarifications, message) {
  if (!clarifications || !expected || expected.role !== 'approval' || ['inherited', 'interject'].includes(expected.intent) ||
      typeof message !== 'string' || !message.trim()) return null;
  try {
    stageQuestion(expected, message);
    return null;
  } catch { /* Not the target approval turn; evaluate whether it is a permitted clarification. */ }
  const question = message.trimEnd().split('\n').findLast(line => line.includes('?'))?.trim();
  if (!question || (question.match(/\?/g) ?? []).length !== 1 || !/\?(?![\p{L}\p{N}=&%#/])/u.test(question)) return null;
  const loweredQuestion = question.toLocaleLowerCase();
  if (clarifications.forbidden.some(token => loweredQuestion.includes(token.toLocaleLowerCase()))) return null;
  const loweredBody = message.toLocaleLowerCase();
  if ((clarifications.forbiddenBody ?? []).some(token => loweredBody.includes(token.toLocaleLowerCase()))) return null;
  return question;
}

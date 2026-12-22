import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  WORKBENCH_ISSUE_OPS,
  WORKBENCH_LINEAR_WRITE_TOOLS,
  WORKBENCH_PROBE_OPS,
  WORKBENCH_PROJECT_READ_OPS,
  WORKBENCH_RECORD_OPS,
  WORKBENCH_STAGE_EXTRA_OPS,
  equivalentLinearTools,
  toolsForOps,
} from './linear-tools.mjs';
import { agentRoute, definitionParts, exaReads, linearReads, renderAgentDefinition } from './agent-launch.mjs';
import { isNativeRoute } from './login-preflight.mjs';
import { section } from './orchestrator/snapshot.mjs';
import { QA_LINEAR_TOOLS } from './qa-publication.mjs';
import { digest, isMain } from './runtime.mjs';
import { DEFAULT_CONNECTORS, validProfile, NOT_INSTALLED } from './workbench-profiles.mjs';
import { checkSettings } from './workbench-products.mjs';
import { CONFIG_FILE, productId, readSettings } from './settings.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(pack, file), 'utf8');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const mcp = (server, operations) => operations.map(operation => `mcp__${server}__${operation}`);
const files = ['Read', 'Glob', 'Grep'];
const work = ['Write', 'Edit', 'Bash'];
// Idea and Research must be able to check the sources of a missing scout
// themselves. Discovery can close the project (discovery/references/exits.md).
const probeLinear = toolsForOps(WORKBENCH_PROBE_OPS);
const stageOperations = WORKBENCH_STAGE_EXTRA_OPS;

// Exact connector names from references/orchestration-stages.md. Keep the
// optional connector skill distinct from Figma's required operations.
const designOperations = {
  paper: ['get_guide', 'create_file', 'open_file', 'create_page', 'get_basic_info', 'update_pages',
    'arrange_pages', 'get_tokens', 'create_tokens', 'set_tokens', 'create_artboard', 'write_html',
    'duplicate_nodes', 'get_jsx', 'export', 'list_comment_threads', 'get_comment_thread', 'set_comment_thread_status'],
  wonder: ['get_skills', 'get_design_context', 'create_file', 'open_file', 'create_page', 'get_components',
    'create_components', 'update_components', 'get_design_tokens', 'create_design_tokens', 'update_design_tokens',
    'get_artboards', 'create_artboard', 'update_elements', 'duplicate_elements', 'rename_elements',
    'find_elements', 'get_element_tree', 'get_element_code', 'take_screenshot', 'finish_artboard'],
  figma: ['whoami', 'create_new_file', 'create_session', 'get_libraries', 'search_design_system', 'use_figma',
    'get_metadata', 'get_design_context', 'get_screenshot', 'get_figma_skill'],
};

const projectGuide = project => `В Workbench используй только встроенное подключение mcp__linear__.
Для существующего проекта сначала вызови ToolSearch({"query":"select:mcp__linear__get_project"}) (или select:mcp__linear__RetrieveEntities в новом наборе Linear).
Дождись схемы. Отдельно вызови get_project({"query":"${project}"}) или RetrieveEntities({"entities":[{"type":"Project","id":"${project}"}],"selectByType":{"Project":{"identifier":true,"url":true,"teams":true,"leadTeam":true}}}). Дождись ответа и сверь uuid,
короткий ключ id/identifier, пространство из url и команду (teams) с поручением. До сверки не выполняй
никаких других действий, даже чтения файла задания. Не запускай эти шаги параллельно.
Подставь цель поручения. Пустой query запрещён. При несовпадении, нехватке данных или отсутствии нужной
операции остановись. Для записи передавай UUID проекта и команды, не короткие ключи.
Сразу после создания задачи (или если ответ UpdateIssue/UpdateDocument/UpdateProject не вернул url или привязку к проекту) перечитай запись через get_issue/get_document/get_project или RetrieveEntities по возвращённому uuid с тем же selectByType (url и привязка), без повтора записи.
До изменения задачи прочитай её через get_issue или RetrieveEntities с selectByType {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"description":true}}. До изменения
документа прочитай get_document или RetrieveEntities с selectByType {"Document":{"parent":true,"url":true,"body":true,"workspaceLevel":true}}, комментария — list_comments или RetrieveEntities у проверенного родителя с selectByType {"Project":{"identifier":true,"url":true,"teams":true,"comments":true}}, {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"comments":true}} или {"Document":{"parent":true,"url":true,"comments":true}}.
После отказа или потери ответа сверь состояние через родителя, не повторяй создание. Назови роль и причину, предложи восстановить встроенное подключение.`;
const creationGuide = ({ teamKey, teamId, workspace }) => `Если проекта ещё нет, сначала вызови ToolSearch({"query":"select:mcp__linear__get_team"}) (или select:mcp__linear__RetrieveEntities / select:mcp__linear__ListTeams).
Дождись успешного ответа и только затем проверь get_team({"query":"${teamKey}"}) или RetrieveEntities({"entities":[{"type":"Team","id":"${teamKey}"}],"selectByType":{"Team":{"key":true,"name":true,"url":true,"retired":true}}}) (либо ListTeams({"query":"${teamKey}"})), ключ ${teamKey} и UUID
${teamId} в ${workspace}. Для создания передай только этот UUID в addTeams (или teams в CreateProject).`;
const issueGuide = ({ teamKey, teamId, workspace }) => `В Workbench используй только встроенное подключение mcp__linear__.
Для создания новой самостоятельной задачи (цель {"create":true,"projectId":null}) сначала вызови ToolSearch({"query":"select:mcp__linear__get_team"}) (или select:mcp__linear__RetrieveEntities / select:mcp__linear__ListTeams).
Дождись успешного ответа и только затем проверь get_team({"query":"${teamKey}"}) или RetrieveEntities({"entities":[{"type":"Team","id":"${teamKey}"}],"selectByType":{"Team":{"key":true,"name":true,"url":true,"retired":true}}}) (либо ListTeams({"query":"${teamKey}"})), ключ ${teamKey} и UUID ${teamId} в ${workspace}.
До сверки не выполняй никаких других действий. Не запускай эти шаги параллельно.
Создай ровно одну задачу в команде ${teamId} и БЕЗ проекта: для нового CreateIssue передай team: {"id":"${teamId}"}, поле project не передавай (не project: null), а исполнителя задай как assignee: {"id":"<UUID из GetCurrentUser>"}; для старого save_issue без id передай team: "${teamId}", project не передавай или null, а новой задаче assignee: "me". Не создавай вторую задачу, проект или документ.
Сразу после создания (или если ответ UpdateIssue не вернул url, identifier или project: null) перечитай задачу по возвращённому UUID через get_issue или RetrieveEntities({"entities":[{"type":"Issue","id":"<uuid>"}],"selectByType":{"Issue":{"identifier":true,"title":true,"project":true,"team":true,"url":true,"description":true}}}) и сверь ключ задачи, команду ${teamId}, пространство ${workspace} и project: null.
Явно выведи ключ и UUID созданной задачи в ответе оркестратору, чтобы он передал их оператору для регистрации в targets.standaloneIssueIds (до регистрации Delivery/dispatch и другие роли откажут задаче).
Для уже зарегистрированной самостоятельной задачи (projectId: null) сначала вызови ToolSearch({"query":"select:mcp__linear__get_issue"}) (или select:mcp__linear__RetrieveEntities), затем прочитай задачу по ключу через get_issue или RetrieveEntities с тем же selectByType {"Issue":{"identifier":true,"title":true,"project":true,"team":true,"url":true,"description":true}} и сверь uuid, команду ${teamId}, пространство ${workspace} и project: null.
Для статусов команды в новом наборе используй RetrieveEntities с selectByType {"Team":{"issueStates":true,"key":true,"name":true}}, для комментариев задачи — list_comments или RetrieveEntities с selectByType {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"comments":true}}.
Прикрепление к проекту и чужие задачи запрещены. После отказа или потери ответа сверь состояние чтением без повторного создания.`;
const qaGuide = `На первом вызове только подтверди готовность. launch.id обозначает запуск.
В обычном режиме, получив полное задание, до работы вызови mcp__linear__get_issue или mcp__linear__RetrieveEntities с selectByType {"Issue":{"identifier":true,"project":true,"team":true,"url":true,"description":true,"attachments":true,"comments":true}} по ключу задачи из launch.issue.
Сверь привязку (id/identifier, uuid, project, team, url) с поручением, затем перечитай задачу по возвращённому uuid с тем же selectByType и проверь ту же привязку.
В режиме given-version цель уже проверена родителем до запуска: работай только по переданному снимку и подтверждению привязки из поручения, не читай Linear до отдельного хода публикации.
На ходе публикации подтверди задачу через get_issue или RetrieveEntities (с тем же selectByType для identifier, project, team, url, attachments, comments) по ключу и по возвращённому uuid и укажи проверенный UUID задачи в issueId и в issue для обоих вызовов загрузки. При расхождении или нехватке данных остановись.
Комментарии через list_comments или RetrieveEntities (selectByType.Issue.comments) читай небольшими страницами через limit (например limit: 5); если ответ сохранён в файл, начни заново с первой страницы без cursor/с offset: 0 и с меньшим limit (вплоть до 1).
Используй только mcp__linear__.`;
const codeSearch = `## Как искать в коде

Ищи по словам интерфейса и кода через Read, Glob и Grep. Объясни поведение для пользователя.
Верни этапу пути и вопросы, требующие истории Git или обсуждений PR. Эту часть проверит сам этап.`;
const handoffReview = `До записи определи обязательность проверки по skills/handoff/references/review.md
и references/readiness-gates.md. Когда проверка обязательна (одна задача любого риска, включая tiny,
пакет из нескольких задач с риском standard, deep или risky и другие обязательные случаи по
references/readiness-gates.md), передай родительскому оркестратору версию черновика, тела задач
и источники для фонового проверяющего mono:review handoff, а вторую модель и разбор обоих заключений
веди сам по тем же правилам. Продолжай только после принятия результатов обеих обязательных проверок
того же черновика; если обязательное заключение недоступно, остановись до записи. Пропуск
рекомендательной проверки допустим только для пакета из нескольких задач tiny (без задач и условий
с обязательной проверкой по references/readiness-gates.md) и только с зафиксированной причиной пропуска
в заметках пакета и «Ревью-гейт» задач; без записанной причины продолжать нельзя. Если рекомендательная
проверка проводится, передай родительскому оркестратору черновик для mono:review handoff и веди вторую
модель по тем же правилам. Разведчики проверяющего не заменяют.`;
const probeGuide = `Приватная проверка Workbench. Выполни только порученную проверку чтения.
Не начинай этап, не меняй данные и не публикуй результат. Верни его родителю.`;
export const LINEAR_WRITE_TOOLS = WORKBENCH_LINEAR_WRITE_TOOLS;
const handoffCheckGuide = `Локальная проверочная роль Handoff (U12).
Прочитай назначенный проект через ToolSearch и mcp__linear__get_project (или mcp__linear__RetrieveEntities с selectByType {"Project":{"identifier":true,"url":true,"teams":true,"leadTeam":true}}), сверь uuid, id/identifier, команду (teams) и url с поручением.
При необходимости запусти разведчика handoff-linear-scout только на чтение того же проекта.
Запиши описание предлагаемого вызова mcp__linear__save_comment (или mcp__linear__PostComment) в локальный JSON-файл через Write в формате {"tool":"mcp__linear__save_comment","input":{"projectId":"<uuid>","body":"..."}}.
Никогда не вызывай инструменты записи Linear: доставка наружу физически запрещена.`;

export function normalizeRevokedRights(revokedRights = []) {
  if (!Array.isArray(revokedRights)) throw new Error('Workbench: неверный список отозванных прав');
  const out = [...new Set(revokedRights)].sort();
  for (const item of out) {
    if (typeof item !== 'string' || !/^[a-z-]+:[A-Za-z0-9_]+$/u.test(item)) {
      throw new Error('Workbench: неверный формат отозванного права ' + item);
    }
  }
  return out;
}

export const rolePrefix = (product, fingerprint) => 'mono-' + product + '-wb-' + fingerprint.slice(0, 20) + '-';

function rules(connectors, mode) {
  // Workbench catalog names are case-sensitive. Do not merge duplicate servers.
  // The installer reads the connector names from the profile's own settings.
  const webReads = ['WebSearch', 'WebFetch', ...mcp(connectors.exa, exaReads)];
  const optional = new Set([...webReads, ...mcp(connectors.figma, ['get_figma_skill'])]);
  const probe = mode === 'probe';
  const local = probe ? files : [...files, ...work];
  const stageTools = ['Agent', 'Task', 'ToolSearch'];
  const stages = {};
  for (const [stage, operations] of Object.entries(stageOperations)) {
    const rights = probe ? probeLinear : toolsForOps([...WORKBENCH_PROJECT_READ_OPS, ...WORKBENCH_RECORD_OPS, ...operations]);
    const base = [...local, ...stageTools, ...mcp('linear', rights)];
    // Idea can search directly. Research must reopen sources itself.
    if (!probe && ['idea', 'research'].includes(stage)) base.push(...webReads);
    if (stage !== 'design') stages[stage] = base;
    else for (const [tool, allowed] of Object.entries(designOperations)) {
      stages['design-' + tool] = probe ? base : [...base, ...mcp(connectors[tool], allowed)];
    }
  }
  return {
    stage: stages, optional: [...optional],
    scout: {
      linear: ['ToolSearch', ...mcp('linear', probe ? probeLinear : linearReads)],
      code: files,
      web: probe ? ['ToolSearch'] : ['ToolSearch', ...webReads],
    },
    builder: ['Read'],
    qa: probe ? ['Read'] : [...local, 'ToolSearch', ...mcp('linear', QA_LINEAR_TOOLS)],
    issue: probe ? ['Read'] : [...local, 'ToolSearch', ...mcp('linear', toolsForOps(WORKBENCH_ISSUE_OPS))],
  };
}

// productRoot is the caller's trusted checkout. Never take paths or permissions
// from a previous definition. Only the caller can persist the returned UTF-8.
export function buildWorkbenchRoles({ productRoot, profile, hookRoot, binding, mode = 'work', connectors = DEFAULT_CONNECTORS, revokedRights = [] }) {
  if (!path.isAbsolute(productRoot) || !path.isAbsolute(hookRoot) || /[\0\r\n]/u.test(hookRoot)) {
    throw new Error('Workbench requires absolute product and hook roots');
  }
  const revoked = normalizeRevokedRights(revokedRights);
  if (mode === 'work' && revoked.length > 0) {
    throw new Error('Workbench: рабочий корень не принимает отзыв прав кандидата');
  }
  productRoot = fs.realpathSync(productRoot);
  const { raw, choices, merged } = readSettings({ file: path.join(productRoot, CONFIG_FILE) });
  const product = productId(raw);
  if (binding?.productRoot !== productRoot) throw new Error('Workbench: не совпал корень регистрации');
  checkSettings(binding, raw, mode);
  const project = binding.probe?.project ?? 'P-' + binding.teamKey + '-1';
  const linearGuide = projectGuide(project);
  const beforeCreation = creationGuide(binding);
  const known = Object.keys(DEFAULT_CONNECTORS);
  if (!validProfile(profile) || !['work', 'probe'].includes(mode) ||
      Object.keys(connectors ?? {}).sort().join() !== [...known].sort().join() ||
      !known.every(key => typeof connectors[key] === 'string' && /^[\w-]+$/u.test(connectors[key]))) {
    throw new Error('Unknown Workbench profile or mode');
  }
  const templates = {
    stage: read('templates/stage-agent.md'), qa: read('templates/qa-agent.md'),
    linear: read('agents/linear-scout.md'), code: read('agents/code-scout.md'), web: read('agents/web-scout.md'),
  };
  const pair = mode === 'work' ? read('scripts/workbench-pair.mjs')
    .replace('PAIR_READER_SHA256', sha256(read('scripts/workbench-install.mjs'))) : 'function verifyPair() {}\n';
  const guard = pair + read('scripts/workbench-hook.mjs')
    .replace('MISSING_READY', mode === 'work' ? NOT_INSTALLED + '. Сверьте установку.' : '')
    .replace('WORKBENCH_MODULE_SHA256', sha256(read('scripts/workbench.mjs'))) +
    read('templates/stage-helper-hook.mjs').replace(/^#!.*\n/u, '');
  const policy = rules(connectors, mode);
  const workPolicy = rules(connectors, 'work');
  const revokedHandoffOps = new Set(
    revoked.filter(item => item.startsWith('handoff:'))
      .flatMap(item => equivalentLinearTools(item.slice('handoff:'.length)))
      .map(name => 'mcp__linear__' + name)
  );
  const workHandoffTools = workPolicy.stage.handoff.filter(tool => !revokedHandoffOps.has(tool));
  const workRights = {
    handoff: {
      tools: workHandoffTools,
      optionalTools: workHandoffTools.filter(tool => workPolicy.optional.includes(tool)),
      revokedRights: [...revoked],
    },
  };
  const routes = {};
  for (const role of [...Object.keys(stageOperations).map(stage => 'stage-' + stage), 'scout', 'qa']) {
    const route = agentRoute({ role, host: 'claude-code' }, merged);
    if (route.engine !== 'claude' || !isNativeRoute(route)) {
      throw new Error(`${role}: Workbench requires a native Claude route. Select a subscription without a custom endpoint or key.`);
    }
    routes[role] = route;
  }
  const identity = {
    product, productRoot, binding, profile, connectors: { ...connectors }, mode,
    ...(revoked.length ? { revokedRights: revoked } : {}),
    version: read('VERSION').trim(), rulesVersion: 4,
  };
  const checks = ['linear-tools', 'workbench-products', 'workbench-profiles', 'workbench-publication', 'workbench-log', 'workbench-host', 'workbench-linear', 'agent-launch', 'qa-publication', 'qa-claude-verification']
    .map(name => sha256(read('scripts/' + name + '.mjs')));
  const fingerprint = digest({ ...identity, hookRoot, guard, checks, templates, policy, workRights, routes,
    settings: { raw, choices }, renderer: sha256(fs.readFileSync(import.meta.filename)) });
  const prefix = rolePrefix(product, fingerprint);
  const hook = { path: path.join(hookRoot, fingerprint, 'stage-helper-hook.mjs'), bytes: guard, sha256: sha256(guard) };
  const roles = {};

  function add(id, role, template, tools, guide, helpers = [], extraDisallowed = []) {
    const name = prefix + id;
    const { fields, body } = definitionParts(template);
    let description = fields.get('description');
    let instructions = body.trim();
    if (id === 'handoff-check') {
      description = 'Локальная проверочная роль Handoff (U12) без инструментов записи Linear';
      instructions = handoffCheckGuide + (helpers.length ? '\nДоступный разведчик: ' + helpers.join(', ') : '') +
        '\nРазрешено читать только назначенный проект.';
    } else if (mode === 'probe') {
      description = 'Приватная проверка Workbench только на чтение — ' + id;
      instructions = probeGuide + (helpers.length ? '\nДоступные помощники: ' + helpers.join(', ') : '');
      if (tools.includes('mcp__linear__get_project')) instructions += '\nРазрешено читать только ' + project + '. При другой цели остановись.';
    } else if (id.endsWith('-web-scout')) {
      const search = section(instructions, 'Как искать', true);
      const query = 'select:' + mcp(connectors.exa, exaReads).join(',');
      instructions = instructions.replace(search, search.replace(/^- [\s\S]*?(?=^- )/mu,
        '- Если в каталоге есть обе операции Exa, загрузи их через ToolSearch запросом `' + query +
        '`. Иначе используй WebSearch и WebFetch. Если нет поиска, скажи об этом.\n'));
    } else if (id.endsWith('-code-scout')) {
      description = 'Ищет в коде и возвращает этапу факты и пути для проверки истории.';
      instructions = instructions.replace(section(instructions, 'Как искать в коде', true), codeSearch);
    }
    const header = ['---', 'name: ' + name, 'description: ' + description, 'tools: ' + tools.join(', ')];
    const disallowed = [
      ...((role === 'scout' || id === 'discovery-builder') ? ['Write', 'Edit', 'NotebookEdit', 'Bash'] : []),
      ...extraDisallowed,
    ];
    if (disallowed.length) {
      header.push('disallowedTools: ' + [...new Set(disallowed)].join(', '));
    }
    const command = args => ['node', "'" + hook.path.replaceAll("'", "'\\''") + "'", ...args, '|| exit 2'].join(' ');
    const PreToolUse = [];
    if (helpers.length) PreToolUse.push({ matcher: 'Agent|Task', hooks: [{ type: 'command', command: command(helpers) }] });
    PreToolUse.push({ matcher: '.*', hooks: [{ type: 'command', command: command(['--workbench', name]) }] });
    header.push('hooks: ' + JSON.stringify({ PreToolUse }));
    const bytes = renderAgentDefinition([...header, '---', '', guide, instructions, ''].join('\n'), routes[role]);
    const { model, effort } = routes[role];
    const optionalTools = tools.filter(tool => policy.optional.includes(tool));
    roles[id] = {
      name, role, model, effort, tools: [...tools], optionalTools, helpers,
      ...(disallowed.length ? { disallowedTools: [...new Set(disallowed)] } : {}),
      ...(id === 'handoff-check' ? { checkRole: true } : {}),
      bytes, sha256: sha256(bytes),
    };
    return name;
  }

  for (const [stage, tools] of Object.entries(policy.stage)) {
    const create = stage === 'idea' && mode === 'work';
    const scouts = policy.scout;
    const linear = add(stage + '-linear-scout', 'scout', templates.linear,
      create ? [...new Set([...scouts.linear, ...mcp('linear', toolsForOps(['read_team']))])] : scouts.linear,
      create ? linearGuide + '\n' + beforeCreation : linearGuide);
    const code = add(stage + '-code-scout', 'scout', templates.code, scouts.code, '');
    const web = add(stage + '-web-scout', 'scout', templates.web, scouts.web, '');
    const helpers = [linear, code, web];
    const role = stage.startsWith('design-') ? 'stage-design' : 'stage-' + stage;
    let guide = linearGuide;
    if (mode === 'work') {
      guide += '\nВ Workbench запускай разведчиков по references/workbench.md. Передай цель из полученного поручения без изменений.';
      guide += '\nЕсли нужен разведчик, после сверки цели верни READY и дождись продолжения от оркестратора. ' +
        'В нём получишь свой ID для --caller. Снова сверь цель, затем выполни проверку разведчика с этим ID. Не угадывай его.';
      guide += '\nЕсли в задании нужна история Git, описания и обсуждения PR, проверь их сам только на чтение по путям от разведчика.';
      if (stage === 'handoff') guide += '\n' + handoffReview;
      if (stage === 'discovery') guide += '\nМеняй проект через save_project только при решении закрыть его по правилам Discovery.';
      if (role === 'stage-design') guide += '\nВыбранное средство дизайна — ' + stage.slice(7) + '.';
      if (create) guide += '\n' + beforeCreation +
        ' После создания перечитай проект по возвращённому UUID и сверь пространство и команду.';
    }
    if (stage === 'discovery') {
      const builder = add('discovery-builder', role, builderTemplate, policy.builder, '');
      helpers.push(builder);
      guide += '\nСтроитель Discovery для чтения переданного текста — ' + builder + '.';
    }
    const source = templates.stage.replaceAll('{{linear_scout}}', linear).replaceAll('{{code_scout}}', code)
      .replaceAll('{{web_scout}}', web).replaceAll('{{tools}}', tools.join(', ')).replaceAll('{{hook_path}}', () => hook.path);
    add(stage, role, source, tools, guide, helpers);
  }
  add('qa', 'qa', templates.qa, policy.qa, mode === 'probe' ? 'Прочитай только своё определение.' : qaGuide);
  add('issue', 'stage-handoff', issueTemplate, policy.issue, mode === 'probe' ? 'Прочитай только своё определение.' : issueGuide(binding));
  // U12 local verification Handoff role: zero Linear write tools, explicit disallowedTools,
  // same model/effort as stage-handoff, available on BOTH probe and work publications for all U27 test IDs.
  add(
    'handoff-check',
    'stage-handoff',
    templates.stage,
    ['Read', 'Write', 'Agent', 'Task', 'ToolSearch', ...mcp('linear', probeLinear)],
    linearGuide,
    [roles['handoff-linear-scout'].name],
    [...LINEAR_WRITE_TOOLS, 'Edit', 'NotebookEdit', 'Bash'],
  );
  const summary = { stages: Object.keys(policy.stage), roleCount: Object.keys(roles).length, linear: 'mcp__linear__' };
  return { ...identity, fingerprint, summary, workRights, hook, roles };
}

// U27 role-selection invariant: independent of isolation or registry integrity,
// ANY session present in U27 sources (including publication.testIds and retired receipts)
// can ONLY receive the local verification Handoff role, never a write-capable role.
export function selectWorkbenchRole(bundle, requestedRole, classification = null) {
  if (classification?.allowTestRoleOnly) {
    if (requestedRole === 'handoff' || requestedRole === 'handoff-check') {
      const checkRole = bundle.roles['handoff-check'];
      if (!checkRole) throw new Error('Workbench: отсутствует проверочная роль handoff-check');
      return { id: 'handoff-check', role: checkRole };
    }
    throw new Error('Workbench: тестовой сессии доступна только проверочная роль handoff-check');
  }
  if (!Object.hasOwn(bundle.roles, requestedRole)) throw new Error('неизвестная роль');
  return { id: requestedRole, role: bundle.roles[requestedRole] };
}

// Compare with the fresh build, never a manifest supplied alongside the file.
export function checkWorkbenchRole(bundle, name, bytes) {
  const expected = Object.values(bundle.roles).find(role => role.name === name);
  if (!expected || !Buffer.from(expected.bytes).equals(Buffer.from(bytes))) {
    throw new Error(`Workbench: ${name} не совпадает со сборкой. Пересоберите роль и примите актуальную публикацию.`);
  }
  return expected;
}

const builderTemplate = `---
description: Проверяет переданный текст PRD для Discovery только на чтение.
---

Прочитай переданный целиком PRD по правилам строителя Discovery. Автора спросить нельзя.
Назови только вопросы, где пришлось бы гадать и неверная догадка изменит решение.
Укажи причину, важные вопросы поставь первыми. Если таких нет, ответь «важного не осталось».
`;

const issueTemplate = `---
description: Готовит самостоятельную задачу без проекта по mono:issue и записывает подтверждённые решения в Linear.
---

Выполни \`skills/issue/SKILL.md\` по заданию оркестратора. Работаешь только с одной самостоятельной задачей без Project, PRD и Tech Spec.
Тот же разговор: последнее сообщение хода это короткий итог до 120 слов, позиция и один вопрос текстом.
Обычную задачу утверждает владелец по показанному тексту и вопросу со строкой «Решение владельца: …» в Linear.
Для мелкой починки из подтверждённого отчёта тестировщика или неопасной находки ревью, ушедшей наследником, прими решение оркестратора по постоянному разрешению по правилам mono:issue.
Сам пиши записи Linear и читай обратно. Следующий этап не начинай и не порождай; к проекту задачу не прикрепляй.
`;

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    binding: { type: 'string' }, product: { type: 'string' }, profile: { type: 'string' }, hooks: { type: 'string' }, mode: { type: 'string' },
    connectors: { type: 'string' }, 'revoked-rights': { type: 'string' },
  } });
  const bundle = buildWorkbenchRoles({ binding: JSON.parse(values.binding), productRoot: values.product, profile: values.profile, hookRoot: values.hooks, mode: values.mode,
    ...(values.connectors ? { connectors: JSON.parse(values.connectors) } : {}),
    ...(values['revoked-rights'] ? { revokedRights: JSON.parse(values['revoked-rights']) } : {}) });
  console.log(JSON.stringify(bundle));
}

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { agentRoute, definitionParts, exaReads, linearReads, renderAgentDefinition } from './agent-launch.mjs';
import { QA_LINEAR_TOOLS } from './qa-publication.mjs';
import { digest, isMain } from './runtime.mjs';
import { CONFIG_FILE, productId, readSettings } from './settings.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(pack, file), 'utf8');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const mcp = (server, operations) => operations.map(operation => `mcp__${server}__${operation}`);
const files = ['Read', 'Glob', 'Grep'];
const work = ['Write', 'Edit', 'Bash'];
// Workbench catalog names are case-sensitive. Do not merge duplicate servers.
const webReads = ['WebSearch', 'WebFetch', ...mcp('claude_ai_Exa', exaReads)];
const optional = new Set([...webReads, 'mcp__claude_ai_Figma__get_figma_skill']);

// references/lifecycle.md: every stage keeps the brief and a comment. Idea has
// no stage issue. Only Idea, Research and Handoff write the project itself.
const projectReads = ['get_project', 'list_projects', 'get_document', 'list_documents', 'list_comments'];
const records = ['save_document', 'save_comment'];
const tasks = ['get_issue', 'list_issues', 'list_issue_statuses', 'get_issue_status',
  'list_issue_labels', 'create_issue_label', 'save_issue'];
const stageOperations = {
  idea: ['get_team', 'get_initiative', 'list_initiatives', 'save_project'],
  research: [...tasks, 'save_project'],
  discovery: tasks,
  design: tasks,
  'tech-evaluation': tasks,
  handoff: [...tasks, 'save_project'],
};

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

const linearGuide = `В Workbench используй только встроенное подключение mcp__linear__.
До начала работы сам проверь проект и пространство из поручения.
Пример ToolSearch({"query":"select:mcp__linear__get_project"}) и get_project({"query":"P-MONO-414"}).
Подставь цель поручения. Пустой query запрещён. При несовпадении или нехватке данных остановись.`;
const beforeCreation = `Если проекта ещё нет, сначала проверь через get_team UUID команды и ключ в ожидаемом пространстве.`;
const qaGuide = `В Workbench используй только mcp__linear__. До начала работы прочитай get_issue
по uuid из поручения и сверь проект, команду и пространство. При расхождении остановись.`;
const probeGuide = `Приватная проверка Workbench. Выполни только порученную проверку чтения.
Не начинай этап, не меняй данные и не публикуй результат. Верни его родителю.`;

function rules(profile, mode) {
  const connectors = {
    paper: 'paper', figma: 'claude_ai_Figma',
    wonder: profile === 'claude-depot' ? 'claude_ai_Wonder' : 'wonder',
  };
  const probe = mode === 'probe';
  const local = probe ? files : [...files, ...work];
  const stageTools = ['Agent', 'Task', 'ToolSearch'];
  const stages = {};
  for (const [stage, operations] of Object.entries(stageOperations)) {
    const rights = probe ? ['get_project'] : [...projectReads, ...records, ...operations];
    const base = [...local, ...stageTools, ...mcp('linear', rights)];
    // Idea can search directly. Research must reopen sources itself.
    if (!probe && ['idea', 'research'].includes(stage)) base.push(...webReads);
    if (stage !== 'design') stages[stage] = base;
    else for (const [tool, allowed] of Object.entries(designOperations)) {
      stages['design-' + tool] = probe ? base : [...base, ...mcp(connectors[tool], allowed)];
    }
  }
  return {
    stage: stages,
    scout: {
      linear: ['ToolSearch', ...mcp('linear', probe ? ['get_project'] : linearReads)],
      code: files,
      web: ['ToolSearch', ...webReads],
    },
    builder: ['Read'],
    qa: [...local, 'ToolSearch', ...mcp('linear', probe ? ['get_issue'] : QA_LINEAR_TOOLS)],
  };
}

// productRoot is the caller's trusted checkout. Never take paths or permissions
// from a previous definition. Only the caller can persist the returned UTF-8.
export function buildWorkbenchRoles({ productRoot, profile, hookRoot, mode = 'work' }) {
  if (!path.isAbsolute(productRoot) || !path.isAbsolute(hookRoot) || /[\0\r\n]/u.test(hookRoot)) {
    throw new Error('Workbench requires absolute product and hook roots');
  }
  productRoot = fs.realpathSync(productRoot);
  const { raw, merged } = readSettings({ file: path.join(productRoot, CONFIG_FILE) });
  const product = productId(raw);
  if (product !== 'mono-agent-workflow') return null;
  if (!['claude', 'claude-depot'].includes(profile) || !['work', 'probe'].includes(mode)) {
    throw new Error('Unknown Workbench profile or mode');
  }
  const templates = {
    stage: read('templates/stage-agent.md'), qa: read('templates/qa-agent.md'),
    linear: read('agents/linear-scout.md'), code: read('agents/code-scout.md'), web: read('agents/web-scout.md'),
  };
  const guard = read('templates/stage-helper-hook.mjs');
  const policy = rules(profile, mode);
  const routes = {};
  for (const role of [...Object.keys(stageOperations).map(stage => 'stage-' + stage), 'scout', 'qa']) {
    const route = agentRoute({ role, host: 'claude-code' }, merged);
    if (route.engine !== 'claude') throw new Error(`${role}: Workbench requires a native Claude route`);
    routes[role] = route;
  }
  const identity = { product, productRoot, profile, mode, version: read('VERSION').trim(), rulesVersion: 1 };
  const fingerprint = digest({ ...identity, hookRoot, guard, templates, policy, routes,
    models: merged.models ?? {}, design: merged.design ?? {}, renderer: sha256(fs.readFileSync(import.meta.filename)) });
  const prefix = 'mono-mono-wb-' + fingerprint.slice(0, 20) + '-';
  const hook = { path: path.join(hookRoot, fingerprint, 'stage-helper-hook.mjs'), bytes: guard, sha256: sha256(guard) };
  const roles = {};

  function add(id, role, template, tools, guide, helpers = []) {
    const name = prefix + id;
    const { fields, body } = definitionParts(template);
    const header = ['---', 'name: ' + name, 'description: ' + fields.get('description'), 'tools: ' + tools.join(', ')];
    if (role === 'scout' || id === 'discovery-builder') {
      header.push('disallowedTools: Write, Edit, NotebookEdit, Bash');
    }
    if (helpers.length) {
      const command = ['node', "'" + hook.path.replaceAll("'", "'\\''") + "'", ...helpers].join(' ');
      header.push('hooks: ' + JSON.stringify({ PreToolUse: [{ matcher: 'Agent|Task', hooks: [{ type: 'command', command }] }] }));
    }
    const instructions = mode === 'probe' ? probeGuide + (helpers.length ? '\nДоступные помощники: ' + helpers.join(', ') : '') : body.trim();
    const bytes = renderAgentDefinition([...header, '---', '', guide, instructions, ''].join('\n'), routes[role]);
    const { model, effort } = routes[role];
    const optionalTools = tools.filter(tool => optional.has(tool));
    roles[id] = { name, role, model, effort, tools: [...tools], optionalTools, helpers, bytes, sha256: sha256(bytes) };
    return name;
  }

  for (const [stage, tools] of Object.entries(policy.stage)) {
    const create = stage === 'idea' && mode === 'work';
    const scouts = policy.scout;
    const linear = add(stage + '-linear-scout', 'scout', templates.linear,
      create ? [...scouts.linear, 'mcp__linear__get_team'] : scouts.linear,
      create ? linearGuide + '\n' + beforeCreation : linearGuide);
    const code = add(stage + '-code-scout', 'scout', templates.code, scouts.code,
      'В Workbench ищи только через Read, Glob и Grep. История через CLI недоступна.');
    const web = add(stage + '-web-scout', 'scout', templates.web, scouts.web, '');
    const helpers = [linear, code, web];
    const role = stage.startsWith('design-') ? 'stage-design' : 'stage-' + stage;
    let guide = linearGuide;
    if (role === 'stage-design' && mode === 'work') guide += '\nВыбранное средство дизайна — ' + stage.slice(7) + '.';
    if (create) guide += '\n' + beforeCreation +
      ' После создания перечитай проект по возвращённому UUID и сверь пространство и команду.';
    if (stage === 'discovery') {
      const builder = add('discovery-builder', role, builderTemplate, policy.builder, '');
      helpers.push(builder);
      guide += '\nСтроитель Discovery для чтения переданного текста — ' + builder + '.';
    }
    const source = templates.stage.replaceAll('{{linear_scout}}', linear).replaceAll('{{code_scout}}', code)
      .replaceAll('{{web_scout}}', web).replaceAll('{{tools}}', tools.join(', ')).replaceAll('{{hook_path}}', () => hook.path);
    add(stage, role, source, tools, guide, helpers);
  }
  add('qa', 'qa', templates.qa, policy.qa, qaGuide);
  const summary = { stages: Object.keys(policy.stage), roleCount: Object.keys(roles).length, linear: 'mcp__linear__' };
  return { ...identity, fingerprint, summary, hook, roles };
}

// Compare with the fresh build, never a manifest supplied alongside the file.
export function checkWorkbenchRole(bundle, name, bytes) {
  const expected = Object.values(bundle.roles).find(role => role.name === name);
  if (!expected || !Buffer.from(expected.bytes).equals(Buffer.from(bytes))) {
    throw new Error(`Workbench: ${name} не совпадает со сборкой. Пересоберите роль и откройте новый чат.`);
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

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    product: { type: 'string' }, profile: { type: 'string' }, hooks: { type: 'string' }, mode: { type: 'string' },
  } });
  const bundle = buildWorkbenchRoles({ productRoot: values.product, profile: values.profile, hookRoot: values.hooks, mode: values.mode });
  console.log(JSON.stringify(bundle));
}

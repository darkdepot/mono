import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import './workbench-linear.fixtures.mjs';
import './workbench-session.fixtures.mjs';
import { definitionParts } from './agent-launch.mjs';
import { extractSnapshot, section } from './orchestrator/snapshot.mjs';
import { acceptanceCriteria } from './delivery-criteria.mjs';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { buildWorkbenchRoles, checkWorkbenchRole, selectWorkbenchRole } from './workbench-roles.mjs';
import { agentsDir, antigravityPackDir, antigravityProfile, configuredProfiles, customProfileName, detectConnectors, discoverProfiles, readyProfiles, sessionDirectory, sessionProfile } from './workbench-profiles.mjs';

const stages = ['idea', 'research', 'discovery', 'design-paper', 'design-wonder', 'design-figma', 'tech-evaluation', 'handoff'];
const kinds = ['linear', 'code', 'web'];
const config = { projectName: 'Sample', linearTeam: 'Cloud House' };
const defaults = packDefaults().models.roles;

function fixture(t) {
  const productRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-workbench-')));
  t.after(() => fs.rmSync(productRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(productRoot, '.agents'));
  fs.writeFileSync(path.join(productRoot, CONFIG_FILE), JSON.stringify(config));
  const binding = { productRoot, product: 'sample', teamName: config.linearTeam, teamKey: 'Q', workspace: 'test-space',
    teamId: '00000000-0000-4000-a000-000000000010', probe: { project: 'P-Q-23', projectId: '00000000-0000-4000-a000-000000000001' } };
  return { productRoot, binding, hookRoot: path.join(productRoot, "Mono's hooks"), profile: 'claude' };
}

test('Handoff selects only built-in Linear and refuses empty, stale Desktop, duplicate and extra rights', t => {
  const bundle = buildWorkbenchRoles(fixture(t));
  const { name, bytes } = bundle.roles.handoff;
  const catalog = ['mcp__linear__get_project', 'mcp__claude_ai_Linear__get_project'];
  const tools = definitionParts(bytes).fields.get('tools');
  assert.deepEqual(catalog.filter(tool => tools.split(', ').includes(tool)), [catalog[0]]);
  for (const wrong of ['', ' ', 'mcp__desktop__get_project', tools.replace(catalog[0], catalog[1]),
    tools + ', mcp__mail__send', tools + ', ' + catalog[0], tools + ', mcp__linear__*']) {
    assert.throws(() => checkWorkbenchRole(bundle, name, bytes.replace(tools, wrong)), /Workbench/);
  }
  assert.throws(() => checkWorkbenchRole(bundle, name + '-old', bytes), /Workbench/);
});

test('each stage and Design variant gets private scouts, only Discovery gets its builder', t => {
  const { roles } = buildWorkbenchRoles(fixture(t));
  const expected = stages.flatMap(id => [id, ...kinds.map(kind => id + '-' + kind + '-scout')]);
  assert.deepEqual(Object.keys(roles).sort(), [...expected, 'discovery-builder', 'handoff-check', 'issue', 'qa'].sort());
  for (const id of stages) {
    const names = kinds.map(kind => roles[id + '-' + kind + '-scout'].name);
    if (id === 'discovery') names.push(roles['discovery-builder'].name);
    assert.deepEqual(roles[id].helpers, names);
  }
  assert.deepEqual(roles.issue.helpers, []);
});

const mcp = (server, names) => names.split(' ').map(name => 'mcp__' + server + '__' + name);
const linear = names => mcp('linear', names);
const design = {
  'design-paper': mcp('paper', 'get_guide create_file open_file create_page get_basic_info update_pages arrange_pages get_tokens create_tokens set_tokens create_artboard write_html duplicate_nodes get_jsx export list_comment_threads get_comment_thread set_comment_thread_status'),
  'design-wonder': mcp('wonder', 'get_skills get_design_context create_file open_file create_page get_components create_components update_components get_design_tokens create_design_tokens update_design_tokens get_artboards create_artboard update_elements duplicate_elements rename_elements find_elements get_element_tree get_element_code take_screenshot finish_artboard'),
  'design-figma': mcp('claude_ai_Figma', 'whoami create_new_file create_session get_libraries search_design_system use_figma get_metadata get_design_context get_screenshot get_figma_skill'),
};
const local = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'ToolSearch'];
const stage = [...local, 'Agent', 'Task', ...linear('get_project list_projects get_document list_documents list_comments save_comment save_document RetrieveEntities ListProjects SearchEntities ListDocuments DescribeEntityTypes CreateDocument UpdateDocument PostComment EditComment')];
const issues = linear('get_issue list_issues list_issue_statuses get_issue_status list_issue_labels create_issue_label save_issue RetrieveEntities ListIssues SearchEntities ListIssueLabels CreateIssueLabel CreateIssue UpdateIssue');
const scouts = {
  linear: ['ToolSearch', ...linear('get_issue list_issues list_comments get_project list_projects get_document list_documents list_issue_statuses get_issue_status get_initiative list_initiatives get_status_updates RetrieveEntities ListIssues SearchEntities ListProjects ListDocuments ListInitiativesInView ListProjectUpdates DescribeEntityTypes')],
  code: ['Read', 'Glob', 'Grep'],
  web: ['ToolSearch', 'WebSearch', 'WebFetch', ...mcp('claude_ai_Exa', 'web_search_exa web_fetch_exa')],
};
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Connector names come from each profile's settings; any profile name works.
const previous = { paper: 'paper', figma: 'claude_ai_Figma', wonder: 'claude_ai_Wonder', exa: 'claude_ai_Exa' };
const profileCases = [
  ['claude', { ...previous, wonder: 'wonder' }],
  ['claude-depot', previous],
  ['claude-work', { ...previous, paper: 'plugin_paper-desktop_paper', wonder: 'wonder', exa: 'exa' }],
];
for (const [profile, connectors] of profileCases) test(profile + ' pins model, effort, Linear rights and exact connector names for every role', t => {
  const bundle = buildWorkbenchRoles({ ...fixture(t), profile, connectors });
  const rename = name => name.replace('mcp__paper__', 'mcp__' + connectors.paper + '__')
    .replace('mcp__wonder__', 'mcp__' + connectors.wonder + '__')
    .replace('mcp__claude_ai_Exa__', 'mcp__' + connectors.exa + '__');
  const check = (id, role, allowed) => {
    const item = bundle.roles[id];
    const { fields, body } = definitionParts(item.bytes);
    assert.equal(item.name, 'mono-sample-wb-' + bundle.fingerprint.slice(0, 20) + '-' + id);
    assert.equal(fields.get('name'), item.name);
    assert.equal(item.role, role);
    for (const key of ['model', 'effort']) {
      assert.equal(fields.get(key), defaults[role].claude[key], id);
      assert.equal(item[key], fields.get(key));
    }
    assert.equal(item.sha256, sha256(item.bytes));
    assert.deepEqual([...item.tools].sort(), [...allowed].sort(), id);
    assert.deepEqual(fields.get('tools').split(', ').sort(), [...allowed].sort(), id);
    const hooks = JSON.parse(fields.get('hooks')).PreToolUse;
    assert.equal(hooks.at(-1).matcher, '.*');
    assert.ok(hooks.at(-1).hooks[0].command.endsWith('--workbench ' + item.name + ' || exit 2'));
    if (role === 'scout' || id === 'discovery-builder') {
      assert.ok(fields.get('disallowedTools').split(', ').includes('Bash'));
    }
    if (id.endsWith('-web-scout'))
      assert.ok(body.includes('select:mcp__' + connectors.exa + '__web_search_exa,mcp__' + connectors.exa + '__web_fetch_exa'));
    if (id.endsWith('-code-scout')) assert.doesNotMatch(body, /mcp__mono_code_scout__|git log|gh pr/);
    if (['idea', 'idea-linear-scout'].includes(id))
      assert.ok(body.includes('ToolSearch({"query":"select:mcp__linear__get_team"})'));
    if (id === 'handoff') assert.match(body, /mono:review handoff/);
    if (id === 'qa') {
      assert.match(body, /launch\.issue/);
      assert.match(body, /launch\.id/);
    }
    if (id === 'issue') {
      assert.ok(body.includes('ToolSearch({"query":"select:mcp__linear__get_team"})'));
      assert.ok(body.includes('targets.standaloneIssueIds'));
      assert.ok(body.includes('"selectByType":{"Team":{"key":true'));
      assert.ok(body.includes('"selectByType":{"Issue":{"identifier":true'));
      assert.deepEqual(item.helpers, []);
      assert.doesNotMatch(fields.get('tools'), /\b(Agent|Task|mcp__linear__(save_project|CreateProject|UpdateProject|save_document|CreateDocument|UpdateDocument|create_issue_label|CreateIssueLabel|prepare_attachment_upload|PrepareFileUpload))\b/);
    }
    assert.doesNotMatch(item.bytes, /\{\{|mcp__claude_ai_Linear__/);
    if (allowed.includes('mcp__linear__get_project')) {
      assert.ok(body.includes('ToolSearch({"query":"select:mcp__linear__get_project"})'));
      assert.ok(body.includes('get_project({"query":"P-Q-23"})'));
    } else if (role !== 'qa' && id !== 'issue') assert.doesNotMatch(item.bytes, /mcp__linear__/);
    assert.equal(checkWorkbenchRole(bundle, item.name, Buffer.from(item.bytes)), item);
  };
  for (const id of stages) {
    const allowed = id === 'idea'
      ? linear('get_team get_initiative list_initiatives list_issues get_issue RetrieveEntities ListTeams ListInitiativesInView SearchEntities ListIssues')
      : issues;
    const project = id === 'idea'
      ? linear('save_project CreateProject UpdateProject')
      : ['research', 'discovery', 'handoff'].includes(id)
        ? linear('save_project UpdateProject')
        : [];
    if (id === 'research') project.push(...linear('get_status_updates ListProjectUpdates RetrieveEntities'));
    const web = ['idea', 'research'].includes(id) ? scouts.web.filter(name => name !== 'ToolSearch').map(rename) : [];
    const connector = (design[id] ?? []).map(rename);
    check(id, design[id] ? 'stage-design' : 'stage-' + id, [...new Set([...stage, ...allowed, ...project, ...web, ...connector])]);
    for (const kind of kinds) {
      const team = kind === 'linear' && id === 'idea' ? linear('get_team RetrieveEntities ListTeams') : [];
      check(id + '-' + kind + '-scout', 'scout', [...new Set([...scouts[kind].map(rename), ...team])]);
    }
  }
  check('discovery-builder', 'stage-discovery', ['Read']);
  check('qa', 'qa', [...local, ...linear('get_issue list_comments save_comment prepare_attachment_upload create_attachment_from_upload PostComment RetrieveEntities PrepareFileUpload CreateAttachmentFromUpload')]);
  check('issue', 'stage-handoff', [...local, ...linear('get_team get_issue list_issues list_comments get_issue_status list_issue_statuses list_issue_labels get_user save_issue save_comment RetrieveEntities ListTeams ListIssues SearchEntities ListIssueLabels GetCurrentUser DescribeEntityTypes CreateIssue UpdateIssue PostComment EditComment')]);
  assert.equal(selectWorkbenchRole(bundle, 'issue').id, 'issue');
  assert.throws(() => selectWorkbenchRole(bundle, 'issue', { allowTestRoleOnly: true }), /handoff-check/);
  assert.deepEqual(bundle.roles['design-figma'].optionalTools, ['mcp__claude_ai_Figma__get_figma_skill']);
  assert.deepEqual(bundle.roles.handoff.optionalTools, []);
});

test('a consumer cannot give a later build extra tools by editing an earlier result', t => {
  const options = fixture(t);
  const first = buildWorkbenchRoles(options);
  first.roles['handoff-code-scout'].tools.push('Bash');
  assert.deepEqual(buildWorkbenchRoles(options).roles['handoff-code-scout'].tools, scouts.code);
});

test('changing the Linear team invalidates every role from the previous checkout settings', t => {
  const options = fixture(t);
  const forTeam = linearTeam => {
    fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ ...config, linearTeam }));
    return buildWorkbenchRoles({ ...options, binding: { ...options.binding, teamName: linearTeam } });
  };
  const previous = forTeam('Mono');
  const next = forTeam('Other');
  for (const [id, role] of Object.entries(previous.roles)) {
    assert.notEqual(next.roles[id].name, role.name);
    assert.throws(() => checkWorkbenchRole(next, role.name, role.bytes), /Workbench/);
  }
});

for (const [role, provider] of Object.entries({
  'stage-handoff': { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' },
  scout: { id: 'anthropic', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' },
  qa: { id: 'anthropic', endpoint: null, credentialEnv: 'TEST_API_KEY' },
})) test(role + ' cannot silently lose a custom Claude provider or credential', t => {
  const options = fixture(t);
  const roles = { [role]: { engine: 'claude', provider } };
  fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ ...config, models: { roles } }));
  for (const mode of ['work', 'probe']) {
    assert.throws(() => buildWorkbenchRoles({ ...options, mode }), new RegExp(role + '.*native Claude'));
  }
});

test('Agent and Task execute the packaged hook, accepting only this stage’s helpers in work and probe modes', t => {
  const options = fixture(t);
  for (const mode of ['work', 'probe']) {
    const { hook, roles } = buildWorkbenchRoles({ ...options, mode });
    fs.mkdirSync(path.dirname(hook.path), { recursive: true });
    fs.writeFileSync(hook.path, hook.bytes, { flag: 'wx' });
    assert.equal(hook.sha256, sha256(fs.readFileSync(hook.path)));
    for (const stage of stages) {
      const { fields } = definitionParts(roles[stage].bytes);
      const { PreToolUse } = JSON.parse(fields.get('hooks'));
      assert.equal(PreToolUse.length, 2);
      const [{ matcher, hooks }] = PreToolUse;
      assert.equal(matcher, 'Agent|Task');
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].type, 'command');
      const run = (tool_name, subagent_type, expected) => {
        const result = spawnSync('/bin/sh', ['-c', hooks[0].command], {
          input: JSON.stringify({ tool_name, tool_input: { subagent_type } }), encoding: 'utf8',
        });
        assert.equal(result.status, expected, [mode, stage, tool_name, subagent_type, result.stderr].join(' '));
      };
      const other = roles[stage === 'idea' ? 'research-linear-scout' : 'idea-linear-scout'];
      run('Agent', roles[stage + '-linear-scout'].name, 0);
      run('Task', roles[stage + '-web-scout'].name, 0);
      run('Agent', roles[stage + '-code-scout'].name, 0);
      run('Task', roles['discovery-builder'].name, stage === 'discovery' ? 0 : 2);
      run('Agent', other.name, 2);
      run('Task', 'general-purpose', 2);
    }
  }
});

for (const mode of ['work', 'probe']) for (const missing of ['hook', 'node']) {
  test(`${mode}: a missing ${missing} blocks Agent and Task with exit 2`, t => {
    const options = fixture(t);
    const { hook, roles } = buildWorkbenchRoles({ ...options, mode });
    if (missing === 'node') {
      fs.mkdirSync(path.dirname(hook.path), { recursive: true });
      fs.writeFileSync(hook.path, hook.bytes);
    }
    const { fields } = definitionParts(roles.handoff.bytes);
    const [{ hooks }] = JSON.parse(fields.get('hooks')).PreToolUse;
    for (const tool_name of ['Agent', 'Task']) {
      const result = spawnSync('/bin/sh', ['-c', hooks[0].command], {
        input: JSON.stringify({ tool_name, tool_input: { subagent_type: 'general-purpose' } }),
        env: missing === 'node' ? { PATH: options.productRoot } : process.env,
      });
      assert.equal(result.status, 2, tool_name);
    }
  });
}

test('both private probes keep the routes and scoped names without commands, writes or design access', t => {
  const options = fixture(t);
  for (const profile of ['claude', 'claude-depot']) {
    const work = buildWorkbenchRoles({ ...options, profile });
    const probe = buildWorkbenchRoles({ ...options, profile, mode: 'probe' });
    assert.deepEqual(probe.summary, work.summary);
    assert.deepEqual(Object.keys(probe.roles), Object.keys(work.roles));
    for (const [id, item] of Object.entries(probe.roles)) {
      const current = work.roles[id];
      assert.notEqual(item.name, current.name);
      assert.equal(item.model, current.model);
      assert.equal(item.effort, current.effort);
      const { fields, body } = definitionParts(item.bytes);
      const tools = fields.get('tools').split(', ');
      assert.deepEqual(tools, item.tools);
      assert.ok(tools.length > 0 && tools.every(name => current.tools.includes(name)));
      const reads = id === 'handoff-check'
        ? ['ToolSearch', 'Read', 'Write', 'Agent', 'Task', ...linear('get_project RetrieveEntities')]
        : ['ToolSearch', ...scouts.code, 'Agent', 'Task', ...linear('get_project RetrieveEntities')];
      assert.ok(tools.every(name => reads.includes(name)), id);
      if (stages.includes(id) || id.endsWith('linear-scout')) assert.ok(tools.includes('mcp__linear__get_project'));
      if (id === 'qa' || id === 'issue') {
        assert.deepEqual(tools, ['Read']);
        assert.doesNotMatch(item.bytes, /get_issue|get_team|mcp__linear__/);
      }
      for (const helper of item.helpers) assert.ok(body.includes(helper));
      assert.throws(() => checkWorkbenchRole(work, item.name, item.bytes), /Workbench/);
    }
  }
});

test('the CLI emits repeatable bytes, binds every name to the inputs, and leaves the checkout alone', t => {
  const options = fixture(t);
  const { productRoot, hookRoot } = options;
  const pack = path.join(productRoot, 'pack');
  for (const name of ['agents', 'templates', 'scripts', 'VERSION']) {
    fs.cpSync(path.join(import.meta.dirname, '..', name), path.join(pack, name), { recursive: true });
  }
  const cli = () => {
    const result = spawnSync(process.execPath, [path.join(pack, 'scripts/workbench-roles.mjs'),
      '--product', productRoot, '--binding', JSON.stringify(options.binding), '--profile', 'claude', '--hooks', hookRoot], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = cli();
  assert.deepEqual(first, buildWorkbenchRoles(options));
  assert.deepEqual(cli(), first);
  assert.equal(fs.existsSync(hookRoot), false);
  assert.deepEqual(fs.readdirSync(productRoot).sort(), ['.agents', 'pack']);
  assert.equal(fs.readFileSync(path.join(productRoot, CONFIG_FILE), 'utf8'), JSON.stringify(config));
  const changed = other => {
    assert.notEqual(other.fingerprint, first.fingerprint);
    for (const [id, role] of Object.entries(first.roles)) assert.notEqual(other.roles[id].name, role.name, id);
  };
  changed(buildWorkbenchRoles({ ...options, profile: 'claude-depot' }));
  changed(buildWorkbenchRoles({ ...options, connectors: previous }));
  changed(buildWorkbenchRoles({ ...options, hookRoot: path.join(productRoot, 'other') }));
  const moved = fixture(t).productRoot;
  changed(buildWorkbenchRoles({ ...options, productRoot: moved, binding: { ...options.binding, productRoot: moved } }));
  for (const file of ['VERSION', 'templates/stage-agent.md', 'templates/qa-agent.md',
    'templates/stage-helper-hook.mjs', ...kinds.map(kind => 'agents/' + kind + '-scout.md')]) {
    const target = path.join(pack, file);
    const original = fs.readFileSync(target);
    fs.writeFileSync(target, file === 'VERSION' ? '100.0.1\n' : original + '\n');
    changed(cli());
    fs.writeFileSync(target, original);
  }
  assert.deepEqual(cli(), first);
  const roles = {
    'stage-discovery': { model: defaults.scout.claude.model, effort: 'low' },
    'stage-design': { model: defaults['stage-design'].claude.model, effort: 'max' },
    scout: { model: defaults['stage-idea'].claude.model, effort: 'high' },
    qa: { model: defaults.scout.claude.model, effort: 'low' },
  };
  fs.writeFileSync(path.join(productRoot, CHOICES_FILE), JSON.stringify({ models: { roles } }));
  const updated = cli();
  changed(updated);
  for (const item of Object.values(updated.roles)) {
    const route = roles[item.role] ?? defaults[item.role].claude;
    const { fields } = definitionParts(item.bytes);
    assert.equal(fields.get('model'), route.model);
    assert.equal(fields.get('effort'), route.effort);
  }
  fs.writeFileSync(path.join(productRoot, CONFIG_FILE), JSON.stringify({ ...config, orchestration: { dispatch: { product: 'other' } } }));
  assert.throws(() => buildWorkbenchRoles(options), /продукт/);
  options.binding.product = 'other';
  changed(cli());
  assert.equal(fs.existsSync(hookRoot), false);
});

test('unknown profiles, unsafe paths, unsupported modes and non-native routes never silently fall back', t => {
  const options = fixture(t);
  for (const invalid of [{ profile: 'other' }, { hookRoot: 'local' }, { hookRoot: '/tmp/hooks\nextra: all' }, { mode: 'prboe' }]) {
    assert.throws(() => buildWorkbenchRoles({ ...options, ...invalid }), /Workbench/);
  }
  fs.writeFileSync(path.join(options.productRoot, CHOICES_FILE), JSON.stringify({
    models: { roles: { 'stage-handoff': { engine: 'codex', ...defaults['stage-handoff'].gpt } } },
  }));
  assert.throws(() => buildWorkbenchRoles(options), /stage-handoff/);
});

test('profiles: any ~/.claude* folder, connector names from its own settings, shared agents folder', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-profiles-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const mk = (name, settings) => {
    const dir = path.join(home, name);
    fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugins/installed_plugins.json'), '{"version":2,"plugins":{}}');
    if (settings) fs.writeFileSync(path.join(name === '.claude' ? home : dir, '.claude.json'), JSON.stringify(settings));
    return dir;
  };
  // The default profile reads ~/.claude.json, others their own file.
  const main = mk('.claude', { mcpServers: { paper: {}, wonder: {} }, claudeAiMcpEverConnected: ['claude.ai Figma', 'claude.ai Wonder', 'claude.ai Exa'] });
  const depot = mk('.claude-depot', { mcpServers: { paper: {} }, claudeAiMcpEverConnected: ['claude.ai Wonder', 'claude.ai Exa'] });
  const work = mk('.claude-work', { mcpServers: { exa: {}, wonder: {} }, claudeAiMcpEverConnected: ['claude.ai Figma'] });
  fs.mkdirSync(path.join(home, '.claude-empty'));
  fs.writeFileSync(path.join(home, '.claude.json.backup'), '{}');
  assert.deepEqual(detectConnectors(home, main), { paper: 'paper', figma: 'claude_ai_Figma', wonder: 'wonder', exa: 'claude_ai_Exa' });
  assert.deepEqual(detectConnectors(home, depot), { paper: 'paper', figma: 'claude_ai_Figma', wonder: 'claude_ai_Wonder', exa: 'claude_ai_Exa' });
  assert.deepEqual(detectConnectors(home, work), { paper: 'claude_ai_Paper', figma: 'claude_ai_Figma', wonder: 'wonder', exa: 'exa' });
  // An enabled user plugin can bring the server: mcp__plugin_<plugin>_<server>__.
  const plugin = path.join(work, 'plugins/cache/paper/paper-desktop/0.2.1');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'paper-desktop', mcpServers: './mcp.claude.json' }));
  fs.writeFileSync(path.join(plugin, 'mcp.claude.json'), JSON.stringify({ mcpServers: { paper: { type: 'http' } } }));
  fs.writeFileSync(path.join(work, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'paper-desktop@paper': [{ scope: 'user', installPath: plugin, version: '0.2.1' }] } }));
  fs.writeFileSync(path.join(work, 'settings.json'), JSON.stringify({ enabledPlugins: { 'paper-desktop@paper': true } }));
  assert.equal(detectConnectors(home, work).paper, 'plugin_paper-desktop_paper');
  fs.writeFileSync(path.join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({
    mcpServers: ['./empty.json', './mcp.claude.json'] }));
  fs.writeFileSync(path.join(plugin, 'empty.json'), '{}');
  assert.equal(detectConnectors(home, work).paper, 'plugin_paper-desktop_paper');
  const settings = path.join(work, '.claude.json');
  fs.unlinkSync(settings);
  fs.symlinkSync(path.join(home, '.claude.json'), settings);
  assert.throws(() => detectConnectors(home, work), /нужен обычный файл/);
  fs.unlinkSync(settings);
  fs.writeFileSync(settings, JSON.stringify({ mcpServers: { Paper: {} } }));
  assert.equal(detectConnectors(home, work).paper, 'Paper');
  fs.writeFileSync(path.join(work, 'plugins/installed_plugins.json'), JSON.stringify({ plugins: {
    'paper-desktop@paper': [{ scope: 'user', installPath: plugin }],
    'another.plugin@paper': [{ scope: 'user', installPath: plugin }] } }));
  fs.writeFileSync(path.join(work, 'settings.json'), JSON.stringify({ enabledPlugins: {
    'paper-desktop@paper': true, 'another.plugin@paper': true } }));
  assert.throws(() => detectConnectors(home, work), /plugin_paper-desktop_paper, plugin_another_plugin_paper/);
  // Two own servers for one connector: no silent choice of the first.
  const twice = mk('.claude-twice', { mcpServers: { exa: {}, Exa: {} } });
  assert.throws(() => detectConnectors(home, twice), /несколько серверов для exa: exa, Exa/);
  fs.rmSync(twice, { recursive: true });
  assert.deepEqual(discoverProfiles(home).map(p => p.name), ['claude', 'claude-depot', 'claude-work']);
  assert.deepEqual(discoverProfiles(home, [], [depot]).map(p => p.name), ['claude', 'claude-work']);
  // Arbitrary folders outside ~/.claude* are accepted when explicitly supplied
  // and receive deterministic collision-free names even when basenames match.
  const elsewhere = path.join(home, 'elsewhere');
  const teamA = path.join(home, 'workspaces/team-a/claude-profile');
  const teamB = path.join(home, 'workspaces/team-b/claude-profile');
  for (const dir of [teamA, teamB]) fs.mkdirSync(dir, { recursive: true });
  const nameElsewhere = customProfileName(elsewhere);
  const nameA = customProfileName(teamA);
  const nameB = customProfileName(teamB);
  assert.notEqual(nameA, nameB);
  assert.match(nameA, /^claude-dir-claude-profile-[a-f0-9]{12}$/);
  assert.deepEqual(discoverProfiles(home, [elsewhere, teamA, teamB], [depot]).map(p => p.name),
    ['claude', nameA, nameB, nameElsewhere, 'claude-work'].sort());
  // Machine-level workbench/profiles.json validation.
  const listFile = path.join(home, 'profiles.json');
  assert.deepEqual(configuredProfiles(listFile), []);
  fs.writeFileSync(listFile, JSON.stringify([teamA, teamB]));
  assert.deepEqual(configuredProfiles(listFile), [teamA, teamB]);
  fs.writeFileSync(listFile, JSON.stringify(['relative/path']));
  assert.throws(() => configuredProfiles(listFile), /массив абсолютных путей/);
  const listLink = path.join(home, 'profiles-link.json');
  fs.symlinkSync(listFile, listLink);
  assert.throws(() => configuredProfiles(listLink), /не ссылка/);
  const ready = { packRoots: { claude: '/p', 'claude-work': '/p2', [nameA]: '/p3' }, profileDirs: { [nameA]: teamA } };
  assert.equal(sessionProfile(ready, home, work), 'claude-work');
  assert.equal(sessionProfile(ready, home, teamA), nameA);
  assert.equal(sessionDirectory(home, teamA), teamA);
  assert.throws(() => sessionProfile(ready, home, depot), /не подготовлен/);
  assert.throws(() => sessionProfile(ready, home, teamB), /не подготовлен/);
  // Three-tier connectors work identically for custom directories outside ~/.claude*.
  fs.writeFileSync(path.join(teamA, '.claude.json'), JSON.stringify({ mcpServers: { wonder: {} }, claudeAiMcpEverConnected: ['claude.ai Figma'] }));
  const customPlugin = path.join(teamA, 'plugins/cache/paper/paper-desktop/0.2.1');
  fs.mkdirSync(path.join(customPlugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(customPlugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'paper-desktop', mcpServers: './mcp.json' }));
  fs.writeFileSync(path.join(customPlugin, 'mcp.json'), JSON.stringify({ mcpServers: { paper: { type: 'http' } } }));
  fs.mkdirSync(path.join(teamA, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(teamA, 'plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'paper-desktop@paper': [{ scope: 'user', installPath: customPlugin, version: '0.2.1' }] } }));
  fs.writeFileSync(path.join(teamA, 'settings.json'), JSON.stringify({ enabledPlugins: { 'paper-desktop@paper': true } }));
  assert.deepEqual(detectConnectors(home, teamA), { paper: 'plugin_paper-desktop_paper', figma: 'claude_ai_Figma', wonder: 'wonder', exa: 'claude_ai_Exa' });
  // A profile may link its agents folder to another profile (~/.claude* or another prepared profile).
  fs.mkdirSync(path.join(main, 'agents'));
  fs.symlinkSync(path.join(main, 'agents'), path.join(work, 'agents'));
  assert.equal(agentsDir(work), path.join(main, 'agents'));
  assert.equal(agentsDir(main), path.join(main, 'agents'));
  fs.mkdirSync(path.join(teamA, 'agents'));
  fs.symlinkSync(path.join(teamA, 'agents'), path.join(teamB, 'agents'));
  assert.equal(agentsDir(teamB, { home, allowedOwners: [teamA, teamB] }), path.join(teamA, 'agents'));
  assert.throws(() => agentsDir(teamB, { home }), /другого профиля/);
  // A link anywhere else, or a linked profile itself, or HOME/root is refused.
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(depot, 'agents'), { force: true });
  fs.symlinkSync(elsewhere, path.join(depot, 'agents'));
  assert.throws(() => agentsDir(depot), /другого профиля/);
  fs.symlinkSync(main, path.join(home, '.claude-alias'));
  assert.throws(() => discoverProfiles(home), /не ссылкой/);
  assert.throws(() => discoverProfiles(home, [home]), /не ссылкой/);
  assert.throws(() => discoverProfiles(home, ['/']), /не ссылкой/);
  assert.throws(() => sessionProfile(ready, home, path.join(home, '.claude-alias')), /не ссылкой/);
  assert.throws(() => sessionDirectory(home, path.join(home, '.claude-alias')), /не ссылкой/);
  assert.throws(() => sessionProfile(ready, home, elsewhere), /не подготовлен/);
  // readyProfiles skips antigravity, validates profileDirs integrity, and rejects arbitrary unmapped names.
  assert.deepEqual(readyProfiles({ packRoots: { claude: '/p', 'claude-work': '/p2', [nameA]: '/p3', antigravity: '/a' }, profileDirs: { [nameA]: teamA } }, home).map(p => p.name),
    ['claude', nameA, 'claude-work'].sort());
  assert.throws(() => readyProfiles({ packRoots: { claude: '/p', bogus: '/x' } }, home), /неверное имя профиля/);
  assert.throws(() => readyProfiles({ packRoots: { [nameA]: '/p3' }, profileDirs: { [nameA]: teamB } }, home), /неверный путь профиля/);
  assert.throws(() => readyProfiles({ packRoots: { claude: '/p' }, profileDirs: { [nameA]: teamA } }, home), /лишний профиль/);
  const dotHome = path.join(home, '.my-claude');
  fs.mkdirSync(dotHome);
  const dotName = customProfileName(dotHome);
  assert.deepEqual(readyProfiles({ packRoots: { [dotName]: '/p4' }, profileDirs: { [dotName]: dotHome } }, home), [{ name: dotName, dir: dotHome }]);
  const aliasStandard = path.join(home, '.claude-alias');
  assert.throws(() => readyProfiles({ packRoots: { [customProfileName(aliasStandard)]: '/p5' }, profileDirs: { [customProfileName(aliasStandard)]: aliasStandard } }, home), /неверный путь профиля/);
  const unnormalized = teamA + '/';
  assert.throws(() => readyProfiles({ packRoots: { [customProfileName(unnormalized)]: '/p6' }, profileDirs: { [customProfileName(unnormalized)]: unnormalized } }, home), /неверный путь профиля/);
  const agyDir = antigravityPackDir(home);
  assert.throws(() => antigravityProfile({ packRoots: { antigravity: agyDir } }, home), /нет установленного пакета Antigravity/);
  fs.mkdirSync(path.dirname(agyDir), { recursive: true });
  fs.symlinkSync(main, agyDir);
  assert.throws(() => antigravityProfile({ packRoots: { antigravity: agyDir } }, home), /нет установленного пакета Antigravity/);
  fs.unlinkSync(agyDir);
  fs.mkdirSync(agyDir, { recursive: true });
  assert.throws(() => antigravityProfile({ packRoots: { claude: '/p' } }, home), /не подготовлен для Workbench/);
  assert.throws(() => antigravityProfile({ packRoots: { antigravity: '/other' } }, home), /не совпадает/);
  assert.equal(antigravityProfile({ packRoots: { claude: '/p', antigravity: agyDir } }, home), 'antigravity');
});

test('MONO-1083 Handoff role makes pre-write review and second voice opt-in', t => {
  const options = fixture(t);
  const work = buildWorkbenchRoles(options);
  const text = definitionParts(work.roles.handoff.bytes).body.replace(/\s+/g, ' ');
  assert.match(text, /skills\/handoff\/references\/review\.md/);
  assert.match(text, /references\/readiness-gates\.md/);
  assert.match(text, /добровольна при любом риске и числе задач/);
  assert.match(text, /простой пакет записывай сразу/);
  assert.match(text, /mono:review handoff/);
  assert.match(text, /Разведчики проверяющего не заменяют/);
  assert.doesNotMatch(text, /одна задача любого риска, включая tiny|обеих обязательных проверок|остановись до записи|без записанной причины продолжать нельзя/);
  // Probe mode and other stages do not receive the working Handoff review instructions.
  const probe = buildWorkbenchRoles({ ...options, mode: 'probe' });
  assert.doesNotMatch(definitionParts(probe.roles.handoff.bytes).body, /mono:review handoff|добровольна при любом риске/);
  assert.doesNotMatch(definitionParts(work.roles.discovery.bytes).body, /mono:review handoff|добровольна при любом риске/);
});

test('MONO-1083 5-task short package keeps goal, dependencies, outcome and opt-in independent check', () => {
  const packRoot = path.resolve(import.meta.dirname, '..');
  const read = rel => fs.readFileSync(path.join(packRoot, rel), 'utf8');
  // Single-context short package path, opt-in Second Voice/Review/Check, owner explicit stop kept.
  assert.match(read('skills/orchestrate/SKILL.md'), /short task package directly in this session/i);
  assert.match(read('skills/orchestrate/SKILL.md'), /owner's explicit stop/i);
  assert.match(read('references/orchestration-stages.md'), /Short package in one context/);
  assert.match(read('references/second-voice.md'), /opt-in/i);
  assert.match(read('skills/handoff/references/review.md'), /добровольн/i);
  assert.match(read('skills/handoff/references/review.md'), /second-voice\.md/);

  // 5-task short package: one short decision + 5 Issues with goal, dependencies, outcome and criteria, no cross-stage retelling.
  const shortGoals = [
    '# Кратко',
    'Собрать 5 независимых улучшений подготовки задач в одном контексте.',
    '',
    '## Требования',
    '- R1. Короткое решение без отдельных stage-агентов.',
    '- R2. Прямая запись задач T2 после T1.',
    '- R3. Добровольное второе мнение по запросу.',
    '- R4. Убрать обязательные Review/Check до старта.',
    '- R5. Сохранить явный стоп владельца.',
  ].join('\n');
  const shortDecision = [
    '# Кратко',
    'Один контекст оркестратора без пересказа между этапами.',
    '',
    '## Общие решения',
    '- U1. Все 5 задач опираются на одно короткое решение без пересказа между этапами. Покрывает R1-R5.',
  ].join('\n');

  const tasks = [
    { id: 'T1', req: 'R1', dep: 'нет', goal: 'Короткий пакет в одной сессии' },
    { id: 'T2', req: 'R2', dep: 'Blocked by T1', goal: 'Связь зависимостей задач' },
    { id: 'T3', req: 'R3', dep: 'нет', goal: 'Опциональное второе мнение' },
    { id: 'T4', req: 'R4', dep: 'Blocked by T1, T3', goal: 'Убрать обязательные Review/Check' },
    { id: 'T5', req: 'R5', dep: 'Blocked by T4', goal: 'Явный стоп владельца' },
  ];

  for (const task of tasks) {
    const issueBody = [
      `# ${task.id}: ${task.goal}`,
      '',
      '## Цель PR',
      task.goal,
      '',
      '## Покрытие PRD/Spec',
      `${task.req}, U1`,
      '',
      '## Зависимости',
      `Зависит от: ${task.dep}`,
      'Размер: S, около 80 строк',
      '',
      '## Критерии приемки',
      'Готово, когда:',
      `- ${task.goal} проверено тестом без повторного пересказа этапов.`,
    ].join('\n');
    const extracted = extractSnapshot(issueBody, shortGoals, shortDecision);
    assert.equal(extracted.full, false, `${task.id} extracts cleanly from short decision`);
    assert.ok(extracted.ids.includes(task.req) && extracted.ids.includes('U1'));
    assert.match(section(issueBody, 'Цель PR', true), new RegExp(task.goal));
    assert.match(section(issueBody, 'Зависимости', true), new RegExp(task.dep));
    const criteria = acceptanceCriteria(issueBody);
    assert.deepEqual(criteria, [`${task.goal} проверено тестом без повторного пересказа этапов.`]);
  }
});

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
import { buildWorkbenchRoles, checkWorkbenchRole, PLUGIN_ROLES, PLUGIN_SCOUTS, selectWorkbenchRole } from './workbench-roles.mjs';
import { agentFilesLedgerPath, archiveLegacyAgentFiles } from './workbench-install.mjs';
import { agentsDir, antigravityPackDir, antigravityProfile, configuredProfiles, customProfileName, detectConnectors, discoverProfiles, readyProfiles, sessionDirectory, sessionProfile } from './workbench-profiles.mjs';

const stages = ['idea', 'research', 'discovery', 'design', 'tech-evaluation', 'handoff'];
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

test('MONO-1080 / MONO-1121: Workbench uses 8 shared plugin roles without tools/disallowedTools or ~/.claude/agents writes', t => {
  const bundle = buildWorkbenchRoles(fixture(t));
  assert.equal(bundle.hook, null);
  assert.deepEqual(Object.keys(bundle.roles).sort(), [...stages, 'issue', 'qa'].sort());
  assert.equal(bundle.summary.roleCount, 8);
  for (const [id, role] of Object.entries(bundle.roles)) {
    assert.equal(role.name, 'mono:' + id);
    assert.equal(role.plugin, true);
    assert.equal(role.bytes, undefined);
    assert.ok(fs.existsSync(role.file), id + ' plugin file must exist: ' + role.file);
    const { fields } = definitionParts(fs.readFileSync(role.file, 'utf8'));
    assert.equal(fields.get('name'), id);
    assert.equal(fields.has('tools'), false, id + ' must not set tools');
    assert.equal(fields.has('disallowedTools'), false, id + ' must not set disallowedTools');
    assert.equal(fields.has('hooks'), false, id + ' must not set hooks');
    assert.equal(role.tools, undefined, id + ' metadata must not carry tools');
    assert.equal(role.optionalTools, undefined, id + ' metadata must not carry optionalTools');
    assert.equal(role.disallowedTools, undefined, id + ' metadata must not carry disallowedTools');
  }
  for (const id of stages) {
    assert.deepEqual(bundle.roles[id].helpers, [...PLUGIN_SCOUTS]);
  }
  assert.deepEqual(bundle.roles.issue.helpers, []);
  assert.deepEqual(bundle.roles.qa.helpers, []);
  assert.equal(bundle.roles['handoff-check'], undefined);
  assert.equal(Object.keys(PLUGIN_ROLES).length, 11);
  // Legacy checkWorkbenchRole still rejects tampered/unknown bytes for rollback safety.
  const legacy = { roles: { handoff: { name: 'mono-sample-wb-' + 'a'.repeat(20) + '-handoff', bytes: 'ok' } } };
  assert.equal(checkWorkbenchRole(legacy, legacy.roles.handoff.name, Buffer.from('ok')), legacy.roles.handoff);
  assert.throws(() => checkWorkbenchRole(legacy, legacy.roles.handoff.name, 'tampered'), /Workbench/);
  assert.throws(() => checkWorkbenchRole(legacy, 'unknown', 'ok'), /Workbench/);
});

// Connector names come from each profile's settings; any profile name works.
const previous = { paper: 'paper', figma: 'claude_ai_Figma', wonder: 'claude_ai_Wonder', exa: 'claude_ai_Exa' };
const profileCases = [
  ['claude', { ...previous, wonder: 'wonder' }],
  ['claude-second', previous],
  ['claude-third', { ...previous, paper: 'plugin_paper-desktop_paper', wonder: 'wonder', exa: 'exa' }],
];
for (const [profile, connectors] of profileCases) test(profile + ' maps plugin role routes without per-product copies or Mono tool lists', t => {
  const bundle = buildWorkbenchRoles({ ...fixture(t), profile, connectors });
  const check = (id, role) => {
    const item = bundle.roles[id];
    const source = fs.readFileSync(item.file, 'utf8');
    const { fields, body } = definitionParts(source);
    assert.equal(item.name, 'mono:' + id);
    assert.equal(fields.get('name'), id);
    assert.equal(item.role, role);
    for (const key of ['model', 'effort']) {
      assert.equal(fields.get(key), defaults[role].claude[key], id);
      assert.equal(item[key], fields.get(key));
    }
    assert.equal(fields.has('tools'), false, id);
    assert.equal(fields.has('disallowedTools'), false, id);
    assert.equal(fields.get('hooks'), undefined, id + ' must not attach synchronous PreToolUse guard');
    if (id === 'handoff') assert.match(body, /mono:review handoff/);
    if (id === 'design') assert.doesNotMatch(body, /Выбранное средство дизайна/);
    if (id === 'qa') {
      assert.match(body, /launch\.issue/);
      assert.match(body, /launch\.id/);
      assert.match(body, /Никогда не проверяй запись на боевых данных/);
    }
    if (id === 'issue') {
      assert.ok(body.includes('targets.standaloneIssueIds'));
      assert.deepEqual(item.helpers, []);
    }
    assert.doesNotMatch(source, /\{\{|mcp__claude_ai_Linear__/);
    if (stages.includes(id)) {
      for (const scoutName of PLUGIN_SCOUTS) assert.ok(body.includes(scoutName), id + ' references ' + scoutName);
    }
  };
  for (const id of stages) check(id, 'stage-' + id);
  check('qa', 'qa');
  check('issue', 'stage-handoff');
  assert.equal(selectWorkbenchRole(bundle, 'issue').id, 'issue');
  assert.throws(() => selectWorkbenchRole(bundle, 'handoff-check'), /неизвестная роль/);
});

test('changing the Linear team changes the bundle fingerprint', t => {
  const options = fixture(t);
  const forTeam = linearTeam => {
    fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ ...config, linearTeam }));
    return buildWorkbenchRoles({ ...options, binding: { ...options.binding, teamName: linearTeam } });
  };
  const previous = forTeam('Mono');
  const next = forTeam('Other');
  assert.notEqual(next.fingerprint, previous.fingerprint);
  for (const [id, role] of Object.entries(previous.roles)) {
    assert.equal(next.roles[id].name, role.name);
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
  const bundle = buildWorkbenchRoles({ ...options, mode: 'work' });
  assert.equal(bundle.warnings?.length, 1);
  assert.equal(bundle.warnings[0].product, 'sample');
  assert.equal(bundle.warnings[0].role, role);
  assert.match(bundle.warnings[0].reason, new RegExp(role + '.*native'));
  assert.match(bundle.routeErrors?.[role] ?? '', new RegExp(role + '.*native'));
  if (role === 'stage-handoff') assert.throws(() => selectWorkbenchRole(bundle, 'handoff'), /stage-handoff.*native/);
  if (role === 'qa') assert.throws(() => selectWorkbenchRole(bundle, 'qa'), /qa.*native Claude/);
  assert.equal(selectWorkbenchRole(bundle, 'idea').id, 'idea');
  assert.throws(() => buildWorkbenchRoles({ ...options, mode: 'probe' }), /Unknown Workbench profile or mode/);
});

test('the CLI emits repeatable bundles, binds fingerprint to inputs, and leaves the checkout alone', t => {
  const options = fixture(t);
  const { productRoot, hookRoot } = options;
  const pack = path.join(productRoot, 'pack');
  for (const name of ['agents', 'scripts', 'VERSION']) {
    fs.cpSync(path.join(import.meta.dirname, '..', name), path.join(pack, name), { recursive: true });
  }
  const cli = () => {
    const result = spawnSync(process.execPath, [path.join(pack, 'scripts/workbench-roles.mjs'),
      '--product', productRoot, '--binding', JSON.stringify(options.binding), '--profile', 'claude', '--hooks', hookRoot], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = cli();
  const inProcess = buildWorkbenchRoles(options);
  assert.equal(first.fingerprint, inProcess.fingerprint);
  assert.deepEqual(cli(), first);
  assert.equal(fs.existsSync(hookRoot), false);
  assert.deepEqual(fs.readdirSync(productRoot).sort(), ['.agents', 'pack']);
  assert.equal(fs.readFileSync(path.join(productRoot, CONFIG_FILE), 'utf8'), JSON.stringify(config));
  const changed = other => {
    assert.notEqual(other.fingerprint, first.fingerprint);
  };
  changed(buildWorkbenchRoles({ ...options, profile: 'claude-second' }));
  changed(buildWorkbenchRoles({ ...options, connectors: previous }));
  changed(buildWorkbenchRoles({ ...options, hookRoot: path.join(productRoot, 'other') }));
  const moved = fixture(t).productRoot;
  changed(buildWorkbenchRoles({ ...options, productRoot: moved, binding: { ...options.binding, productRoot: moved } }));
  for (const file of ['VERSION', 'agents/idea.md', 'agents/qa.md', ...kinds.map(kind => 'agents/' + kind + '-scout.md')]) {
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
  assert.equal(updated.fingerprint, first.fingerprint);
  for (const item of Object.values(updated.roles)) {
    const route = roles[item.role] ?? defaults[item.role].claude;
    assert.equal(item.model, route.model);
    assert.equal(item.effort, route.effort);
  }
  fs.writeFileSync(path.join(productRoot, CONFIG_FILE), JSON.stringify({ ...config, orchestration: { dispatch: { product: 'other' } } }));
  assert.throws(() => buildWorkbenchRoles(options), /продукт/);
  options.binding.product = 'other';
  changed(cli());
  assert.equal(fs.existsSync(hookRoot), false);
});

test('unsafe profile names, unsafe paths, unsupported modes and non-native routes never silently fall back', t => {
  const options = fixture(t);
  for (const invalid of [{ profile: 'bad/name' }, { hookRoot: 'local' }, { hookRoot: '/tmp/hooks\nextra: all' }, { mode: 'prboe' }]) {
    assert.throws(() => buildWorkbenchRoles({ ...options, ...invalid }), /Workbench/);
  }
  fs.writeFileSync(path.join(options.productRoot, CHOICES_FILE), JSON.stringify({
    models: { roles: { 'stage-handoff': { engine: 'codex', ...defaults['stage-handoff'].gpt } } },
  }));
  const withGpt = buildWorkbenchRoles(options);
  assert.equal(withGpt.warnings, undefined, 'MONO-1220: a stage on another program opens as its own session');
  assert.equal(selectWorkbenchRole(withGpt, 'handoff').role.model, defaults['stage-handoff'].gpt.model);
  assert.throws(() => selectWorkbenchRole(withGpt, 'issue'), /stage-handoff.*native Claude/, 'a standalone issue is no project stage');
  assert.equal(selectWorkbenchRole(withGpt, 'idea').id, 'idea');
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
  const depot = mk('.claude-second', { mcpServers: { paper: {} }, claudeAiMcpEverConnected: ['claude.ai Wonder', 'claude.ai Exa'] });
  const work = mk('.claude-third', { mcpServers: { exa: {}, wonder: {} }, claudeAiMcpEverConnected: ['claude.ai Figma'] });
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
  assert.deepEqual(discoverProfiles(home).map(p => p.name), ['claude', 'claude-second', 'claude-third']);
  assert.deepEqual(discoverProfiles(home, [], [depot]).map(p => p.name), ['claude', 'claude-third']);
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
    ['claude', nameA, nameB, nameElsewhere, 'claude-third'].sort());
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
  const ready = { packRoots: { claude: '/p', 'claude-third': '/p2', [nameA]: '/p3' }, profileDirs: { [nameA]: teamA } };
  assert.equal(sessionProfile(ready, home, work), 'claude-third');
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
  // Symlinked profile dir resolves cleanly for read-side sessionDirectory and sessionProfile.
  assert.equal(sessionDirectory(home, path.join(home, '.claude-alias')), main);
  assert.equal(sessionProfile(ready, home, path.join(home, '.claude-alias')), 'claude');
  assert.throws(() => sessionProfile(ready, home, elsewhere), /не подготовлен/);
  // readyProfiles skips antigravity, accepts any safe profile name, and validates profileDirs membership.
  assert.deepEqual(readyProfiles({ packRoots: { claude: '/p', 'claude-third': '/p2', [nameA]: '/p3', antigravity: '/a' }, profileDirs: { [nameA]: teamA } }, home).map(p => p.name),
    ['claude', nameA, 'claude-third'].sort());
  assert.deepEqual(readyProfiles({ packRoots: { claude: '/p', custom: '/x' } }, home).map(p => p.name), ['claude', 'custom']);
  assert.throws(() => readyProfiles({ packRoots: { claude: '/p' }, profileDirs: { [nameA]: teamA } }, home), /лишний профиль/);
  const dotHome = path.join(home, '.my-claude');
  fs.mkdirSync(dotHome);
  const dotName = customProfileName(dotHome);
  assert.deepEqual(readyProfiles({ packRoots: { [dotName]: '/p4' }, profileDirs: { [dotName]: dotHome } }, home), [{ name: dotName, dir: dotHome }]);
  assert.throws(() => readyProfiles({ packRoots: { [nameA]: '/p5' }, profileDirs: { [nameA]: 'relative/path' } }, home), /неверный путь профиля/);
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

test('MONO-1083 Handoff plugin role makes pre-write review and second voice opt-in', t => {
  const options = fixture(t);
  const work = buildWorkbenchRoles(options);
  const text = definitionParts(fs.readFileSync(work.roles.handoff.file, 'utf8')).body.replace(/\s+/g, ' ');
  assert.match(text, /добровольна при любом риске и числе задач/);
  assert.match(text, /mono:review handoff/);
  assert.match(text, /разведчики проверяющего не заменяют/i);
  assert.doesNotMatch(text, /одна задача любого риска, включая tiny|обеих обязательных проверок|остановись до записи|без записанной причины продолжать нельзя/);
  assert.doesNotMatch(definitionParts(fs.readFileSync(work.roles.discovery.file, 'utf8')).body, /mono:review handoff|добровольна при любом риске/);
});

test('MONO-1083 5-task short package keeps goal, dependencies, outcome and opt-in independent check', () => {
  const packRoot = path.resolve(import.meta.dirname, '..');
  const read = rel => fs.readFileSync(path.join(packRoot, rel), 'utf8');
  // Project-session short package path (MONO-1145), opt-in Second Voice/Review/Check, owner explicit stop kept.
  assert.doesNotMatch(read('skills/orchestrator/SKILL.md'), /короткий пакет прямо в этой сессии/i);
  assert.match(read('skills/orchestrator/SKILL.md'), /отдельную сессию проекта/i);
  assert.match(read('skills/orchestrator/SKILL.md'), /явный стоп владельца/i);
  assert.match(read('skills/orchestrator/references/stages.md'), /Сессия проекта и короткий пакет/);
  assert.match(read('skills/orchestrator/references/stages.md'), /Ведёт оркестратор\./);
  assert.match(read('skills/orchestrator/references/stages.md'), /Ведёт владелец\./);
  assert.match(read('references/second-voice.md'), /добровольн|opt-in/i);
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

test('MONO-1121: archiveLegacyAgentFiles moves matched mono-*-wb-*.md, keeps modified/foreign/workers-referenced files, and repeats cleanly', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-archive-roles-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const otherRoot = path.join(home, '.mono-agent-workflow/orchestrator/shop');
  const claude = path.join(home, '.claude');
  const agents = path.join(claude, 'agents');
  for (const d of [agents, path.join(root, 'workbench'), otherRoot]) fs.mkdirSync(d, { recursive: true });
  const sha256 = s => createHash('sha256').update(s).digest('hex');
  const put = (name, body) => { const f = path.join(agents, name); fs.writeFileSync(f, body); return [f, sha256(body)]; };

  const [fMatch, sMatch] = put('mono-mono-agent-workflow-wb-11111111111111111111-idea.md', 'old role\n');
  const [fMod] = put('mono-mono-agent-workflow-wb-11111111111111111111-research.md', 'edited by owner\n');
  const [fBusy, sBusy] = put('mono-shop-wb-22222222222222222222-handoff.md', 'busy role\n');
  const [fForeign] = put('my-custom-agent.md', 'personal\n');
  const [fNonWb] = put('mono-calls-builder.md', 'pre-ledger\n');

  fs.writeFileSync(agentFilesLedgerPath(root), JSON.stringify({
    schema: 1,
    files: { [fMatch]: sMatch, [fMod]: sha256('original\n'), [fBusy]: sBusy },
  }));
  fs.writeFileSync(path.join(otherRoot, 'workers.json'), JSON.stringify({ 'SHOP-1': { agent: path.basename(fBusy) } }));

  const location = { home, root, profiles: [{ name: 'claude', dir: claude, agents }] };
  const ready = { version: '0.85.0', packRoots: { claude: '/p' }, products: [] };
  const now = new Date('2026-12-24T01:00:00Z');

  const first = archiveLegacyAgentFiles({ location, ready, productRoots: [root, otherRoot], now });
  assert.equal(first.archivedCount, 1);
  assert.equal(first.keptCount, 4);
  assert.equal(fs.existsSync(fMatch), false);
  assert.equal(fs.readFileSync(path.join(first.archiveDir, 'claude', path.basename(fMatch)), 'utf8'), 'old role\n');
  assert.ok(fs.existsSync(fMod) && fs.existsSync(fBusy) && fs.existsSync(fForeign) && fs.existsSync(fNonWb));

  const repeat = archiveLegacyAgentFiles({ location, ready, productRoots: [root, otherRoot], now });
  assert.equal(repeat.archivedCount, 0);
  assert.equal(repeat.keptCount, 4);
  assert.equal(repeat.archiveDir, null);
});

test('MONO-1121: checkWorkbenchState forwards budget (CheckedOrigin) to sessionContext and productContext drops dead second arg', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-wb-budget-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('ANTIGRAVITY_') && k !== 'CLAUDE_SESSION_ID' && k !== 'CLAUDE_CODE_SESSION_ID' && k !== 'CLAUDE_CONFIG_DIR' && k !== 'MONO_WORKBENCH_CLIENT'),
  );
  const wbUrl = new URL('./workbench.mjs', import.meta.url).href;
  const hostUrl = new URL('./workbench-host.mjs', import.meta.url).href;
  const profUrl = new URL('./workbench-profiles.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { checkWorkbenchState, productContext } from ${JSON.stringify(wbUrl)};
    import { beforeStateChange } from ${JSON.stringify(hostUrl)};
    import { NOT_INSTALLED } from ${JSON.stringify(profUrl)};
    const sid = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    process.env.ANTIGRAVITY_CONVERSATION_ID = sid;
    const origin = beforeStateChange('dispatch', 'antigravity');
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    assert.throws(() => checkWorkbenchState({ session: other }, 'dispatch', undefined, origin), /другая сессия Workbench/);
    assert.throws(() => checkWorkbenchState({ session: sid }, 'dispatch', undefined, origin), err => err.message.includes(NOT_INSTALLED));
    await assert.rejects(() => productContext(other, { budget: origin }), /другая сессия Workbench/);
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: home,
    env: { ...cleanEnv, HOME: home },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
});

test('MONO-1170 #1: editing product settings and choices keeps fingerprint stable while live routes update', t => {
  const options = fixture(t);
  const first = buildWorkbenchRoles(options);
  fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ ...config, design: { tool: 'figma' } }));
  const afterConfig = buildWorkbenchRoles(options);
  assert.equal(afterConfig.fingerprint, first.fingerprint);
  fs.writeFileSync(path.join(options.productRoot, CHOICES_FILE), JSON.stringify({
    design: { tool: 'paper' },
    models: { roles: { 'stage-design': { model: defaults['stage-design'].claude.model, effort: 'max' } } },
  }));
  const afterChoices = buildWorkbenchRoles(options);
  assert.equal(afterChoices.fingerprint, first.fingerprint);
  assert.equal(afterChoices.roles.design.effort, 'max');
});

test('MONO-1170 #2: non-native Claude route emits warning without breaking other roles and refuses only that role', t => {
  const options = fixture(t);
  fs.writeFileSync(path.join(options.productRoot, CHOICES_FILE), JSON.stringify({
    models: {
      roles: {
        'stage-handoff': { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } },
        scout: { engine: 'claude', provider: { id: 'other', endpoint: 'https://example.invalid/v1', credentialEnv: 'TEST_API_KEY' } },
      },
    },
  }));
  const bundle = buildWorkbenchRoles(options);
  assert.ok(Array.isArray(bundle.warnings) && bundle.warnings.length === 2, JSON.stringify(bundle.warnings));
  assert.deepEqual(bundle.warnings.map(w => ({ product: w.product, role: w.role })), [
    { product: 'sample', role: 'stage-handoff' },
    { product: 'sample', role: 'scout' },
  ]);
  for (const w of bundle.warnings) assert.match(w.reason, /requires a native/);
  assert.equal(selectWorkbenchRole(bundle, 'idea').id, 'idea');
  assert.equal(selectWorkbenchRole(bundle, 'qa').id, 'qa');
  assert.throws(() => selectWorkbenchRole(bundle, 'handoff'), /stage-handoff.*native/);
  assert.throws(() => selectWorkbenchRole(bundle, 'issue'), /stage-handoff.*native/);
});

test('MONO-1403: renamed linearTeam in settings passes buildWorkbenchRoles with warning while wrong product or invalid teamId still fails', t => {
  const options = fixture(t);
  const first = buildWorkbenchRoles(options);
  assert.equal(first.warnings, undefined);
  fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ ...config, linearTeam: 'Renamed Team' }));
  const renamed = buildWorkbenchRoles(options);
  assert.equal(renamed.fingerprint, first.fingerprint);
  assert.equal(renamed.routeErrors, undefined);
  assert.equal(renamed.warnings?.length, 1);
  assert.equal(renamed.warnings[0].product, 'sample');
  assert.equal(renamed.warnings[0].role, 'linearTeam');
  assert.match(renamed.warnings[0].reason, /Renamed Team.*Cloud House/);
  assert.throws(() => buildWorkbenchRoles({ ...options, binding: { ...options.binding, teamId: 'not-a-uuid' } }), /команды Linear/);
  fs.writeFileSync(path.join(options.productRoot, CONFIG_FILE), JSON.stringify({ projectName: 'Other Product', linearTeam: 'Renamed Team' }));
  assert.throws(() => buildWorkbenchRoles(options), /изменён продукт/);
});

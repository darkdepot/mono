import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentRoute, prepareAgentLaunch, renderAgentDefinition, verifyAgentModel } from './agent-launch.mjs';
import { codeScoutReads, codeScoutServer } from './scout-code-tools.mjs';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';

const root = path.join(import.meta.dirname, '..');
const launcher = path.join(import.meta.dirname, 'agent-launch.mjs');
const defaults = packDefaults().models;
const claudeHost = 'claude-code';
const stage = { role: 'stage-research', host: claudeHost };
const scout = { role: 'scout', kind: 'code', host: 'codex' };
const exact = defaults.roles['stage-research'].claude.model;
const other = defaults.legacyNames['idea-helper'].claude[0];
const definition = fs.readFileSync(path.join(root, 'templates/stage-agent.md'), 'utf8');
const config = roles => ({ models: { roles } });
const goodLogins = {
  login: async () => true,
  catalog: () => ({ models: [{ slug: defaults.roles.scout.gpt.model,
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }] }] }),
};

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agent-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  return { dir, write };
}

test('all stage definitions use the role and keep the original permission fields and hook', t => {
  const f = workspace(t);
  const original = definition.replace('{{product}}', 'fixture').replace('{{stage}}', 'research')
    .replace('{{tools}}', 'Read, Agent, mcp__linear__get_issue');
  const exceptRoute = text => text.replace(/^(model|effort): .*\n/gmu, '');
  const file = f.write(CONFIG_FILE, config({}));
  for (const [role, expected] of Object.entries(defaults.roles).filter(([role]) => role.startsWith('stage-'))) {
    const defaultRoute = agentRoute({ role, host: claudeHost, file });
    assert.equal(defaultRoute.model, expected.claude.model);
    assert.equal(defaultRoute.effort, expected.claude.effort);
  }
  f.write(CHOICES_FILE, config({ [stage.role]: { model: other, effort: 'low' } }));
  const result = spawnSync(process.execPath, [launcher, 'render', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--definition', f.write('stage.md', original)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp('^model: ' + other + '$', 'm'));
  assert.match(result.stdout, /^effort: low$/m);
  assert.equal(exceptRoute(result.stdout), exceptRoute(original));
  assert.equal(fs.readFileSync(path.join(root, 'templates/stage-helper-hook.mjs'), 'utf8').includes('tool_input?.subagent_type'), true);
});

test('settings drift rejects the loaded model and effort until a rebuilt definition is loaded in a new session', async t => {
  const f = workspace(t);
  const name = 'mono-fixture-research';
  const source = definition.replace('mono-{{product}}-{{stage}}', name);
  const file = f.write(CONFIG_FILE, config({}));
  let route = agentRoute({ ...stage, file });
  const rendered = f.write('stage.md', renderAgentDefinition(source, route));
  const session = () => new Date(Math.ceil(fs.statSync(rendered).mtimeMs) + 1000).toISOString();
  const options = { ...stage, file, definition: rendered, name, 'session-started': session() };
  assert.equal((await prepareAgentLaunch(options, goodLogins)).model, exact);

  f.write(CHOICES_FILE, config({ [stage.role]: { model: exact, effort: 'low' } }));
  await assert.rejects(prepareAgentLaunch(options, goodLogins), /stage-research .*определение устарело/);
  f.write(CHOICES_FILE, config({ [stage.role]: { model: other, effort: 'low' } }));
  await assert.rejects(prepareAgentLaunch(options, goodLogins), /stage-research .*определение устарело/);

  route = agentRoute({ ...stage, file });
  f.write('stage.md', renderAgentDefinition(source, route));
  const editedAt = new Date(Date.parse(options['session-started']) + 1000);
  fs.utimesSync(rendered, editedAt, editedAt);
  await assert.rejects(prepareAgentLaunch(options, goodLogins), /определение устарело.*новую сессию/);
  assert.equal((await prepareAgentLaunch({ ...options, 'session-started': session() }, goodLogins)).model, other);
});

test('three scout definitions get the scout model and effort while preserving tool denials', async t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({ scout: { engine: 'claude', model: other, effort: 'low' } }));
  for (const kind of ['code', 'linear', 'web']) {
    const source = fs.readFileSync(path.join(root, 'agents', kind + '-scout.md'), 'utf8');
    const route = agentRoute({ role: 'scout', host: claudeHost, file });
    const compiled = renderAgentDefinition(source, route);
    assert.equal(compiled.replace(/^model: .*\neffort: .*\n/mu, ''), source);
    assert.match(compiled, new RegExp('^model: ' + other + '$', 'm'));
    assert.match(compiled, /^effort: low$/m);
    const generated = f.write(kind + '.md', compiled);
    const started = new Date(Math.ceil(fs.statSync(generated).mtimeMs) + 1000).toISOString();
    const options = { role: 'scout', kind, file, host: claudeHost, definition: generated,
      name: kind + '-scout', 'session-started': started };
    assert.equal((await prepareAgentLaunch({ ...options, delegated: true }, goodLogins)).mode, 'claude-agent');
    assert.equal((await prepareAgentLaunch(options, goodLogins)).mode, 'claude-cli');
    assert.equal((await prepareAgentLaunch({ ...options, host: 'codex' }, goodLogins)).mode, 'claude-cli');
    f.write(kind + '.md', compiled.replace(/^model: .*$/m, 'model: ' + exact));
    await assert.rejects(prepareAgentLaunch({ ...options, delegated: true }, goodLogins), /scout .*определение устарело/);
  }
});

test('AE4: a fresh Codex login probe blocks the scout after logout without a model substitution', async t => {
  const f = workspace(t);
  const selected = defaults.roles.scout.gpt.model;
  const file = f.write(CONFIG_FILE, config({ scout: { model: selected, effort: 'low' } }));
  const args = ['check', '--role', 'scout', '--kind', 'code', '--host', 'codex', '--config', file];
  const catalog = f.write('catalog', '#!/bin/sh\nprintf \'%s\\n\' \''
    + JSON.stringify({ models: [{ slug: selected, supported_reasoning_levels: [{ effort: 'low' }] }] }) + '\'\n');
  const login = f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'Logged in using ChatGPT\'\n');
  fs.chmodSync(catalog, 0o700);
  fs.chmodSync(login, 0o700);
  const env = { ...process.env, MONO_MODEL_CATALOG_BIN: catalog, MONO_LOGIN_PROBE_BIN: login };
  const valid = spawnSync(process.execPath, [launcher, ...args], { env, encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).model, selected);
  assert.equal(JSON.parse(valid.stdout).mode, 'codex-agent');

  f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'Not logged in\'\nexit 1\n');
  const rejected = spawnSync(process.execPath, [launcher, ...args], { env, encoding: 'utf8' });
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(rejected.stdout, '');
  assert.ok(rejected.stderr.includes(`scout (${selected})`), rejected.stderr);
  assert.match(rejected.stderr, /codex login/);
});

test('U11: unreleased GPT scout kinds stop on the Claude host before a login or catalog probe', async t => {
  const f = workspace(t);
  const model = defaults.roles.scout.gpt.model;
  const file = f.write(CONFIG_FILE, config({ scout: { engine: 'codex', model } }));
  const unexpected = () => assert.fail('unreleased route tried to contact a CLI');
  for (const kind of ['code', 'linear', 'web']) {
    await assert.rejects(prepareAgentLaunch({ ...scout, kind, host: claudeHost, file },
      { login: unexpected, catalog: unexpected }), error =>
      error.message.includes(`scout (${model}): разведчик на GPT под Claude Code ещё не выпущен`));
  }
});

test('model admission still rejects a bad effort, unavailable model catalog or unknown login on launch', async () => {
  await assert.rejects(prepareAgentLaunch(scout, { ...goodLogins, catalog: () => ({ models: [] }) }), /scout.*каталоге/);
  await assert.rejects(prepareAgentLaunch(scout, { ...goodLogins, catalog: () => ({ models: [{
    slug: defaults.roles.scout.gpt.model, supported_reasoning_levels: [{ effort: 'low' }],
  }] }) }), /глубиной high/);
  await assert.rejects(prepareAgentLaunch(scout, { ...goodLogins, login: async () => null }), /scout.*вход проверить не удалось/);
});

test('Claude evidence checks the live init fixture and refuses a mismatched assistant, init or missing session', () => {
  const fixture = path.join(root, 'scripts/fixtures/claude-pr-replies/attempt-1/MONO-322-mono-deliver-a1.jsonl');
  const events = fs.readFileSync(fixture, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const init = events.find(event => event.type === 'system' && event.subtype === 'init');
  const reply = events.find(event => event.type === 'assistant' && event.message?.model === init.model);
  const assistant = { ...reply, effort: 'medium' };
  const route = { engine: 'claude', model: init.model, effort: 'medium', role: 'scout' };
  assert.equal(verifyAgentModel([init, assistant], route).model, route.model);
  assert.equal(verifyAgentModel([assistant], route, { native: true }).evidence, 'assistant');
  assert.throws(() => verifyAgentModel([assistant], route), /scout .*не подтвердила модель/);
  assert.throws(() => verifyAgentModel([{ ...init, model: 'another-model' }, assistant], route), /scout .*another-model/);
  assert.throws(() => verifyAgentModel([init, { ...assistant, message: { model: 'another-model' } }], route), /scout .*не подтвердила модель/);
  assert.deepEqual(verifyAgentModel([init, reply], route), {
    model: init.model, effort: null, session: init.session_id, evidence: 'init + assistant',
  });
  assert.throws(() => verifyAgentModel([init, { ...assistant, effort: 'high' }], route), /записано high.*ожидалось medium/);
});

test('Claude binds a transcript by session and assistant IDs and checks the linked API request', () => {
  const route = { engine: 'claude', model: other, effort: 'medium', role: 'stage-research' };
  const init = { type: 'system', subtype: 'init', session_id: 'same', model: other };
  const reply = { type: 'assistant', session_id: 'same', uuid: 'reply', message: { model: other } };
  const stored = { type: 'assistant', sessionId: 'same', uuid: 'reply', message: { model: other }, requestRef: 'request' };
  const request = { type: 'api-request', sessionId: 'same', id: 'request', params: { output_config: { effort: 'medium' } } };
  const transcript = [request, stored];
  assert.equal(verifyAgentModel([init, reply], route, { transcript }).effort, 'medium');
  assert.equal(verifyAgentModel(transcript, route, { native: true }).effort, 'medium');
  assert.throws(() => verifyAgentModel([init, reply], route, {
    transcript: [request, { ...stored, effort: 'high' }],
  }), /записано high.*ожидалось medium/);
  assert.equal(verifyAgentModel([init, reply], route, {
    transcript: [request, { ...stored, sessionId: 'foreign' }],
  }).effort, null);
  assert.equal(verifyAgentModel([init, reply], route, {
    transcript: [request, { ...stored, uuid: 'foreign' }],
  }).effort, null);
});

test('a failed Claude login probe from the Codex sandbox does not tell a logged-in owner to log in again', async t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({ scout: { engine: 'claude', model: other, effort: 'low' } }));
  for (const state of [false, null]) {
    await assert.rejects(prepareAgentLaunch({ ...scout, file }, {
      env: { CODEX_SANDBOX: 'seatbelt' }, login: async () => state,
    }), error => error.message.startsWith('scout (' + other + ')') &&
      /вход Claude не виден из песочницы Codex/.test(error.message) && !/claude \/login/.test(error.message));
  }
  await assert.rejects(prepareAgentLaunch({ ...scout, file }, {
    env: {}, login: async () => false,
  }), /claude \/login/);
});

test('Codex evidence uses the specified scout turn and compares both recorded fields', () => {
  const fixture = path.join(root, 'scripts/fixtures/codex-gpt-rights-probe/rollouts/scout-code.jsonl');
  const events = fs.readFileSync(fixture, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const turn = events.find(event => event.type === 'turn_context').payload.turn_id;
  const route = { ...agentRoute(scout), role: 'scout' };
  assert.deepEqual(verifyAgentModel(events, route, { turn }), { model: route.model, effort: route.effort, turn });
  assert.throws(() => verifyAgentModel(events, { ...route, model: 'other' }, { turn }), /scout \(other\).*журнал хода/);
  assert.throws(() => verifyAgentModel(events, { ...route, effort: 'low' }, { turn }), /журнал хода/);
  assert.throws(() => verifyAgentModel(events, route, { turn: 'other' }), /журнал хода/);
});

test('scoped Claude starts once with the exact route and bounded tools, and withholds the result on a model change', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'claude', model: other, effort: 'low' },
    [stage.role]: { model: other, effort: 'medium' },
  }));
  const prompt = f.write('prompt.md', 'Фикстура нейтрального запроса');
  const observed = path.join(f.dir, 'observed.json');
  const binary = f.write('claude', `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
const value = arg => args[args.indexOf(arg) + 1];
const input = fs.readFileSync(0, 'utf8');
const { GH_CONFIG_DIR, ENABLE_TOOL_SEARCH, MCP_CONNECTION_NONBLOCKING } = process.env;
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  args, input, key: process.env.ANTHROPIC_API_KEY, GH_CONFIG_DIR, ENABLE_TOOL_SEARCH, MCP_CONNECTION_NONBLOCKING,
}));
if (input.includes('stderr model refusal')) {
  console.error('[claude-code:unrecognized_model] unrelated-private-value');
  process.exit(1);
}
if (input.includes('stderr option refusal')) {
  console.error("error: unknown option '--effort' unrelated-private-value");
  process.exit(1);
}
const model = input.includes('another model') ? 'wrong-model' : args.includes('--agent') ? ${JSON.stringify(other)} : value('--model');
const effort = input.includes('another effort') || !args.includes('--effort') ? 'high' : value('--effort');
const session = value('--session-id');
const cwd = process.cwd();
const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(directory, { recursive: true });
const assistant = { type: 'assistant', uuid: 'reply', message: { model } };
const toolResult = is_error => ({ type: 'user', session_id: session, message: {
  content: [{ type: 'tool_result', tool_use_id: 'test-tool', is_error, content: 'fixture tool response' }],
} });
if (!input.includes('missing effort')) {
  const rows = [{ ...assistant, sessionId: session, effort }];
  if (input.includes('transcript tool error')) rows.push(toolResult(true));
  fs.writeFileSync(path.join(directory, session + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\\n') + '\\n');
}
const allowedTools = args.includes('--allowedTools') ? args.slice(args.indexOf('--allowedTools') + 1) : [];
const linear = allowedTools.includes('mcp__linear__get_issue');
const code = allowedTools.includes(${JSON.stringify(codeScoutReads[0])});
const mcp_servers = linear ? [{ name: 'linear', status: input.includes('unavailable source') ? 'needs-auth' : 'connected' }]
  : code ? [{ name: ${JSON.stringify(codeScoutServer)}, status: 'connected' }] : [];
const tools = input.includes('missing source tools') ? [] : allowedTools;
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, cwd, mcp_servers, tools }));
console.log(JSON.stringify({ ...assistant, session_id: session }));
if (input.includes('stream tool result')) console.log(JSON.stringify(toolResult(input.includes('failed result'))));
const permission_denials = input.includes('denied tool') ? [{ tool_name: 'Bash' }] : [];
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'scout finding', permission_denials }));
`);
  fs.chmodSync(binary, 0o700);
  const env = { ...process.env, PATH: f.dir + path.delimiter + process.env.PATH,
    CLAUDE_CONFIG_DIR: path.join(f.dir, 'test-claude'), ANTHROPIC_API_KEY: 'test-placeholder',
    GH_CONFIG_DIR: path.join(f.dir, 'test-gh') };
  delete env.MONO_LOGIN_PROBE_BIN;
  const run = (kind, host, log, extra = []) => spawnSync(process.execPath, [launcher, 'scout',
    '--role', 'scout', '--kind', kind, '--host', host, '--config', file, '--prompt', prompt, '--log', path.join(f.dir, log), ...extra],
  { env, encoding: 'utf8' });

  const code = run('code', 'codex', 'code.jsonl');
  assert.equal(code.status, 0, code.stderr);
  assert.equal(JSON.parse(code.stdout).result, 'scout finding');
  assert.equal(JSON.parse(code.stdout).effort, 'low');
  assert.ok(fs.existsSync(JSON.parse(code.stdout).transcript));
  const launch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  const value = arg => launch.args[launch.args.indexOf(arg) + 1];
  assert.ok(launch.args.includes('-p'));
  assert.ok(launch.args.includes('--strict-mcp-config'));
  assert.equal(value('--model'), other);
  assert.equal(value('--effort'), 'low');
  assert.equal(value('--tools'), 'Read,Glob,Grep');
  assert.equal(value('--disallowedTools'), 'Write, Edit, NotebookEdit, Bash');
  const { mcpServers } = JSON.parse(value('--mcp-config'));
  assert.deepEqual(Object.keys(mcpServers), [codeScoutServer]);
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--allowedTools') + 1),
    ['Read', 'Glob', 'Grep', ...codeScoutReads]);
  assert.equal(launch.key, undefined);
  assert.equal(launch.GH_CONFIG_DIR, env.GH_CONFIG_DIR);

  const runGit = args => {
    const git = spawnSync('git', args, { cwd: f.dir, encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  };
  runGit(['init', '-q']);
  f.write('fixture.txt', 'Scoped history fixture');
  runGit(['add', 'fixture.txt']);
  runGit(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'Scoped history fixture']);
  const fakeGh = f.write('gh', `#!${process.execPath}
console.log(JSON.stringify({ args: process.argv.slice(2), profile: process.env.GH_CONFIG_DIR }));
`);
  fs.chmodSync(fakeGh, 0o700);
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });
  const outputTarget = path.join(f.dir, 'must-not-exist');
  const { command, args } = mcpServers[codeScoutServer];
  const gateway = spawnSync(command, args, {
    cwd: f.dir, env, encoding: 'utf8',
    input: [
      rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
      rpc(2, 'tools/list'),
      call(3, 'Bash', { command: `git log --output=${outputTarget}` }),
      call(4, 'git_history', { output: outputTarget }),
      call(5, 'git_history', { paths: ['fixture.txt'] }),
      call(6, 'pull_requests', { query: 'is:merged fixture' }),
    ].map(line => JSON.stringify(line)).join('\n') + '\n',
  });
  assert.equal(gateway.status, 0, gateway.stderr);
  const responses = gateway.stdout.trim().split('\n').map(line => JSON.parse(line).result);
  assert.equal(responses[0].serverInfo.name, codeScoutServer);
  assert.deepEqual(responses[1].tools.map(tool => tool.name), ['git_history', 'pull_requests']);
  assert.equal(responses[2].isError, true);
  assert.equal(responses[3].isError, true);
  assert.equal(fs.existsSync(outputTarget), false);
  assert.match(responses[4].content[0].text, /Scoped history fixture/);
  const ghRead = JSON.parse(responses[5].content[0].text);
  assert.equal(ghRead.profile, env.GH_CONFIG_DIR);
  assert.deepEqual(ghRead.args, ['pr', 'list', '--state=all', '--limit=20', '--search=is:merged fixture', '--json=number,title,state,url']);

  const linear = f.write('linear.json', { mcpServers: { linear: { type: 'http', url: 'https://example.invalid/mcp' } } });
  const connection = ['--mcp-config', linear];
  const task = f.write('linear-task.md', 'Найди связанную инициативу и прочитай апдейты проекта.');
  const exactClaude = run('linear', claudeHost, 'linear.jsonl', [...connection, '--task', task]);
  assert.equal(exactClaude.status, 0, exactClaude.stderr);
  const linearLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.ok(linearLaunch.args.includes('mcp__linear__get_issue'));
  assert.ok(linearLaunch.args.includes('mcp__linear__list_comments'));
  for (const name of ['get_initiative', 'list_initiatives', 'get_status_updates']) {
    assert.ok(linearLaunch.args.includes('mcp__linear__' + name));
  }
  assert.ok(!linearLaunch.args.includes('mcp__linear__save_issue'));
  assert.equal(linearLaunch.args[linearLaunch.args.indexOf('--tools') + 1], '');
  assert.match(linearLaunch.input, /Найди связанную инициативу и прочитай апдейты проекта\./);
  assert.ok(!linearLaunch.input.includes(task));
  assert.equal(linearLaunch.GH_CONFIG_DIR, undefined);
  assert.equal(linearLaunch.ENABLE_TOOL_SEARCH, 'false');
  assert.equal(linearLaunch.MCP_CONNECTION_NONBLOCKING, 'false');

  f.write('prompt.md', 'stream tool result');
  const successfulTool = run('linear', claudeHost, 'successful-tool.jsonl', connection);
  assert.equal(successfulTool.status, 0, successfulTool.stderr);
  assert.equal(JSON.parse(successfulTool.stdout).result, 'scout finding');
  for (const marker of ['stream tool result failed result', 'transcript tool error']) {
    f.write('prompt.md', marker);
    const failedTool = run('linear', claudeHost, marker + '.jsonl', connection);
    assert.equal(failedTool.status, 1, failedTool.stderr);
    assert.equal(failedTool.stdout, '');
    assert.match(failedTool.stderr, /scout .*инструмент Claude Code вернул ошибку/);
  }

  for (const promptText of ['unavailable source', 'missing source tools', 'denied tool']) {
    f.write('prompt.md', promptText);
    const refused = run('linear', claudeHost, promptText + '.jsonl', connection);
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, promptText === 'denied tool' ? /отказал в доступе к инструменту/ : /источник linear недоступен/);
  }

  const beforeBroad = fs.readFileSync(observed, 'utf8');
  f.write('linear.json', { mcpServers: { linear: {}, other: {} } });
  const broad = run('linear', claudeHost, 'broad.jsonl', connection);
  assert.equal(broad.status, 1);
  assert.match(broad.stderr, /scout .*только для linear/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'broad.jsonl')));
  assert.equal(fs.readFileSync(observed, 'utf8'), beforeBroad);

  f.write('prompt.md', 'another model');
  const mismatch = run('web', claudeHost, 'web.jsonl');
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /scout .*не подтвердила модель.*wrong-model/);
  const web = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(web.args[web.args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(web.args[web.args.indexOf('--disallowedTools') + 1], 'Write, Edit, NotebookEdit, Bash');

  for (const [kind, expected] of [
    ['model', /выбранная модель недоступна в Claude Code/],
    ['option', /Claude Code не поддерживает параметр --effort/],
  ]) {
    f.write('prompt.md', 'stderr ' + kind + ' refusal');
    const refused = run('code', claudeHost, 'stderr-' + kind + '.jsonl');
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, expected);
    assert.doesNotMatch(refused.stderr, /unrelated-private-value/);
  }

  f.write('prompt.md', 'another effort');
  const wrongEffort = run('code', claudeHost, 'wrong-effort.jsonl');
  assert.equal(wrongEffort.status, 1, wrongEffort.stderr);
  assert.equal(wrongEffort.stdout, '');
  assert.match(wrongEffort.stderr, /записано high.*ожидалось low/);
  f.write('prompt.md', 'missing effort');
  const missingEffort = run('code', claudeHost, 'missing-effort.jsonl');
  assert.equal(missingEffort.status, 0, missingEffort.stderr);
  assert.equal(JSON.parse(missingEffort.stdout).effort, null);
  const missingEffortLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(missingEffortLaunch.args[missingEffortLaunch.args.indexOf('--effort') + 1], 'low');

  const name = 'mono-fixture-research';
  const stageDefinition = f.write('stage.md', renderAgentDefinition(
    definition.replace('mono-{{product}}-{{stage}}', name), agentRoute({ ...stage, file })));
  const started = new Date(Math.ceil(fs.statSync(stageDefinition).mtimeMs) + 1000).toISOString();
  f.write('prompt.md', 'neutral stage probe');
  const stream = path.join(f.dir, 'stage.jsonl');
  const ranStage = spawnSync(process.execPath, [launcher, 'stage-probe', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--definition', stageDefinition, '--name', name, '--session-started', started,
    '--prompt', prompt, '--log', stream], { env, encoding: 'utf8' });
  assert.equal(ranStage.status, 0, ranStage.stderr);
  const stageProof = JSON.parse(ranStage.stdout);
  assert.equal(stageProof.effort, 'medium');
  const stageLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(stageLaunch.args[stageLaunch.args.indexOf('--agent') + 1], name);
  assert.equal(stageLaunch.args[stageLaunch.args.indexOf('--effort') + 1], 'medium');
  assert.ok(!stageLaunch.args.includes('--model'));
  const verify = spawnSync(process.execPath, [launcher, 'verify', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--log', stream, '--transcript', stageProof.transcript], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).effort, 'medium');
});

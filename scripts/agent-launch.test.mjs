import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agentRoute, prepareAgentLaunch, renderAgentDefinition, verifyAgentModel } from './agent-launch.mjs';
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
  const assistant = events.find(event => event.type === 'assistant' && event.message?.model === init.model);
  const route = { engine: 'claude', model: init.model, role: 'scout' };
  assert.equal(verifyAgentModel([init, assistant], route).model, route.model);
  assert.equal(verifyAgentModel([assistant], route, { native: true }).evidence, 'assistant');
  assert.throws(() => verifyAgentModel([assistant], route), /scout .*не подтвердила модель/);
  assert.throws(() => verifyAgentModel([{ ...init, model: 'another-model' }, assistant], route), /scout .*another-model/);
  assert.throws(() => verifyAgentModel([init, { ...assistant, message: { model: 'another-model' } }], route), /scout .*не подтвердила модель/);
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
  const file = f.write(CONFIG_FILE, config({ scout: { engine: 'claude', model: other, effort: 'low' } }));
  const prompt = f.write('prompt.md', 'Фикстура нейтрального запроса');
  const observed = path.join(f.dir, 'observed.json');
  const nativeInit = { type: 'system', subtype: 'init', session_id: 'child', model: other };
  const binary = f.write('claude', `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
const value = arg => args[args.indexOf(arg) + 1];
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, input, key: process.env.ANTHROPIC_API_KEY }));
const model = input.includes('another model') ? 'wrong-model' : value('--model');
console.log(JSON.stringify({ ...${JSON.stringify(nativeInit)}, model }));
console.log(JSON.stringify({ type: 'assistant', session_id: 'child', message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'scout finding' }));
`);
  fs.chmodSync(binary, 0o700);
  const env = { ...process.env, PATH: f.dir + path.delimiter + process.env.PATH, ANTHROPIC_API_KEY: 'test-placeholder' };
  delete env.MONO_LOGIN_PROBE_BIN;
  const run = (kind, host, log, extra = []) => spawnSync(process.execPath, [launcher, 'scout',
    '--role', 'scout', '--kind', kind, '--host', host, '--config', file, '--prompt', prompt, '--log', path.join(f.dir, log), ...extra],
  { env, encoding: 'utf8' });

  const code = run('code', 'codex', 'code.jsonl');
  assert.equal(code.status, 0, code.stderr);
  assert.equal(JSON.parse(code.stdout).result, 'scout finding');
  const launch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  const value = arg => launch.args[launch.args.indexOf(arg) + 1];
  assert.ok(launch.args.includes('-p'));
  assert.ok(launch.args.includes('--strict-mcp-config'));
  assert.equal(value('--model'), other);
  assert.equal(value('--effort'), 'low');
  assert.equal(value('--tools'), 'Read,Glob,Grep,Bash');
  assert.equal(value('--disallowedTools'), 'Write, Edit, NotebookEdit');
  assert.deepEqual(JSON.parse(value('--mcp-config')), { mcpServers: {} });
  assert.deepEqual(launch.args.slice(launch.args.indexOf('--allowedTools') + 1),
    ['Read', 'Glob', 'Grep', 'Bash(git log *)', 'Bash(gh pr list *)']);
  assert.equal(launch.key, undefined);

  const linear = f.write('linear.json', { mcpServers: { linear: { type: 'http', url: 'https://example.invalid/mcp' } } });
  const connection = ['--mcp-config', linear];
  const exactClaude = run('linear', claudeHost, 'linear.jsonl', connection);
  assert.equal(exactClaude.status, 0, exactClaude.stderr);
  const linearLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.ok(linearLaunch.args.includes('mcp__linear__get_issue'));
  assert.ok(linearLaunch.args.includes('mcp__linear__list_comments'));
  assert.ok(!linearLaunch.args.includes('mcp__linear__save_issue'));
  assert.equal(linearLaunch.args[linearLaunch.args.indexOf('--tools') + 1], '');

  f.write('linear.json', { mcpServers: { linear: {}, other: {} } });
  const broad = run('linear', claudeHost, 'broad.jsonl', connection);
  assert.equal(broad.status, 1);
  assert.match(broad.stderr, /scout .*только для linear/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'broad.jsonl')));
  assert.deepEqual(JSON.parse(fs.readFileSync(observed, 'utf8')), linearLaunch);

  f.write('prompt.md', 'another model');
  const mismatch = run('web', claudeHost, 'web.jsonl');
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /scout .*не подтвердила модель.*wrong-model/);
  const web = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(web.args[web.args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(web.args[web.args.indexOf('--disallowedTools') + 1], 'Write, Edit, NotebookEdit, Bash');
});

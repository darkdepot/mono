import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import './fixtures/terminal-ancestry.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { agentRoute, prepareAgentLaunch, renderAgentDefinition, runSecondVoiceProcess, SECOND_VOICE_STALL_NOTIFY_SEC, verifyAgentModel } from './agent-launch.mjs';
import { lintResearchDraft } from './idea-gate.mjs';
import { codeScoutReads, codeScoutServer } from './scout-code-tools.mjs';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { openQaPass, publishPassFile, settlePass } from './qa-progress.mjs';
import { qaDeliveryState } from './qa-gate.mjs';

const terminal = new URL('./fixtures/terminal-ancestry.mjs', import.meta.url).href;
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
  catalog: () => ({ liveAvailable: false, bundled: { models: [{ slug: defaults.roles.scout.gpt.model,
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }] }] } }),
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
  const original = definition.replace('{{product}}', 'fixture').replace('{{stage}}', 'research');
  const exceptRoute = text => text.replace(/^(model|effort): .*\n/gmu, '');
  const file = f.write(CONFIG_FILE, config({}));
  for (const [role, expected] of Object.entries(defaults.roles).filter(([role]) => role.startsWith('stage-'))) {
    const defaultRoute = agentRoute({ role, host: claudeHost, file });
    assert.equal(defaultRoute.model, expected.claude.model);
    assert.equal(defaultRoute.effort, expected.claude.effort);
  }
  f.write(CHOICES_FILE, config({ [stage.role]: { model: other, effort: 'low' } }));
  const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'render', '--role', stage.role, '--host', claudeHost,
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
  assert.equal((await prepareAgentLaunch(options, goodLogins)).model, other);
});

test('a missing definition or a pack template without model names the fix instead of a path error', async t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({}));
  const name = 'mono-fixture-research';
  await assert.rejects(prepareAgentLaunch({ ...stage, file }, goodLogins), /не передан файл определения: добавьте --definition/);
  const template = f.write('template.md', `---\nname: ${name}\ndescription: fixture\n---\nbody\n`);
  await assert.rejects(prepareAgentLaunch({ ...stage, file, definition: template, name, 'session-started': new Date(Date.now() + 60000).toISOString() }, goodLogins),
    /в файле нет модели и усилия: это шаблон пака/);
});

const qa = path.join(import.meta.dirname, 'orchestrator/qa.mjs');
const qaHead = 'a'.repeat(40);
const qaIssue = 'TEST-1';
const qaChoice = { engine: 'claude', model: other, effort: 'low' };
const qaAgent = 'mono-fixture-qa';
const qaSource = fs.readFileSync(path.join(root, 'templates/qa-agent.md'), 'utf8')
  .replace('{{product}}', 'fixture');

function qaCommands(t) {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, { ...config({ qa: qaChoice }), qa: {
    mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
    data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['No external writes'],
  } });
  const choices = choice => f.write(CHOICES_FILE, config({ qa: choice }));
  const login = f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'\n');
  fs.chmodSync(login, 0o700);
  const env = { ...process.env, MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '' };
  const run = (script, ...args) => spawnSync(process.execPath, ['--import', terminal, script, ...args], { encoding: 'utf8', env });
  const common = ['--root', f.dir, '--issue', qaIssue, '--head', qaHead];
  const expected = (scope, kind) => f.write(`qa/${qaIssue}/${qaHead}/${scope}-expected.json`, {
    kind, expectedItems: kind === 'no-behavior' ? [] : [{ id: 'C1', kind: 'action', expectation: 'Start copy' }],
  });
  return { ...f, file, choices, login, run, common, expected };
}

const success = result => {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const refusal = (result, reason) => {
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, reason);
};

test('QA renders the selected Claude route and records the assigned recording before handing off to Agent', t => {
  const f = qaCommands(t);
  const draft = f.write('draft.md', qaSource);
  const render = () => f.run(launcher, 'render', '--role', 'qa', '--host', claudeHost, '--config', f.file, '--definition', draft);
  const compiled = render();
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(compiled.stdout, qaSource.replace('model: {{model}}\neffort: {{effort}}\n', '')
    .replace('\n---\n', `\nmodel: ${other}\neffort: low\n---\n`));
  const loaded = f.write('qa.md', compiled.stdout);
  const startedAfterLoad = () => new Date(Math.ceil(fs.statSync(loaded).mtimeMs) + 1000);
  const started = startedAfterLoad();
  const launch = (time, flags) => f.run(qa, 'launch-claude', ...f.common, '--config', f.file,
    '--definition', loaded, '--name', qaAgent, '--session-started', time.toISOString(), ...flags);
  const taskExpected = f.expected('task', 'behavior');
  const taskLaunch = taskExpected.replace('-expected.json', '-launch.json');
  f.choices({ ...qaChoice, model: exact, effort: 'medium' });
  refusal(launch(started, ['--recording', 'cast']), /qa .*определение устарело/);
  assert.equal(fs.existsSync(taskLaunch), false);
  const rebuilt = render();
  assert.equal(rebuilt.status, 0, rebuilt.stderr);
  f.write('qa.md', rebuilt.stdout.replace('name: ' + qaAgent, 'mcpServers: extra\nname: ' + qaAgent));
  refusal(launch(startedAfterLoad(), ['--recording', 'cast']), /неподдерживаемые поля/);
  f.write('qa.md', rebuilt.stdout);
  const changedAt = new Date(started.valueOf() + 1000);
  fs.utimesSync(loaded, changedAt, changedAt);

  const task = success(launch(started, ['--recording', 'cast']));
  assert.equal(task.launch.agent, qaAgent);
  assert.equal(task.launchFile, fs.realpathSync(taskLaunch));
  assert.deepEqual(JSON.parse(fs.readFileSync(task.launchFile)), task.launch);
  assert.equal(task.launch.family, 'claude');
  assert.equal(task.launch.model, exact);
  assert.equal(task.launch.effort, 'medium');
  assert.equal(task.progress.pass, 1);
  assert.equal(path.dirname(task.launch.mainVideo), path.dirname(task.launchFile));
  assert.equal(path.extname(task.launch.mainVideo), '.cast');
  assert.equal(fs.existsSync(task.launch.mainVideo), false);
  const retry = success(launch(started, ['--recording', 'cast']));
  assert.notEqual(retry.launch.id, task.launch.id);
  assert.notEqual(retry.launch.mainVideo, task.launch.mainVideo);

  f.expected('project', 'behavior');
  const project = success(launch(started, ['--scope', 'project', '--recording', 'webm']));
  assert.equal(project.launch.scope, 'project');
  assert.equal(path.extname(project.launch.mainVideo), '.webm');

  f.expected('task', 'no-behavior');
  const short = success(launch(started, ['--video-omission-reason', 'Only documentation changed']));
  assert.equal(short.launch.mainVideo, null);
  assert.equal(short.launch.videoOmissionReason, 'Only documentation changed');
  assert.equal(short.progress, null);
  refusal(launch(started, ['--recording', 'mp4']), /no-behavior requires a reason/);
  assert.equal(JSON.parse(fs.readFileSync(taskLaunch)).id, short.launch.id);

  f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'{"loggedIn":false}\'\nexit 1\n');
  refusal(launch(started, ['--video-omission-reason', 'Only documentation changed']), /qa \(claude-.*\).*войди в Claude/);
  assert.equal(JSON.parse(fs.readFileSync(taskLaunch)).id, short.launch.id);
});

test('owner QA refuses a different or unreadable session model and effort before writing a pass', t => {
  const f = qaCommands(t);
  const expected = f.expected('task');
  const launchFile = expected.replace('-expected.json', '-launch.json');
  const video = path.join(path.dirname(expected), 'main.cast');
  const open = (model, effort) => f.run(qa, 'open', ...f.common, '--config', f.file, '--family', 'claude',
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--main-video', video);
  refusal(open(exact, 'low'), /qa \(claude-.*, low\).*модель сессии не совпадает.*Откройте сессию.*измените роль qa/);
  refusal(open(other, 'high'), /qa \(claude-.*, low\).*усилие сессии не совпадает.*Откройте сессию/);
  refusal(open(null, 'low'), /модель текущей сессии прочитать не удалось.*Откройте сессию/);
  refusal(open(other), /усилие текущей сессии прочитать не удалось.*Откройте сессию/);
  assert.equal(fs.existsSync(launchFile), false);
  const { launch } = success(open(other, 'low'));
  assert.equal(launch.model, other);
  assert.equal(launch.effort, 'low');
  assert.equal(launch.kind, 'behavior');
  const resume = (model, effort, launchId = launch.id) => f.run(qa, 'check-owner', ...f.common,
    '--launch-id', launchId, '--config', f.file, '--family', 'claude', '--model', model, '--effort', effort);
  assert.deepEqual(success(resume(other, 'low')).launch, launch);
  refusal(resume(other, 'low', 'old-id'), /id не совпадает/);
  f.choices({ ...qaChoice, model: exact, effort: 'medium' });
  refusal(resume(exact, 'medium'), /исходный запуск записан.*Начните новый проход/);
  assert.deepEqual(JSON.parse(fs.readFileSync(launchFile)), launch);
});

test('QA attests the native Claude helper and rejects a wrong model, fallback or another launch', t => {
  const f = qaCommands(t);
  f.expected('task', 'no-behavior');
  const file = f.write('qa.md', renderAgentDefinition(qaSource, qaChoice));
  const { launch } = success(f.run(qa, 'launch-claude', ...f.common, '--config', f.file,
    '--definition', file, '--name', qaAgent, '--session-started', new Date(Date.now() + 2000).toISOString(),
    '--video-omission-reason', 'Text only'));
  const native = { agentId: 'a123', sessionId: 'session-1' };
  const prompt = { ...native, type: 'user', message: { content: `mono-qa launch: ${launch.id}\nПодтверди запуск.` } };
  const response = { ...native, type: 'assistant', message: { model: other } };
  const verify = (...rows) => f.run(qa, 'verify-claude', ...f.common, '--launch-id', launch.id,
    '--agent-id', native.agentId, '--log', f.write('agent-a123.jsonl', rows.map(row => JSON.stringify(row)).join('\n')));
  assert.deepEqual(success(verify(prompt, response)), {
    launchId: launch.id, model: other, effort: 'low', session: native.sessionId, evidence: 'assistant',
  });
  refusal(verify(prompt, { ...response, message: { model: exact } }), /qa .*не подтвердила модель.*записано/);
  refusal(verify(prompt), /qa .*не подтвердила модель/);
  refusal(verify(prompt, { ...response, agentId: 'other' }), /qa .*другому помощнику/);
  refusal(verify(response), /qa .*нет id текущего запуска/);
  refusal(verify(prompt, response, { type: 'system', subtype: 'model_refusal_fallback' }), /qa .*запрошенная модель отклонена/);
  refusal(verify(prompt, { ...response, effort: 'high' }), /qa .*усилие не совпадает/);
});

test('MONO-1080 / MONO-720: QA and stage definitions render and launch without Mono tool lists or Linear tool names', t => {
  const f = qaCommands(t);
  const compiled = f.run(launcher, 'render', '--role', 'qa', '--host', claudeHost, '--config', f.file,
    '--definition', f.write('draft.md', qaSource));
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.doesNotMatch(compiled.stdout, /^(tools|disallowedTools):/m);
  assert.doesNotMatch(compiled.stdout, /mcp__(linear|claude_ai_Linear)__/);
  f.expected('task', 'no-behavior');
  const loaded = f.write('qa.md', compiled.stdout);
  const started = new Date(Math.ceil(fs.statSync(loaded).mtimeMs) + 1000).toISOString();
  const launched = success(f.run(qa, 'launch-claude', ...f.common, '--config', f.file,
    '--definition', loaded, '--name', qaAgent, '--session-started', started, '--video-omission-reason', 'No tools list needed'));
  assert.equal(launched.launch.agent, qaAgent);
});

test('MONO-669: Claude publication serializes continuation and never confirms an agent submission', t => {
  const f = qaCommands(t);
  const pass = writeQaFixtureInputs({ root: f.dir, issue: qaIssue, head: qaHead, base: 'b'.repeat(40) });
  const opened = openQaPass({ ...pass, family: 'claude', agent: qaAgent, model: other, effort: 'low', recordingExtension: 'cast' });
  const { launch } = opened;
  writeFixtureVideo(launch.mainVideo);
  const report = fixtureReport({ ...pass, mainVideo: launch.mainVideo }, opened);
  publishPassFile({ ...pass, part: 'report', value: report });
  assert.equal(settlePass(pass).action, 'closed');
  const submit = (action, ...args) => f.run(qa, action, ...f.common, '--launch-id', launch.id, ...args);
  const log = agentId => f.write('agent-' + agentId + '.jsonl', [
    { agentId, sessionId: 'session', type: 'user', message: { content: 'mono-qa launch: ' + launch.id } },
    { agentId, sessionId: 'session', type: 'assistant', message: { model: other } },
    { agentId, sessionId: 'session', type: 'user', message: { content: [
      `mono-qa check: ${launch.id}`, `mono-qa video: ${launch.mainVideo}`,
      `Выполни mono:qa, проход ${opened.progress.pass}. Запуск: ${JSON.stringify(launch)}`,
      `Ожидания: ${JSON.stringify(pass.expected)}`, 'Верни JSON отчёта целиком в заборе.',
    ].join('\n') } },
    { agentId, sessionId: 'session', type: 'assistant', message: { model: other, stop_reason: 'end_turn',
      content: [{ type: 'text', text: '`````json\n' + JSON.stringify(report) + '\n`````' }] } },
  ].map(row => JSON.stringify(row)).join('\n'));
  const begin = agentId => submit('publication-claude-begin', '--agent-id', agentId, '--log', log(agentId));
  const active = agentId => submit('publication-claude-active', '--agent-id', agentId, '--log', log(agentId));
  const end = token => submit('publication-claude-end', '--token', token);
  refusal(active('agent-a'), /нет активного хода/);
  const first = success(begin('agent-a'));
  assert.equal(first.agentId, 'agent-a');
  assert.equal(first.launchId, launch.id);
  assert.match(first.prompt, /До записи прочитай все страницы комментариев и вложения задачи через RetrieveEntities/);
  assert.ok(first.prompt.includes(path.basename(launch.mainVideo)));
  assert.ok(!first.prompt.includes(first.token));
  const bodyAt = turn => fs.readFileSync(path.join(pass.dir, 'publish-' + launch.id + '-' + turn, 'body.md'), 'utf8');
  const linear = { comments: [{ id: 'comment', body: bodyAt(1) }], attachments: [] };
  refusal(begin('agent-a'), /уже публикует/);
  refusal(end('wrong'), /нет активного хода/);
  refusal(active('agent-b'), /исходный помощник/);
  const recovered = success(active('agent-a'));
  assert.deepEqual(recovered, { launchId: launch.id, agentId: 'agent-a', turn: 1, token: first.token });
  refusal(begin('agent-a'), /уже публикует/);
  const fakeConfirmation = { launchId: launch.id, commentId: 'comment', attachmentId: 'video' };
  for (const folder of [f.dir, path.join(pass.dir, 'publish-' + launch.id + '-1')])
    fs.writeFileSync(path.join(folder, 'task-publication.json'), JSON.stringify(fakeConfirmation));
  assert.match(qaDeliveryState(pass).reason, /не опубликовано/);
  success(end(recovered.token));
  refusal(active('agent-a'), /нет активного хода/);
  refusal(begin('agent-b'), /исходный помощник/);
  const retry = success(begin('agent-a'));
  assert.equal(retry.turn, 2);
  assert.equal(bodyAt(2), linear.comments[0].body);
  assert.match(retry.prompt, /Публикуй только недостающие/);
  linear.attachments.push({ id: 'video', bytes: fs.readFileSync(launch.mainVideo) });
  // A delayed end for the first turn cannot release the active retry.
  refusal(end(first.token), /нет активного хода/);
  refusal(begin('agent-a'), /уже публикует/);
  success(end(retry.token));
  assert.match(qaDeliveryState(pass).reason, /не опубликовано/);
  assert.equal(linear.comments.length, 1);
  assert.equal(linear.attachments.length, 1);
  const [comment] = linear.comments, [attachment] = linear.attachments;
  const download = path.join(f.dir, 'download.cast');
  fs.writeFileSync(download, attachment.bytes);
  success(submit('confirm-publication', '--comment-id', comment.id, '--body-file', f.write('readback.md', comment.body),
    '--attachment-id', attachment.id, '--downloaded-file', download));
  assert.equal(qaDeliveryState(pass).state, 'passed');
});

test('three scout definitions get the scout model and effort without tool lists or denials', async t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({ scout: { engine: 'claude', model: other, effort: 'low' } }));
  for (const kind of ['code', 'linear', 'web']) {
    const source = fs.readFileSync(path.join(root, 'agents', kind + '-scout.md'), 'utf8');
    const route = agentRoute({ role: 'scout', host: claudeHost, file });
    const compiled = renderAgentDefinition(source, route);
    assert.equal(compiled.replace(/^model: .*\neffort: .*\n/mu, ''), source);
    assert.doesNotMatch(compiled, /^(tools|disallowedTools):/m);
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
  const valid = spawnSync(process.execPath, ['--import', terminal, launcher, ...args], { env, encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).model, selected);
  assert.equal(JSON.parse(valid.stdout).mode, 'codex-agent');

  f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'Not logged in\'\nexit 1\n');
  const rejected = spawnSync(process.execPath, ['--import', terminal, launcher, ...args], { env, encoding: 'utf8' });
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
      error.message === `scout (${model}): вынесено в отдельный проект`);
  }
});

test('MONO-711: agent-launch refuses an explicit GPT stage route on both hosts', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, config({}));
  f.write(CHOICES_FILE, config({ [stage.role]: { model: 'gpt-latest' } }));
  for (const host of [claudeHost, 'codex']) {
    const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'check', '--role', stage.role,
      '--host', host, '--config', file, '--delegated'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.trim(), `${stage.role} (${defaults.roles[stage.role].gpt.model}): вынесено в отдельный проект`);
  }
});

test('MONO-711: agent-launch refuses GPT QA with a terminal recipe only in the pack registry', t => {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, { projectName: 'Mono Agent Workflow', ...config({ qa: { model: 'gpt-latest' } }) });
  const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'check', '--role', 'qa',
    '--host', claudeHost, '--config', file, '--delegated'], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^qa \(.+\): рецепт QA есть только в реестре пака, перенеси рецепт в конфиг продукта\n$/);
});

test('model admission still rejects a bad effort, unavailable model catalog or unknown login on launch', async () => {
  await assert.rejects(prepareAgentLaunch(scout, { ...goodLogins, catalog: () => ({ bundled: { models: [] }, liveAvailable: false }) }), /scout.*живой список недоступен/);
  await assert.rejects(prepareAgentLaunch(scout, { ...goodLogins, catalog: () => ({ liveAvailable: false, bundled: { models: [{
    slug: defaults.roles.scout.gpt.model, supported_reasoning_levels: [{ effort: 'low' }],
  }] } }) }), /глубина high/);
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

const readRollout = (dir, name) => fs.readFileSync(path.join(root, 'scripts/fixtures', dir, name + '.jsonl'), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));
const recordedTurns = events => events.filter(event => event.type === 'turn_context').map(event => event.payload.turn_id);

// These journals share the model recorded before the pack changed its scout default.
const recordedScout = readRollout('codex-gpt-scout-live', 'scout-code').find(event => event.type === 'turn_context');
const codexScoutRoute = { ...agentRoute(scout), role: 'scout', model: recordedScout.payload.model };
const codexToolError = error => error.message.startsWith(`scout (${codexScoutRoute.model}): инструмент Codex вернул ошибку`);

test('Codex evidence uses the specified scout turn and compares both recorded fields in live journals', async t => {
  for (const name of ['scout-code', 'scout-linear', 'scout-web']) {
    await t.test(name, () => {
      const events = readRollout('codex-gpt-scout-live', name);
      const [turn] = recordedTurns(events);
      const { model, effort } = codexScoutRoute;
      assert.deepEqual(verifyAgentModel(events, codexScoutRoute, { turn }), { model, effort, turn });
      assert.throws(() => verifyAgentModel(events, { ...codexScoutRoute, model: 'other' }, { turn }), /scout \(other\).*журнал хода/);
      assert.throws(() => verifyAgentModel(events, { ...codexScoutRoute, effort: 'low' }, { turn }), /журнал хода/);
      assert.throws(() => verifyAgentModel(events, codexScoutRoute, { turn: 'other' }), /журнал хода/);
    });
  }
});

test('Codex rejects both old code scout turns with a failed command', async t => {
  const events = readRollout('codex-gpt-rights-probe/rollouts', 'scout-code');
  const turns = recordedTurns(events);
  assert.equal(turns.length, 2);
  for (const [index, turn] of turns.entries()) {
    await t.test(`turn ${index + 1}`, () => {
      assert.throws(() => verifyAgentModel(events, codexScoutRoute, { turn }), codexToolError);
    });
  }
});

test('Codex rejects a live missing Linear issue even though its exec script completed', () => {
  const events = readRollout('codex-gpt-scout-live', 'scout-linear-missing');
  const [turn] = recordedTurns(events);
  assert.throws(() => verifyAgentModel(events, codexScoutRoute, { turn }), codexToolError);
});

const testTurn = 'selected-turn';
const codexEvent = (type, fields = {}) => ({ type: 'event_msg', payload: { type, turn_id: testTurn, ...fields } });
const taskStart = turn => codexEvent('task_started', { turn_id: turn });
const expectedCodexProof = { model: codexScoutRoute.model, effort: codexScoutRoute.effort, turn: testTurn };
const turnContext = { type: 'turn_context', payload: { turn_id: testTurn, model: expectedCodexProof.model, effort: expectedCodexProof.effort } };
const codexResponse = (type, fields) => ({ type: 'response_item', payload: { type, ...fields } });
const functionCall = (name, call_id = 'call', args = {}) => codexResponse('function_call', { name, call_id, arguments: JSON.stringify(args) });
const functionOutput = (output, call_id = 'call') => codexResponse('function_call_output', { call_id, output });
const customCall = codexResponse('custom_tool_call', { name: 'exec', call_id: 'script' });
const customOutput = (...parts) => codexResponse('custom_tool_call_output', {
  call_id: 'script', output: parts.map(text => ({ type: 'input_text', text })),
});
const commandOutput = (exit, body = '') => `Chunk ID: 123\nWall time: 0.0 seconds\nProcess exited with code ${exit}\nOutput:\n${body}`;
const runningCommand = 'Chunk ID: 123\nProcess running with session ID 42\nOutput:\n';
const completedScript = 'Script completed\nWall time 0.0 seconds\nOutput:\n';
const verifyTurn = (...rows) => verifyAgentModel([taskStart(testTurn), turnContext, ...rows], codexScoutRoute, { turn: testTurn });

test('MONO-585: Codex QA rejects unfinished calls but accepts commands that ended nonzero', () => {
  const verifyQa = (...rows) => verifyAgentModel([taskStart(testTurn), turnContext, ...rows],
    { ...codexScoutRoute, role: 'qa' }, { turn: testTurn });
  const command = functionCall('exec_command');
  assert.throws(() => verifyQa(command, functionOutput(runningCommand)), /команда не завершилась/);
  assert.throws(() => verifyQa(command), /команда не завершилась/);
  assert.throws(() => verifyQa(functionCall('apply_patch')), /неизвестный вид результата/);
  const item = { type: 'CommandExecution', id: 'nested' };
  const started = codexEvent('item_started', { item });
  assert.throws(() => verifyQa(started), /команда не завершилась/);

  assert.deepEqual(verifyQa(command, functionOutput(commandOutput(1))), expectedCodexProof);
  assert.deepEqual(verifyQa(command, functionOutput(runningCommand),
    functionCall('write_stdin', 'poll', { session_id: 42 }), functionOutput(commandOutput(2), 'poll')), expectedCodexProof);
  assert.deepEqual(verifyQa(command, functionOutput(runningCommand), functionCall('exec_command', 'other'),
    functionOutput(commandOutput(1), 'other'), functionCall('write_stdin', 'poll', { session_id: 42 }),
    functionOutput(commandOutput(0), 'poll')), expectedCodexProof);
  assert.deepEqual(verifyQa(started,
    codexEvent('item_completed', { item: { ...item, status: 'failed', exit_code: 1 } })), expectedCodexProof);
  assert.deepEqual(verifyQa(customCall, customOutput('[{"status":"fulfilled","value":{"session_id":42,"output":""}},' +
    '{"status":"fulfilled","value":{"session_id":42,"exit_code":1,"output":""}}]')), expectedCodexProof);
});

test('Codex second voice accepts finished commands that exited nonzero and still rejects broken tools', () => {
  const verifyVoice = (...rows) => verifyAgentModel([taskStart(testTurn), turnContext, ...rows],
    { ...codexScoutRoute, role: 'second-voice' }, { turn: testTurn });
  const command = functionCall('exec_command');
  const diffCommand = functionCall('exec_command', 'diff-call', { cmd: 'diff -u a.md b.md' });
  const item = { type: 'CommandExecution', id: 'search' };
  const diffItem = { type: 'CommandExecution', id: 'diff-check' };
  // An empty rg/grep or a `diff` that finds differences exits 1; the review answer must survive it.
  assert.deepEqual(verifyVoice(command, functionOutput(commandOutput(1))), expectedCodexProof);
  assert.deepEqual(verifyVoice(diffCommand, functionOutput(commandOutput(1, '--- a.md\n+++ b.md\n@@ -1 +1 @@\n-old\n+new\n'), 'diff-call')), expectedCodexProof);
  assert.deepEqual(verifyVoice(codexEvent('item_started', { item }),
    codexEvent('item_completed', { item: { ...item, status: 'failed', exit_code: 1 } })), expectedCodexProof);
  assert.deepEqual(verifyVoice(codexEvent('item_started', { item: diffItem }),
    codexEvent('item_completed', { item: { ...diffItem, status: 'failed', exit_code: 1 } })), expectedCodexProof);
  assert.throws(() => verifyVoice(command, functionOutput(runningCommand)), /команда не завершилась/);
  assert.throws(() => verifyVoice(codexEvent('item_completed', { item: { type: 'McpToolCall', status: 'failed', result: {} } })),
    /McpToolCall завершился ошибкой/);
  assert.throws(() => verifyVoice(codexEvent('item_completed', { item: { ...item, status: 'failed' } })),
    /CommandExecution завершился ошибкой/);
});

test('Codex rejects each failed or unrecognized result in the selected turn', async t => {
  const command = functionCall('exec_command');
  const cases = [
    ['code 1 with output', [command, functionOutput(commandOutput(1, 'text'))], /код выхода 1/],
    ['code 1 without output', [command, functionOutput(commandOutput(1))], /код выхода 1/],
    ['code 2', [command, functionOutput(commandOutput(2, 'search failed'))], /код выхода 2/],
    ['write_stdin code 1', [functionCall('write_stdin'), functionOutput(commandOutput(1))], /код выхода 1/],
    ['command without a service exit line', [command, functionOutput('Chunk ID: 123\nOutput:\nProcess exited with code 0')], /не завершилась/],
    ['running session after the turn ends', [command, functionOutput(runningCommand)], /не завершилась/],
    ['another command finished while the session was running', [command, functionOutput(runningCommand),
      functionCall('exec_command', 'another'), functionOutput(commandOutput(0), 'another')], /не завершилась/],
    ['command never returned a result', [command], /не завершилась/],
    ['patch rejected by another function', [functionCall('apply_patch'), functionOutput('patch rejected: read-only')], /правка отклонена/],
    ['settled array rejected', [customCall, customOutput('[{"status":"rejected","reason":"denied"}]')], /вызов в скрипте отклонён/],
    ['results object rejected', [customCall, customOutput('{"results":[{"status":"rejected","reason":"denied"}]}')], /вызов в скрипте отклонён/],
    ['settled array nonzero exit', [customCall, customOutput('[{"status":"fulfilled","value":{"exit_code":1,"output":""}}]')], /код выхода 1/],
    ['results object nonzero exit in a JSON string', [customCall, customOutput(JSON.stringify({ results: [
      { status: 'fulfilled', value: '{"exit_code":1,"output":""}' },
    ] }))], /код выхода 1/],
    ['standalone JSON nonzero exit', [customCall, customOutput('{"exit_code":1,"output":""}')], /код выхода 1/],
    ['settled array with a running command', [customCall, customOutput('[{"status":"fulfilled","value":{"session_id":42,"exit_code":null,"output":""}}]')], /не завершилась/],
    ['results object with a running command in a JSON string', [customCall, customOutput(JSON.stringify({ results: [
      { status: 'fulfilled', value: '{"session_id":42,"output":""}' },
    ] }))], /не завершилась/],
    ['settled command without an exit code or session id', [customCall, customOutput('[{"status":"fulfilled","value":{"chunk_id":"a1b2","output":""}}]')], /не завершилась/],
    ['settled command with a null exit code and no session id', [customCall, customOutput('[{"status":"fulfilled","value":{"exit_code":null,"output":""}}]')], /не завершилась/],
    ['standalone JSON with a running command', [customCall, customOutput('{"session_id":42,"exit_code":null,"output":""}')], /не завершилась/],
    ['unrelated exit code leaves the custom command running', [customCall, customOutput('[{"status":"fulfilled","value":{"session_id":42,"output":""}},{"status":"fulfilled","value":{"exit_code":0,"output":""}}]')], /не завершилась/],
    ['unparseable custom output', [customCall, customOutput('not JSON')], /неизвестный вид результата/],
    ['unrecognized JSON object', [customCall, customOutput('{"anything":true}')], /неизвестный вид результата/],
    ['failed code-mode script', [customCall, customOutput('Script failed\nWall time 0.0 seconds\nOutput:\n')], /неизвестный вид результата/],
    ['unfinished code-mode script', [customCall], /неизвестный вид результата/],
    ['result without a call', [functionOutput(commandOutput(0))], /без парного вызова/],
    ['custom result paired with a function call', [functionCall('exec', 'script'), customOutput(completedScript)], /без парного вызова/],
    ['unknown output', [command, codexResponse('future_output', { call_id: 'call' })], /неизвестный вид результата/],
    ['direct MCP call interrupted before its result', [functionCall('mcp__linear__RetrieveEntities')], /вызов MCP или веба не завершился/],
    ['direct web call answered only in the next turn', [functionCall('web.run'), taskStart('next'), functionOutput('[]')], /вызов MCP или веба не завершился/],
    ['direct web output without service evidence', [functionCall('web.run'), functionOutput('[]')], /неизвестный вид результата/],
    ['direct Linear output without service evidence', [functionCall('mcp__linear__RetrieveEntities'), functionOutput('{}')], /неизвестный вид результата/],
  ];
  for (const [name, events, reason] of cases) {
    await t.test(name, () => assert.throws(() => verifyTurn(...events), error =>
      codexToolError(error) && reason.test(error.message)));
  }
});

test('Codex accepts direct MCP and web calls with matching results in the selected turn', () => {
  assert.deepEqual(verifyTurn(
    functionCall('mcp__linear__RetrieveEntities', 'linear'),
    functionCall('web.run', 'web'),
    codexEvent('item_completed', { item: { type: 'McpToolCall', id: 'linear', status: 'completed', result: { isError: false } } }),
    functionOutput('{}', 'linear'),
    codexEvent('item_completed', { item: { type: 'Extension', kind: 'web.search', id: 'web' } }),
    functionOutput('[]', 'web'),
  ), expectedCodexProof);
});

test('Codex code mode reads service outcomes for commands, MCP and web', async t => {
  const cases = [
    ['command exit code', codexEvent('item_completed', { item: { type: 'CommandExecution', status: 'completed', exit_code: 1 } }), /код выхода 1/],
    ['failed command status', codexEvent('item_completed', { item: { type: 'CommandExecution', status: 'failed', exit_code: 0 } }), /CommandExecution завершился ошибкой/],
    ['unfinished command', codexEvent('item_started', { item: { type: 'CommandExecution', id: 'exec-pending', status: 'in_progress', exit_code: null } }), /не завершилась/],
    ['MCP isError even with completed status', codexEvent('item_completed', { item: { type: 'McpToolCall', status: 'completed', result: { isError: true } } }), /McpToolCall завершился ошибкой/],
    ['failed MCP status without isError', codexEvent('item_completed', { item: { type: 'McpToolCall', status: 'failed', result: {} } }), /McpToolCall завершился ошибкой/],
    ['failed web status, if exposed', codexEvent('item_completed', { item: { type: 'Extension', kind: 'web.search', status: 'failed' } }), /Extension завершился ошибкой/],
  ];
  for (const [name, event, reason] of cases) {
    await t.test(name, () => assert.throws(() => verifyTurn(customCall, event, customOutput(completedScript, 'anything')), error =>
      codexToolError(error) && reason.test(error.message)));
  }
});

test('Codex accepts zero-exit searches, reads the header only and can finish a running session', () => {
  assert.deepEqual(verifyTurn(functionCall('exec_command', 'call', { cmd: 'rg missing VERSION || test $? -eq 1' }),
    functionOutput(commandOutput(0))), expectedCodexProof);
  assert.deepEqual(verifyTurn(functionCall('exec_command'), functionOutput(commandOutput(0, 'Process exited with code 1\npatch rejected'))), expectedCodexProof);
  assert.deepEqual(verifyTurn(functionCall('exec_command'), functionOutput(runningCommand),
    functionCall('write_stdin', 'poll', { session_id: 42 }), functionOutput(commandOutput(0), 'poll')), expectedCodexProof);
  assert.deepEqual(verifyTurn(customCall, customOutput(completedScript, '{"exit_code":1,"status":"rejected"}')), expectedCodexProof);
  assert.deepEqual(verifyTurn(customCall, customOutput('{"exit_code":0,"output":"patch rejected"}')), expectedCodexProof);
  assert.deepEqual(verifyTurn(customCall, customOutput('{"results":[{"status":"fulfilled","value":"ordinary text"}]}')), expectedCodexProof);
  assert.deepEqual(verifyTurn(customCall, customOutput('[{"status":"fulfilled","value":{"session_id":42,"output":""}},{"status":"fulfilled","value":{"session_id":42,"exit_code":0,"output":""}}]')), expectedCodexProof);
});

test('Codex scopes results and their calls to the requested task_started boundary', () => {
  const previous = taskStart('previous');
  const next = taskStart('next');
  const command = functionCall('exec_command');
  const failed = functionOutput(commandOutput(1));
  const run = events => verifyAgentModel(events, codexScoutRoute, { turn: testTurn });
  assert.throws(() => run([previous, turnContext]), /журнал хода Codex не подтвердил модель/);
  assert.throws(() => run([previous, turnContext, taskStart(testTurn)]), /журнал хода Codex не подтвердил модель/);
  assert.throws(() => run([previous, command, taskStart(testTurn), turnContext, failed]), /без парного вызова/);
  assert.equal(run([previous, command, failed, taskStart(testTurn), turnContext, next, command, failed]).turn, testTurn);
  assert.equal(run([taskStart(testTurn), turnContext,
    codexEvent('item_completed', { turn_id: 'other-turn', item: { type: 'CommandExecution', status: 'failed', exit_code: 1 } }),
  ]).turn, testTurn);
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
const mcpConfigArg = value('--mcp-config');
const configuredServers = mcpConfigArg ? Object.keys((mcpConfigArg.trim().startsWith('{') ? JSON.parse(mcpConfigArg) : JSON.parse(fs.readFileSync(mcpConfigArg, 'utf8'))).mcpServers ?? {}) : [];
const code = allowedTools.includes(${JSON.stringify(codeScoutReads[0])});
const linearServerName = !code ? configuredServers[0] ?? null : null;
const mcp_servers = linearServerName ? [{ name: linearServerName, status: input.includes('unavailable source') ? 'needs-auth' : 'connected' }]
  : code ? [{ name: ${JSON.stringify(codeScoutServer)}, status: 'connected' }] : [];
const linearPrefix = linearServerName ? 'mcp__' + linearServerName.replace(/[^a-zA-Z0-9_-]/g, '_') + '__' : '';
const tools = input.includes('only ListTeams') ? [linearPrefix + 'ListTeams']
  : input.includes('only RetrieveEntities') ? [linearPrefix + 'RetrieveEntities']
  : input.includes('missing source tools') ? [] : allowedTools;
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
  const run = (kind, host, log, extra = []) => spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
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
  assert.equal(launch.args.includes('--disallowedTools'), false);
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
  assert.deepEqual(linearLaunch.args.slice(linearLaunch.args.indexOf('--allowedTools') + 1), ['mcp__linear']);
  assert.equal(linearLaunch.args[linearLaunch.args.indexOf('--tools') + 1], '');
  assert.match(linearLaunch.input, /Найди связанную инициативу и прочитай апдейты проекта\./);
  assert.ok(!linearLaunch.input.includes(task));
  assert.equal(linearLaunch.GH_CONFIG_DIR, undefined);
  assert.equal(linearLaunch.ENABLE_TOOL_SEARCH, 'false');
  assert.equal(linearLaunch.MCP_CONNECTION_NONBLOCKING, 'false');

  // Regression (MONO-1080 / MONO-720 #1): any connected Linear MCP server name (e.g. linear_alt) works.
  const linearAlt = f.write('linear-alt.json', { mcpServers: { linear_alt: { type: 'http', url: 'https://example.invalid/mcp' } } });
  const altRun = run('linear', claudeHost, 'linear-alt.jsonl', ['--mcp-config', linearAlt, '--task', task]);
  assert.equal(altRun.status, 0, altRun.stderr);
  assert.equal(JSON.parse(altRun.stdout).result, 'scout finding');
  const altLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.deepEqual(altLaunch.args.slice(altLaunch.args.indexOf('--allowedTools') + 1), ['mcp__linear_alt']);

  // Regression (MONO-1080 / MONO-720 #2): successful answer with ListTeams or RetrieveEntities is never rejected by tool-name verdict.
  for (const [label, promptText, mcpFlag] of [
    ['list-teams', 'only ListTeams', connection],
    ['retrieve-entities', 'only RetrieveEntities', connection],
    ['alt-list-teams', 'only ListTeams', ['--mcp-config', linearAlt]],
  ]) {
    f.write('prompt.md', promptText);
    const ok = run('linear', claudeHost, `linear-${label}.jsonl`, mcpFlag);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).result, 'scout finding');
  }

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

  for (const promptText of ['unavailable source', 'denied tool']) {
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
  assert.match(broad.stderr, /scout .*одним подключением Linear/);
  assert.ok(!fs.existsSync(path.join(f.dir, 'broad.jsonl')));
  assert.equal(fs.readFileSync(observed, 'utf8'), beforeBroad);

  f.write('prompt.md', 'another model');
  const mismatch = run('web', claudeHost, 'web.jsonl');
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /scout .*не подтвердила модель.*wrong-model/);
  const web = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(web.args[web.args.indexOf('--tools') + 1], 'WebSearch,WebFetch');
  assert.equal(web.args.includes('--disallowedTools'), false);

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
  const ranStage = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage-probe', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--definition', stageDefinition, '--name', name, '--session-started', started,
    '--prompt', prompt, '--log', stream], { env, encoding: 'utf8' });
  assert.equal(ranStage.status, 0, ranStage.stderr);
  const stageProof = JSON.parse(ranStage.stdout);
  assert.equal(stageProof.effort, 'medium');
  const stageLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(stageLaunch.args[stageLaunch.args.indexOf('--agent') + 1], name);
  assert.equal(stageLaunch.args[stageLaunch.args.indexOf('--effort') + 1], 'medium');
  assert.ok(!stageLaunch.args.includes('--model'));
  const verify = spawnSync(process.execPath, ['--import', terminal, launcher, 'verify', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--log', stream, '--transcript', stageProof.transcript], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).effort, 'medium');
});

test('second voice CLI reports SIGTERM for both engines and preserves ordinary exit codes', async t => {
  for (const [engine, host, label] of [['claude', claudeHost, 'Claude Code'], ['codex', 'codex', 'Codex']]) {
    await t.test(engine, t => {
      const f = workspace(t);
      const model = defaults.roles['second-voice'][engine === 'claude' ? 'claude' : 'gpt'].model;
      const catalog = { models: [{ slug: model, supported_reasoning_levels: [{ effort: 'low' }] }] };
      const binary = f.write('bin/' + engine, `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
} else if (args[0] === 'login') {
  console.log('Logged in using ChatGPT');
} else if (args[0] === 'debug') {
  console.log(${JSON.stringify(JSON.stringify(catalog))});
} else if (require('node:fs').readFileSync(0, 'utf8').includes('stop with SIGTERM')) {
  process.kill(process.pid, 'SIGTERM');
} else {
  process.exit(1);
}
`);
      fs.chmodSync(binary, 0o700);
      const file = f.write(CONFIG_FILE, config({}));
      f.write(CHOICES_FILE, config({ 'second-voice': { engine, model, effort: 'low' } }));
      const auth = f.write('codex-home/auth.json', {});
      for (const [promptText, reason] of [['stop with SIGTERM', 'остановлен сигналом SIGTERM'], ['exit with code 1', 'вернул код 1']]) {
        const prompt = path.join(os.homedir(), '.mono-agent-workflow/decisions/prompt.md');
        fs.mkdirSync(path.dirname(prompt), { recursive: true });
        fs.writeFileSync(prompt, promptText);
        const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'second-voice', '--host', host,
          '--author-family', engine === 'claude' ? 'gpt' : 'claude', '--config', file, '--prompt', prompt,
          '--log', path.join(os.homedir(), '.mono-agent-workflow/decisions', engine + promptText + '.jsonl')], {
          cwd: f.dir, encoding: 'utf8', timeout: 120_000,
          env: { ...process.env, PATH: path.dirname(binary) + path.delimiter + process.env.PATH,
            CODEX_HOME: path.dirname(auth), CLAUDE_CONFIG_DIR: f.dir, MONO_LOGIN_PROBE_BIN: '', MONO_MODEL_CATALOG_BIN: '' },
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, '');
        assert.ok(result.stderr.trimEnd().endsWith(`${label} ${reason}`), result.stderr);
      }
    });
  }
});

test('second voice CLI publishes verified blockers and clears them only on a fresh approved conclusion', t => {
  const f = workspace(t);
  const auth = f.write('codex-home/auth.json', {});
  const model = defaults.roles['second-voice'].gpt.model;
  const opus = defaults.roles['second-voice'].claude.model;
  const launches = path.join(f.dir, 'launches.jsonl');
  const timeouts = path.join(f.dir, 'timeouts.jsonl');
  const observeTimeout = f.write('observe-timeout.mjs', `
    import fs from 'node:fs';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const origSpawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      const child = origSpawn(command, args, options);
      if (args.includes('-p') || args[0] === 'exec') {
        let written = '';
        const origWrite = child.stdin.write.bind(child.stdin);
        const origEnd = child.stdin.end.bind(child.stdin);
        child.stdin.write = (chunk, ...rest) => { if (chunk != null) written += String(chunk); return origWrite(chunk, ...rest); };
        child.stdin.end = (chunk, ...rest) => {
          if (chunk != null) written += String(chunk);
          fs.appendFileSync(${JSON.stringify(timeouts)}, JSON.stringify({ command, timeout: options?.timeout ?? null, line: written.split("\\n")[0], hasDiffExitRule: /Код выхода 1 у diff/u.test(written) }) + '\\n');
          return origEnd(chunk, ...rest);
        };
      }
      return child;
    };
    syncBuiltinESMExports();
  `);
  const mode = path.join(f.dir, 'mode');
  const catalogSpec = path.join(f.dir, 'catalog-spec.json');
  const catalogFixture = path.join(import.meta.dirname, 'test-fixtures/codex-model-catalog.cjs');
  const bin = path.join(f.dir, 'bin');
  const fake = engine => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), engine = ${JSON.stringify(engine)};
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
const emit = event => console.log(JSON.stringify(event));
if (args.includes('auth')) {
  emit({ loggedIn: mode !== 'logout', authMethod: 'claude.ai' });
  process.exit(mode === 'logout' ? 1 : 0);
}
if (args[0] === 'login') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args[0] === 'debug') {
  if (fs.existsSync(${JSON.stringify(catalogSpec)})) {
    require(${JSON.stringify(catalogFixture)})(args, JSON.parse(fs.readFileSync(${JSON.stringify(catalogSpec)}, 'utf8')));
    process.exit(0);
  }
  if (args.join(' ') !== 'debug models --bundled') process.exit(98);
  emit({models:[{slug:${JSON.stringify(model)},supported_reasoning_levels:[{effort:'low'},{effort:'high'}],
    apply_patch_tool_type:'freeform',experimental_supported_tools:['spawn_agent'],tool_mode:'code_mode_only',
    multi_agent_version:'v2',node_repl_disabled:false,supports_search_tool:true}]});
  process.exit(0);
}
const requested = args[args.indexOf('--model') + 1];
const session = engine === 'claude' ? args[args.indexOf('--session-id') + 1] : require('node:crypto').randomUUID();
const catalogArg = args.find(arg => arg.startsWith('model_catalog_json='));
const catalog = catalogArg && JSON.parse(fs.readFileSync(JSON.parse(catalogArg.slice('model_catalog_json='.length)), 'utf8'));
fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({engine,args,session,catalog,home:process.env.CODEX_HOME}) + '\\n');
if (mode === 'model-unavailable') {
  emit({type:'turn.failed',error:{message:'The selected model does not exist or you do not have access'}});
  process.exit(0);
}
const answer = mode === 'empty' ? {} :
  mode === 'block' ? {verdict:'block', conclusion:'Диапазон входных значений не указан.'}
    : {verdict:'approve', conclusion:'Сверены договор и черновик. Упоминание spawn_agent в тексте.'};
if (engine === 'claude') {
  emit({type:'system',subtype:'init',model:requested,session_id:session,mcp_servers:[]});
  if (mode === 'fallback') emit({type:'system',subtype:'model_refusal_fallback',fallback_model:'other'});
  emit({type:'assistant',session_id:session,message:{model:requested}});
  if (mode === 'read-failed') {
    emit({type:'user',session_id:session,message:{content:[{type:'tool_result',is_error:true,content:'Read failed'}]}});
  }
  emit({type:'result',subtype:'success',is_error:false,result:JSON.stringify(answer),structured_output:answer,
    permission_denials:mode === 'read-denied' ? [{tool_name:'Read'}] : []});
} else {
  const turn = 'turn-1';
  const directory = path.join(process.env.CODEX_HOME,'sessions','2026','12','06');
  fs.mkdirSync(directory,{recursive:true});
  const effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
  const log = [
    {type:'session_meta',payload:{id:session}},
    {type:'event_msg',payload:{type:'task_started',turn_id:turn}},
    {type:'turn_context',payload:{turn_id:turn,model:requested,effort}},
  ];
  if (mode === 'tool-failed') {
    log.push({type:'event_msg',payload:{type:'item_completed',turn_id:turn,item:{type:'CommandExecution',status:'failed'}}});
  }
  if (mode === 'search-empty' || mode === 'helper-stream-failed-command') {
    log.push({type:'event_msg',payload:{type:'item_completed',turn_id:turn,item:{type:'CommandExecution',status:'failed',exit_code:1}}});
  }
  if (mode.startsWith('helper-') && !mode.startsWith('helper-stream')) {
    const call_id = 'helper-call';
    const [namespace, name] = {
      'helper-completed':['collaboration', 'spawn_agent'],
      'helper-pending':[undefined, 'spawn_agent'],
      'helper-namespace':['collaboration', 'send_message'],
      'helper-qualified':[undefined, 'collaboration.spawn_agent'],
    }[mode];
    log.push({type:'response_item',payload:{type:'function_call',namespace,name,call_id}});
    if (mode === 'helper-completed') {
      log.push({type:'response_item',payload:{type:'function_call_output',call_id,output:'{"agent_id":"child"}'}});
    }
  }
  log.push({type:'event_msg',payload:{type:'task_complete',turn_id:turn}});
  fs.writeFileSync(path.join(directory,'rollout-fixture-'+session+'.jsonl'),log.map(event=>JSON.stringify(event)).join('\\n'));
  emit({type:'thread.started',thread_id:session});
  if (mode.startsWith('helper-stream')) emit({type:'item.started',item:{type:'collab_tool_call',tool:'wait',status:'in_progress'}});
  emit({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}});
  emit({type:'turn.completed'});
}
`;
  for (const engine of ['claude', 'codex']) fs.chmodSync(f.write('bin/' + engine, fake(engine)), 0o700);
  const prompt = path.join(os.homedir(), '.mono-agent-workflow/decisions/prompt.md');
  fs.mkdirSync(path.dirname(prompt), { recursive: true });
  fs.writeFileSync(prompt, 'Сверь договор и черновик.');
  const file = f.write(CONFIG_FILE, config({}));
  const choose = route => f.write(CHOICES_FILE, config({ 'second-voice': route }));
  let runs = 0;
  const run = (host, family, state, dir = path.join(os.homedir(), '.mono-agent-workflow/decisions'), draft = prompt, roots = []) => {
    f.write('mode', state);
    return spawnSync(process.execPath, ['--import', terminal, '--import', observeTimeout, launcher, 'second-voice', '--host', host,
      '--author-family', family, '--config', file, '--prompt', draft, '--log', path.join(dir, `run-${++runs}.jsonl`), ...roots,
      ...(runs === 1 ? ['--work-started', '2026-01-01T00:00:00Z', '--round', '2', '--round-limit', '3'] : [])], {
      cwd: f.dir, encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        CODEX_HOME: path.dirname(auth), CLAUDE_CONFIG_DIR: f.dir, MONO_LOGIN_PROBE_BIN: '', MONO_MODEL_CATALOG_BIN: '' },
    });
  };

  choose({ engine: 'claude', model: opus });
  const first = run('claude-code', 'claude', 'block');
  assert.equal(first.status, 1, first.stderr);
  assert.match(first.stderr, /second-voice.*блокер/u);
  const blocked = JSON.parse(first.stdout);
  assert.equal(blocked.verdict, 'block');
  assert.equal(blocked.conclusion, 'Диапазон входных значений не указан.');
  assert.equal(blocked.requestedModel, opus);
  assert.equal(blocked.recordNote, 'противовес той же семьи');

  const second = run('claude-code', 'claude', 'approve');
  assert.equal(second.status, 0, second.stderr);
  const approved = JSON.parse(second.stdout);
  assert.equal(approved.verdict, 'approve');
  assert.equal(approved.recordNote, blocked.recordNote);
  assert.notEqual(approved.session, blocked.session);
  const claudeFromCodex = run('codex', 'gpt', 'approve');
  assert.equal(claudeFromCodex.status, 0, claudeFromCodex.stderr);
  assert.equal(JSON.parse(claudeFromCodex.stdout).recordNote, undefined);
  for (const [state, reason] of [['empty', /заключение/u], ['fallback', /model_refusal_fallback/u],
    ['read-failed', /инструмент Claude Code вернул ошибку/u], ['read-denied', /отказал в доступе/u],
    ['logout', /войди в Claude/u]]) {
    const result = run('claude-code', 'claude', state);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /second-voice/u);
    assert.ok(result.stderr.includes(opus), result.stderr);
    assert.match(result.stderr, reason);
  }

  choose({ engine: 'codex', model, effort: 'low' });
  const tempDraft = run('codex', 'gpt', 'approve', undefined, f.write('untrusted.md', 'draft'));
  assert.equal(tempDraft.status, 1);
  assert.match(tempDraft.stderr, /--prompt.*decisions/);
  const unsafe = run('codex', 'gpt', 'approve', os.tmpdir());
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /--log.*decisions/);
  // S9 #3: unregistered --root / --products-root rejected immediately.
  const unregRoot = run('codex', 'gpt', 'approve', undefined, undefined, ['--root', path.join(f.dir, 'unregistered/prod')]);
  assert.equal(unregRoot.status, 1);
  assert.match(unregRoot.stderr, /--root is not in product catalog list/);
  // S9 #1: peer catalog with a grant overlapping decisions is rejected even without passing --root or --products-root.
  const peerCatalog = path.join(f.dir, 'peer-catalog');
  const peerProd = path.join(peerCatalog, 'peer-prod');
  fs.mkdirSync(peerProd, { recursive: true });
  const peerReg = registerFixtureCatalog(peerCatalog, { t });
  fs.writeFileSync(path.join(peerProd, 'workers.json'), JSON.stringify({
    'PEER-1': { issue: 'PEER-1', attempt: 1, transport: 'codex-cli', workerWritableRoots: [path.dirname(prompt)] },
  }));
  const peerBlocked = run('codex', 'gpt', 'approve');
  assert.equal(peerBlocked.status, 1);
  assert.match(peerBlocked.stderr, /no overlapping grants/);
  peerReg.unregister();
  fs.rmSync(peerCatalog, { recursive: true, force: true });
  const gptBlock = run('codex', 'gpt', 'block');
  assert.equal(gptBlock.status, 1, gptBlock.stderr);
  assert.match(gptBlock.stderr, /second-voice.*блокер/u);
  const gptBlocked = JSON.parse(gptBlock.stdout);
  assert.equal(gptBlocked.verdict, 'block');
  assert.equal(gptBlocked.conclusion, 'Диапазон входных значений не указан.');
  assert.equal(gptBlocked.recordNote, 'противовес той же семьи');
  const gpt = run('codex', 'gpt', 'approve');
  assert.equal(gpt.status, 0, gpt.stderr);
  const gptApproved = JSON.parse(gpt.stdout);
  assert.equal(gptApproved.model, model);
  assert.equal(gptApproved.effort, 'low');
  assert.equal(gptApproved.verdict, 'approve');
  assert.equal(gptApproved.recordNote, gptBlocked.recordNote);
  assert.notEqual(gptApproved.session, gptBlocked.session);
  const draft = fs.readFileSync(new URL('./fixtures/research-draft/good.md', import.meta.url), 'utf8');
  const record = draft.replace(/## Как искали\n[\s\S]*?(?=## Источники)/u,
    `## Как искали\n\nВторая модель проверила исправленный черновик.\n\n${gptApproved.recordNote}\n\n`);
  assert.match(record, /^## Как искали\n[^#]+\nпротивовес той же семьи$/mu);
  assert.deepEqual(lintResearchDraft(record).findings, []);
  const gptFromClaude = run('claude-code', 'claude', 'approve');
  assert.equal(gptFromClaude.status, 0, gptFromClaude.stderr);
  assert.equal(JSON.parse(gptFromClaude.stdout).recordNote, undefined);
  const toolFailure = run('codex', 'gpt', 'tool-failed');
  assert.equal(toolFailure.status, 1);
  assert.equal(toolFailure.stdout, '');
  assert.match(toolFailure.stderr, /инструмент Codex вернул ошибку/u);
  const emptySearch = run('codex', 'gpt', 'search-empty');
  assert.equal(emptySearch.status, 0, emptySearch.stderr);
  assert.ok(JSON.parse(emptySearch.stdout));
  for (const mode of ['helper-completed', 'helper-pending', 'helper-namespace', 'helper-qualified',
    'helper-stream', 'helper-stream-failed-command']) {
    const helper = run('codex', 'gpt', mode);
    assert.equal(helper.status, 1, mode);
    assert.equal(helper.stdout, '', mode);
    assert.match(helper.stderr, /second-voice.*второе мнение вызвало помощника/u, mode);
  }
  const unavailable = run('codex', 'gpt', 'model-unavailable');
  assert.equal(unavailable.status, 1);
  assert.equal(unavailable.stdout, '');
  assert.ok(unavailable.stderr.includes(model));
  assert.match(unavailable.stderr, /second-voice.*модель недоступна/u);
  const calls = fs.readFileSync(launches, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => call.engine), [
    'claude', 'claude', 'claude', 'claude', 'claude', 'claude', 'claude',
    'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex', 'codex',
  ]);
  const clocks = fs.readFileSync(timeouts, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(clocks.map(({ line, hasDiffExitRule, ...call }) => call), calls.map(call => ({ command: call.engine, timeout: null })));
  assert.ok(clocks.every(clock => clock.hasDiffExitRule === true));
  assert.match(clocks[0].line, /начало .*Z, уведомление о тишине 1800 с.*2026-01-01T00:00:00.000Z, прошло [1-9]\d* мин, попытки нет, круг 2 из 3/u);
  assert.match(clocks.at(-1).line, /уведомление о тишине 1800 с.*прошло 0 мин, попытки нет.*начало дела не передано/u);
  assert.ok(calls[0].args.includes('--strict-mcp-config'));
  const args = calls.at(-1).args;
  for (const flag of ['--ignore-user-config', 'read-only', 'web_search="disabled"', 'apps', 'goals', 'multi_agent',
    'browser_use', 'computer_use', 'plugins', 'memories', 'image_generation', 'hooks']) assert.ok(args.includes(flag), flag);
  const overrides = args.filter((_, index) => args[index - 1] === '-c');
  for (const flag of ['agents.enabled=false', 'features.multi_agent=false', 'features.multi_agent_v2=false']) {
    assert.ok(overrides.includes(flag), flag);
  }
  assert.ok(overrides.some(arg => arg.startsWith('model_catalog_json=')));
  assert.deepEqual(calls.at(-1).catalog.models, [{
    slug: model, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    apply_patch_tool_type: null, experimental_supported_tools: [], tool_mode: 'direct',
    multi_agent_version: 'disabled', node_repl_disabled: true, supports_search_tool: false,
  }]);

  const next = 'gpt-fixture-live', effort = 'high';
  const live = { models: [{ slug: next, supported_reasoning_levels: [{ effort }], tool_mode: 'code_mode_only' }] };
  const bundled = { models: [{ slug: model, supported_reasoning_levels: [{ effort }] }] };
  f.write('catalog-spec.json', { bundled, live, cache: live });
  choose({ engine: 'codex', model: next, effort });
  const fromLive = run('codex', 'claude', 'approve');
  assert.equal(fromLive.status, 0, fromLive.stderr);
  const proof = JSON.parse(fromLive.stdout);
  assert.equal(proof.model, next);
  assert.equal(proof.effort, effort);
  f.write('catalog-spec.json', { bundled, offline: true });
  const offline = run('codex', 'claude', 'approve');
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).model, next);
  const launched = fs.readFileSync(launches, 'utf8');
  const catalog = JSON.parse(launched.trim().split('\n').at(-1)).catalog;
  assert.deepEqual(catalog.models.map(row => [row.slug, row.tool_mode, row.multi_agent_version, row.node_repl_disabled]),
    [[next, 'direct', 'disabled', true]]);

  choose({ engine: 'codex', model: 'gpt-fixture-missing', effort });
  assert.match(run('codex', 'claude', 'approve').stderr, /нет ни во встроенном, ни в живом списке/);
  choose({ engine: 'codex', model, effort });
  const withoutEffort = { models: [{ slug: model, supported_reasoning_levels: [{ effort: 'low' }] }] };
  f.write('catalog-spec.json', { bundled, live: withoutEffort, cache: withoutEffort });
  assert.match(run('codex', 'claude', 'approve').stderr, /глубина high не поддерживается в живом списке/);
  choose({ engine: 'codex', model: next, effort });
  f.write('catalog-spec.json', { bundled, live: bundled });
  assert.match(run('codex', 'claude', 'approve').stderr, /живой список недоступен/);
  assert.equal(fs.readFileSync(launches, 'utf8'), launched);
});

test('MONO-1087: Second Voice progresses past 600 s and 1800 s without abort, notifies after 1800 s without progress, and stops on host interrupt (fake clock)', async t => {
  assert.equal(SECOND_VOICE_STALL_NOTIFY_SEC, 1800);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-1087-second-voice-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const createFakeClock = () => {
    let time = 0, nextId = 1, arms = 0;
    const timers = new Map();
    const waiters = [];
    const notifyArms = () => { while (waiters.length && waiters[0].target <= arms) waiters.shift().resolve(); };
    return {
      now: () => time,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { at: time + ms, fn });
        arms += 1;
        notifyArms();
        return id;
      },
      clearTimer: id => { timers.delete(id); },
      waitForArm: target => arms >= target ? Promise.resolve() : new Promise(resolve => { waiters.push({ target, resolve }); waiters.sort((a, b) => a.target - b.target); }),
      advance: ms => {
        const target = time + ms;
        while (true) {
          let soonest = null;
          for (const [id, entry] of timers) if (entry.at <= target && (!soonest || entry.at < soonest.entry.at)) soonest = { id, entry };
          if (!soonest) break;
          timers.delete(soonest.id);
          time = soonest.entry.at;
          soonest.entry.fn();
        }
        time = target;
      },
    };
  };
  const startControlled = async (name, extraOnStart = '') => {
    let client = null, onConnect;
    const ready = new Promise(resolve => { onConnect = resolve; });
    const server = net.createServer(socket => { client = socket; onConnect(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    t.after(() => server.close());
    const script = `
      const net = require('node:net');
      ${extraOnStart}
      const sock = net.connect(${port}, '127.0.0.1');
      let buf = '';
      sock.on('data', chunk => {
        buf += chunk;
        for (const line of buf.split('\\n')) {
          if (line === 'tick') process.stdout.write('step\\n');
          else if (line === 'done') { process.stdout.write('done\\n'); sock.end(); process.exit(0); }
        }
        buf = buf.endsWith('\\n') ? '' : buf.slice(buf.lastIndexOf('\\n') + 1);
      });
    `;
    return { args: ['-e', script], ready, send: cmd => client.write(`${cmd}\n`) };
  };

  // 1. Long progressing Second Voice (> 600 s and > 1800 s total wall time) completes without abort or stall notice.
  {
    const clock = createFakeClock(), notices = [];
    const ctl = await startControlled('progress');
    const running = runSecondVoiceProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: SECOND_VOICE_STALL_NOTIFY_SEC * 1000, stallSec: SECOND_VOICE_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(700_000);
    assert.equal(notices.length, 0);
    ctl.send('tick');
    await clock.waitForArm(2);
    clock.advance(700_000);
    ctl.send('tick');
    await clock.waitForArm(3);
    clock.advance(700_000); // 2100 s total wall time
    assert.equal(notices.length, 0);
    ctl.send('done');
    const res = await running;
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'step\nstep\ndone\n');
    assert.equal(res.stallNotifications, 0);
    assert.equal(notices.length, 0);
  }

  // 2. Silent Second Voice emits stall notice after 1800 s without progress, stays alive, and finishes when output arrives.
  {
    const clock = createFakeClock(), notices = [];
    const ctl = await startControlled('silent');
    const running = runSecondVoiceProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: SECOND_VOICE_STALL_NOTIFY_SEC * 1000, stallSec: SECOND_VOICE_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(1_799_000);
    assert.equal(notices.length, 0);
    clock.advance(1_000);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].silentSec, 1800);
    assert.doesNotThrow(() => process.kill(notices[0].pid, 0), 'silent Second Voice stays alive after stall notice');
    ctl.send('done');
    const res = await running;
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'done\n');
    assert.equal(res.stallNotifications, 1);
  }

  // 3. Host interruption kills the Second Voice process group cleanly.
  {
    const clock = createFakeClock(), notices = [], controller = new AbortController();
    const grandFile = path.join(scratch, 'sv-grand.pid');
    const ctl = await startControlled('interrupt', `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(grandFile)}, String(g.pid));
      g.unref();
    `);
    const running = runSecondVoiceProcess(process.execPath, ctl.args, {
      cwd: scratch, env: { PATH: process.env.PATH }, input: 'prompt',
      stallNotifyMs: SECOND_VOICE_STALL_NOTIFY_SEC * 1000, stallSec: SECOND_VOICE_STALL_NOTIFY_SEC,
      onStall: info => notices.push(info), signal: controller.signal,
      now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    await ctl.ready;
    await clock.waitForArm(1);
    clock.advance(1_800_000);
    assert.equal(notices.length, 1);
    controller.abort();
    const res = await running;
    assert.equal(res.interrupted, true);
    assert.equal(res.status, null);
    assert.equal(res.signal, 'SIGTERM');
    const grandPid = Number(fs.readFileSync(grandFile, 'utf8').trim());
    t.after(() => { try { process.kill(grandPid, 'SIGKILL'); } catch {} });
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {
      try { process.kill(grandPid, 0); await new Promise(resolve => setTimeout(resolve, 25)); }
      catch (error) { if (error.code === 'ESRCH') alive = false; }
    }
    assert.equal(alive, false, 'host interruption kills grandchild in Second Voice process group');
  }

  // 4. Regression (Astra #739): Second Voice exits 0 while a child that closed its streams is still alive -> group cleaned up on close.
  {
    const childFile = path.join(scratch, 'sv-orphan-child.pid');
    const leaderFile = path.join(scratch, 'sv-orphan-leader.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(leaderFile)}, String(process.pid));
      const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(childFile)}, String(survivor.pid));
      survivor.unref();
      process.stdout.write('ok\\n');
      process.exit(0);
    `;
    const res = await runSecondVoiceProcess(process.execPath, ['-e', script], {
      cwd: scratch, env: { PATH: process.env.PATH }, input: '',
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'ok\n');
    const childPid = Number(fs.readFileSync(childFile, 'utf8').trim());
    const leaderPid = Number(fs.readFileSync(leaderFile, 'utf8').trim());
    t.after(() => { try { process.kill(-leaderPid, 'SIGKILL'); } catch {} try { process.kill(childPid, 'SIGKILL'); } catch {} });
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' }, 'orphaned child in exited Second Voice process group must be killed before close resolves');
  }
});

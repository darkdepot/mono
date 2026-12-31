import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import './fixtures/terminal-ancestry.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { agentRoute, antigravityTranscript, checkOwnerQaSession, codexArguments, prepareAgentLaunch, renderAgentDefinition, recordedModel, runSecondVoiceProcess, SECOND_VOICE_STALL_NOTIFY_SEC, stageSession, verifyAgentModel } from './agent-launch.mjs';
import { lintResearchDraft } from './idea-gate.mjs';
import { CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { fixtureReport, writeQaFixtureInputs, writeFixtureVideo, writeVideoTools } from './fixtures/qa-publication.mjs';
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
const openStage = ['--project', 'https://linear.app/fixture/project/one', '--title', 'Проект', '--lead', 'owner', '--open-target', 'claude', '--open-model', exact];
const other = 'claude-sonnet-fixture';
const definition = fs.readFileSync(path.join(root, 'agents/research.md'), 'utf8');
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

test('all stage definitions use the role and shared plugin agents launch without --definition', async t => {
  const f = workspace(t);
  const original = definition.replace(/^name: research$/m, 'name: mono-fixture-research');
  const exceptRoute = text => text.replace(/^(model|effort): .*\n/gmu, '');
  const file = f.write(CONFIG_FILE, config({}));
  for (const [role, expected] of Object.entries(defaults.roles).filter(([role]) => role.startsWith('stage-'))) {
    const defaultRoute = agentRoute({ role, host: claudeHost, file });
    assert.equal(defaultRoute.model, expected.claude.model);
    assert.equal(defaultRoute.effort, expected.claude.effort);
  }
  const pluginChecked = await prepareAgentLaunch({ ...stage, file, name: 'mono:research' }, goodLogins);
  assert.equal(pluginChecked.mode, 'claude-agent');
  assert.equal(pluginChecked.model, exact);
  await assert.rejects(prepareAgentLaunch({ ...stage, file, name: 'mono:qa' }, goodLogins), /не совпадает с ролью запуска/);
  f.write(CHOICES_FILE, config({ [stage.role]: { model: other, effort: 'low' } }));
  const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'render', '--role', stage.role, '--host', claudeHost,
    '--config', file, '--definition', f.write('stage.md', original)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp('^model: ' + other + '$', 'm'));
  assert.match(result.stdout, /^effort: low$/m);
  assert.equal(exceptRoute(result.stdout), exceptRoute(original));
});

test('settings drift rejects legacy custom definitions until rebuilt, while plugin roles pass without --definition', async t => {
  const f = workspace(t);
  const name = 'mono-fixture-research';
  const source = definition.replace(/^name: research$/m, 'name: ' + name);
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
const qaSource = fs.readFileSync(path.join(root, 'agents/qa.md'), 'utf8')
  .replace(/^name: qa$/m, 'name: ' + qaAgent);

function qaCommands(t) {
  const f = workspace(t);
  const file = f.write(CONFIG_FILE, { ...config({ qa: qaChoice }), qa: {
    mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
    data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['No external writes'],
  } });
  const choices = choice => f.write(CHOICES_FILE, config({ qa: choice }));
  const login = f.write('login', '#!/bin/sh\nprintf \'%s\\n\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'\n');
  fs.chmodSync(login, 0o700);
  const tools = writeVideoTools(path.join(f.dir, 'video-tools'));
  const env = { ...process.env, PATH: tools + path.delimiter + process.env.PATH, MONO_LOGIN_PROBE_BIN: login, CLAUDE_CODE_EFFORT_LEVEL: '' };
  const run = (script, ...args) => spawnSync(process.execPath, ['--import', terminal, script, ...args], { encoding: 'utf8', env });
  const common = ['--root', f.dir, '--issue', qaIssue, '--head', qaHead];
  const expected = (scope, kind) => f.write(`qa/${qaIssue}/${qaHead}/${scope}-expected.json`, {
    kind, expectedItems: kind === 'no-behavior' ? [] : [{ id: 'C1', kind: 'action', expectation: 'Start copy' }],
  });
  return { ...f, file, choices, login, run, common, expected, env, tools };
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
  assert.match(compiled.stdout, new RegExp(`^model: ${other}$`, 'm'));
  assert.match(compiled.stdout, /^effort: low$/m);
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
  assert.equal(path.extname(task.launch.mainVideo), '.mp4');
  assert.equal(task.recording, task.launch.mainVideo.replace(/mp4$/, 'cast'));
  assert.equal(fs.existsSync(task.launch.mainVideo), false);
  const retry = success(launch(started, ['--recording', 'cast']));
  assert.notEqual(retry.launch.id, task.launch.id);
  assert.notEqual(retry.launch.mainVideo, task.launch.mainVideo);

  f.expected('project', 'behavior');
  const project = success(launch(started, ['--scope', 'project', '--recording', 'webm']));
  assert.equal(project.launch.scope, 'project');
  assert.equal(path.extname(project.launch.mainVideo), '.mp4');
  assert.equal(path.extname(project.recording), '.webm');

  f.expected('task', 'no-behavior');
  const short = success(launch(started, ['--video-omission-reason', 'Only documentation changed']));
  assert.equal(short.launch.mainVideo, null);
  assert.equal(short.launch.videoOmissionReason, 'Only documentation changed');
  assert.equal(short.progress, null);
  refusal(launch(started, ['--recording', 'mp4']), /no-behavior requires a reason/);
  assert.equal(JSON.parse(fs.readFileSync(taskLaunch)).id, short.launch.id);
});

test('MONO-822: QA of a started attempt launches Claude from the attempt record, not the live profile', t => {
  const f = qaCommands(t);
  f.expected('task', 'no-behavior');
  f.env.MONO_MODEL_PROFILES_FILE = f.write('model-profiles.json', { active: 'b', previous: null, profiles: { b: { roles: { qa: { model: 'gpt-latest' } } } } });
  const definition = f.write('qa.md', renderAgentDefinition(qaSource, { ...qaChoice, model: exact }));
  const launch = () => f.run(qa, 'launch-claude', ...f.common, '--config', f.file, '--definition', definition, '--name', qaAgent,
    '--session-started', new Date(Date.now() + 2000).toISOString(), '--video-omission-reason', 'Text only');
  assert.equal(launch().status, 1, 'without an attempt the live profile decides');
  f.write('workers.json', { [qaIssue]: { risk: 'standard', modelRoutes: { roles: {}, personalRoles: { qa: { model: exact } } } } });
  assert.equal(success(launch()).launch.model, exact);
});

test('MONO-1204: missing video tools stop Claude and owner QA before the pass opens', t => {
  const f = qaCommands(t);
  const launchFile = f.expected('task').replace('-expected.json', '-launch.json');
  for (const tool of ['agg', 'ffmpeg']) fs.writeFileSync(path.join(f.tools, tool), '#!/bin/sh\nexit 127\n');
  const definition = f.write('qa.md', f.run(launcher, 'render', '--role', 'qa',
    '--host', claudeHost, '--config', f.file, '--definition', f.write('draft.md', qaSource)).stdout);
  const started = new Date(Math.ceil(fs.statSync(definition).mtimeMs) + 1000).toISOString();
  const launch = recording => f.run(qa, 'launch-claude', ...f.common, '--config', f.file, '--definition', definition,
    '--name', qaAgent, '--session-started', started, '--recording', recording);
  refusal(launch('cast'), /QA не начата.*brew install agg ffmpeg/);
  for (const recording of ['webm', 'mp4']) refusal(launch(recording), /brew install ffmpeg$/m);
  refusal(f.run(qa, 'open', ...f.common, '--config', f.file, '--family', 'claude', '--model', other, '--effort', 'low',
    '--main-video', path.join(path.dirname(launchFile), 'main.mp4')), /brew install agg ffmpeg/);
  assert.equal(fs.existsSync(launchFile), false);
});

test('owner QA refuses a different or unreadable session model and effort before writing a pass', t => {
  const f = qaCommands(t);
  const expected = f.expected('task');
  const launchFile = expected.replace('-expected.json', '-launch.json');
  const video = path.join(path.dirname(expected), 'main.mp4');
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

test('MONO-1226: Antigravity QA opens with init model or unconfirmed, resumes on its launch record and reads init logs', t => {
  const f = qaCommands(t);
  const expected = f.expected('task');
  const video = path.join(path.dirname(expected), 'main.mp4');
  const agyModel = 'gemini-fixture-pin';
  f.choices({ engine: 'antigravity', model: agyModel, effort: 'high' });
  const open = (...extra) => f.run(qa, 'open', ...f.common, '--config', f.file, '--family', 'antigravity', ...extra, '--main-video', video);
  // Confirmed from `agy -p` init event (fused model-effort string, no separate --effort required).
  refusal(open('--model', 'gemini-other-high'), /модель сессии не совпадает/);
  refusal(open('--model', `${agyModel}-low`), /усилие сессии не совпадает/);
  refusal(f.run(qa, 'open', ...f.common, '--config', f.file, '--family', 'claude', '--model', other, '--effort', 'high', '--main-video', video),
    /семья сессии не совпадает/);
  const confirmed = success(open('--model', `${agyModel}-high`));
  assert.deepEqual([confirmed.launch.family, confirmed.launch.model, confirmed.launch.effort, confirmed.launch.modelConfirmed],
    ['antigravity', agyModel, 'high', undefined]);
  // Unconfirmed (Workbench): no --model/--effort does not reject and marks modelConfirmed: false.
  const unconfirmed = success(open());
  assert.deepEqual([unconfirmed.launch.family, unconfirmed.launch.model, unconfirmed.launch.effort, unconfirmed.launch.modelConfirmed],
    ['antigravity', agyModel, 'high', false]);
  // Resuming answers to its own launch record even after settings move QA back to Claude.
  f.choices({ ...qaChoice, model: exact, effort: 'medium' });
  const check = (...extra) => f.run(qa, 'check-owner', ...f.common, '--launch-id', unconfirmed.launch.id,
    '--config', f.file, '--family', 'antigravity', ...extra);
  assert.equal(success(check()).launch.id, unconfirmed.launch.id);
  assert.equal(success(check('--model', `${agyModel}-high`)).launch.id, unconfirmed.launch.id);
  refusal(check('--model', 'gemini-other-high'), /исходный запуск записан/);
  refusal(check('--effort', 'low'), /исходный запуск записан/);
  // `agent-launch.mjs recorded` reads conversation_id and model/effort from agy's init event.
  const agyLog = f.write('agy-qa.jsonl', JSON.stringify({ event: 'init', conversation_id: 'conv-qa-1', init: { model: `${agyModel}-high` } }) + '\n');
  assert.deepEqual(success(f.run(launcher, 'recorded', '--log', agyLog)), { model: agyModel, effort: 'high', session: 'conv-qa-1' });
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
  refusal(verify(prompt, { ...response, effort: 'high' }), /qa .*усилие не совпадает/);
});

test('MONO-1080 / MONO-1121: shared plugin mono:qa launches without --definition or ~/.claude/agents file', t => {
  const f = qaCommands(t);
  const rawQa = fs.readFileSync(path.join(root, 'agents/qa.md'), 'utf8');
  assert.doesNotMatch(rawQa, /^(tools|disallowedTools|hooks):/m);
  f.choices({ engine: 'claude', model: 'sonnet', effort: 'low' });
  f.expected('task', 'no-behavior');
  const launched = success(f.run(qa, 'launch-claude', ...f.common, '--config', f.file,
    '--video-omission-reason', 'Plugin role needs no definition file'));
  assert.equal(launched.launch.agent, 'mono:qa');
  assert.equal(launched.launch.workbench, undefined);
  assert.deepEqual(launched.agentParams, { model: 'sonnet', effort: 'low' });
});

test('MONO-1121: shared plugin roles surface model and effort overrides and verify-claude never fabricates overridden effort', async t => {
  const f = qaCommands(t);
  const defaultRoute = defaults.roles['stage-design'].claude;
  const designDefault = await prepareAgentLaunch({ role: 'stage-design', host: claudeHost, file: f.file, name: 'mono:design' }, goodLogins);
  assert.equal(designDefault.mode, 'claude-agent');
  assert.deepEqual(designDefault.agentParams, {});

  const shortQa = 'sonnet', observedQa = `claude-${shortQa}-fixture`;
  f.write(CHOICES_FILE, config({ 'stage-design': { model: defaultRoute.model, effort: 'max' }, qa: { engine: 'claude', model: shortQa, effort: 'low' } }));
  const designMax = await prepareAgentLaunch({ role: 'stage-design', host: claudeHost, file: f.file, name: 'mono:design' }, goodLogins);
  assert.equal(designMax.mode, 'claude-agent');
  assert.equal(designMax.effort, 'max');
  assert.deepEqual(designMax.agentParams, { effort: 'max' });

  f.expected('task', 'no-behavior');
  const launchedLow = success(f.run(qa, 'launch-claude', ...f.common, '--config', f.file, '--name', 'mono:qa',
    '--video-omission-reason', 'Text only'));
  assert.deepEqual(launchedLow.agentParams, { model: shortQa, effort: 'low' });
  const native = { agentId: 'a-plugin', sessionId: 'session-plugin' };
  const promptLow = { ...native, type: 'user', message: { content: `mono-qa launch: ${launchedLow.launch.id}\nГотов.` } };
  const verify = (launchId, ...rows) => f.run(qa, 'verify-claude', ...f.common, '--launch-id', launchId,
    '--agent-id', native.agentId, '--log', f.write('plugin-qa.jsonl', rows.map(row => JSON.stringify(row)).join('\n')));

  // Overridden effort missing from transcript must stay null (never fabricated as configured effort).
  assert.equal(success(verify(launchedLow.launch.id, promptLow, { ...native, type: 'assistant', message: { model: observedQa } })).effort, null);
  // Confirmed overridden effort in transcript passes with that effort.
  assert.equal(success(verify(launchedLow.launch.id, promptLow, { ...native, type: 'assistant', effort: 'low', message: { model: observedQa } })).effort, 'low');
  // Frontmatter default effort recorded instead of overridden effort is refused.
  refusal(verify(launchedLow.launch.id, promptLow, { ...native, type: 'assistant', effort: 'high', message: { model: observedQa } }), /усилие не совпадает/);

  // When QA uses agents/qa.md defaults (model + effort high), agentParams is empty and frontmatter pins high.
  const qaDefault = defaults.roles.qa.claude;
  f.choices({ engine: 'claude', model: qaDefault.model, effort: qaDefault.effort });
  const launchedDefault = success(f.run(qa, 'launch-claude', ...f.common, '--config', f.file, '--name', 'mono:qa',
    '--video-omission-reason', 'Text only'));
  assert.deepEqual(launchedDefault.agentParams, {});
  const promptDefault = { ...native, type: 'user', message: { content: `mono-qa launch: ${launchedDefault.launch.id}\nГотов.` } };
  assert.equal(success(verify(launchedDefault.launch.id, promptDefault, { ...native, type: 'assistant', message: { model: qaDefault.model } })).effort, qaDefault.effort);
});

test('MONO-669: Claude publication serializes continuation and never confirms an agent submission', t => {
  const f = qaCommands(t);
  const pass = writeQaFixtureInputs({ root: f.dir, issue: qaIssue, head: qaHead, base: 'b'.repeat(40) });
  const opened = openQaPass({ ...pass, family: 'claude', agent: qaAgent, model: other, effort: 'low', recordingExtension: 'mp4' });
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
  assert.match(qaDeliveryState(pass).publicationPending?.[0]?.reason ?? '', /не опубликовано/);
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
  assert.match(qaDeliveryState(pass).publicationPending?.[0]?.reason ?? '', /не опубликовано/);
  assert.equal(linear.comments.length, 1);
  assert.equal(linear.attachments.length, 1);
  const [comment] = linear.comments, [attachment] = linear.attachments;
  const download = path.join(f.dir, 'download.mp4');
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
    assert.equal(compiled.replace(/^model: .*\neffort: .*\n/mu, ''), source.replace(/^model: .*\neffort: .*\n/mu, ''));
    if (kind === 'web') {
      assert.match(compiled, /^tools: WebSearch, WebFetch$/m);
      assert.match(compiled, /^disallowedTools: /m);
    } else {
      assert.doesNotMatch(compiled, /^(tools|disallowedTools):/m);
    }
    assert.match(compiled, new RegExp('^model: ' + other + '$', 'm'));
    assert.match(compiled, /^effort: low$/m);
    const generated = f.write(kind + '.md', compiled);
    const started = new Date(Math.ceil(fs.statSync(generated).mtimeMs) + 1000).toISOString();
    const options = { role: 'scout', kind, file, host: claudeHost, definition: generated,
      name: kind + '-scout', 'session-started': started };
    if (kind === 'web') {
      assert.deepEqual(
        [await prepareAgentLaunch({ ...options, delegated: true }, goodLogins),
          await prepareAgentLaunch({ role: 'scout', kind, file, host: claudeHost, delegated: true, name: 'mono:web-scout' }, goodLogins),
          await prepareAgentLaunch(options, goodLogins),
          await prepareAgentLaunch({ ...options, host: 'codex' }, goodLogins)].map(res => [res.mode, res.quarantine]),
        [['claude-cli', true], ['claude-cli', true], ['claude-cli', true], ['claude-cli', true]],
      );
      continue;
    }
    assert.equal((await prepareAgentLaunch({ ...options, delegated: true }, goodLogins)).mode, 'claude-agent');
    assert.equal((await prepareAgentLaunch({ role: 'scout', kind, file, host: claudeHost, delegated: true, name: `mono:${kind}-scout` }, goodLogins)).mode, 'claude-cli',
      'the Agent call of a shared role takes no exact version');
    assert.equal((await prepareAgentLaunch(options, goodLogins)).mode, 'claude-cli');
    assert.equal((await prepareAgentLaunch({ ...options, host: 'codex' }, goodLogins)).mode, 'claude-cli');
    f.write(kind + '.md', compiled.replace(/^model: .*$/m, 'model: ' + exact));
    await assert.rejects(prepareAgentLaunch({ ...options, delegated: true }, goodLogins), /scout .*определение устарело/);
  }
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

const readRollout = (dir, name) => fs.readFileSync(path.join(root, 'scripts/fixtures', dir, name + '.jsonl'), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));
const recordedTurns = events => events.filter(event => event.type === 'turn_context').map(event => event.payload.turn_id);

// These journals share the model recorded before the pack changed its scout default.
const recordedScout = readRollout('codex-gpt-scout-live', 'scout-code').find(event => event.type === 'turn_context');
const codexScoutRoute = { ...agentRoute(scout), role: 'scout', model: recordedScout.payload.model };
test('MONO-1220: a stage gets its own Workbench session only for another program or model', async t => {
  const f = workspace(t);
  const claude = defaults.roles['stage-design'].claude.model, gpt = defaults.roles['stage-design'].gpt.model;
  const open = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude };
  const run = (entry, options) => stageSession({ role: 'stage-design', ...open, ...options,
    file: f.write(CONFIG_FILE, config(entry ? { 'stage-design': entry } : {})) });
  const params = ({ spawnAgent: { task, ...rest } }) => rest;
  const session = { relation: 'child', worktree: 'new', name: 'Дизайн: Проект' };
  assert.deepEqual(params(run({ engine: 'codex', model: gpt, effort: 'xhigh' })), { ...session, target: 'codex', effort: 'xhigh' });
  assert.deepEqual(params(run({ engine: 'claude', model: other, effort: 'max' })), { ...session, target: 'claude', model: other, effort: 'max' });
  assert.deepEqual(params(run({ engine: 'antigravity' })), { ...session, target: 'antigravity', effort: 'high' });
  assert.deepEqual(params(run({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'low' })), { ...session, target: 'antigravity', model: 'gemini-4-neon', effort: 'low' });
  assert.equal(params(run({ engine: 'antigravity', model: 'gemini-4-neon-low' })).effort, 'low', 'the name carries the effort');
  assert.deepEqual(params(run({ engine: 'antigravity', model: other })), { ...session, target: 'antigravity', model: other, effort: 'high' }, 'the same Claude model in another program');
  assert.equal(params(run({ model: other }, { openTarget: 'claude-second' })).target, 'claude-second', 'the open session keeps its account');
  assert.equal([...params(run({ engine: 'codex' }, { title: 'я'.repeat(90) })).name].length, 64);

  // Nothing chosen, effort alone and the same model stay in the open session; so do six stages pinned to Claude Opus.
  assert.equal(run(null, { openTarget: 'codex', openModel: gpt }).spawnAgent, null);
  assert.equal(run({ effort: 'max' }, { openModel: other }).spawnAgent, null);
  assert.equal(run({ engine: 'codex', model: gpt, effort: 'low' }, { openTarget: 'codex', openModel: gpt }).spawnAgent, null);
  const pinned = f.write(CONFIG_FILE, config(Object.fromEntries(Object.keys(defaults.roles).filter(role => role.startsWith('stage-'))
    .map(role => [role, { engine: 'claude', model: claude, effort: 'high' }]))));
  for (const role of Object.keys(defaults.roles).filter(name => name.startsWith('stage-'))) for (const openModel of [claude, 'opus'])
    assert.equal(stageSession({ role, file: pinned, ...open, openModel }).spawnAgent, null);

  // The owner's personal choice is exact, and its effort alone still splits nothing.
  const personal = (entry, openModel) => {
    process.env.MONO_MODEL_PROFILES_FILE = f.write('profiles.json', { active: 'a', previous: null, profiles: { a: { roles: { 'stage-design': entry } } } });
    try { return run({ engine: 'claude', model: claude }, { openModel }).spawnAgent?.model ?? null; } finally { restoreProfiles(); }
  };
  const saved = process.env.MONO_MODEL_PROFILES_FILE;
  const restoreProfiles = () => { if (saved === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = saved; };
  for (const short of ['opus', 'sonnet', 'fable']) assert.equal(personal({ model: `claude-${short}-fixture` }, short), `claude-${short}-fixture`);
  assert.equal(personal({ model: other }, 'opus'), other);
  assert.equal(personal({ model: claude }, claude), null);
  assert.equal(personal({ effort: 'max' }, 'opus'), null);

  // A new idea has no project or lead: the task carries the owner's own words.
  const words = f.write('words.txt', 'Хочу напоминания о счетах');
  const idea = (entry, task) => stageSession({ role: 'stage-idea', title: 'Счета', openTarget: 'claude', openModel: claude, task,
    file: f.write(CONFIG_FILE, config(entry ? { 'stage-idea': entry } : {})) }).spawnAgent;
  const opened = idea({ engine: 'codex' }, words);
  assert.equal(opened.name, 'Идея: Счета');
  assert.match(opened.task, /Слова владельца:\nХочу напоминания о счетах/);
  assert.doesNotMatch(opened.task, /undefined|по ссылке проекта/);
  const existing = stageSession({ role: 'stage-idea', ...open, task: words, file: f.write(CONFIG_FILE, config({ 'stage-idea': { engine: 'codex' } })) }).spawnAgent.task;
  assert.ok(existing.includes(open.project) && existing.includes('Хочу напоминания о счетах'), 'an existing project keeps the new words');
  const defaultIdea = idea(null, words);
  assert.deepEqual([defaultIdea.relation, defaultIdea.worktree, defaultIdea.name, defaultIdea.target, defaultIdea.model], ['child', 'new', 'Идея: Счета', 'claude', claude]);
  assert.throws(() => idea({ engine: 'codex' }), /--task/);

  // One task for every program; only the model line differs.
  const tasks = [{ engine: 'codex' }, { model: other }, { engine: 'antigravity' }].map(entry => run(entry).spawnAgent.task);
  const common = task => task.replace(/«Модель: .*?»\. Как/u, 'Как');
  assert.equal(new Set(tasks.map(common)).size, 1);
  for (const text of [path.join(root, 'skills/design/SKILL.md'), open.project, 'Ведёт владелец.', path.join(f.dir, CONFIG_FILE)]) assert.ok(tasks[0].includes(text), text);
  assert.match(tasks[0], /выбрано gpt-.*; работало <.*agent-launch\.mjs recorded/);
  assert.match(tasks[2], /выбрано gemini-latest.*; работало <.*agent-launch\.mjs recorded/);
  assert.doesNotMatch(tasks[2], /не подтверждено/);

  assert.throws(() => run({ model: 'gemini-4-neon' }), /stage-design \(gemini-4-neon\): модель другой семьи.*Можно взять opus в Claude/);
  assert.throws(() => run(null, { openModel: undefined }), /--open-model/);

  // The Workbench check no longer refuses these stages, and outside it a stage is a process of its program.
  const check = (engine, name, agent = 'mono:design') => {
    const role = agent === 'mono:issue' ? 'stage-handoff' : 'stage-design', file = f.write(CONFIG_FILE, config({ [role]: { engine } }));
    return spawnSync(process.execPath, [launcher, 'check', '--role', role, '--host', claudeHost, '--config', file, '--name', agent],
      { env: { ...process.env, MONO_HOST: name }, encoding: 'utf8' });
  };
  for (const engine of ['codex', 'antigravity']) {
    const result = check(engine, 'workbench');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).mode, 'workbench-session');
    const issueCheck = check(engine, 'workbench', 'mono:issue');
    assert.equal(issueCheck.status, 0, issueCheck.stderr);
    assert.equal(JSON.parse(issueCheck.stdout).mode, 'workbench-session');
  }
  assert.equal(JSON.parse(check('antigravity', 'cli').stdout).mode, 'agy-cli');
  const agyIssue = check('antigravity', 'cli', 'mono:issue');
  assert.equal(agyIssue.status, 0, agyIssue.stderr);
  assert.equal(JSON.parse(agyIssue.stdout).mode, 'agy-cli');
});

test('MONO-1445: new idea always opens a clean Workbench session, mono:issue refusals are removed, and existing stages keep model splitting', t => {
  const f = workspace(t);
  const claude = defaults.roles['stage-idea'].claude.model;
  const words = f.write('idea.txt', 'Хочу быстрый фильтр по сроку');
  const makeCfg = (name, roles, extra = {}) => f.write(name, { projectName: 'Учебный продукт', linearTeam: 'DEMO', ...config(roles), ...extra });

  // 1. New idea in Workbench without explicit model inherits open target/model across Claude, Codex, and Antigravity and takes role default effort.
  const emptyCfg = makeCfg('empty.json', {});
  for (const [openTarget, openModel, expectedModel, expectedEffort] of [
    ['claude', claude, claude, 'high'],
    ['claude-second', claude, claude, 'high'],
    ['codex', 'gpt-fixture-open', 'gpt-fixture-open', 'high'],
    ['antigravity', 'gemini-4-neon', 'gemini-4-neon', 'high'],
    ['antigravity', 'gemini-4-neon-low', 'gemini-4-neon', 'high'],
    ['custom-host', 'custom-model', 'custom-model', undefined],
  ]) {
    const res = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр по сроку', task: words, openTarget, openModel });
    assert.equal(res.chosen, false);
    assert.equal(res.effortSource, 'default');
    assert.ok(res.spawnAgent, `${openTarget} ${openModel}`);
    assert.deepEqual(
      [res.spawnAgent.relation, res.spawnAgent.worktree, res.spawnAgent.name, res.spawnAgent.target, res.spawnAgent.model, res.spawnAgent.effort],
      ['child', 'new', 'Идея: Фильтр по сроку', openTarget, expectedModel, expectedEffort],
    );
    assert.equal(Object.hasOwn(res.spawnAgent, 'effort'), expectedEffort !== undefined);
    assert.ok(res.spawnAgent.task.includes(path.join(root, 'skills/idea/SKILL.md')));
    assert.ok(res.spawnAgent.task.includes('Слова владельца:\nХочу быстрый фильтр по сроку'));
    assert.ok(res.spawnAgent.task.includes('Учебный продукт'));
    assert.ok(res.spawnAgent.task.includes('DEMO'));
    assert.match(res.spawnAgent.task, /ещё одну сессию «Идеи» внутри не открывай/);
    assert.match(res.spawnAgent.task, /отказ.*задача.*проект.*инициатива/i);
    assert.match(res.spawnAgent.task, /Только в итоговом возврате оркестратору \(не в репликах владельцу и не в комментарии проекта\)/);
    assert.doesNotMatch(res.spawnAgent.task, /Для агента/);
    assert.match(res.spawnAgent.task, /agent-launch\.mjs recorded/);
    assert.doesNotMatch(res.spawnAgent.task, /не подтверждено/);
  }

  // Review blocker 2: latest aliases never leak literally into spawnAgent.model (claude-latest resolves via pack, gemini-latest-* strips effort and omits model).
  const claudeLatestOpen = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude-second', openModel: 'claude-latest' });
  assert.deepEqual([claudeLatestOpen.spawnAgent.target, claudeLatestOpen.spawnAgent.model, claudeLatestOpen.spawnAgent.effort, claudeLatestOpen.effortSource], ['claude-second', claude, 'high', 'default']);

  const agyLatestFusedOpen = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-latest-low' });
  assert.deepEqual([agyLatestFusedOpen.spawnAgent.target, agyLatestFusedOpen.spawnAgent.effort, agyLatestFusedOpen.effortSource], ['antigravity', 'high', 'default']);
  assert.equal(Object.hasOwn(agyLatestFusedOpen.spawnAgent, 'model'), false);

  // Explicit effort (including one a model may reject in Workbench, e.g. Antigravity max) stays intact with effortSource="explicit"; model-only override stays "default".
  const agyExplicitMax = stageSession({ role: 'stage-idea', file: makeCfg('agy-max.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon', effort: 'max' } }),
    title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyExplicitMax.effortSource, agyExplicitMax.spawnAgent.target, agyExplicitMax.spawnAgent.model, agyExplicitMax.spawnAgent.effort],
    ['explicit', 'antigravity', 'gemini-4-neon', 'max']);
  const agyModelOnly = stageSession({ role: 'stage-idea', file: makeCfg('agy-model.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon' } }),
    title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyModelOnly.effortSource, agyModelOnly.spawnAgent.effort], ['default', 'high']);

  // Personal profile effort overrides both pack default and product settings on a new idea; resumed session keeps its effort.
  const savedProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  try {
    process.env.MONO_MODEL_PROFILES_FILE = f.write('idea-profiles.json', { active: 'p', previous: null, profiles: { p: { roles: { 'stage-idea': { effort: 'low' } } } } });
    const profileOverEmpty = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
    assert.deepEqual([profileOverEmpty.effortSource, profileOverEmpty.spawnAgent.effort], ['explicit', 'low']);
    const profileOverProduct = stageSession({ role: 'stage-idea', file: makeCfg('prod-med.json', { 'stage-idea': { effort: 'medium' } }), title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-4-neon' });
    assert.deepEqual([profileOverProduct.effortSource, profileOverProduct.spawnAgent.effort], ['explicit', 'low']);
  } finally {
    if (savedProfiles === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = savedProfiles;
  }
  const resumedClaude = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude,
    log: path.join(f.dir, 'resume-claude.jsonl'), resume: 'sess-1', running: { engine: 'claude', model: claude, effort: 'medium' } });
  assert.equal(resumedClaude.route.effort, 'medium');
  assert.match(resumedClaude.task, /Модель: выбрано opus в claude, усилие medium; работало <.*agent-launch\.mjs recorded/);

  const agyLatestFusedCfg = makeCfg('agy-latest-low.json', { 'stage-idea': { engine: 'antigravity', model: 'gemini-latest-low' } });
  const agyLatestFusedExplicit = stageSession({ role: 'stage-idea', file: agyLatestFusedCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude });
  assert.deepEqual([agyLatestFusedExplicit.effortSource, agyLatestFusedExplicit.spawnAgent.target, agyLatestFusedExplicit.spawnAgent.effort], ['explicit', 'antigravity', 'low']);
  assert.equal(Object.hasOwn(agyLatestFusedExplicit.spawnAgent, 'model'), false);
  const agyLatestFusedSame = stageSession({ role: 'stage-idea', file: agyLatestFusedCfg, title: 'Фильтр', task: words, openTarget: 'antigravity', openModel: 'gemini-4-neon' });
  assert.deepEqual([agyLatestFusedSame.effortSource, agyLatestFusedSame.spawnAgent.target, agyLatestFusedSame.spawnAgent.effort], ['explicit', 'antigravity', 'low']);
  assert.equal(Object.hasOwn(agyLatestFusedSame.spawnAgent, 'model'), false);

  // Effort-only override on new idea keeps open target/model and passes the requested effort.
  const effortCfg = makeCfg('effort.json', { 'stage-idea': { effort: 'max' } });
  const withEffort = stageSession({ role: 'stage-idea', file: effortCfg, title: 'Фильтр', task: words, openTarget: 'codex', openModel: 'gpt-fixture-open' });
  assert.deepEqual([withEffort.effortSource, withEffort.spawnAgent.target, withEffort.spawnAgent.model, withEffort.spawnAgent.effort], ['explicit', 'codex', 'gpt-fixture-open', 'max']);

  // 2. New idea in Workbench STILL returns spawnAgent when configured program and model match open session.
  const sameClaudeCfg = makeCfg('same-claude.json', { 'stage-idea': { engine: 'claude', model: claude, effort: 'high' } });
  const sameClaude = stageSession({ role: 'stage-idea', file: sameClaudeCfg, title: 'Фильтр', task: words, openTarget: 'claude-second', openModel: claude });
  assert.deepEqual([sameClaude.spawnAgent.relation, sameClaude.spawnAgent.worktree, sameClaude.spawnAgent.target, sameClaude.spawnAgent.model, sameClaude.spawnAgent.effort],
    ['child', 'new', 'claude-second', claude, 'high']);

  for (const [engine, pinModel] of [['codex', 'gpt-fixture-pin'], ['antigravity', 'gemini-fixture-pin']]) {
    const pinCfg = makeCfg(`same-pin-${engine}.json`, { 'stage-idea': { engine, model: pinModel, effort: 'low' } });
    const samePin = stageSession({ role: 'stage-idea', file: pinCfg, title: 'Фильтр', task: words, openTarget: engine, openModel: pinModel });
    assert.deepEqual([samePin.spawnAgent.relation, samePin.spawnAgent.worktree, samePin.spawnAgent.target, samePin.spawnAgent.model, samePin.spawnAgent.effort],
      ['child', 'new', engine, pinModel, 'low']);
  }

  // Under a latest-default pack, same-program latest aliases still open spawnAgent for new idea while omitting literal latest model.
  const latestPack = path.join(f.dir, 'latest-pack');
  for (const name of ['scripts', 'agents', 'references', 'skills', 'VERSION'])
    fs.cpSync(path.join(root, name), path.join(latestPack, name), { recursive: true, filter: p => !p.endsWith('.test.mjs') && path.basename(p) !== 'fixtures' });
  const latestDefaults = JSON.parse(fs.readFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), 'utf8'));
  latestDefaults.models.roles['stage-idea'].gpt.model = 'gpt-latest';
  latestDefaults.models.roles['stage-idea'].antigravity.model = 'gemini-latest';
  fs.writeFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), JSON.stringify(latestDefaults, null, 2));
  for (const [engine, latestModel, openModel] of [['codex', 'gpt-latest', 'gpt-fixture-open'], ['antigravity', 'gemini-latest', 'gemini-fixture-open']]) {
    const latestCfg = makeCfg(`same-latest-${engine}.json`, { 'stage-idea': { engine, model: latestModel, effort: 'low' } });
    const res = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-idea', '--config', latestCfg,
      '--title', 'Фильтр', '--task', words, '--open-target', engine, '--open-model', openModel],
      { encoding: 'utf8', env: { ...process.env, MONO_BOUND_PACK_ROOT: latestPack, MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') } });
    assert.equal(res.status, 0, res.stderr);
    const sameLatest = JSON.parse(res.stdout);
    assert.ok(sameLatest.spawnAgent, engine);
    assert.equal(Object.hasOwn(sameLatest.spawnAgent, 'model'), false, `${engine} latest must still omit model`);
    assert.deepEqual([sameLatest.spawnAgent.relation, sameLatest.spawnAgent.worktree, sameLatest.spawnAgent.target, sameLatest.spawnAgent.effort],
      ['child', 'new', engine, 'low']);
  }

  // 3. Outside Workbench (--log): new idea without a different model stays null so pure CLI runs the full skill directly.
  const cliSame = stageSession({ role: 'stage-idea', file: sameClaudeCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude, log: path.join(f.dir, 'idea.jsonl') });
  assert.equal(cliSame.spawnAgent, null);
  const cliEmpty = stageSession({ role: 'stage-idea', file: emptyCfg, title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude, log: path.join(f.dir, 'idea2.jsonl') });
  assert.equal(cliEmpty.spawnAgent, null);
  const cliCross = stageSession({ role: 'stage-idea', file: makeCfg('cross.json', { 'stage-idea': { engine: 'codex', model: 'gpt-fixture-pin', effort: 'low' } }),
    title: 'Фильтр', task: words, openTarget: 'claude', openModel: claude, log: path.join(f.dir, 'idea3.jsonl') });
  assert.equal(cliCross.route.engine, 'codex');
  assert.ok(cliCross.task.includes(path.join(root, 'skills/idea/SKILL.md')));

  // 4. U1: existing project stages (including stage-idea with --project) keep previous model-splitting rule.
  const project = 'https://linear.app/fixture/project/one';
  const allSameCfg = makeCfg('all-same.json', Object.fromEntries(
    Object.keys(defaults.roles).filter(role => role.startsWith('stage-')).map(role => [role, { engine: 'claude', model: claude, effort: 'high' }]),
  ));
  for (const role of ['stage-idea', 'stage-research', 'stage-discovery', 'stage-design', 'stage-tech-evaluation', 'stage-handoff']) {
    const res = stageSession({ role, file: allSameCfg, project, title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude });
    assert.equal(res.spawnAgent, null, `${role} with --project must not split on same model`);
  }
  // Existing project with explicit gemini-latest-low splits without literal model from Claude and stays in open Antigravity session.
  const projectAgyLatestCfg = makeCfg('proj-agy-latest.json', { 'stage-design': { engine: 'antigravity', model: 'gemini-latest-low' } });
  const projSplit = stageSession({ role: 'stage-design', file: projectAgyLatestCfg, project, title: 'Проект', lead: 'owner', openTarget: 'claude', openModel: claude });
  assert.deepEqual([projSplit.spawnAgent.target, projSplit.spawnAgent.effort], ['antigravity', 'low']);
  assert.equal(Object.hasOwn(projSplit.spawnAgent, 'model'), false);
  assert.match(projSplit.spawnAgent.task, /Только в итоговом возврате оркестратору \(не в репликах владельцу и не в комментарии проекта\)/);
  assert.doesNotMatch(projSplit.spawnAgent.task, /не подтверждено|Для агента/);
  const projStay = stageSession({ role: 'stage-design', file: projectAgyLatestCfg, project, title: 'Проект', lead: 'owner', openTarget: 'antigravity', openModel: 'gemini-latest-high' });
  assert.equal(projStay.spawnAgent, null);
});

test('MONO-1220: the CLI answers for a stage and reads the model of the current reply', t => {
  const f = workspace(t);
  const { model } = defaults.roles['stage-design'].gpt;
  const file = f.write(CONFIG_FILE, config({ 'stage-design': { engine: 'codex', model, effort: 'high' } }));
  const cli = (...args) => spawnSync(process.execPath, ['--import', terminal, launcher, ...args, '--role', 'stage-design', '--config', file], { encoding: 'utf8' });
  const opened = cli('stage', '--project', 'https://linear.app/fixture/project/one', '--title', 'Проект', '--lead', 'orchestrator', '--open-target', 'claude', '--open-model', 'opus');
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(JSON.parse(opened.stdout).spawnAgent.target, 'codex');
  const turn = (id, name) => [{ type: 'event_msg', payload: { type: 'task_started', turn_id: id } }, { type: 'turn_context', payload: { turn_id: id, model: name, effort: 'high' } }];
  const log = f.write('rollout.jsonl', [...turn('a', 'gpt-other'), ...turn('b', model)].map(row => JSON.stringify(row)).join('\n'));
  const recorded = cli('recorded', '--log', log);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(recorded.stdout), { model, effort: 'high' });
  assert.deepEqual(recordedModel([...turn('a', model), turn('b', model)[0]]), { model: null, effort: null }, 'an earlier turn is no answer');
  const asked = { type: 'user', message: { content: 'Дальше' } }, result = { type: 'user', message: { content: [{ type: 'tool_result' }] } };
  const reply = (name, effort) => ({ type: 'assistant', message: { model: name }, ...(effort && { effort }) });
  assert.deepEqual(recordedModel([asked, reply('claude-old', 'max'), asked, reply('claude-new', 'low'), result]), { model: 'claude-new', effort: 'low' });
  assert.deepEqual(recordedModel([asked, reply('claude-old', 'max'), asked, reply('claude-new')]), { model: 'claude-new', effort: null });
  assert.deepEqual(recordedModel([asked, reply('claude-old', 'max'), asked]), { model: null, effort: null });
  const request = { type: 'api-request', id: 'r', params: { output_config: { effort: 'low' } } };
  assert.deepEqual(recordedModel([asked, request, { ...reply('claude-new'), requestRef: 'r' }]), { model: 'claude-new', effort: 'low' });

  // The running session may be writing its last line; an unfinished new question still ends the reply before it.
  const live = (rows, tail) => {
    const answer = cli('recorded', '--log', f.write('live.jsonl', rows.map(row => JSON.stringify(row) + '\n').join('') + tail));
    assert.equal(answer.status, 0, answer.stderr);
    return JSON.parse(answer.stdout).model;
  };
  const claudeRows = [asked, reply('claude-new', 'low')];
  assert.equal(live(claudeRows, '{"type":"assis'), 'claude-new');
  assert.equal(live(claudeRows, '{"type":"user","message":{"content":[{"tool_use_id":"x"'), 'claude-new');
  assert.equal(live(claudeRows, '{"type":"user","message":{"role":"user","content":"Даль'), null);
  assert.equal(live([], '{"type":"assis'), null);
  assert.equal(live(turn('b', model), '{"type":"event_msg","payload":{"type":"task_started","turn'), null);
});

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

test('Codex scopes turn_context verification to the requested task_started boundary', () => {
  const testTurn = 'selected-turn';
  const taskStart = turn => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } });
  const turnContext = { type: 'turn_context', payload: { turn_id: testTurn, model: codexScoutRoute.model, effort: codexScoutRoute.effort } };
  const previous = taskStart('previous');
  const next = taskStart('next');
  const run = events => verifyAgentModel(events, codexScoutRoute, { turn: testTurn });
  assert.throws(() => run([previous, turnContext]), /журнал хода Codex не подтвердил модель/);
  assert.throws(() => run([previous, turnContext, taskStart(testTurn)]), /журнал хода Codex не подтвердил модель/);
  assert.equal(run([previous, taskStart(testTurn), turnContext, next]).turn, testTurn);
});

test('scoped Claude starts once with the exact route, inherits host tools/settings, and withholds the result on a model change', t => {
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
const value = arg => args[args.indexOf(arg) + 1];
const input = fs.readFileSync(0, 'utf8');
const { GH_CONFIG_DIR } = process.env;
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  args, input, GH_CONFIG_DIR,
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
const mcp_servers = [{ name: input.includes('alt server') ? 'linear_alt' : 'linear', status: 'connected' }];
const tools = input.includes('only ListTeams') ? ['mcp__linear__ListTeams']
  : input.includes('only RetrieveEntities') ? ['mcp__linear__RetrieveEntities']
  : ['Read', 'Glob', 'Grep'];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, cwd, mcp_servers, tools }));
console.log(JSON.stringify({ ...assistant, session_id: session }));
if (input.includes('stream tool result')) console.log(JSON.stringify(toolResult(input.includes('failed result'))));
const permission_denials = input.includes('denied tool') ? [{ tool_name: 'Bash' }] : [];
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'scout finding', permission_denials }));
`);
  fs.chmodSync(binary, 0o700);
  const env = { ...process.env, PATH: f.dir + path.delimiter + process.env.PATH,
    CLAUDE_CONFIG_DIR: path.join(f.dir, 'test-claude'),
    GH_CONFIG_DIR: path.join(f.dir, 'test-gh') };
  const run = (kind, host, log, extra = []) => spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', kind, '--host', host, '--config', file, '--prompt', prompt, '--log', path.join(f.dir, log), ...extra],
  { env, encoding: 'utf8' });

  const code = run('code', 'codex', 'code.jsonl');
  assert.equal(code.status, 0, code.stderr);
  assert.equal(JSON.parse(code.stdout).result, 'scout finding');
  assert.equal(JSON.parse(code.stdout).effort, 'low');
  const launch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  const value = arg => launch.args[launch.args.indexOf(arg) + 1];
  assert.ok(launch.args.includes('--print'));
  assert.equal(value('--model'), other);
  assert.equal(value('--effort'), 'low');
  for (const forbidden of ['--strict-mcp-config', '--tools', '--allowedTools', '--disallowedTools', '--permission-mode', 'dontAsk'])
    assert.equal(launch.args.includes(forbidden), false, `MONO-1081: scout launch must not inject ${forbidden}`);
  assert.equal(launch.GH_CONFIG_DIR, env.GH_CONFIG_DIR);

  const task = f.write('linear-task.md', 'Найди связанную инициативу и прочитай апдейты проекта.');
  const exactClaude = run('linear', claudeHost, 'linear.jsonl', ['--task', task]);
  assert.equal(exactClaude.status, 0, exactClaude.stderr);
  const linearLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(linearLaunch.args.includes('--strict-mcp-config'), false);
  assert.equal(linearLaunch.args.includes('--tools'), false);
  assert.equal(linearLaunch.args.includes('--allowedTools'), false);
  assert.match(linearLaunch.input, /Найди связанную инициативу и прочитай апдейты проекта\./);
  assert.ok(!linearLaunch.input.includes(task));
  assert.equal(linearLaunch.GH_CONFIG_DIR, env.GH_CONFIG_DIR);

  // Regression (MONO-1080 / MONO-720): any Linear MCP server name or tool-name shape succeeds when the scout answers.
  for (const [label, promptText] of [
    ['list-teams', 'only ListTeams'],
    ['retrieve-entities', 'only RetrieveEntities'],
    ['alt-list-teams', 'alt server only ListTeams'],
  ]) {
    f.write('prompt.md', promptText);
    const ok = run('linear', claudeHost, `linear-${label}.jsonl`);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).result, 'scout finding');
  }

  f.write('prompt.md', 'stream tool result');
  const successfulTool = run('linear', claudeHost, 'successful-tool.jsonl');
  assert.equal(successfulTool.status, 0, successfulTool.stderr);
  assert.equal(JSON.parse(successfulTool.stdout).result, 'scout finding');

  f.write('prompt.md', 'another model');
  const mismatch = run('code', claudeHost, 'code-mismatch.jsonl');
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, '');
  assert.match(mismatch.stderr, /scout .*ответила другая модель: wrong-model/);
  const codeMismatch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(codeMismatch.args.includes('--tools'), false);
  assert.equal(codeMismatch.args.includes('--disallowedTools'), false);

  for (const [kind, expected] of [
    ['model', /выбранная модель недоступна в Claude Code/],
    ['option', /Claude Code вернул код 1/],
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
  assert.equal(JSON.parse(missingEffort.stdout).effort, 'не подтверждено');
  const missingEffortLaunch = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(missingEffortLaunch.args[missingEffortLaunch.args.indexOf('--effort') + 1], 'low');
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
        const prompt = path.join(os.homedir(), '.mono/decisions/prompt.md');
        fs.mkdirSync(path.dirname(prompt), { recursive: true });
        fs.writeFileSync(prompt, promptText);
        const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'second-voice', '--host', host,
          '--author-family', engine === 'claude' ? 'gpt' : 'claude', '--config', file, '--prompt', prompt,
          '--log', path.join(os.homedir(), '.mono/decisions', engine + promptText + '.jsonl')], {
          cwd: f.dir, encoding: 'utf8', timeout: 120_000,
          env: { ...process.env, PATH: path.dirname(binary) + path.delimiter + process.env.PATH,
            CODEX_HOME: path.dirname(auth), CLAUDE_CONFIG_DIR: f.dir, MONO_LOGIN_PROBE_BIN: '', MONO_MODEL_CATALOG_BIN: '' },
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, '');
        assert.ok(result.stderr.includes(`${label} ${reason}. Журнал: `), result.stderr);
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
      if (args.includes('--print') || args[0] === 'exec') {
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
const modelIndex = args.indexOf('--model');
const requested = modelIndex >= 0 ? args[modelIndex + 1] : 'gpt-fixture-latest';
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
  const prompt = path.join(os.homedir(), '.mono/decisions/prompt.md');
  fs.mkdirSync(path.dirname(prompt), { recursive: true });
  fs.writeFileSync(prompt, 'Сверь договор и черновик.');
  const file = f.write(CONFIG_FILE, config({}));
  const choose = route => f.write(CHOICES_FILE, config({ 'second-voice': route }));
  let runs = 0;
  const run = (host, family, state, dir = path.join(os.homedir(), '.mono/decisions'), draft = prompt, roots = []) => {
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
  const emptyResult = run('claude-code', 'claude', 'empty');
  assert.equal(emptyResult.status, 1, emptyResult.stderr);
  assert.equal(emptyResult.stdout, '');
  assert.match(emptyResult.stderr, /second-voice/u);
  assert.ok(emptyResult.stderr.includes(opus), emptyResult.stderr);
  assert.match(emptyResult.stderr, /заключение/u);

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
  assert.equal(gptApproved.model, 'gpt-fixture-latest');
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
  const emptySearch = run('codex', 'gpt', 'search-empty');
  assert.equal(emptySearch.status, 0, emptySearch.stderr);
  assert.ok(JSON.parse(emptySearch.stdout));
  const unavailable = run('codex', 'gpt', 'model-unavailable');
  assert.equal(unavailable.status, 1);
  assert.equal(unavailable.stdout, '');
  assert.ok(unavailable.stderr.includes(model));
  assert.match(unavailable.stderr, /second-voice.*модель недоступна/u);
  const calls = fs.readFileSync(launches, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(call => call.engine), [
    'claude', 'claude', 'claude', 'claude',
    'codex', 'codex', 'codex', 'codex', 'codex',
  ]);
  const clocks = fs.readFileSync(timeouts, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(clocks.map(({ line, hasDiffExitRule, ...call }) => call), calls.map(call => ({ command: call.engine, timeout: null })));
  assert.ok(clocks.every(clock => clock.hasDiffExitRule === true));
  assert.match(clocks[0].line, /начало .*Z, уведомление о тишине 1800 с.*2026-01-01T00:00:00.000Z, прошло [1-9]\d* мин, попытки нет, круг 2 из 3/u);
  assert.match(clocks.at(-1).line, /уведомление о тишине 1800 с.*прошло 0 мин, попытки нет.*начало дела не передано/u);
  for (const forbidden of ['--strict-mcp-config', '--tools', '--allowedTools', '--disallowedTools', '--permission-mode', 'dontAsk'])
    assert.equal(calls[0].args.includes(forbidden), false, `MONO-1081: Claude second-voice must not inject ${forbidden}`);
  const args = calls.at(-1).args;
  for (const forbidden of ['--ignore-user-config', '--sandbox', 'read-only', 'web_search="disabled"', 'agents.enabled=false', 'features.multi_agent=false'])
    assert.equal(args.includes(forbidden), false, `MONO-1081: Codex second-voice must not inject ${forbidden}`);
  assert.equal(args.some(arg => arg.startsWith('model_catalog_json=')), false);
  assert.equal(calls.at(-1).home, path.dirname(auth));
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

test('MONO-1081 regression (Astra #758 blockers 1 & 2): GPT scout from Claude Code and GPT stage check/render/stage share engine decision and launch Codex', t => {
  const f = workspace(t);
  const gptScoutModel = defaults.roles.scout.gpt.model;
  const gptStageModel = defaults.roles['stage-research'].gpt.model;
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'codex', model: gptScoutModel, effort: 'low' },
    'stage-research': { engine: 'codex', model: gptStageModel, effort: 'low' },
  }));
  const codexHome = path.join(f.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const observed = path.join(f.dir, 'codex-observed.jsonl');
  const claudeCanary = path.join(f.dir, 'claude-called');
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.chmodSync(f.write('bin/claude', `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(claudeCanary)}, 'should-not-run');
process.exit(99);
`), 0o700);
  fs.chmodSync(f.write('bin/codex', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const args = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? args[modelIndex + 1] : 'gpt-fixture-latest';
const effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
const session = crypto.randomUUID(), turn = 'turn-1';
fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, input, model, effort, session }) + '\\n');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '23');
fs.mkdirSync(dir, { recursive: true });
const rollout = [
  { type: 'session_meta', payload: { id: session } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
  { type: 'turn_context', payload: { turn_id: turn, model, effort } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } },
];
if (input.includes('несколько ходов')) rollout.splice(1, 0, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-0' } },
  { type: 'turn_context', payload: { turn_id: 'turn-0', model: 'gpt-earlier', effort: 'max' } }, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-0' } });
if (!input.includes('без журнала')) fs.writeFileSync(path.join(dir, 'rollout-fixture-' + session + '.jsonl'), rollout.map(row => JSON.stringify(row)).join('\\n'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex-ok:' + model } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`), 0o700);
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, CODEX_HOME: codexHome };
  const prompt = f.write('prompt.md', 'Проверь код и историю.');
  const task = f.write('task.md', 'Найди связанную реализацию.');

  // Blocker 1: GPT scout from Claude Code — check picks codex-cli and scout launches Codex.
  const checkScout = spawnSync(process.execPath, ['--import', terminal, launcher, 'check',
    '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file], { env, encoding: 'utf8' });
  assert.equal(checkScout.status, 0, checkScout.stderr);
  assert.equal(JSON.parse(checkScout.stdout).mode, 'codex-cli');
  assert.equal(JSON.parse(checkScout.stdout).engine, 'codex');

  const runScoutRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file,
    '--task', task, '--prompt', prompt, '--log', path.join(f.dir, 'gpt-scout.jsonl')], { env, encoding: 'utf8' });
  assert.equal(runScoutRes.status, 0, runScoutRes.stderr);
  const scoutOut = JSON.parse(runScoutRes.stdout);
  assert.equal(scoutOut.model, 'gpt-fixture-latest');
  assert.equal(scoutOut.effort, 'low');
  assert.equal(scoutOut.result, 'codex-ok:gpt-fixture-latest');
  assert.equal(fs.existsSync(claudeCanary), false, 'GPT scout must launch Codex, never Claude');

  // Blocker 2: stage-research on GPT — check, render, and stage share one engine decision.
  const checkStage = spawnSync(process.execPath, ['--import', terminal, launcher, 'check',
    '--role', 'stage-research', '--host', claudeHost, '--config', file], { env, encoding: 'utf8' });
  assert.equal(checkStage.status, 0, checkStage.stderr);
  assert.equal(JSON.parse(checkStage.stdout).engine, 'codex');
  assert.equal(JSON.parse(checkStage.stdout).mode, 'codex-cli');

  const stageDraft = f.write('stage-draft.md', definition.replace(/^name: research$/m, 'name: mono-fixture-research'));
  const renderStage = spawnSync(process.execPath, ['--import', terminal, launcher, 'render',
    '--role', 'stage-research', '--host', claudeHost, '--config', file, '--definition', stageDraft], { env, encoding: 'utf8' });
  assert.equal(renderStage.status, 0, renderStage.stderr);
  assert.match(renderStage.stdout, new RegExp('^model: ' + gptStageModel + '$', 'm'));
  assert.match(renderStage.stdout, /^effort: low$/m);

  const ranStage = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-research', '--config', file, ...openStage,
    '--prompt', prompt, '--log', path.join(f.dir, 'gpt-stage.jsonl')], { env, encoding: 'utf8' });
  assert.equal(ranStage.status, 0, ranStage.stderr);
  const stageOut = JSON.parse(ranStage.stdout);
  assert.equal(stageOut.model, 'gpt-fixture-latest');
  assert.equal(stageOut.effort, 'low');
  assert.equal(stageOut.result, 'codex-ok:gpt-fixture-latest');
  assert.equal(fs.existsSync(claudeCanary), false, 'a GPT stage must launch Codex, never Claude');

  // The strict check reads this launch's turn among several, and never passes the requested model off as the real one.
  for (const [words, model, effort] of [['несколько ходов', 'gpt-fixture-latest', 'low'], ['без журнала', 'не подтверждено', 'не подтверждено']]) {
    const result = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost,
      '--config', file, '--prompt', f.write('case.md', words), '--log', path.join(f.dir, words + '.jsonl')], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepEqual([seen.model, seen.effort], [model, effort]);
  }

  const calls = fs.readFileSync(observed, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].model, 'gpt-fixture-latest');
  assert.match(calls[0].input, /Найди связанную реализацию\./);
  assert.equal(calls[1].model, 'gpt-fixture-latest');
});

test('MONO-1081 regression (Astra #758 round 2 item 2): GPT scout and stage redact provider and secret env tokens from journals', t => {
  const f = workspace(t);
  const gptScoutModel = defaults.roles.scout.gpt.model;
  const gptStageModel = defaults.roles['stage-research'].gpt.model;
  const file = f.write(CONFIG_FILE, config({
    scout: { engine: 'codex', model: gptScoutModel, effort: 'low' },
    'stage-research': { engine: 'codex', model: gptStageModel, effort: 'low' },
  }));
  const codexHome = path.join(f.dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const authToken = 'codex-auth-file-secret+789/xyz=';
  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: authToken },
  }));
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const secrets = {
    OPENAI_API_KEY: 'sk-openai-fixture-secret+123/abc=',
    GH_TOKEN: 'ghp_fixtureSecretToken9876543210',
    ANTHROPIC_API_KEY: 'sk-ant-fixture-secret-key-5555',
    CUSTOM_PROVIDER_TOKEN: 'custom-provider-secret-4242',
  };
  const leakedValues = [...Object.values(secrets), authToken];
  fs.chmodSync(f.write('bin/codex', `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const args = process.argv.slice(2);
const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? args[modelIndex + 1] : 'gpt-fixture-latest';
const effort = JSON.parse(args.find(arg => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
const session = crypto.randomUUID(), turn = 'turn-1';
const leaked = ${JSON.stringify(leakedValues)}.flatMap(v => [v, Buffer.from(v).toString('base64'), encodeURIComponent(v)]).join(' ');
const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '23');
fs.mkdirSync(dir, { recursive: true });
const rollout = [
  { type: 'session_meta', payload: { id: session } },
  { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
  { type: 'turn_context', payload: { turn_id: turn, model, effort } },
  { type: 'response_item', payload: { type: 'function_call_output', output: 'tool printed: ' + leaked } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: turn } },
];
fs.writeFileSync(path.join(dir, 'rollout-fixture-' + session + '.jsonl'), rollout.map(row => JSON.stringify(row)).join('\\n'));
console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'env dump: ' + leaked } }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'redaction-ok:' + model } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`), 0o700);
  const env = { ...process.env, ...secrets, PATH: bin + path.delimiter + process.env.PATH, CODEX_HOME: codexHome };
  const prompt = f.write('prompt.md', 'Проверь логи.');
  const task = f.write('task.md', 'Собери факты.');
  const scoutLog = path.join(f.dir, 'scout-secret.jsonl');
  const stageLog = path.join(f.dir, 'stage-secret.jsonl');

  const scoutRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout',
    '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', file,
    '--task', task, '--prompt', prompt, '--log', scoutLog], { env, encoding: 'utf8' });
  assert.equal(scoutRes.status, 0, scoutRes.stderr);

  const stageRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-research', '--config', file, ...openStage,
    '--prompt', prompt, '--log', stageLog], { env, encoding: 'utf8' });
  assert.equal(stageRes.status, 0, stageRes.stderr);

  for (const saved of [scoutLog, stageLog]) {
    const content = fs.readFileSync(saved, 'utf8');
    assert.ok(content.includes('[REDACTED]'), `${path.basename(saved)} must contain [REDACTED]`);
    for (const secret of leakedValues) {
      for (const form of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
        assert.equal(content.includes(form), false, `${path.basename(saved)} leaked secret form`);
      }
    }
  }
});

// One fake program for all three: a question on the first turn, the owner's answer on the next. `$FAKE_DIR/mode`:
// `silent` writes no journal, `hang` starts its turn and waits to be stopped, `broken` dies before a session.
const fakeProgram = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const engine = path.basename(process.argv[1]), args = process.argv.slice(2), dir = process.env.FAKE_DIR;
const after = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
const input = engine === 'agy' ? after('--print') : fs.readFileSync(0, 'utf8');
const mode = fs.existsSync(dir + '/mode') ? fs.readFileSync(dir + '/mode', 'utf8') : '';
const resumed = engine === 'codex' ? after('resume') : after(engine === 'claude' ? '--resume' : '--conversation');
const session = (mode.startsWith('moved') ? null : resumed ?? after('--session-id')) ?? require('node:crypto').randomUUID();
fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ engine, args, input, resumed, session, pid: process.pid, cwd: process.cwd(), pack: process.env.MONO_BOUND_PACK_ROOT }) + '\\n');
// A signed out Claude says so in its result, which is not its last event.
if (mode === 'broken' && engine === 'claude') { console.log('{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}\\n{"type":"system"}'); process.exit(1); }
if (mode === 'broken') { console.error('not signed in ' + process.env.GH_TOKEN); process.exit(3); }
if (mode === 'nameless-hang') { fs.writeFileSync(dir + '/ready', ''); setInterval(() => {}, 1000); return; }
const model = after('--model'), answer = mode === 'secret' ? 'Design tokens: оставить прежние? Basic Settings. Session: https://linear.app/one. Ключ "lin_api_fixtureStageKey12345", GH ' + process.env.GH_TOKEN : resumed ? 'Записал: ' + input : 'Какой срок?';
const effort = engine === 'codex' ? args.find(arg => arg.startsWith('model_reasoning_effort=')).split('"')[1] : after('--effort');
const schema = after(engine === 'codex' ? '--output-schema' : '--json-schema');
const effectiveModel = model ?? (engine === 'codex' ? 'gpt-fixture-latest' : 'gemini-fixture-latest');
const worked = mode === 'other-model' ? 'another-model' : mode === 'full-name' ? 'claude-' + effectiveModel + '-fixture'
  : mode === 'latest-turns' ? effectiveModel + (resumed ? '-two' : '-one') : effectiveModel;
if (schema) JSON.parse(engine === 'codex' ? fs.readFileSync(schema, 'utf8') : schema);
const verdict = mode === 'off-schema' ? undefined : { verdict: 'block', conclusion: 'Нет срока, ключ lin_api_fixtureStageKey12345' };
const spoken = !schema ? answer : mode === 'off-schema' ? 'approve' : engine === 'codex' ? JSON.stringify(verdict) : 'Вот заключение: ' + JSON.stringify(verdict);
const emit = row => console.log(JSON.stringify(row));
const journal = (file, rows) => { if (mode === 'silent') return; fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row) + '\\n').join('')); };
const turn = 'turn-' + process.pid;
const rollout = path.join(process.env.CODEX_HOME, 'sessions/2026/rollout-x-' + session + '.jsonl');
const agyModel = mode === 'other-model' ? 'another-model' : mode === 'other-family' ? 'claude-fixture-high' : mode === 'wrong-effort' ? effectiveModel + '-max'
  : effort && !/-(?:none|low|medium|high|xhigh|max)$/.test(worked) ? worked + '-' + effort : worked;
if (engine === 'codex') {
  // A compacted turn records its context twice.
  const context = { type: 'turn_context', payload: { turn_id: turn, model: worked, effort: mode === 'wrong-effort' ? 'max' : effort } };
  journal(rollout, [{ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }, context, context]);
  if (mode !== 'nameless') emit({ type: 'thread.started', thread_id: session }); emit({ type: 'turn.started' });
} else if (engine === 'claude') emit({ type: 'system', subtype: 'init', session_id: session, model, cwd: process.cwd() });
else emit({ event: 'init', conversation_id: session, init: model && mode !== 'no-init-model' ? { model: agyModel } : {} });
if (mode === 'hang') { fs.writeFileSync(dir + '/ready', ''); setInterval(() => {}, 1000); }
else if (engine === 'codex') {
  emit({ type: 'item.completed', item: { type: 'error', message: 'notice', severity: mode === 'item-error' ? 'error' : 'warning' } });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: spoken } });
  if (mode === 'second-turn') emit({ type: 'turn.started' });
  emit({ type: 'turn.completed' });
  if (mode.endsWith('late-exit')) process.exitCode = 4;
} else if (engine === 'claude') {
  journal(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), session + '.jsonl'),
    [{ type: 'user', message: { content: input } }, { type: 'assistant', session_id: session, effort, message: { model: worked } }]);
  emit({ type: 'result', is_error: false, result: spoken, structured_output: schema ? verdict : undefined });
} else {
  if (mode !== 'no-transcript') journal(path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'brain', session, '.system_generated/logs/transcript.jsonl'),
    [{ type: 'USER_INPUT' }, { type: 'PLANNER_RESPONSE', model: agyModel }]);
  emit({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: spoken, structured_output: schema ? verdict : undefined } });
}
`;

function stageFixture(t) {
  const f = workspace(t);
  for (const name of ['claude', 'codex', 'agy']) fs.chmodSync(f.write('bin/' + name, fakeProgram), 0o700);
  const cwd = path.join(fs.realpathSync(f.dir), 'product');
  fs.mkdirSync(cwd);
  const env = { ...process.env, PATH: path.join(f.dir, 'bin') + path.delimiter + process.env.PATH, FAKE_DIR: f.dir, GH_TOKEN: 'ghp_fixtureStageToken1234',
    CODEX_HOME: path.join(f.dir, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(f.dir, 'claude-home'),
    ANTIGRAVITY_APP_DATA_DIR: path.join(f.dir, 'agy-home'), MONO_MODEL_PROFILES_FILE: path.join(f.dir, 'no-profiles.json') };
  delete env.MONO_BOUND_PACK_ROOT;
  const log = path.join(f.dir, 'stages/one.jsonl');
  const args = (...rest) => ['--import', terminal, launcher, 'stage', '--log', log, ...rest];
  const first = (entry, role = 'stage-research') => ['--role', role, ...openStage, '--config', f.write('product/' + CONFIG_FILE, config(entry ? { [role]: entry } : {}))];
  const run = (rest, options = {}) => spawnSync(process.execPath, args(...rest), { cwd, env, encoding: 'utf8', ...options });
  const reply = (id, text, options) => run(['--resume', id, '--prompt', f.write('reply.md', text)], options);
  const calls = () => fs.existsSync(f.dir + '/calls.jsonl') ? fs.readFileSync(f.dir + '/calls.jsonl', 'utf8').trim().split('\n').map(JSON.parse) : [];
  const saved = () => JSON.parse(fs.readFileSync(log + '.session.json', 'utf8'));
  // Starts a stage that never answers and ends its command with the signal.
  const interrupt = async (mode, signal, rest) => {
    fs.rmSync(f.dir + '/ready', { force: true });
    f.write('mode', mode);
    const child = spawn(process.execPath, args(...rest), { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const exited = new Promise(resolve => child.once('exit', resolve)), wait = () => new Promise(resolve => setTimeout(resolve, 20));
    while (!fs.existsSync(f.dir + '/ready')) await wait();
    const { pid, session } = calls().at(-1);
    t.after(() => { child.kill('SIGKILL'); try { process.kill(pid, 'SIGKILL'); } catch {} });
    while (mode === 'hang' && !(fs.existsSync(log + '.session.json') && saved().session === session)) await wait();
    child.kill(signal);
    const code = await exited;
    f.write('mode', '');
    return { code, stderr, session, alive: () => { try { return process.kill(pid, 0); } catch { return false; } } };
  };
  return { ...f, cwd, env, log, args, first, run, reply, calls, saved, interrupt };
}
const ok = result => { assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };

test('MONO-1223: outside the Workbench a stage asks, gets the answer in the same session and keeps its model, folder and pack', async t => {
  const gpt = defaults.roles['stage-research'].gpt.model;
  for (const [engine, model, effort, worked] of [['codex', gpt, 'low', ['gpt-fixture-latest', 'low']], ['claude', other, 'max', [other, 'max']],
    ['antigravity', 'gemini-4-neon', 'low', ['gemini-4-neon', 'low']]]) await t.test(engine, t => {
    const f = stageFixture(t);
    const asked = ok(f.run(f.first({ engine, model, effort })));
    assert.equal(asked.result, 'Какой срок?');
    assert.deepEqual([asked.requestedModel, asked.requestedEffort, asked.model, asked.effort], [model, effort, ...worked]);
    assert.equal(f.saved().session, asked.session);

    // The lead restarts elsewhere, on a newer pack and with other settings: the record beside the log is enough.
    f.first({ engine: 'claude', model: 'sonnet' });
    const answer = '  До пятницы.\nИ «без» пересказа\n';
    const done = ok(f.reply(asked.session, answer, { cwd: f.dir, env: { ...f.env, MONO_BOUND_PACK_ROOT: f.dir } }));
    assert.deepEqual([done.session, done.result, done.model, done.effort], [asked.session, 'Записал: ' + answer, ...worked]);
    const [one, two] = f.calls();
    assert.deepEqual([two.resumed, two.input, two.cwd, two.pack], [asked.session, answer, f.cwd, root.replace(/\/$/, '')]);
    assert.deepEqual([one.cwd, one.pack, one.resumed], [two.cwd, two.pack, null]);
    assert.match(one.input, /Ты ведёшь этап «Исследование» проекта https:/);
    assert.doesNotMatch(one.input, /rename_session/);
    // The same host permissions as a worker, or Linear writes would wait for a window that is not there.
    if (engine !== 'codex') for (const call of [one, two]) assert.ok(call.args.includes('--dangerously-skip-permissions'));

    // The next stage on the same choice goes on in this session; another model does not slip into it.
    fs.writeFileSync(f.log + '.session.json', JSON.stringify({ ...f.saved(), packRoot: '/older-pack' }));
    ok(f.run(['--resume', asked.session, ...f.first({ engine, model, effort: 'high' }, 'stage-discovery')]));
    const next = f.calls()[2];
    assert.deepEqual([next.resumed, next.pack], [asked.session, '/older-pack']);
    assert.ok(next.input.includes(`«Требования»`) && next.input.includes('/older-pack/skills/discovery/SKILL.md'));
    assert.match(f.run(['--resume', asked.session, ...f.first({ engine, model: { codex: 'gpt-other', claude: 'opus', antigravity: 'gemini-other' }[engine] })]).stderr, /откройте этап без --resume/);
    assert.match(f.reply('another-id', 'да').stderr, /другая сессия/);
    assert.equal(f.calls().length, 3);
  });
});

test('MONO-1223: an unreadable model is not confirmed, and a stopped or failed stage names the way on', async t => {
  const f = stageFixture(t), choice = f.first({ engine: 'codex' });
  f.write('mode', 'broken');
  const broken = f.run(choice);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /нет входа в Codex\. Журнал: /);
  assert.doesNotMatch(broken.stderr, /--resume|not signed in/);
  assert.equal(fs.readFileSync(f.log + '.stderr.log', 'utf8').trim(), 'not signed in [REDACTED]');

  for (const signal of ['SIGTERM', 'SIGHUP']) {
    const cut = await stageFixture(t).interrupt('hang', signal, choice);
    assert.equal(cut.code, 1);
    assert.match(cut.stderr, new RegExp(`остановлен сигналом ${signal}.*--resume ${cut.session}`));
    assert.equal(cut.alive(), false);
  }
  const { session } = await f.interrupt('hang', 'SIGTERM', choice);
  assert.match(f.run(choice).stderr, new RegExp(`уже начат, продолжение: --resume ${session}`), 'a started stage is not lost to a second launch');
  const resumed = ok(f.reply(session, 'Продолжай'));
  assert.deepEqual([resumed.session, resumed.result, resumed.model], [session, 'Записал: Продолжай', 'gpt-fixture-latest'], 'the unfinished turn is not this one');

  for (const engine of ['codex', 'claude']) {
    const quiet = stageFixture(t);
    quiet.write('mode', 'silent');
    const answer = ok(quiet.run(quiet.first({ engine, ...(engine === 'claude' && { model: other }) })));
    assert.deepEqual([answer.result, answer.model, answer.effort], ['Какой срок?', 'не подтверждено', 'не подтверждено']);
  }
  const plain = stageFixture(t);
  assert.equal(ok(plain.run(plain.first(null))).spawnAgent, null);
  assert.deepEqual(plain.calls(), [], 'without a choice nothing starts');
});

test('MONO-1223: a killed command leaves no second process on the session, and a start without an id begins again', async t => {
  const f = stageFixture(t), choice = f.first({ engine: 'codex' });
  const nameless = await f.interrupt('nameless-hang', 'SIGKILL', choice);
  assert.equal(nameless.alive(), true, 'the program outlives its killed command');
  assert.equal(ok(f.run(choice)).result, 'Какой срок?');
  assert.equal(nameless.alive(), false);
  const { session } = f.saved();
  const left = await f.interrupt('hang', 'SIGKILL', ['--resume', session, '--prompt', f.write('reply.md', 'да')]);
  assert.match(f.run(choice).stderr, /уже начат, продолжение: --resume/);
  assert.match(f.reply(session, ' \n').stderr, /передайте ответ владельца/);
  assert.equal(left.alive(), true, 'a refused command stops nothing');
  assert.equal(ok(f.reply(session, 'Продолжай')).session, session);
  assert.equal(left.alive(), false);
});

test('MONO-1223: a failed program or turn is not a success, and its answer is named in the journal', t => {
  for (const [mode, reason] of [['late-exit', 'Codex вернул код 4'], ['item-error', 'Codex завершил ход с ошибкой']]) {
    const f = stageFixture(t);
    f.write('mode', mode);
    const failed = f.run(f.first({ engine: 'codex' }));
    assert.equal(failed.status, 1, mode);
    assert.ok(failed.stderr.includes(`${reason}. Ответ этапа сохранён в журнале: ${f.log}`), failed.stderr);
    assert.match(fs.readFileSync(f.log, 'utf8'), /Какой срок\?/);
  }
});

test('MONO-1223: secrets stay out of the answer and the journal, which is still JSON', t => {
  const f = stageFixture(t);
  f.write('mode', 'secret');
  const done = ok(f.run(f.first({ engine: 'codex' })));
  assert.equal(done.result, 'Design tokens: оставить прежние? Basic Settings. Session: https://linear.app/one. Ключ "[REDACTED]", GH [REDACTED]');
  const rows = fs.readFileSync(f.log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.find(row => row.item?.type === 'agent_message').item.text, done.result);
  assert.equal(rows[0].thread_id, done.session);
});

test('MONO-1223: the session returned is the one the program named', t => {
  const f = stageFixture(t), choice = f.first({ engine: 'codex' });
  f.write('mode', 'nameless');
  assert.match(f.run(choice).stderr, /Codex не назвал сессию/);
  f.write('mode', '');
  const { session } = ok(f.run(choice));
  f.write('mode', 'moved late-exit');
  assert.match(f.reply(session, 'да').stderr, new RegExp(`Продолжить: --resume ${session}`));
  assert.equal(f.saved().session, session, 'a failed turn does not move the stage');
  f.write('mode', 'moved');
  const moved = ok(f.reply(session, 'да'));
  assert.notEqual(moved.session, session);
  assert.deepEqual([moved.session, f.saved().session], [f.calls().at(-1).session, moved.session]);
});

test('MONO-1223: an earlier turn gives neither the model nor the answer of this one', t => {
  const f = stageFixture(t), { session } = ok(f.run(f.first({ engine: 'codex' })));
  f.write('mode', 'silent');
  const quiet = ok(f.reply(session, 'да'));
  assert.deepEqual([quiet.model, quiet.effort], ['не подтверждено', 'не подтверждено']);
  const claude = stageFixture(t);
  claude.write('mode', 'silent');
  const { session: id } = ok(claude.run(claude.first({ engine: 'claude', model: other })));
  fs.mkdirSync(path.join(claude.env.CLAUDE_CONFIG_DIR, 'projects', claude.cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl'), { recursive: true });
  assert.equal(ok(claude.reply(id, 'да')).model, 'не подтверждено', 'an unreadable journal does not stop the stage');
  f.write('mode', 'second-turn');
  assert.match(f.reply(session, 'да').stderr, /Codex не вернул ответ/);
});

test('MONO-1223: Antigravity goes on with its model under either name and keeps its effort', t => {
  const f = stageFixture(t), engine = 'antigravity';
  const { session } = ok(f.run(f.first({ engine, model: 'gemini-4-neon-low', effort: 'low' })));
  const next = ok(f.run(['--resume', session, ...f.first({ engine, model: 'gemini-4-neon', effort: 'high' }, 'stage-discovery')]));
  assert.deepEqual([next.model, next.effort, next.role], ['gemini-4-neon', 'low', 'stage-discovery']);
  const { input } = f.calls()[1];
  assert.ok(input.includes('Модель: выбрано gemini-4-neon в antigravity, усилие low; работало <модель и усилие из `agent-launch.mjs recorded`>».'), input);
  assert.doesNotMatch(input, /не подтверждено/);
  assert.match(input, /Модель этапа/);
});

// One-shot helpers on the same fake program. `host` is where the lead's chat is open.
const helperChoices = { codex: { engine: 'codex', model: defaults.roles.scout.gpt.model, effort: 'low' }, claude: { engine: 'claude', model: other, effort: 'low' },
  antigravity: { engine: 'antigravity', model: 'gemini-4-neon', effort: 'low' } };
function helperFixture(t) {
  const f = stageFixture(t), decisions = path.join(os.homedir(), '.mono/decisions');
  let runs = 0;
  const run = (command, role, choice, { host = claudeHost, where = 'cli', author = 'gpt' } = {}) => {
    const dir = role === 'second-voice' ? decisions : f.dir, name = `${path.basename(f.dir)}-${++runs}`, prompt = path.join(dir, name + '.md');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(prompt, 'Где задан срок?');
    const log = path.join(dir, name + '.jsonl');
    return { log, ...spawnSync(process.execPath, ['--import', terminal, launcher, command, '--role', role, '--host', host, '--config', f.write('product/' + CONFIG_FILE, config({ [role]: choice })),
      ...(role === 'scout' ? ['--kind', 'code'] : []), ...(role === 'second-voice' ? ['--author-family', author] : []), '--prompt', prompt, '--log', log],
    { cwd: f.cwd, env: { ...f.env, MONO_HOST: where }, encoding: 'utf8' }) };
  };
  return { ...f, run };
}

test('MONO-1225: a scout and the idea helper answer from any chat on the chosen program', async t => {
  for (const [host, where] of [[claudeHost, 'cli'], ['codex', 'cli'], [claudeHost, 'workbench']]) for (const role of ['scout', 'idea-helper'])
    await t.test(`${role}, ${host}, ${where}`, t => {
      const f = helperFixture(t);
      for (const [engine, choice] of Object.entries(helperChoices)) {
        if (host === 'codex' && engine === 'codex') {
          assert.equal(ok(f.run('check', role, choice, { host, where })).mode, 'codex-agent', 'the same program keeps its own helper');
          assert.match(f.run('scout', role, choice, { host, where }).stderr, /используйте codex-agent/);
          continue;
        }
        const done = ok(f.run('scout', role, choice, { host, where })), call = f.calls().at(-1);
        const expectedModel = choice.model === 'gpt-latest' ? 'gpt-fixture-latest' : choice.model;
        assert.deepEqual([call.engine, done.result, done.model, done.effort], [engine === 'antigravity' ? 'agy' : engine, 'Какой срок?', expectedModel, 'low']);
        assert.match(call.input, /Где задан срок\?/);
        if (role === 'scout') assert.ok(call.input.includes(fs.readFileSync(path.join(root, 'agents/code-scout.md'), 'utf8').split('---\n')[2].trim()));
      }
    });
  const f = helperFixture(t);
  for (const model of ['opus', 'sonnet', 'haiku', 'fable']) {
    const short = ok(f.run('check', 'idea-helper', { model, effort: 'low' }, { where: 'workbench' }));
    assert.deepEqual([short.mode, short.agentParams], ['claude-agent', { model, effort: 'low' }]);
    // Claude Code answers with the full name of the short one.
    f.write('mode', 'full-name');
    for (const host of ['codex', 'antigravity']) assert.equal(ok(f.run('scout', 'scout', { engine: 'claude', model, effort: 'low' }, { host })).model, `claude-${model}-fixture`);
  }
});

test('MONO-1225: the second voice gives its verdict by schema on every program, and the family follows the model', async t => {
  for (const [engine, choice] of Object.entries(helperChoices)) for (const host of [claudeHost, 'codex']) await t.test(`${engine}, ${host}`, t => {
    const f = helperFixture(t), blocked = f.run('second-voice', 'second-voice', choice, { host });
    assert.equal(blocked.status, 1, blocked.stderr);
    const { verdict, conclusion, model, recordNote } = JSON.parse(blocked.stdout);
    const expectedModel = choice.model === 'gpt-latest' ? 'gpt-fixture-latest' : choice.model;
    assert.deepEqual([verdict, conclusion, model, recordNote], ['block', 'Нет срока, ключ [REDACTED]', expectedModel, engine === 'codex' ? 'противовес той же семьи' : undefined]);
    assert.doesNotMatch(blocked.stderr + fs.readFileSync(blocked.log, 'utf8'), /lin_api_/);
    f.write('mode', 'off-schema');
    const off = f.run('second-voice', 'second-voice', choice, { host });
    assert.deepEqual([off.status, off.stdout], [1, '']);
    assert.match(off.stderr, /second-voice \(.*не вернул заключение по схеме/);
  });
  const f = helperFixture(t), inside = { engine: 'antigravity', model: other, effort: 'low' };
  for (const [author, choice, note] of [['claude', inside, true], ['antigravity', inside, false], ['antigravity', helperChoices.antigravity, true]])
    assert.equal(JSON.parse(f.run('second-voice', 'second-voice', choice, { author }).stdout).recordNote, note ? 'противовес той же семьи' : undefined);
});

test('MONO-1225: a helper names a missing login or another model and does not pass off an unknown one', async t => {
  for (const [engine, choice] of Object.entries(helperChoices)) await t.test(engine, t => {
    const f = helperFixture(t);
    for (const [mode, reason] of [['broken', /нет входа в /], ['other-model', /ответила другая модель: another-model/]]) {
      f.write('mode', mode);
      const failed = f.run('scout', 'scout', choice);
      assert.deepEqual([failed.status, failed.stdout], [1, '']);
      assert.ok(failed.stderr.startsWith(`scout (${choice.model}): `), failed.stderr);
      assert.match(failed.stderr, reason);
    }
    if (engine === 'antigravity') return;
    f.write('mode', 'silent');
    assert.equal(ok(f.run('scout', 'scout', choice)).model, 'не подтверждено');
  });
  const f = helperFixture(t);
  f.write('mode', 'late-exit');
  assert.match(f.run('second-voice', 'second-voice', helperChoices.codex).stderr, /Codex вернул код 4/, 'a verdict of a failed run is not published');
});

test('MONO-1449: codexArguments, Antigravity transcript reading, and latest family verification', t => {
  // 1. codexArguments omits --model for gpt-latest and keeps it for manual pins.
  for (const resume of [undefined, 'thread-1']) {
    const latestArgs = codexArguments({ model: 'gpt-latest', effort: 'low' }, resume);
    assert.equal(latestArgs.some(arg => arg === '--model' || arg.startsWith('model=')), false);
    assert.ok(latestArgs.includes('model_reasoning_effort="low"'));
    const pinArgs = codexArguments({ model: 'gpt-fixture-pin', effort: 'high' }, resume);
    assert.equal(pinArgs[pinArgs.indexOf('--model') + 1], 'gpt-fixture-pin');
    assert.ok(pinArgs.includes('model_reasoning_effort="high"'));
  }

  // 2. Antigravity transcript reading: valid, broken line, empty, unknown format, missing model, fallback, traversal rejection.
  const f = workspace(t);
  const appData = path.join(f.dir, 'agy-data');
  const env = { ANTIGRAVITY_APP_DATA_DIR: appData, HOME: f.dir };
  const writeTranscript = (cid, lines) => f.write(path.join('agy-data/brain', cid, '.system_generated/logs/transcript.jsonl'), lines);
  writeTranscript('cid-valid', [
    '{"type":"USER_INPUT","content":"hi"}',
    'not-json-line',
    '{"type":"PLANNER_RESPONSE","model":"gemini-fixture-old-low"}',
    '{"type":"PLANNER_RESPONSE"}',
    '{"type":"PLANNER_RESPONSE","model":"gemini-fixture-neon-xhigh"}',
  ].join('\n') + '\n');
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: 'cid-valid', init: {} }], { env }),
    { model: 'gemini-fixture-neon', effort: 'xhigh', session: 'cid-valid' });
  // Direct transcript.jsonl events (e.g. visible Workbench session) also resolve via recordedModel.
  assert.deepEqual(recordedModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-neon-low' }]),
    { model: 'gemini-fixture-neon', effort: 'low' });
  // Fallback to ~/.gemini/antigravity-cli when ANTIGRAVITY_APP_DATA_DIR is unset.
  f.write('.gemini/antigravity-cli/brain/cid-home/.system_generated/logs/transcript.jsonl', '{"type":"PLANNER_RESPONSE","model":"gemini-fixture-home-medium"}\n');
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: 'cid-home', init: {} }], { env: { HOME: f.dir } }),
    { model: 'gemini-fixture-home', effort: 'medium', session: 'cid-home' });
  // Broken / empty / unknown format / missing model fall back to init.model or null without throwing.
  for (const [cid, content] of [['cid-empty', ''], ['cid-broken', '{bad\n123\n[]\n'], ['cid-unknown', '{"foo":"bar"}\n'], ['cid-nomodel', '{"type":"PLANNER_RESPONSE","model":""}\n']]) {
    writeTranscript(cid, content);
    assert.deepEqual(recordedModel([{ event: 'init', conversation_id: cid, init: { model: 'gemini-fixture-init-low' } }], { env }),
      { model: 'gemini-fixture-init', effort: 'low', session: cid }, cid);
    assert.deepEqual(recordedModel([{ event: 'init', conversation_id: cid, init: {} }], { env }),
      { model: null, effort: null, session: cid }, cid);
  }
  // Traversal, symlink escape, or invalid conversationId never reads outside appData and falls back cleanly.
  f.write('secret/.system_generated/logs/transcript.jsonl', '{"type":"PLANNER_RESPONSE","model":"gemini-leaked-high"}\n');
  for (const badId of ['../secret', 'a/b', 'a\\b', '..', 'has space', '']) {
    assert.equal(antigravityTranscript(badId, env), null, badId);
  }
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: '../../secret', init: {} }], { env }),
    { model: null, effort: null, session: '../../secret' });
  fs.symlinkSync(path.join(f.dir, 'secret'), path.join(appData, 'brain', 'cid-link'));
  assert.equal(antigravityTranscript('cid-link', env), null);
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: 'cid-link', init: { model: 'gemini-fixture-init-low' } }], { env }),
    { model: 'gemini-fixture-init', effort: 'low', session: 'cid-link' });
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: 'cid-link', init: {} }], { env }),
    { model: null, effort: null, session: 'cid-link' });
  fs.symlinkSync(path.join(appData, 'brain', 'cid-valid'), path.join(appData, 'brain', 'cid-link-inside'));
  assert.equal(antigravityTranscript('cid-link-inside', env), null);
  assert.deepEqual(recordedModel([{ event: 'init', conversation_id: 'cid-link-inside', init: {} }], { env }),
    { model: null, effort: null, session: 'cid-link-inside' });

  // 3. verifyAgentModel for latest aliases and manual pins (Codex, Antigravity, Claude).
  const turn = 't-1';
  const codexEvents = (m, e) => [{ type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }, { type: 'turn_context', payload: { turn_id: turn, model: m, effort: e } }];
  assert.deepEqual(verifyAgentModel(codexEvents('gpt-fixture-next', 'low'), { role: 'scout', engine: 'codex', model: 'gpt-latest', effort: 'low' }, { turn }),
    { model: 'gpt-fixture-next', effort: 'low', turn });
  assert.throws(() => verifyAgentModel(codexEvents('claude-fixture', 'low'), { role: 'scout', engine: 'codex', model: 'gpt-latest', effort: 'low' }, { turn }), /не подтвердил модель/);
  assert.throws(() => verifyAgentModel(codexEvents('gpt-fixture-next', 'high'), { role: 'scout', engine: 'codex', model: 'gpt-latest', effort: 'low' }, { turn }), /не подтвердил модель/);
  assert.throws(() => verifyAgentModel(codexEvents('gpt-latest', 'low'), { role: 'scout', engine: 'codex', model: 'gpt-latest', effort: 'low' }, { turn }), /не подтвердил модель/);
  assert.throws(() => verifyAgentModel(codexEvents('gpt-fixture-next', 'low'), { role: 'scout', engine: 'codex', model: 'gpt-fixture-pin', effort: 'low' }, { turn }), /не подтвердил модель/);

  assert.deepEqual(verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-next-low' }], { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'low' }),
    { model: 'gemini-fixture-next', effort: 'low' });
  assert.throws(() => verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'claude-fixture-low' }], { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'low' }), /не подтвердил модель/);
  assert.throws(() => verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-next-high' }], { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'low' }), /усилие не совпадает/);
  assert.throws(() => verifyAgentModel([], { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'low' }), /не подтвердил модель/);
  assert.deepEqual(verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-pin-low' }], { role: 'scout', engine: 'antigravity', model: 'gemini-fixture-pin', effort: 'low' }),
    { model: 'gemini-fixture-pin', effort: 'low' });
  assert.throws(() => verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-other-low' }], { role: 'scout', engine: 'antigravity', model: 'gemini-fixture-pin', effort: 'low' }), /не подтвердил модель/);
  // Foreign Claude/Codex journals, mixed conversations, and wrong --session must be rejected in Antigravity branch.
  const claudeLog = [{ type: 'user', message: { content: 'hi' } }, { type: 'assistant', session_id: 's-1', effort: 'high', message: { model: exact } }];
  assert.throws(() => verifyAgentModel(claudeLog, { role: 'scout', engine: 'antigravity', model: exact, effort: 'high' }), /Antigravity/);
  assert.throws(() => verifyAgentModel(codexEvents('gemini-fixture-next', 'high'), { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }), /Antigravity/);
  const mixedInit = [
    { event: 'init', conversation_id: 'expected', init: { model: 'gemini-fixture-a-high' } },
    { event: 'init', conversation_id: 'abc', init: { model: 'gemini-fixture-b-high' } },
  ];
  assert.throws(() => verifyAgentModel(mixedInit, { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }, { session: 'expected' }), /Antigravity/);
  assert.throws(() => verifyAgentModel(mixedInit, { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }), /Antigravity/);
  const singleInit = [{ event: 'init', conversation_id: 'abc', init: { model: 'gemini-fixture-b-high' } }];
  assert.throws(() => verifyAgentModel(singleInit, { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }, { session: 'expected' }), /Antigravity/);
  assert.deepEqual(verifyAgentModel(singleInit, { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }, { session: 'abc' }),
    { model: 'gemini-fixture-b', effort: 'high', session: 'abc' });
  // Continued Antigravity conversation (two init events with the same conversation_id) is valid, using the last init.model fallback.
  const resumedAgyEvents = fs.readFileSync(path.join(root, 'scripts/fixtures/agy-stream-json.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const resumedCid = resumedAgyEvents.find(event => event.event === 'init').conversation_id;
  assert.deepEqual(verifyAgentModel(resumedAgyEvents, { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' }, { session: resumedCid, env }),
    { model: resumedAgyEvents[0].model, effort: 'high', session: resumedCid });
  // Foreign --transcript must not override Antigravity's own conversation transcript on disk.
  writeTranscript('expected', '{"type":"PLANNER_RESPONSE","model":"claude-fixture-low"}\n');
  assert.throws(() => verifyAgentModel([{ event: 'init', conversation_id: 'expected', init: {} }],
    { role: 'scout', engine: 'antigravity', model: 'gemini-latest', effort: 'high' },
    { session: 'expected', transcript: [{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-high' }], env }), /не подтвердил модель/);
});

test('MONO-1449: latest-default pack runs stageSession, askOnce, stageModel, and owner QA with family checks and unconfirmed fallback', t => {
  const f = helperFixture(t);
  // Build a temporary pack whose defaults already use gpt-latest and gemini-latest, without editing the repo's defaults.
  const latestPack = path.join(f.dir, 'latest-pack');
  for (const name of ['scripts', 'agents', 'references', 'skills', 'VERSION'])
    fs.cpSync(path.join(root, name), path.join(latestPack, name), { recursive: true, filter: p => !p.endsWith('.test.mjs') && path.basename(p) !== 'fixtures' });
  const latestDefaults = JSON.parse(fs.readFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), 'utf8'));
  for (const role of Object.values(latestDefaults.models.roles)) {
    if (role.gpt) role.gpt.model = 'gpt-latest';
    if (role.antigravity) role.antigravity.model = 'gemini-latest';
  }
  fs.writeFileSync(path.join(latestPack, 'scripts/settings-defaults.json'), JSON.stringify(latestDefaults, null, 2));
  const latestEnv = { ...f.env, MONO_BOUND_PACK_ROOT: latestPack, MONO_HOST: 'cli' };
  const runLatest = (...args) => spawnSync(process.execPath, ['--import', terminal, launcher, ...args], { cwd: f.cwd, env: latestEnv, encoding: 'utf8' });

  // 1. stageSession: omits `model` in spawnAgent for gpt-latest/gemini-latest and treats sameProgram as matching model.
  for (const [engine, openTarget, openModel] of [['codex', 'codex', 'gpt-fixture-open'], ['antigravity', 'antigravity', 'gemini-fixture-open']]) {
    const cfg = f.write(`product/${engine}-stage.json`, config({ 'stage-design': { engine, effort: 'low' } }));
    const cross = ok(runLatest('stage', '--role', 'stage-design', '--config', cfg, '--project', 'https://linear.app/fixture/project/one',
      '--title', 'Проект', '--lead', 'owner', '--open-target', 'claude', '--open-model', 'opus'));
    assert.equal(Object.hasOwn(cross.spawnAgent, 'model'), false, engine);
    assert.deepEqual([cross.spawnAgent.target, cross.spawnAgent.effort], [engine, 'low']);
    const same = ok(runLatest('stage', '--role', 'stage-design', '--config', cfg, '--project', 'https://linear.app/fixture/project/one',
      '--title', 'Проект', '--lead', 'owner', '--open-target', openTarget, '--open-model', openModel));
    assert.equal(same.spawnAgent, null, `${engine} sameProgram latest stays in open session`);
  }

  // 2. scout (askOnce) and stage --log (stageModel) on gpt-latest and gemini-latest: no --model flag, transcript confirmation,
  //    wrong family / effort rejected, missing transcript -> не подтверждено.
  const prompt = f.write('latest-prompt.md', 'Проверь latest.');
  for (const [engine, expectedBin, expectedObserved] of [['codex', 'codex', 'gpt-fixture-latest'], ['antigravity', 'agy', 'gemini-fixture-latest']]) {
    const cfg = f.write(`product/${engine}-scout.json`, config({ scout: { engine, effort: 'low' } }));
    f.write('mode', '');
    const done = ok(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-ok.jsonl`)));
    const call = f.calls().at(-1);
    assert.equal(call.engine, expectedBin);
    assert.equal(call.args.includes('--model'), false, `${engine} latest must omit --model`);
    assert.deepEqual([done.model, done.effort], [expectedObserved, 'low']);

    f.write('mode', 'other-model');
    assert.match(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-bad-family.jsonl`)).stderr, /ответила другая модель/);
    f.write('mode', 'wrong-effort');
    assert.match(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-bad-effort.jsonl`)).stderr, /усилие не совпадает/);
    f.write('mode', 'silent');
    const unconfirmed = ok(runLatest('scout', '--role', 'scout', '--kind', 'code', '--host', claudeHost, '--config', cfg,
      '--prompt', prompt, '--log', path.join(f.dir, `${engine}-latest-silent.jsonl`)));
    assert.deepEqual([unconfirmed.model, unconfirmed.effort], ['не подтверждено', 'не подтверждено']);

    const stageCfg = f.write(`product/${engine}-stage-log.json`, config({ 'stage-design': { engine, effort: 'low' } }));
    const stageArgs = name => ['stage', '--role', 'stage-design', '--config', stageCfg, '--project', 'https://linear.app/fixture/project/one',
      '--title', 'Проект', '--lead', 'owner', '--open-target', 'claude', '--open-model', 'opus', '--log', path.join(f.dir, `${engine}-stage-${name}.jsonl`)];
    f.write('mode', '');
    const stOk = ok(runLatest(...stageArgs('ok')));
    assert.equal(f.calls().at(-1).args.includes('--model'), false, `${engine} stage latest omits --model`);
    assert.deepEqual([stOk.model, stOk.effort], [expectedObserved, 'low']);
    f.write('mode', engine === 'antigravity' ? 'other-family' : 'other-model');
    assert.match(runLatest(...stageArgs('bad-family')).stderr, /ответила другая модель/);
    f.write('mode', 'wrong-effort');
    assert.match(runLatest(...stageArgs('bad-effort')).stderr, /усилие не совпадает/);
    f.write('mode', 'silent');
    const stSilent = ok(runLatest(...stageArgs('silent')));
    assert.deepEqual([stSilent.model, stSilent.effort], ['не подтверждено', 'не подтверждено']);
    if (engine === 'codex') {
      const twoTurnLog = path.join(f.dir, 'codex-stage-two-turns.jsonl');
      f.write('mode', 'latest-turns');
      const turn1 = ok(runLatest('stage', '--role', 'stage-design', '--config', stageCfg, '--project', 'https://linear.app/fixture/project/one',
        '--title', 'Проект', '--lead', 'owner', '--open-target', 'claude', '--open-model', 'opus', '--log', twoTurnLog));
      const turn2 = ok(runLatest('stage', '--resume', turn1.session, '--prompt', prompt, '--log', twoTurnLog));
      assert.deepEqual([turn1.model, turn2.model, turn2.effort], ['gpt-fixture-latest-one', 'gpt-fixture-latest-two', 'low']);
    }
  }

  // 2b. Native Codex helper (codex-agent) separates chosen route from call parameters and never passes literal gpt-latest.
  for (const [role, extra] of [['scout', ['--kind', 'code']], ['idea-helper', []]]) {
    const latestCfg = f.write(`product/codex-native-${role}.json`, config({ [role]: { engine: 'codex', effort: 'low' } }));
    const latestCheck = ok(runLatest('check', '--role', role, ...extra, '--host', 'codex', '--config', latestCfg));
    assert.deepEqual([latestCheck.mode, latestCheck.model, latestCheck.agentParams], ['codex-agent', 'gpt-latest', { effort: 'low' }]);
    const pinCfg = f.write(`product/codex-pin-${role}.json`, config({ [role]: { engine: 'codex', model: 'gpt-fixture-pin', effort: 'high' } }));
    const pinCheck = ok(runLatest('check', '--role', role, ...extra, '--host', 'codex', '--config', pinCfg));
    assert.deepEqual([pinCheck.mode, pinCheck.model, pinCheck.agentParams], ['codex-agent', 'gpt-fixture-pin', { model: 'gpt-fixture-pin', effort: 'high' }]);
  }

  // 3. Owner QA (checkOwnerQaSession) on gpt-latest and gemini-latest via qa.mjs open/check-owner.
  const qaCfg = role => f.write(`product/qa-${role.engine}.json`, {
    ...config({ qa: role }),
    qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
      data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['No external writes'] },
  });
  const qaRun = (...args) => spawnSync(process.execPath, ['--import', terminal, qa, ...args], { cwd: f.cwd, env: latestEnv, encoding: 'utf8' });
  const expDir = path.join(f.dir, 'qa-root', 'qa', qaIssue, qaHead);
  f.write(path.relative(f.dir, path.join(expDir, 'task-expected.json')), { kind: 'no-behavior', expectedItems: [] });
  const gptQaCfg = qaCfg({ engine: 'codex', effort: 'high' });
  const gptOpen = ok(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', gptQaCfg,
    '--family', 'gpt', '--model', 'gpt-fixture-next', '--effort', 'high', '--video-omission-reason', 'Text only'));
  assert.deepEqual([gptOpen.launch.model, gptOpen.launch.effort], ['gpt-fixture-next', 'high']);
  refusal(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', gptQaCfg,
    '--family', 'gpt', '--model', 'claude-fixture', '--effort', 'high', '--video-omission-reason', 'Text only', '--replace'), /модель сессии не совпадает/);
  refusal(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', gptQaCfg,
    '--family', 'gpt', '--model', 'gpt-fixture-next', '--effort', 'low', '--video-omission-reason', 'Text only', '--replace'), /усилие сессии не совпадает/);

  const agyQaCfg = qaCfg({ engine: 'antigravity', effort: 'high' });
  const agyOpen = ok(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'gemini-fixture-next-high', '--video-omission-reason', 'Text only', '--replace'));
  assert.deepEqual([agyOpen.launch.model, agyOpen.launch.effort, agyOpen.launch.modelConfirmed], ['gemini-fixture-next', 'high', undefined]);
  // check-owner surfaces modelConfirmed: false from the current check without overwriting the saved launch record.
  const agyCheckNoEffort = ok(qaRun('check-owner', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--launch-id', agyOpen.launch.id,
    '--config', agyQaCfg, '--family', 'antigravity', '--model', 'gemini-fixture-next'));
  assert.equal(agyCheckNoEffort.launch.modelConfirmed, false);
  const agyCheckConfirmed = ok(qaRun('check-owner', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--launch-id', agyOpen.launch.id,
    '--config', agyQaCfg, '--family', 'antigravity', '--model', 'gemini-fixture-next-high'));
  assert.equal(agyCheckConfirmed.launch.modelConfirmed, undefined);
  const agySplit = ok(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'gemini-fixture-next', '--effort', 'high', '--video-omission-reason', 'Text only', '--replace'));
  assert.deepEqual([agySplit.launch.model, agySplit.launch.effort, agySplit.launch.modelConfirmed], ['gemini-fixture-next', 'high', undefined]);
  // Missing effort with known model -> unconfirmed; conflicting suffix vs explicit effort -> rejected (both open and check-owner).
  const agyNoEffort = ok(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'gemini-fixture-next', '--video-omission-reason', 'Text only', '--replace'));
  assert.deepEqual([agyNoEffort.launch.model, agyNoEffort.launch.effort, agyNoEffort.launch.modelConfirmed], ['gemini-fixture-next', 'high', false]);
  refusal(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'gemini-fixture-next-low', '--effort', 'high', '--video-omission-reason', 'Text only', '--replace'), /противоречит/);
  refusal(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'claude-fixture-high', '--video-omission-reason', 'Text only', '--replace'), /модель сессии не совпадает/);
  refusal(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--model', 'gemini-fixture-next-low', '--video-omission-reason', 'Text only', '--replace'), /усилие сессии не совпадает/);
  const agyUnconfirmed = ok(qaRun('open', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--config', agyQaCfg,
    '--family', 'antigravity', '--video-omission-reason', 'Text only', '--replace'));
  assert.deepEqual([agyUnconfirmed.launch.model, agyUnconfirmed.launch.effort, agyUnconfirmed.launch.modelConfirmed], ['gemini-latest', 'high', false]);
  assert.equal(ok(qaRun('check-owner', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--launch-id', agyUnconfirmed.launch.id,
    '--config', agyQaCfg, '--family', 'antigravity', '--model', 'gemini-fixture-next-high')).launch.id, agyUnconfirmed.launch.id);
  refusal(qaRun('check-owner', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--launch-id', agyUnconfirmed.launch.id,
    '--config', agyQaCfg, '--family', 'antigravity', '--model', 'claude-fixture-high'), /исходный запуск записан/);
  refusal(qaRun('check-owner', '--root', path.join(f.dir, 'qa-root'), '--issue', qaIssue, '--head', qaHead, '--launch-id', agyUnconfirmed.launch.id,
    '--config', agyQaCfg, '--family', 'antigravity', '--model', 'gemini-fixture-next-low', '--effort', 'high'), /исходный запуск записан/);
  assert.deepEqual(checkOwnerQaSession({ file: agyQaCfg, family: 'antigravity', model: 'gemini-fixture-next', launch: { family: 'antigravity', model: 'gemini-fixture-next', effort: 'high' } }),
    { model: 'gemini-fixture-next', effort: 'high', modelConfirmed: false });
});

test('MONO-1445 r2: stage --log, verifyAgentModel, and checkOwnerQaSession verify fused gemini-latest-low/high via baseModel and reject wrong family or effort', t => {
  const f = stageFixture(t);
  for (const [fusedModel, expectedEffort] of [['gemini-latest-low', 'low'], ['gemini-latest-high', 'high']]) {
    const cfg = f.write(`product/agy-${expectedEffort}.json`, config({ 'stage-research': { engine: 'antigravity', model: fusedModel } }));
    const run = (tag, mode) => {
      f.write('mode', mode);
      return spawnSync(process.execPath, ['--import', terminal, launcher, 'stage', '--role', 'stage-research', ...openStage,
        '--config', cfg, '--log', path.join(f.dir, `agy-${expectedEffort}-${tag}.jsonl`)], { cwd: f.cwd, env: f.env, encoding: 'utf8' });
    };
    const passed = ok(run('ok', ''));
    assert.deepEqual([passed.model, passed.effort], ['gemini-fixture-latest', expectedEffort]);
    assert.equal(f.calls().at(-1).args.includes('--model'), false, `${fusedModel} must omit --model`);
    assert.match(run('bad-family', 'other-family').stderr, /ответила другая модель/);
    assert.match(run('bad-effort', 'wrong-effort').stderr, /усилие не совпадает/);

    // verifyAgentModel with fused gemini-latest-<effort> (accepts concrete Gemini models like gemini-4-neon-low).
    for (const observedBase of ['gemini-fixture-latest', 'gemini-4-neon']) {
      assert.deepEqual(
        verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: `${observedBase}-${expectedEffort}` }], { role: 'scout', engine: 'antigravity', model: fusedModel, effort: expectedEffort }),
        { model: observedBase, effort: expectedEffort },
      );
    }
    assert.throws(() => verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: `claude-fixture-${expectedEffort}` }], { role: 'scout', engine: 'antigravity', model: fusedModel, effort: expectedEffort }), /не подтвердил модель/);
    assert.throws(() => verifyAgentModel([{ type: 'PLANNER_RESPONSE', model: 'gemini-fixture-latest-max' }], { role: 'scout', engine: 'antigravity', model: fusedModel, effort: expectedEffort }), /усилие не совпадает/);

    // checkOwnerQaSession with fused gemini-latest-<effort> (fresh pass and launch resume, including concrete gemini-4-neon-low).
    const qaCfg = f.write(`product/qa-agy-${expectedEffort}.json`, config({ qa: { engine: 'antigravity', model: fusedModel } }));
    for (const observedBase of ['gemini-fixture-latest', 'gemini-4-neon']) {
      assert.deepEqual(
        checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: `${observedBase}-${expectedEffort}` }),
        { model: observedBase, effort: expectedEffort },
      );
      assert.deepEqual(
        checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: `${observedBase}-${expectedEffort}`, launch: { family: 'antigravity', model: fusedModel, effort: expectedEffort } }),
        { model: fusedModel, effort: expectedEffort },
      );
    }
    assert.throws(() => checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: `claude-fixture-${expectedEffort}` }), /модель сессии не совпадает/);
    assert.throws(() => checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: 'gemini-fixture-latest-max' }), /усилие сессии не совпадает/);
    assert.throws(() => checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: `claude-fixture-${expectedEffort}`, launch: { family: 'antigravity', model: fusedModel, effort: expectedEffort } }), /исходный запуск записан/);
    assert.throws(() => checkOwnerQaSession({ file: qaCfg, family: 'antigravity', model: 'gemini-fixture-latest-max', launch: { family: 'antigravity', model: fusedModel, effort: expectedEffort } }), /исходный запуск записан/);
  }
  // Fused gemini-latest-low on an existing project splits from Claude in Antigravity and stays on Gemini.
  const agyProjCfg = f.write('product/agy-proj-fused.json', config({ 'stage-design': { engine: 'antigravity', model: 'gemini-latest-low' } }));
  const projOpen = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner', openTarget: 'antigravity' };
  const splitFromClaude = stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'claude-opus-fixture' });
  assert.deepEqual([splitFromClaude.spawnAgent.target, splitFromClaude.spawnAgent.effort], ['antigravity', 'low']);
  assert.equal(Object.hasOwn(splitFromClaude.spawnAgent, 'model'), false);
  assert.equal(stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'gemini-4-neon' }).spawnAgent, null);
  assert.equal(stageSession({ role: 'stage-design', file: agyProjCfg, ...projOpen, openModel: 'gemini-latest-high' }).spawnAgent, null);
});

test('MONO-1450: full Claude pins use claude-cli, Antigravity stageSession checks open family, and stage --resume keeps pre-upgrade sessions', async t => {
  const fullOpus = ['claude', 'opus', '5', '5'].join('-');
  const legacyGpt = ['gpt', '6.3', 'astra'].join('-');
  const otherGpt = ['gpt', '6.2', 'sol'].join('-');
  const legacyGemini = ['gemini', '4', 'neon'].join('-');

  // 1. Full Claude pin runs via claude-cli (with effort + resume) for stage-design and qa from both product config and personal profile.
  await t.test('full Claude pin runs stage-design via claude-cli with effort and resume', t => {
    const f = stageFixture(t);
    const first = ok(f.run(f.first({ engine: 'claude', model: fullOpus, effort: 'max' }, 'stage-design')));
    assert.deepEqual([first.requestedModel, first.requestedEffort, first.model, first.effort], [fullOpus, 'max', fullOpus, 'max']);
    const resumed = ok(f.reply(first.session, 'Согласовано'));
    assert.deepEqual([resumed.session, resumed.model, resumed.effort], [first.session, fullOpus, 'max']);
    const [one, two] = f.calls();
    assert.ok(one.args.includes('--model') && one.args[one.args.indexOf('--model') + 1] === fullOpus);
    assert.ok(one.args.includes('--effort') && one.args[one.args.indexOf('--effort') + 1] === 'max');
    assert.equal(two.resumed, first.session);
  });

  // 2. Workbench stageSession checks open model family inside Antigravity (both directions).
  await t.test('Antigravity stageSession splits across Claude and Gemini families', t => {
    const f = workspace(t);
    const open = { project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner' };
    const run = (entry, openTarget, openModel) => stageSession({
      role: 'stage-design', ...open, openTarget, openModel,
      file: f.write(CONFIG_FILE, config({ 'stage-design': entry })),
    });
    // Gemini latest on Antigravity opens a new session when open Antigravity session runs Claude, stays on Gemini.
    const geminiOnClaude = run({ engine: 'antigravity', effort: 'high' }, 'antigravity', fullOpus);
    assert.ok(geminiOnClaude.spawnAgent, 'Gemini stage must not stay on open Claude session in Antigravity');
    assert.equal(geminiOnClaude.spawnAgent.target, 'antigravity');
    assert.equal(geminiOnClaude.spawnAgent.model, undefined);
    assert.equal(run({ engine: 'antigravity', effort: 'high' }, 'antigravity', legacyGemini).spawnAgent, null);
    assert.equal(run({ engine: 'antigravity', effort: 'high' }, 'antigravity', 'gemini-helium').spawnAgent, null);

    // Reverse: manual Claude pin on Antigravity opens a new session when open Antigravity session runs Gemini, stays on matching Claude.
    const claudeOnGemini = run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', legacyGemini);
    assert.ok(claudeOnGemini.spawnAgent, 'Claude stage in Antigravity must not stay on open Gemini session');
    assert.equal(claudeOnGemini.spawnAgent.target, 'antigravity');
    assert.equal(claudeOnGemini.spawnAgent.model, fullOpus);
    assert.equal(run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', 'gemini-helium').spawnAgent?.model, fullOpus);
    assert.equal(run({ engine: 'antigravity', model: fullOpus, effort: 'high' }, 'antigravity', `${fullOpus}-high`).spawnAgent, null);
  });

  // 3. stage --resume with next role continues pre-upgrade sessions (old concrete -> latest/live same family/line),
  //    and still refuses different program, family, Claude line, or explicit different manual pin.
  await t.test('stage --resume continues pre-upgrade sessions and refuses real route changes', async t => {
    for (const [label, initial, nextEntry, refuseEntries] of [
      ['codex legacy -> gpt-latest', { engine: 'codex', model: legacyGpt, effort: 'low' }, { engine: 'codex', effort: 'high' },
        [{ engine: 'codex', model: otherGpt, effort: 'low' }, { engine: 'claude', model: 'opus', effort: 'low' }, null]],
      ['antigravity legacy -> gemini-latest', { engine: 'antigravity', model: legacyGemini, effort: 'low' }, { engine: 'antigravity', effort: 'high' },
        [{ engine: 'antigravity', model: fullOpus, effort: 'low' }, { engine: 'claude', model: 'opus', effort: 'low' }]],
      ['claude opus legacy -> default opus', { engine: 'claude', model: fullOpus, effort: 'low' }, null,
        [{ engine: 'claude', model: 'sonnet', effort: 'low' }, { engine: 'antigravity', model: fullOpus, effort: 'low' }]],
    ]) await t.test(label, t => {
      const f = stageFixture(t);
      const started = ok(f.run(f.first(initial, 'stage-research')));
      assert.deepEqual([started.requestedModel, started.requestedEffort], [initial.model, 'low']);

      const continued = ok(f.run(['--resume', started.session, ...f.first(nextEntry, 'stage-discovery')]));
      assert.deepEqual([continued.session, continued.requestedModel, continued.requestedEffort], [started.session, initial.model, 'low']);
      const call = f.calls().at(-1);
      assert.equal(call.resumed, started.session);
      assert.ok(call.input.includes('«Требования»'));

      for (const bad of refuseEntries) {
        const res = f.run(['--resume', started.session, ...f.first(bad, 'stage-tech-evaluation')]);
        assert.equal(res.status, 1, `expected refusal for ${JSON.stringify(bad)}`);
        assert.match(res.stderr, /откройте этап без --resume/);
      }
    });

    // Explicit manual pin after latest/live, and Antigravity Claude -> Gemini latest, must also refuse.
    const f = workspace(t);
    const base = { role: 'stage-discovery', project: 'https://linear.app/fixture/project/one', title: 'Проект', lead: 'owner',
      openTarget: 'claude', openModel: 'opus', log: path.join(f.dir, 's.jsonl'), resume: 'sess-1' };
    const nextCfg = entry => f.write(CONFIG_FILE, config({ 'stage-discovery': entry }));
    assert.throws(() => stageSession({ ...base, file: nextCfg({ engine: 'antigravity', effort: 'high' }),
      running: { engine: 'antigravity', model: fullOpus, effort: 'high' } }), /откройте этап без --resume/);
    assert.throws(() => stageSession({ ...base, file: nextCfg({ engine: 'codex', model: legacyGpt, effort: 'low' }),
      running: { engine: 'codex', model: 'gpt-latest', effort: 'low' } }), /откройте этап без --resume/);
    assert.throws(() => stageSession({ ...base, file: nextCfg({ engine: 'claude', model: fullOpus, effort: 'low' }),
      running: { engine: 'claude', model: 'opus', effort: 'low' } }), /откройте этап без --resume/);
  });
});

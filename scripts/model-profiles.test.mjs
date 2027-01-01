import './test-fixtures/orphan-guard.mjs';
// MONO-819: personal model profiles. Every case keeps its profile file in a temporary folder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentRoute, checkOwnerQaSession, launchView, prepareAgentLaunch } from './agent-launch.mjs';
import { activeProfile, profilesFile, withProfile, allExhausted, exhaustedEngines, spareRoles } from './model-profiles.mjs';
import { CONFIG_FILE, packDefaults, roleRoute } from './settings.mjs';
import { settingsView } from './settings-show.mjs';
import { qaProfile } from './orchestrator/qa.mjs';
import { currentRoute, selectWorkbenchRole } from './workbench-roles.mjs';
import { inspect } from './workbench.mjs';

const root = path.resolve(import.meta.dirname, '..');
const defaults = packDefaults().models.roles;
const host = 'claude-code';
const claude = number => ['claude', 'fixture', number].join('-');
const launchRoles = Object.keys(defaults).filter(role => role.startsWith('stage-') || ['scout', 'idea-helper', 'second-voice', 'qa'].includes(role));

function workspace(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-profiles-')));
  const previous = process.env.MONO_MODEL_PROFILES_FILE;
  const file = process.env.MONO_MODEL_PROFILES_FILE = path.join(dir, 'home/model-profiles.json');
  t.after(() => { process.env.MONO_MODEL_PROFILES_FILE = previous; fs.rmSync(dir, { recursive: true, force: true }); });
  const write = (target, value) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
    return target;
  };
  const product = (name, roles = {}) => write(path.join(dir, name, CONFIG_FILE), { projectName: name, models: { roles },
    orchestration: { ship: { greptile: { mode: 'none' } } } });
  const profile = roles => write(file, { active: 'astra', previous: null, profiles: { astra: { roles } } });
  const env = { ...process.env, MONO_HOST: 'cli', HOME: path.join(dir, 'home') };
  const node = (script, ...args) => spawnSync(process.execPath, [path.join(root, 'scripts', script), ...args], { cwd: dir, env, encoding: 'utf8' });
  const cli = (...args) => node('model-profiles.mjs', ...args, '--host', host);
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { dir, file, write, product, profile, node, cli, saved };
}
const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };

test('without a file or an active profile every route and the config itself stay as they were', t => {
  const f = workspace(t);
  const config = { models: { roles: { qa: { effort: 'low' } } } };
  const file = f.product('one', config.models.roles);
  for (const setup of [() => {}, () => f.write(f.file, { active: null, previous: 'astra', profiles: { astra: { roles: { qa: { effort: 'max' } } } } })]) {
    setup();
    for (const target of [host, 'codex']) for (const role of launchRoles) {
      assert.deepEqual(agentRoute({ role, host: target, file }), roleRoute(role, config, { host: target }));
      assert.equal(withProfile(config, role, { host: target }).config, config);
    }
  }
  assert.equal(withProfile({}, 'qa', { host }).config.models, undefined);
  assert.equal(profilesFile(), f.file);
});

test('effort alone, the same family and another family follow the layering rules', t => {
  const f = workspace(t);
  const provider = { id: 'anthropic', endpoint: 'https://example.invalid/v1', credentialEnv: 'FIXTURE_KEY' };
  const file = f.product('one', { qa: { transport: 'claude-cli', model: claude(1), effort: 'low', provider } });
  const route = entry => { f.profile({ qa: entry }); return agentRoute({ role: 'qa', host, file }); };
  const pick = ({ engine, model, effort, provider: { endpoint } }) => [engine, model, effort, endpoint];
  assert.deepEqual(pick(route({ effort: 'max' })), ['claude', claude(1), 'max', provider.endpoint]);
  assert.deepEqual(pick(route({ engine: 'claude', model: claude(2) })), ['claude', claude(2), 'low', provider.endpoint]);
  assert.deepEqual(pick(route({ model: 'claude-latest' })), ['claude', defaults.qa.claude.model, 'low', provider.endpoint]);
  assert.deepEqual(pick(route({ engine: 'codex', model: 'gpt-fixture' })), ['codex', 'gpt-fixture', defaults.qa.gpt.effort, null]);
  assert.deepEqual(pick(route({ model: 'gpt-latest', effort: 'xhigh' })), ['codex', defaults.qa.gpt.model, 'xhigh', null]);
  assert.deepEqual(pick(route({ model: 'gemini-latest', effort: 'low' })), ['antigravity', defaults.qa.antigravity.model, 'low', null]);
  for (const short of ['opus', 'sonnet', 'haiku', 'fable']) {
    assert.deepEqual(pick(route({ model: short })), ['claude', short, 'low', provider.endpoint], short);
  }
  // A name written by hand without an engine does not reach the product's engine.
  assert.equal(route({ model: 'gpt-fixture' }).engine, 'codex');
});

test('MONO-1449: model-profiles set and show accept gemini-latest, claude-latest and short Claude names for any role', t => {
  const f = workspace(t);
  const file = f.product('one');
  ok(f.cli('set', '--role', 'stage-idea,code-review', '--model', 'gemini-latest', '--effort', 'low', '--config', file));
  assert.deepEqual(f.saved().profiles['личный'].roles['stage-idea'], { engine: 'antigravity', model: 'gemini-latest', effort: 'low' });
  assert.deepEqual(f.saved().profiles['личный'].roles['code-review'], { engine: 'antigravity', model: 'gemini-latest', effort: 'low' });
  for (const model of ['claude-latest', 'opus', 'sonnet', 'haiku', 'fable']) {
    const out = ok(f.cli('set', '--role', 'scout,worker-default', '--model', model, '--config', file));
    assert.doesNotMatch(out, /не запустятся/, model);
    assert.equal(f.saved().profiles['личный'].roles.scout.engine, 'claude', model);
    assert.equal(f.saved().profiles['личный'].roles['worker-default'].model, model, model);
  }
  const shown = ok(f.cli('show', '--config', file));
  assert.match(shown, /Этап Idea: .*глубина low, из личного профиля/);
  assert.match(shown, /Разведчик: fable, глубина medium, из личного профиля/);
});

test('an engine without a model means the standard model of that family, shown as such', t => {
  const f = workspace(t);
  const file = f.product('one', { 'second-voice-alt': { model: claude(1) }, qa: { model: claude(1) } });
  f.profile({ 'second-voice': { engine: 'claude' }, qa: { engine: 'claude' } });
  const view = settingsView({ file, profile: activeProfile() }).roles;
  for (const role of ['second-voice', 'qa']) {
    assert.equal(agentRoute({ role, host, file }).model, defaults[role].claude.model);
    assert.deepEqual([view[role][host].model.resolved, view[role][host].model.source], [defaults[role].claude.model, 'pack']);
  }
});

test('editing one field keeps the others until the engine changes', t => {
  const f = workspace(t);
  f.profile({ qa: { transport: 'codex-cli' } });
  const qa = (...args) => { ok(f.cli('set', '--role', 'qa', ...args)); return f.saved().profiles.astra.roles.qa; };
  assert.deepEqual(qa('--effort', 'high'), { transport: 'codex-cli', effort: 'high' });
  assert.deepEqual(qa('--model', 'gpt-fixture'), { transport: 'codex-cli', effort: 'high', model: 'gpt-fixture' });
  assert.deepEqual(qa('--engine', 'claude'), { effort: 'high', engine: 'claude' });
});

test('an open owner QA pass answers to its own record after a switch', t => {
  const f = workspace(t);
  const file = f.product('one'), session = { file, family: 'claude', model: claude(5), effort: 'low' };
  f.profile({ qa: { engine: 'codex', model: 'gpt-fixture' } });
  const launch = { family: 'claude', model: claude(5), effort: 'low' };
  checkOwnerQaSession({ ...session, launch });
  assert.throws(() => checkOwnerQaSession({ ...session, effort: 'high', launch }), /исходный запуск записан/);
  assert.throws(() => checkOwnerQaSession(session), /семья сессии не совпадает/);
});

test('a value the command itself would call damaged is never written', t => {
  const f = workspace(t);
  f.profile({ qa: { effort: 'low' } });
  const bytes = fs.readFileSync(f.file, 'utf8');
  for (const args of [['--effort', ''], ['--engine', 'claude', '--model', ' ']]) {
    const edit = f.cli('set', '--role', 'qa', ...args);
    assert.equal(edit.status, 1);
    assert.match(edit.stderr, /^Роль qa: .*Ничего не записано.*\n$/);
    assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  }
  ok(f.cli('off'));
});

test('a provider the launch would refuse skips the role and blocks writing', t => {
  const f = workspace(t);
  const file = f.product('one');
  for (const provider of [{ id: 'openai' }, { id: 'other', endpoint: null, credentialEnv: null }]) for (const engine of ['codex', undefined]) {
    f.profile({ 'second-voice': { engine, provider }, qa: { effort: 'max' } });
    const bytes = fs.readFileSync(f.file, 'utf8');
    assert.match(activeProfile().problem, /second-voice \(second-voice.*provider/);
    assert.deepEqual(agentRoute({ role: 'second-voice', host, file }), roleRoute('second-voice', {}, { host }));
    assert.equal(agentRoute({ role: 'qa', host, file }).effort, 'max');
    assert.equal(f.cli('set', '--role', 'second-voice', '--engine', 'claude').status, 1);
    assert.equal(fs.readFileSync(f.file, 'utf8'), bytes);
  }
  const native = { id: 'openai', endpoint: null, credentialEnv: null };
  f.profile({ 'second-voice': { provider: native } });
  assert.equal(activeProfile().problem, null);
});

test('one unsuitable or malformed role leaves the other roles running', t => {
  const f = workspace(t);
  const file = f.product('one');
  f.profile({ 'second-voice': { effort: 'turbo' }, scout: 'broken', qa: { effort: 'max' },
    'stage-design': { model: null }, 'stage-research': { effort: 4 }, 'stage-discovery': { extra: true } });
  assert.throws(() => agentRoute({ role: 'second-voice', host, file }), /second-voice.*unsupported effort/);
  assert.equal(agentRoute({ role: 'qa', host, file }).effort, 'max');
  for (const role of ['scout', 'stage-design', 'stage-research', 'stage-discovery'])
    assert.deepEqual(agentRoute({ role, host, file }), roleRoute(role, {}, { host }));
  assert.equal(agentRoute({ role: 'stage-handoff', host, file }).model, defaults['stage-handoff'].claude.model);
});

test('a switch reaches the next check in two products and leaves their files alone', t => {
  const f = workspace(t);
  const files = [f.product('one'), f.product('two', { 'stage-idea': { model: claude(1), effort: 'low' } })];
  const bytes = files.map(file => fs.readFileSync(file, 'utf8'));
  const check = file => JSON.parse(ok(f.node('agent-launch.mjs', 'check', '--role', 'stage-idea', '--host', 'codex', '--config', file)));
  const before = files.map(check);
  ok(f.cli('set', '--role', 'stage-idea,scout', '--model', 'gpt-fixture'));
  for (const file of files) assert.equal(check(file).model, 'gpt-fixture');
  assert.equal(JSON.parse(ok(f.node('idea-gate.mjs', 'helper', '--host', host))).model, 'gpt-fixture');
  ok(f.cli('back'));
  assert.deepEqual(files.map(check), before);
  assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), bytes);
});

test('the first edit creates and turns on the profile, and back restores the state before it', t => {
  const f = workspace(t);
  const out = ok(f.cli('set', '--role', 'worker-default,stage-idea', '--model', 'opus', '--effort', 'xhigh'));
  assert.match(out, /Включён профиль «личный»/);
  assert.match(out, /Этап Idea: opus, глубина xhigh/);
  assert.match(out, /Основной исполнитель: opus, глубина xhigh/);
  assert.match(out, /Начатые задачи доживают на своих моделях/);
  const entry = { engine: 'claude', model: 'opus', effort: 'xhigh' };
  assert.deepEqual(f.saved(), { active: 'личный', previous: null, profiles: { личный: { roles: { 'worker-default': entry, 'stage-idea': entry } } } });
  assert.match(ok(f.cli('back')), /не включён, действуют обычные настройки/);
  assert.equal(f.saved().active, null);
  ok(f.cli('back'));
  assert.equal(f.saved().active, 'личный');
  assert.match(ok(f.cli('set', '--profile', 'astra', '--role', 'qa', '--effort', 'low')), /«astra» сохранён, но не включён/);
  ok(f.cli('on', '--profile', 'astra'));
  assert.equal(f.saved().previous, 'личный');
  ok(f.cli('off'));
  assert.deepEqual([f.saved().active, f.saved().previous], [null, 'astra']);
  ok(f.cli('on', '--profile', 'личный'.normalize('NFD')));
  ok(f.cli('unset', '--role', 'worker-default'));
  assert.deepEqual(f.saved().profiles['личный'].roles, { 'stage-idea': entry });
  // A new family keeps the owner's effort and nothing else of the old choice.
  ok(f.cli('set', '--role', 'stage-idea', '--model', 'gpt-latest'));
  assert.deepEqual(f.saved().profiles['личный'].roles['stage-idea'], { effort: 'xhigh', engine: 'codex', model: 'gpt-latest' });
});

test('an unclear model asks for the engine, and the answer names roles that cannot run here', t => {
  const f = workspace(t);
  const unclear = f.cli('set', '--role', 'qa', '--model', 'mystery-9');
  assert.equal(unclear.status, 1);
  assert.match(unclear.stderr, /Добавьте --engine/);
  assert.equal(fs.existsSync(f.file), false);
  ok(f.cli('set', '--role', 'qa', '--model', 'mystery-9', '--engine', 'gpt'));
  assert.equal(f.saved().profiles['личный'].roles.qa.engine, 'codex');
  const out = ok(f.cli('set', '--role', 'qa,second-voice', '--model', claude(9)));
  assert.match(out, new RegExp(`Действует на новые запуски:\n- Тестировщик \\(модель\\): ${claude(9)} в Claude, глубина high, из личного профиля\n- Второй голос: ${claude(9)}`));
  assert.doesNotMatch(out, /не запустятся:/);
  const badStage = ok(f.cli('set', '--role', 'stage-design', '--engine', 'antigravity', '--model', 'sonnet'));
  assert.match(badStage, /не запустятся:\n- Этап Design: .*модель другой семьи, выбран Antigravity/);
  const stage = (hostKind, ...args) => ok(spawnSync(process.execPath, [path.join(root, 'scripts/model-profiles.mjs'), 'set', '--role', 'stage-idea', ...args, '--host', host],
    { cwd: f.dir, env: { ...process.env, MONO_HOST: hostKind, HOME: path.join(f.dir, 'home') }, encoding: 'utf8' }));
  for (const model of ['gemini-fixture', claude(9)]) assert.doesNotMatch(stage('cli', '--model', model), /не запустятся/, 'a stage outside the Workbench is a process');
  for (const args of [['--effort', 'low'], ['--model', 'gpt-latest'], ['--model', claude(9)]])
    assert.doesNotMatch(stage('workbench', ...args), /не запустятся/);
  assert.match(stage('workbench', '--model', claude(8)), new RegExp(`${claude(8)} в Claude, глубина`));
  assert.match(stage('workbench', '--model', claude(8), '--engine', 'antigravity'), new RegExp(`новые запуски:\n- .*${claude(8)} в Antigravity, глубина`));
});

test('the answer covers workers and review, and names the ones that cannot run', t => {
  const f = workspace(t);
  const out = ok(f.cli('set', '--role', 'worker-default,code-review', '--model', claude(9)));
  assert.match(out, new RegExp(`Действует на новые запуски:\n- Основной исполнитель: ${claude(9)}.*\n- .*${claude(9)}`));
  assert.doesNotMatch(out, /не запустятся|не действует/);
  assert.doesNotMatch(ok(f.cli('set', '--role', 'code-review', '--model', 'gemini-fixture')), /не запустятся/);
  assert.match(ok(f.cli('set', '--role', 'code-review', '--model', 'gemini-fixture', '--engine', 'claude')), /не запустятся:\n- .*gemini-fixture/);
});

test('MONO-822: QA of a started attempt runs on the attempt record, everything else on the live profile', t => {
  const f = workspace(t);
  const file = f.product('one'), state = path.join(f.dir, 'state');
  const attempt = modelRoutes => f.write(path.join(state, 'workers.json'), { 'TEST-1': { risk: 'standard', modelRoutes } });
  const engine = (issue, scope) => agentRoute({ role: 'qa', host, file, profile: qaProfile({ root: state, issue, scope }) }).engine;
  const productRoot = path.join(f.dir, 'one');
  const workbench = profile => currentRoute({ productRoot }, 'qa', profile).model;
  attempt({ roles: {}, personalRoles: { qa: { model: claude(1) } } });
  const setups = [() => f.profile({ qa: { model: 'gpt-fixture' } }), () => f.write(f.file, { active: null, profiles: {} }), () => f.write(f.file, '{'), () => fs.rmSync(f.file)];
  for (const setup of setups) {
    setup();
    const profile = qaProfile({ root: state, issue: 'TEST-1', scope: 'task' });
    assert.equal(agentRoute({ role: 'qa', host, file, profile }).model, claude(1));
    assert.equal(workbench(profile), claude(1), 'Workbench checks the same record');
    checkOwnerQaSession({ file, family: 'claude', model: claude(1), effort: defaults.qa.claude.effort, profile });
  }
  f.profile({ qa: { model: 'gpt-fixture' } });
  assert.throws(() => workbench(), /native Claude/);
  assert.equal(engine('TEST-1', 'project'), 'codex');
  assert.equal(engine('TEST-2', 'task'), 'codex', 'no attempt');
  attempt({ roles: {} });
  assert.equal(engine('TEST-1', 'task'), roleRoute('qa', {}, { host }).engine, 'an attempt started without a profile');
});

test('a broken or unknown file prints one line, launches go on, and no command overwrites it', t => {
  const f = workspace(t);
  const file = f.product('one');
  const broken = '{"active":"astra","profiles":{"astra":{"roles":{"qa":"BROKEN"}}}}';
  for (const text of ['{"active":', '{"version":9}', '{"active":"astra","profiles":{}}', broken]) {
    f.write(f.file, text);
    const run = f.node('agent-launch.mjs', 'check', '--role', 'second-voice', '--host', host, '--config', file);
    assert.equal(JSON.parse(ok(run)).model, defaults['second-voice'].gpt.model);
    assert.equal(run.stderr.trim().split('\n').length, 1);
    assert.match(run.stderr, /Личный профиль моделей: .*обычные настройки/);
    // A wrong role stops only `set`; `off` is refused for a file whose structure is damaged.
    for (const args of [['set', '--role', 'qa', '--effort', 'low'], ...(text === broken ? [] : [['off'], ['back'], ['unset', '--role', 'qa']])]) {
      const edit = f.cli(...args);
      assert.equal(edit.status, 1);
      assert.match(edit.stderr, /^.*Ничего не записано.*\n$/);
      assert.equal(fs.readFileSync(f.file, 'utf8'), text);
    }
    const shown = f.cli('show');
    assert.equal((ok(shown) + shown.stderr).split('Личный профиль моделей:').length, 2, 'one warning');
  }
});

test('MONO-1236: a wrong role in any profile does not stop off, back and unset', t => {
  const f = workspace(t);
  const seed = { active: 'astra', previous: 'night', profiles: { astra: { roles: { qa: 'BROKEN', scout: { effort: 'low' } } },
    night: { roles: { qa: { effort: 4 }, 'stage-idea': { extra: true } } } } };
  const run = (...args) => { f.write(f.file, seed); ok(f.cli(...args)); return f.saved(); };
  assert.deepEqual(run('off'), { ...seed, active: null, previous: 'astra' });
  ok(f.cli('back'));
  assert.deepEqual(f.saved(), { ...seed, previous: null });
  assert.deepEqual(run('back'), { ...seed, active: 'night', previous: 'astra' });
  assert.deepEqual(run('unset', '--role', 'qa'), { ...seed, profiles: { ...seed.profiles, astra: { roles: { scout: { effort: 'low' } } } } });
});

test('settings-show marks the personal profile, and the product check does not see it', t => {
  const f = workspace(t);
  const file = f.product('one', { qa: { effort: 'low' } }), repo = path.join(f.dir, 'one');
  f.profile({ qa: { model: claude(3) }, 'stage-idea': { engine: 'antigravity' }, 'worker-default': { model: claude(3) } });
  const text = ok(f.node('settings-show.mjs', '--repo', repo));
  assert.match(text, /Личный профиль: «astra»\.$/m);
  assert.match(text, new RegExp(`Тестировщик \\(модель\\): семья Claude из личного профиля, модель ${claude(3)} из личного профиля, глубина low закреплена продуктом`));
  assert.match(text, /Этап Idea: семья Antigravity из личного профиля, модель gemini-latest/);
  assert.match(text, new RegExp(`Основной исполнитель: .*${claude(3)}`));
  const checked = f.node('settings-check.mjs', '--repo', repo);
  assert.equal(checked.status, 0, checked.stderr);
  assert.doesNotMatch(checked.stdout + checked.stderr, /fixture|antigravity|[Лл]ичный профиль/);
  assert.equal(settingsView({ file }).roles.qa[host].model.source, 'pack');
});

test('Workbench before and after take the current model without a reinstall', t => {
  const f = workspace(t);
  const productRoot = path.dirname(path.dirname(f.product('one')));
  const recorded = { name: 'mono:idea', role: 'stage-idea', model: defaults['stage-idea'].claude.model, effort: 'high', helpers: [] };
  const bundle = { productRoot, roles: { idea: recorded, qa: { ...recorded, name: 'mono:qa', role: 'qa' } } };
  const agents = path.join(f.dir, 'agents');
  f.write(path.join(agents, 'agent-a1.jsonl'), JSON.stringify({ type: 'assistant', agentId: 'a1', sessionId: 's1', effort: 'low',
    message: { model: claude(4), content: [] } }) + '\n');
  const after = launch => inspect({ bundle, agents, session: 's1', cwd: f.dir }, 'a1', 'mono:idea', null, null, launch);
  assert.equal(after().modelVerified, false);
  f.profile({ 'stage-idea': { model: claude(4), effort: 'low' }, qa: { model: 'gpt-latest' } });
  const { role } = selectWorkbenchRole(bundle, 'idea');
  assert.deepEqual([role.model, role.effort], [claude(4), 'low']);
  const seen = after();
  assert.equal(seen.model, claude(4), seen.modelVerificationError);
  assert.equal(after({ model: recorded.model, effort: 'high' }).modelVerified, false, 'a QA pass keeps its own model');
  assert.throws(() => selectWorkbenchRole(bundle, 'qa'), /qa.*native Claude/);
});

test('MONO-1246: roles leave exhausted engines, the worker away from review and review away from the worker', () => {
  const [C, X, A] = ['claude', 'codex', 'antigravity'];
  // [worker, review, checker, QA now], exhausted, [the same after]; null: QA has no free engine and waits.
  for (const [now, exhausted, after] of [
    [[C, X, X, C], 'claude', [A, X, X, X]],
    [[C, X, X, C], 'codex', [C, A, A, C]],
    [[C, X, X, C], 'antigravity', [C, X, X, C]],
    [[C, X, X, C], 'claude,codex', [A, A, A, null]],
    [[C, X, X, C], 'antigravity,claude', [X, X, X, X]],
    [[C, X, X, C], 'codex,antigravity', [C, C, C, C]],
    [[X, C, C, C], 'claude', [X, A, A, X]],
    [[X, C, C, C], 'codex', [A, C, C, C]],
    [[X, C, C, C], 'antigravity', [X, C, C, C]],
    [[X, C, C, C], 'claude,codex', [A, A, A, null]],
    [[X, C, C, C], 'claude,antigravity', [X, X, X, X]],
    [[X, C, C, C], 'codex,antigravity', [C, C, C, C]],
    [[A, X, X, C], 'codex', [A, C, C, C]],
    [[A, C, X, C], 'antigravity', [X, C, X, C]], // the checker does not run, so its engine counts as free
    [[C, C, X, C], 'claude', [X, A, X, X]],
    [[C, X, X, X], 'codex', [C, A, A, C]], // QA skips Antigravity
  ]) for (const workerRole of ['worker-default', 'worker-complex']) {
    const names = [workerRole, 'code-review', 'code-review-checker', 'qa'];
    const engines = Object.fromEntries(names.map((name, index) => [name, now[index]]));
    const { personalRoles, qaWaits } = spareRoles(undefined, { exhausted: exhaustedEngines(exhausted), workerRole, engines });
    const moved = names.flatMap((name, index) => after[index] && after[index] !== now[index] ? [[name, { engine: after[index] }]] : []);
    assert.deepEqual([personalRoles, qaWaits], [moved.length ? Object.fromEntries(moved) : undefined, after[3] === null], `${now} without ${exhausted}`);
  }
  const own = { 'worker-default': { model: 'opus', effort: 'max' }, qa: { effort: 'low' } };
  assert.deepEqual(spareRoles(own, { exhausted: [C], workerRole: 'worker-default', engines: { 'worker-default': C, 'code-review': X, 'code-review-checker': X, qa: X } }).personalRoles,
    { 'worker-default': { engine: A }, qa: { effort: 'low' } }, 'a replaced entry keeps nothing of the old engine, the others stay');
  // MONO-1259: an engine named with its reset is free again after it.
  assert.deepEqual(exhaustedEngines('codex@2026-12-22T09:00:00.000Z, claude', Date.parse('2026-12-22T08:59:59Z')), [C, X]);
  assert.deepEqual(exhaustedEngines('codex@2026-12-22T09:00:00.000Z, claude', Date.parse('2026-12-22T09:00:00Z')), [C]);
  assert.throws(() => exhaustedEngines('codex@soon'), /--exhausted takes/);
  assert.throws(() => exhaustedEngines('gpt'), /--exhausted takes claude, codex, antigravity/);
  assert.deepEqual([allExhausted(exhaustedEngines('antigravity, codex,claude')), allExhausted([C, X])], [true, false]);
});

test('MONO-1338: show lists all 14 launchable roles in pack order with sources across all three hosts; mutations keep changed-only output', t => {
  const f = workspace(t);
  const file = f.product('one', { qa: { effort: 'low' }, 'worker-default': { model: 'gpt-latest' } });
  const expectedOrder = [
    'Второй голос', 'Основной исполнитель', 'Сложный исполнитель', 'Помощник идей', 'Разведчик',
    'Тестировщик (модель)', 'Ревьюер кода', 'Проверяющий находок ревью',
    'Этап Idea', 'Этап Research', 'Этап Discovery', 'Этап Design', 'Этап Tech Evaluation', 'Этап Handoff',
  ];
  const roleLines = out => out.split('\n').filter(line => line.startsWith('- '));

  for (const [target, label, scoutModel, helperModel, voiceModel] of [
    ['claude-code', 'Claude Code', defaults.scout.claude.model, defaults['idea-helper'].claude.model, defaults['second-voice'].gpt.model],
    ['codex', 'Codex', defaults.scout.gpt.model, defaults['idea-helper'].gpt.model, defaults['second-voice'].claude.model],
    ['antigravity', 'Antigravity', defaults.scout.antigravity.model, defaults['idea-helper'].antigravity.model, defaults['second-voice'].gpt.model],
  ]) {
    const out = ok(f.node('model-profiles.mjs', 'show', '--host', target, '--config', file));
    assert.match(out, new RegExp(`^Среда: ${label}$`, 'm'));
    const lines = roleLines(out);
    assert.equal(lines.length, 14, `${target}:\n${out}`);
    assert.deepEqual(lines.map(line => line.slice(2, line.indexOf(':'))), expectedOrder, target);
    assert.match(out, new RegExp(`^- Помощник идей: ${helperModel}.*, глубина high, следует за паком$`, 'm'));
    assert.match(out, new RegExp(`^- Разведчик: ${scoutModel}, глубина (?:medium|high), следует за паком$`, 'm'));
    assert.match(out, new RegExp(`^- Второй голос: ${voiceModel}.*, глубина high, следует за паком$`, 'm'));
    assert.match(out, new RegExp(`^- Тестировщик \\(модель\\): ${defaults.qa.claude.model}, глубина low, закреплено продуктом$`, 'm'));
    assert.match(out, new RegExp(`^- Основной исполнитель: ${defaults['worker-default'].gpt.model}, глубина high, закреплено продуктом$`, 'm'));
    assert.doesNotMatch(out, /Оркестратор|Прежний ревьюер|Исполнитель Claude|для оркестратора GPT/);
  }

  // With an active profile: show still lists all 14 roles with profile, mixed, product, and pack sources.
  f.profile({ 'stage-idea': { engine: 'antigravity' }, qa: { model: 'opus' } });
  const withProf = ok(f.node('model-profiles.mjs', 'show', '--host', 'antigravity', '--config', file));
  assert.equal(roleLines(withProf).length, 14, withProf);
  assert.match(withProf, /^- Этап Idea: gemini-latest, глубина high, из личного профиля$/m);
  assert.match(withProf, /^- Тестировщик \(модель\): opus, глубина low, из личного профиля и настроек продукта$/m);
  assert.match(withProf, /^- Основной исполнитель: .*, закреплено продуктом$/m);
  assert.match(withProf, /^- Этап Handoff: .*, следует за паком$/m);

  // Mutations (set, unset, off, on, back) still print only changed roles, not all 14.
  const setOut = ok(f.cli('set', '--role', 'scout', '--effort', 'high', '--config', file));
  assert.deepEqual(roleLines(setOut).map(line => line.slice(2, line.indexOf(':'))), ['Разведчик']);
  const unsetOut = ok(f.cli('unset', '--role', 'scout', '--config', file));
  assert.deepEqual(roleLines(unsetOut).map(line => line.slice(2, line.indexOf(':'))), ['Разведчик']);
  const offOut = ok(f.cli('off', '--config', file));
  assert.deepEqual(roleLines(offOut).map(line => line.slice(2, line.indexOf(':'))).sort(), ['Тестировщик (модель)', 'Этап Idea']);
  const backOut = ok(f.cli('back', '--config', file));
  assert.deepEqual(roleLines(backOut).map(line => line.slice(2, line.indexOf(':'))).sort(), ['Тестировщик (модель)', 'Этап Idea']);
});

test('MONO-1338: incompatible roles report cause and source-aware fix hint while isolating broken roles', t => {
  const f = workspace(t);
  const external = { id: 'anthropic', endpoint: 'https://proxy.example.invalid/v1', credentialEnv: 'PROXY_KEY' };
  const run = (hostKind, target, file) => ok(spawnSync(process.execPath,
    [path.join(root, 'scripts/model-profiles.mjs'), 'show', '--host', target, '--config', file],
    { cwd: f.dir, env: { ...process.env, MONO_HOST: hostKind, HOME: path.join(f.dir, 'home') }, encoding: 'utf8' }));

  // Profile incompatibilities: full Claude name for qa in claude-code, short Claude in antigravity,
  // external provider in Workbench, cross-family review and worker.
  const cleanFile = f.product('clean');
  f.profile({
    qa: { engine: 'claude', model: claude(9) },
    'stage-design': { engine: 'antigravity', model: 'sonnet' },
    'stage-idea': { engine: 'claude', model: claude(8), provider: external },
    'code-review': { engine: 'claude', model: 'gpt-fixture' },
    'worker-default': { engine: 'codex', model: 'sonnet' },
  });
  const cliOut = run('cli', 'claude-code', cleanFile);
  assert.match(cliOut, new RegExp(`^- Тестировщик \\(модель\\): ${claude(9)} в Claude, глубина high, из личного профиля$`, 'm'));
  assert.match(cliOut, /- Этап Design: stage-design \(sonnet\): модель другой семьи, выбран Antigravity\. Что исправить: Antigravity не принимает короткие имена Claude.*unset --role stage-design/);
  for (const label of ['Основной исполнитель', 'Сложный исполнитель', 'Ревьюер кода', 'Проверяющий находок ревью'])
    assert.match(cliOut, new RegExp(`- ${label}: .*does not run on engine claude.*Что исправить:.*set --role code-review.*unset --role code-review`));
  // Healthy sliced roles (including qa and stage-idea outside Workbench) remain listed.
  assert.match(cliOut, /^- Этап Idea: .*, из личного профиля$/m);

  const wbOut = run('workbench', 'claude-code', cleanFile);
  assert.match(wbOut, /^Среда: Workbench \(Claude Code\)$/m);
  assert.match(wbOut, /- Этап Idea: .*Workbench открывает этап только по подписке\. Что исправить: уберите поле `provider` для `stage-idea` в личном профиле.*unset --role stage-idea/);

  f.profile({ 'worker-default': { engine: 'codex', model: 'sonnet' } });
  assert.match(run('cli', 'claude-code', cleanFile), /- Основной исполнитель: worker-default \(sonnet\): модель другой семьи, выбран Codex\. Что исправить:.*set --role worker-default.*unset --role worker-default/);

  // Product incompatibilities: engine "gpt" on stage-idea, transport conflict on worker-default,
  // broken code-review, and profile effort-only on broken product stage-idea still points to product settings.
  fs.rmSync(f.file, { force: true });
  const brokenProduct = f.write(path.join(f.dir, 'broken', CONFIG_FILE), {
    projectName: 'broken',
    orchestration: { transport: 'codex-cli', ship: { greptile: { mode: 'none' } } },
    models: {
      roles: {
        'stage-idea': { engine: 'gpt' },
        'worker-default': { model: 'claude-latest' },
        'stage-design': { engine: 'antigravity', model: 'opus' },
        'stage-research': { engine: 'claude', model: claude(7), provider: external },
        qa: { effort: 'low' },
      },
    },
  });
  const prodCli = run('cli', 'codex', brokenProduct);
  assert.match(prodCli, /- Этап Idea: .*unsupported engine\/transport.*engine: "codex".*Что исправить: замените в настройках продукта `"engine": "gpt"` на `"engine": "codex"` для роли `stage-idea`/);
  for (const label of ['Основной исполнитель', 'Ревьюер кода', 'Проверяющий находок ревью'])
    assert.match(prodCli, new RegExp(`- ${label}: .*противоречит orchestration\\.transport=codex-cli.*Что исправить: в настройках продукта согласуйте \`orchestration\\.transport\``));
  assert.match(prodCli, /- Этап Design: stage-design \(opus\): модель другой семьи, выбран Antigravity\. Что исправить: Antigravity не принимает короткие имена Claude; в настройках продукта/);
  assert.match(prodCli, /- Сложный исполнитель: .*stage-idea: unsupported engine\/transport.*Что исправить: замените в настройках продукта `"engine": "gpt"` на `"engine": "codex"` для роли `stage-idea`/);
  // Healthy sliced roles (including qa and stage-handoff) stay intact.
  assert.match(prodCli, /^- Тестировщик \(модель\): .*, глубина low, закреплено продуктом$/m);
  assert.match(prodCli, /^- Этап Handoff: .*, следует за паком$/m);

  const brokenReview = f.product('broken-review', { 'code-review': { engine: 'claude', model: 'gpt-fixture' } });
  assert.match(run('cli', 'codex', brokenReview), /- Ревьюер кода: .*does not run on engine claude.*Что исправить: в настройках продукта/);

  const prodWb = run('workbench', 'claude-code', brokenProduct);
  assert.match(prodWb, /- Этап Research: .*Workbench открывает этап только по подписке\. Что исправить: уберите поле `provider` для `stage-research` в настройках продукта/);

  // Effort-only profile override on a role whose engine is broken in product config blames product, not profile.
  f.profile({ 'stage-idea': { effort: 'low' } });
  const mixedOut = run('cli', 'codex', brokenProduct);
  assert.match(mixedOut, /- Этап Idea: .*unsupported engine\/transport.*Что исправить: замените в настройках продукта `"engine": "gpt"` на `"engine": "codex"`/);
});

test('MONO-1339: unreadable product settings warn with exit 0 after write (set/unset/on/off/back) while show still fails', t => {
  const f = workspace(t);
  const missing = path.join(f.dir, 'no-such-config.json');
  const brokenDir = path.join(f.dir, 'broken-product');
  const broken = f.write(path.join(brokenDir, CONFIG_FILE), '{not valid json');

  // set with missing --config: writes profile, exits 0, warns why models could not be shown.
  const setRes = f.cli('set', '--role', 'stage-idea', '--effort', 'low', '--config', missing);
  assert.equal(setRes.status, 0, setRes.stderr);
  assert.equal(f.saved().active, 'личный');
  assert.match(setRes.stdout, /показать модели не удалось.*ENOENT/i);

  // off with broken --config: saves active=null, exits 0, warns.
  const offRes = f.cli('off', '--config', broken);
  assert.equal(offRes.status, 0, offRes.stderr);
  assert.deepEqual([f.saved().active, f.saved().previous], [null, 'личный']);
  assert.match(offRes.stdout, /показать модели не удалось/i);

  // back in cwd with damaged .agents/mono.config.json (without --config): saves switch, exits 0, warns.
  const backRes = spawnSync(process.execPath, [path.join(root, 'scripts/model-profiles.mjs'), 'back', '--host', host],
    { cwd: brokenDir, env: { ...process.env, MONO_HOST: 'cli' }, encoding: 'utf8' });
  assert.equal(backRes.status, 0, backRes.stderr);
  assert.equal(f.saved().active, 'личный');
  assert.match(backRes.stdout, /показать модели не удалось/i);

  // on with missing --config: activates named profile, exits 0, warns.
  ok(f.cli('set', '--profile', 'astra', '--role', 'qa', '--effort', 'high'));
  const onRes = f.cli('on', '--profile', 'astra', '--config', missing);
  assert.equal(onRes.status, 0, onRes.stderr);
  assert.equal(f.saved().active, 'astra');
  assert.match(onRes.stdout, /показать модели не удалось.*ENOENT/i);

  // unset with broken --config: removes role, exits 0, warns.
  const unsetRes = f.cli('unset', '--role', 'qa', '--config', broken);
  assert.equal(unsetRes.status, 0, unsetRes.stderr);
  assert.deepEqual(f.saved().profiles.astra.roles, {});
  assert.match(unsetRes.stdout, /показать модели не удалось/i);

  // show still fails with non-zero status on unreadable settings.
  for (const bad of [missing, broken]) {
    const showRes = f.cli('show', '--config', bad);
    assert.equal(showRes.status, 1);
    assert.ok(showRes.stderr.trim().length > 0);
  }
});

test('MONO-1347 / MONO-1450: full Claude model pin on qa and stage-design uses claude-cli outside Workbench without downgrading to opus', async t => {
  const f = workspace(t);
  const fullModel = ['claude', 'opus', '5', '5'].join('-');
  const prevHost = process.env.MONO_HOST;
  process.env.MONO_HOST = 'cli';
  t.after(() => { process.env.MONO_HOST = prevHost; });
  const qaRecipe = {
    mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'QA copy' },
    data: { source: 'synthetic', description: 'QA fixture' }, forbiddenActions: ['No external writes'],
  };
  const qaProduct = (name, roles = {}) => f.write(path.join(f.dir, name, CONFIG_FILE), {
    projectName: name, models: { roles }, qa: qaRecipe, orchestration: { ship: { greptile: { mode: 'none' } } },
  });
  const qaHead = 'a'.repeat(40);

  for (const [label, setup] of [
    ['product config', () => {
      fs.rmSync(f.file, { force: true });
      return qaProduct('prod-qa', { qa: { engine: 'claude', model: fullModel, effort: 'max' }, 'stage-design': { engine: 'claude', model: fullModel, effort: 'low' } });
    }],
    ['personal profile', () => {
      f.profile({ qa: { engine: 'claude', model: fullModel, effort: 'max' }, 'stage-design': { engine: 'claude', model: fullModel, effort: 'low' } });
      return qaProduct('prof-qa');
    }],
  ]) {
    const file = setup();
    for (const [role, name, effort] of [['qa', 'mono:qa', 'max'], ['stage-design', 'mono:design', 'low']]) {
      const view = await launchView({ role, host: 'claude-code', file, workbench: false });
      assert.equal(view.problem, null, `${label} ${role}: ${view.problem}`);
      const launch = await prepareAgentLaunch({ role, host: 'claude-code', delegated: true, file, name });
      assert.deepEqual([launch.mode, launch.model, launch.effort], ['claude-cli', fullModel, effort], `${label} ${role}`);
    }
    const showOut = ok(f.cli('show', '--config', file));
    assert.match(showOut, new RegExp(`^- Тестировщик \\(модель\\): ${fullModel} в Claude, глубина max,`, 'm'), `${label}:\n${showOut}`);
    assert.match(showOut, new RegExp(`^- Этап Design: ${fullModel} в Claude, глубина low,`, 'm'), `${label}:\n${showOut}`);

    // Workbench still allows the full Claude model name for QA (separate session).
    const wbView = await launchView({ role: 'qa', host: 'claude-code', file, workbench: true });
    assert.equal(wbView.problem, null, `${label}: Workbench allows full Claude name for QA`);
    const wbShow = ok(spawnSync(process.execPath, [path.join(root, 'scripts/model-profiles.mjs'), 'show', '--host', 'claude-code', '--config', file],
      { cwd: f.dir, env: { ...process.env, MONO_HOST: 'workbench', HOME: path.join(f.dir, 'home') }, encoding: 'utf8' }));
    assert.match(wbShow, new RegExp(`^- Тестировщик \\(модель\\): ${fullModel} в Claude, глубина max,`, 'm'), label);

    // qa.mjs open works for standalone claude-cli QA with exact model and effort, and check-owner resumes it;
    // qa.mjs launch-claude (Agent-only) refuses cleanly instead of downgrading to opus.
    const state = path.join(f.dir, `state-${label.replace(/\s+/g, '-')}`);
    const passDir = path.join(state, 'qa', 'TEST-1', qaHead);
    f.write(path.join(passDir, 'task-expected.json'), { kind: 'no-behavior', expectedItems: [] });
    const launchRes = f.node('orchestrator/qa.mjs', 'launch-claude', '--root', state, '--issue', 'TEST-1', '--head', qaHead,
      '--config', file, '--name', 'mono:qa', '--video-omission-reason', 'Text only');
    assert.equal(launchRes.status, 1, `${label}: launch-claude must refuse claude-cli route`);
    assert.equal(launchRes.stdout, '', label);
    assert.match(launchRes.stderr, /claude-cli/, `${label}: ${launchRes.stderr}`);
    assert.equal(fs.existsSync(path.join(passDir, 'task-launch.json')), false, `${label}: no launch file created`);
    assert.equal(fs.existsSync(path.join(passDir, 'task-progress.json')), false, `${label}: no progress file created`);

    const opened = JSON.parse(ok(f.node('orchestrator/qa.mjs', 'open', '--root', state, '--issue', 'TEST-1', '--head', qaHead,
      '--config', file, '--family', 'claude', '--model', fullModel, '--effort', 'max', '--video-omission-reason', 'Text only')));
    assert.deepEqual([opened.launch.model, opened.launch.effort], [fullModel, 'max'], label);
    const checked = JSON.parse(ok(f.node('orchestrator/qa.mjs', 'check-owner', '--root', state, '--issue', 'TEST-1', '--head', qaHead,
      '--launch-id', opened.launch.id, '--config', file, '--family', 'claude', '--model', fullModel, '--effort', 'max')));
    assert.equal(checked.launch.id, opened.launch.id, label);
  }

  // Working cases pass in both launchView and prepareAgentLaunch:
  // 1) frontmatter default (no model override), 2) short Claude names, 3) GPT, 4) Gemini.
  fs.rmSync(f.file, { force: true });
  const frontmatterFile = qaProduct('qa-default', { qa: { engine: 'claude', model: defaults.qa.claude.model } });
  assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: frontmatterFile, workbench: false })).problem, null);
  const frontmatterLaunch = await prepareAgentLaunch({ role: 'qa', host: 'claude-code', delegated: true, file: frontmatterFile, name: 'mono:qa' });
  assert.deepEqual([frontmatterLaunch.mode, frontmatterLaunch.agentParams], ['claude-agent', {}]);

  for (const shortName of ['opus', 'sonnet', 'haiku', 'fable']) {
    const shortFile = qaProduct(`qa-${shortName}`, { qa: { engine: 'claude', model: shortName } });
    assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: shortFile, workbench: false })).problem, null, shortName);
    const shortLaunch = await prepareAgentLaunch({ role: 'qa', host: 'claude-code', delegated: true, file: shortFile, name: 'mono:qa' });
    const expectedParams = shortName === defaults.qa.claude.model ? {} : { model: shortName };
    assert.deepEqual([shortLaunch.mode, shortLaunch.agentParams], ['claude-agent', expectedParams], shortName);
  }

  for (const [engine, expectedMode] of [['codex', 'codex-cli'], ['antigravity', 'agy-cli']]) {
    const otherFile = qaProduct(`qa-${engine}`, { qa: { engine } });
    assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: otherFile, workbench: false })).problem, null, engine);
    const otherLaunch = await prepareAgentLaunch({ role: 'qa', host: 'claude-code', delegated: true, file: otherFile, name: 'mono:qa' });
    assert.equal(otherLaunch.mode, expectedMode, engine);
  }
});

test('MONO-1480: qaProfile and qa.mjs open accept personalRoles from orchestrator request without workers.json while honoring legacy attempt records', t => {
  const f = workspace(t);
  const file = f.product('direct-qa');
  const state = path.join(f.dir, 'state');
  f.profile({ qa: { model: 'gpt-fixture' } });

  // Without workers.json, explicit personalRoles from orchestrator overrides live profile (including empty {}).
  const explicit = qaProfile({ root: state, issue: 'TEST-10', scope: 'task', personalRoles: { qa: { model: claude(1) } } });
  assert.equal(agentRoute({ role: 'qa', host, file, profile: explicit }).model, claude(1));
  const emptyExplicit = qaProfile({ root: state, issue: 'TEST-10', scope: 'task', personalRoles: {} });
  assert.equal(agentRoute({ role: 'qa', host, file, profile: emptyExplicit }).engine, roleRoute('qa', {}, { host }).engine);

  // Without personalRoles and without workers.json, falls back to live profile.
  const live = qaProfile({ root: state, issue: 'TEST-10', scope: 'task' });
  assert.equal(agentRoute({ role: 'qa', host, file, profile: live }).engine, 'codex');

  // Legacy workers.json attempt record still takes precedence as before.
  f.write(path.join(state, 'workers.json'), { 'TEST-11': { risk: 'standard', modelRoutes: { roles: {}, personalRoles: { qa: { model: claude(1) } } } } });
  const legacy = qaProfile({ root: state, issue: 'TEST-11', scope: 'task', personalRoles: { qa: { model: 'gpt-fixture' } } });
  assert.equal(agentRoute({ role: 'qa', host, file, profile: legacy }).model, claude(1));

  // CLI qa.mjs open accepts --personal-roles JSON.
  const qaHead = 'd'.repeat(40);
  const passDir = path.join(state, 'qa', 'TEST-10', qaHead);
  f.write(path.join(passDir, 'task-expected.json'), { kind: 'no-behavior', expectedItems: [] });
  const opened = JSON.parse(ok(f.node('orchestrator/qa.mjs', 'open', '--root', state, '--issue', 'TEST-10', '--head', qaHead,
    '--config', file, '--family', 'claude', '--model', claude(1), '--effort', defaults.qa.claude.effort,
    '--personal-roles', JSON.stringify({ qa: { model: claude(1) } }), '--video-omission-reason', 'Text only')));
  assert.equal(opened.launch.model, claude(1));
});

import './test-fixtures/orphan-guard.mjs';
// MONO-819: personal model profiles. Every case keeps its profile file in a temporary folder.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentRoute, launchView } from './agent-launch.mjs';
import { activeProfile, profilesFile, withProfile } from './model-profiles.mjs';
import { CONFIG_FILE, packDefaults, roleRoute } from './settings.mjs';
import { settingsView } from './settings-show.mjs';
import { MONO_LAUNCHER, REPO_ROOT, monoLauncherEnv, resolveNativeBin } from './mono-parity.mjs';
import { selectWorkbenchRole } from './workbench-roles.mjs';

const nativeEnv = resolveNativeBin({ label: 'model-profiles', direct: true });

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
  const monoShow = (...args) => spawnSync(MONO_LAUNCHER, ['settings', 'show', ...args], { cwd: dir, env: monoLauncherEnv(env), encoding: 'utf8' });
  const monoModels = (...args) => spawnSync(MONO_LAUNCHER, ['models', ...args], { cwd: dir, env: monoLauncherEnv(env), encoding: 'utf8' });
  const cli = (...args) => monoModels(...args, '--host', host);
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { dir, file, write, product, profile, node, monoShow, monoModels, cli, saved };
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

test('a switch reaches the next route in two products and leaves their files alone', t => {
  const f = workspace(t);
  const files = [f.product('one'), f.product('two', { 'stage-idea': { model: claude(1), effort: 'low' } })];
  const bytes = files.map(file => fs.readFileSync(file, 'utf8'));
  const route = file => JSON.parse(ok(f.node('agent-launch.mjs', 'route', '--role', 'stage-idea', '--host', 'codex', '--config', file)));
  const before = files.map(route);
  ok(f.cli('set', '--role', 'stage-idea,scout', '--model', 'gpt-fixture'));
  for (const file of files) assert.equal(route(file).model, 'gpt-fixture');
  ok(f.cli('back'));
  assert.deepEqual(files.map(route), before);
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
  const stage = (hostKind, ...args) => ok(spawnSync(MONO_LAUNCHER, ['models', 'set', '--role', 'stage-idea', ...args, '--host', host],
    { cwd: f.dir, env: monoLauncherEnv({ ...process.env, MONO_HOST: hostKind, HOME: path.join(f.dir, 'home') }), encoding: 'utf8' }));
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

test('a broken or unknown file prints one line, launches go on, and no command overwrites it', t => {
  const f = workspace(t);
  const file = f.product('one');
  const broken = '{"active":"astra","profiles":{"astra":{"roles":{"qa":"BROKEN"}}}}';
  for (const text of ['{"active":', '{"version":9}', '{"active":"astra","profiles":{}}', broken]) {
    f.write(f.file, text);
    const run = f.node('agent-launch.mjs', 'route', '--role', 'second-voice', '--host', host, '--config', file);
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
  const text = ok(f.monoShow('--repo', repo));
  assert.match(text, /Личный профиль: «astra»\.$/m);
  assert.match(text, new RegExp(`Тестировщик \\(модель\\): семья Claude из личного профиля, модель ${claude(3)} из личного профиля, глубина low закреплена продуктом`));
  assert.match(text, /Этап Idea: семья Antigravity из личного профиля, модель gemini-latest/);
  assert.match(text, new RegExp(`Основной исполнитель: .*${claude(3)}`));
  if (nativeEnv.bin) {
    const checked = spawnSync(nativeEnv.bin, ['settings', 'check', '--repo', repo], {
      cwd: f.dir,
      env: { ...process.env, MONO_HOST: 'cli', HOME: path.join(f.dir, 'home'), MONO_PACK_ROOT: REPO_ROOT },
      encoding: 'utf8',
    });
    assert.equal(checked.status, 0, checked.stderr);
    assert.doesNotMatch(checked.stdout + checked.stderr, /fixture|antigravity|[Лл]ичный профиль/);
  }
  assert.equal(settingsView({ file }).roles.qa[host].model.source, 'pack');
});

test('Workbench role selection takes the current model without a reinstall', t => {
  const f = workspace(t);
  const productRoot = path.dirname(path.dirname(f.product('one')));
  const recorded = { name: 'mono:idea', role: 'stage-idea', model: defaults['stage-idea'].claude.model, effort: 'high', helpers: [] };
  const bundle = { productRoot, roles: { idea: recorded, qa: { ...recorded, name: 'mono:qa', role: 'qa' } } };
  f.profile({ 'stage-idea': { model: claude(4), effort: 'low' }, qa: { model: 'gpt-latest' } });
  const { role } = selectWorkbenchRole(bundle, 'idea');
  assert.deepEqual([role.model, role.effort], [claude(4), 'low']);
  assert.throws(() => selectWorkbenchRole(bundle, 'qa'), /qa.*native Claude/);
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
    const out = ok(f.monoModels('show', '--host', target, '--config', file));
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
  const withProf = ok(f.monoModels('show', '--host', 'antigravity', '--config', file));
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
  const run = (hostKind, target, file) => ok(spawnSync(MONO_LAUNCHER,
    ['models', 'show', '--host', target, '--config', file],
    { cwd: f.dir, env: monoLauncherEnv({ ...process.env, MONO_HOST: hostKind, HOME: path.join(f.dir, 'home') }), encoding: 'utf8' }));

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
  assert.doesNotMatch(prodCli, /противоречит orchestration\.transport/);
  for (const label of ['Основной исполнитель', 'Сложный исполнитель', 'Ревьюер кода', 'Проверяющий находок ревью'])
    assert.match(prodCli, new RegExp(`- ${label}: .*stage-idea: unsupported engine\\/transport.*Что исправить: замените в настройках продукта \`"engine": "gpt"\` на \`"engine": "codex"\` для роли \`stage-idea\``));
  assert.match(prodCli, /- Этап Design: stage-design \(opus\): модель другой семьи, выбран Antigravity\. Что исправить: Antigravity не принимает короткие имена Claude; в настройках продукта/);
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
  const backRes = spawnSync(MONO_LAUNCHER, ['models', 'back', '--host', host],
    { cwd: brokenDir, env: monoLauncherEnv({ ...process.env, MONO_HOST: 'cli' }), encoding: 'utf8' });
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
    for (const [role] of [['qa'], ['stage-design']]) {
      const view = await launchView({ role, host: 'claude-code', file, workbench: false });
      assert.equal(view.problem, null, `${label} ${role}: ${view.problem}`);
    }
    const showOut = ok(f.cli('show', '--config', file));
    assert.match(showOut, new RegExp(`^- Тестировщик \\(модель\\): ${fullModel} в Claude, глубина max,`, 'm'), `${label}:\n${showOut}`);
    assert.match(showOut, new RegExp(`^- Этап Design: ${fullModel} в Claude, глубина low,`, 'm'), `${label}:\n${showOut}`);

    // Workbench still allows the full Claude model name for QA (separate session).
    const wbView = await launchView({ role: 'qa', host: 'claude-code', file, workbench: true });
    assert.equal(wbView.problem, null, `${label}: Workbench allows full Claude name for QA`);
    const wbShow = ok(spawnSync(MONO_LAUNCHER, ['models', 'show', '--host', 'claude-code', '--config', file],
      { cwd: f.dir, env: monoLauncherEnv({ ...process.env, MONO_HOST: 'workbench', HOME: path.join(f.dir, 'home') }), encoding: 'utf8' }));
    assert.match(wbShow, new RegExp(`^- Тестировщик \\(модель\\): ${fullModel} в Claude, глубина max,`, 'm'), label);
  }

  // Working cases pass in launchView:
  // 1) frontmatter default (no model override), 2) short Claude names, 3) GPT, 4) Gemini.
  fs.rmSync(f.file, { force: true });
  const frontmatterFile = qaProduct('qa-default', { qa: { engine: 'claude', model: defaults.qa.claude.model } });
  assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: frontmatterFile, workbench: false })).problem, null);

  for (const shortName of ['opus', 'sonnet', 'haiku', 'fable']) {
    const shortFile = qaProduct(`qa-${shortName}`, { qa: { engine: 'claude', model: shortName } });
    assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: shortFile, workbench: false })).problem, null, shortName);
  }

  for (const engine of ['codex', 'antigravity']) {
    const otherFile = qaProduct(`qa-${engine}`, { qa: { engine } });
    assert.equal((await launchView({ role: 'qa', host: 'claude-code', file: otherFile, workbench: false })).problem, null, engine);
  }
});

test('MONO-1559: shared model-profiles-cases.json fixture passes via bin/mono models and stays readable by JS library', t => {
  const { cases } = JSON.parse(fs.readFileSync(path.join(root, 'scripts/test-fixtures/model-profiles-cases.json'), 'utf8'));
  assert.ok(cases.length >= 20);
  const baseEnv = monoLauncherEnv(process.env);
  const prevProfile = process.env.MONO_MODEL_PROFILES_FILE;
  t.after(() => {
    if (prevProfile === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
    else process.env.MONO_MODEL_PROFILES_FILE = prevProfile;
  });

  for (const c of cases) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-models-case-')));
    try {
      const home = path.join(dir, 'home');
      const profFile = path.join(home, 'model-profiles.json');
      fs.mkdirSync(home, { recursive: true });
      let cfgPath = null;
      if (c.configMissing) cfgPath = path.join(dir, 'no-such-config.json');
      else if (c.configRaw !== undefined) {
        cfgPath = path.join(dir, 'prod', CONFIG_FILE);
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, c.configRaw);
      } else if (c.config !== undefined) {
        cfgPath = path.join(dir, 'prod', CONFIG_FILE);
        fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
        fs.writeFileSync(cfgPath, JSON.stringify(c.config));
      }
      if (c.initialProfileRaw !== undefined) fs.writeFileSync(profFile, c.initialProfileRaw);
      else if (c.initialProfile !== undefined) fs.writeFileSync(profFile, JSON.stringify(c.initialProfile));

      for (let i = 0; i < c.steps.length; i++) {
        const st = c.steps[i];
        const args = ['models', ...st.args, ...(st.useConfig ? ['--config', cfgPath] : [])];
        const res = spawnSync(MONO_LAUNCHER, args, {
          cwd: dir,
          env: { ...baseEnv, HOME: home, MONO_HOST: st.hostKind ?? c.hostKind ?? 'cli', MONO_MODEL_PROFILES_FILE: profFile },
          encoding: 'utf8',
        });
        assert.equal(res.status, st.status, `${c.name} step ${i}: stderr=${res.stderr}\nstdout=${res.stdout}`);
        for (const s of st.stdoutContains ?? []) assert.ok(res.stdout.includes(s), `${c.name} step ${i}: stdout missing ${s}\n${res.stdout}`);
        for (const s of st.stdoutNotContains ?? []) assert.ok(!res.stdout.includes(s), `${c.name} step ${i}: stdout unexpected ${s}\n${res.stdout}`);
        for (const s of st.stderrContains ?? []) assert.ok(res.stderr.includes(s), `${c.name} step ${i}: stderr missing ${s}\n${res.stderr}`);
        if (st.fileAbsent) assert.equal(fs.existsSync(profFile), false, `${c.name} step ${i}: file must stay absent`);
        if (st.savedRaw !== undefined) assert.equal(fs.readFileSync(profFile, 'utf8'), st.savedRaw, `${c.name} step ${i}: raw file changed`);
        if (st.saved !== undefined) {
          assert.deepEqual(JSON.parse(fs.readFileSync(profFile, 'utf8')), st.saved, `${c.name} step ${i}: saved JSON`);
          process.env.MONO_MODEL_PROFILES_FILE = profFile;
          const jsActive = activeProfile();
          assert.equal(jsActive.name, st.saved.active, `${c.name} step ${i}: JS activeProfile name mismatch`);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('MONO-1559 r1: damaged profile types, host/workbench detection without MONO_HOST, --config=, invalid UTF-8 in settings show, and -xy', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-models-r1-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const workerCwd = path.join(home, '.linear', 'local-coding-worker', 'worktrees', 'demo');
  const outsideCwd = path.join(dir, 'outside');
  const claudeSessions = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(workerCwd, { recursive: true });
  fs.mkdirSync(outsideCwd, { recursive: true });
  fs.mkdirSync(claudeSessions, { recursive: true });
  const cfgPath = path.join(outsideCwd, CONFIG_FILE);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    schemaVersion: 1, projectName: 'R1', linearTeam: 'R1', languages: { linear: 'Russian', repo: 'English' },
  }));

  const cleanEnv = Object.fromEntries(Object.entries(monoLauncherEnv(process.env)).filter(([k]) =>
    !k.startsWith('CLAUDE') && !k.startsWith('ANTIGRAVITY_') && !k.startsWith('MONO_HOST') &&
    k !== 'MONO_WORKBENCH_CLIENT' && k !== 'CODEX_THREAD_ID' && k !== 'TERM_PROGRAM' && k !== 'TMUX' && k !== 'SSH_TTY' && k !== 'ELECTRON_RUN_AS_NODE'));
  const runModels = (args, cwd, extraEnv = {}) => spawnSync(MONO_LAUNCHER, ['models', ...args], {
    cwd, env: { ...cleanEnv, HOME: home, ...extraEnv }, encoding: 'utf8',
  });

  // Item 2: non-string active / previous are refused without rewriting the profile file.
  const prof = path.join(dir, 'prof.json');
  for (const raw of [
    JSON.stringify({ active: 1, profiles: { '1': { roles: {} } } }),
    JSON.stringify({ active: 'a', previous: {}, profiles: { a: { roles: {} } } }),
  ]) {
    fs.writeFileSync(prof, raw);
    const res = runModels(['set', '--role', 'qa', '--effort', 'high', '--host', 'claude-code'], outsideCwd, { MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: prof });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Ничего не записано/);
    assert.equal(fs.readFileSync(prof, 'utf8'), raw);
  }

  // Item 4: host and Workbench detection without MONO_HOST or --host.
  const absentProf = path.join(dir, 'absent.json');
  // 4a: inside ~/.linear/local-coding-worker with CLAUDE_SESSION_ID and TERM_PROGRAM -> Workbench (Claude Code)
  const wbWithTerm = runModels(['show'], workerCwd, { CLAUDE_SESSION_ID: 'sess-1', TERM_PROGRAM: 'Apple_Terminal', MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(wbWithTerm.status, 0, wbWithTerm.stderr);
  assert.match(wbWithTerm.stdout, /^Среда: Workbench \(Claude Code\)$/m);

  // 4b: outside Workbench with only CLAUDE_SESSION_ID -> Claude Code (NOT Workbench)
  const outWithSess = runModels(['show'], outsideCwd, { CLAUDE_SESSION_ID: 'sess-1', MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(outWithSess.status, 0, outWithSess.stderr);
  assert.match(outWithSess.stdout, /^Среда: Claude Code$/m);

  // 4c: only .claude/sessions/*.json matching current folder -> Claude Code (not Codex)
  fs.writeFileSync(path.join(claudeSessions, '42424.json'), JSON.stringify({ sessionId: 'sess-from-dir', cwd: outsideCwd }));
  const fromSessionFile = runModels(['show'], outsideCwd, { MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(fromSessionFile.status, 0, fromSessionFile.stderr);
  assert.match(fromSessionFile.stdout, /^Среда: Workbench \(Claude Code\)$/m);
  const fromSessionFileCli = runModels(['show'], outsideCwd, { TERM_PROGRAM: 'Apple_Terminal', MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(fromSessionFileCli.status, 0, fromSessionFileCli.stderr);
  assert.match(fromSessionFileCli.stdout, /^Среда: Claude Code$/m);

  // Item 6: explicit empty --config= prints show header and fails (exit 1); set warns and exits 0.
  const emptyShow = runModels(['show', '--config=', '--host', 'claude-code'], outsideCwd, { MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(emptyShow.status, 1);
  assert.match(emptyShow.stdout, /Среда: Claude Code/);
  assert.match(emptyShow.stderr, /EISDIR/);

  const emptySetProf = path.join(dir, 'empty-set.json');
  const emptySet = runModels(['set', '--role', 'qa', '--effort', 'low', '--config=', '--host', 'claude-code'], outsideCwd, { MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: emptySetProf });
  assert.equal(emptySet.status, 0, emptySet.stderr);
  assert.match(emptySet.stdout, /показать модели не удалось.*EISDIR/);

  // Item 7: invalid UTF-8 inside a JSON string in profile is skipped by `mono settings show` (not applied).
  const badUtf8Prof = path.join(dir, 'bad-utf8.json');
  fs.writeFileSync(badUtf8Prof, Buffer.concat([
    Buffer.from('{"active":"astra","profiles":{"astra":{"roles":{"qa":{"effort":"low"}}}},"note":"'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]));
  const ss = spawnSync(MONO_LAUNCHER, ['settings', 'show', '--config', cfgPath], {
    cwd: outsideCwd, env: { ...cleanEnv, HOME: home, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: badUtf8Prof }, encoding: 'utf8',
  });
  assert.equal(ss.status, 0, ss.stderr);
  assert.match(ss.stdout, /Личный профиль моделей: файл повреждён, это не JSON/);
  assert.doesNotMatch(ss.stdout, /Личный профиль: «astra»/);
  assert.match(ss.stdout, /Тестировщик \(модель\): opus, глубина high, следует за паком/);

  // Item 8: -xy names -x.
  const shortFlag = runModels(['show', '-xy'], outsideCwd, { MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: absentProf });
  assert.equal(shortFlag.status, 1);
  assert.equal(shortFlag.stderr.trim(), "Unknown option '-x'");

  // Item 1: foreign fields with lone surrogates, 1e500, or unsafe int 9007199254740993 are refused before write.
  const lossProf = path.join(dir, 'lossless.json');
  const lossCases = [
    '{"active":"a","previous":null,"profiles":{"a":{"roles":{"qa":{"effort":"low"}}}},"extra":"\\uD800"}\n',
    '{"active":"a","previous":null,"profiles":{"a":{"roles":{"qa":{"effort":"low"}}}},"extra":{"\\uD800":"k"}}\n',
    '{"active":"a","previous":null,"profiles":{"a":{"roles":{"qa":{"effort":"low"}}}},"extra":1e500}\n',
    '{"active":"a","previous":null,"profiles":{"a":{"roles":{"qa":{"effort":"low"}}}},"extra":9007199254740993}\n',
  ];
  for (const raw of lossCases) {
    fs.writeFileSync(lossProf, raw);
    for (const cmd of [['set', '--role', 'qa', '--effort', 'high', '--host', 'claude-code'], ['off', '--host', 'claude-code']]) {
      const res = runModels(cmd, outsideCwd, { MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: lossProf });
      assert.equal(res.status, 1, `${cmd.join(' ')} on ${raw}`);
      assert.match(res.stderr, /нельзя переписать файл без потерь/);
      assert.match(res.stderr, /Ничего не записано/);
      assert.equal(fs.readFileSync(lossProf, 'utf8'), raw);
    }
  }

  // Item 5: permissions 0660 and 0664 are preserved under both umask 022 and umask 077.
  for (const mode of [0o660, 0o664]) {
    for (const umask of ['022', '077']) {
      const modeProf = path.join(dir, `mode-${mode.toString(8)}-${umask}.json`);
      fs.writeFileSync(modeProf, JSON.stringify({ active: null, previous: null, profiles: {} }) + '\n');
      fs.chmodSync(modeProf, mode);
      assert.equal(fs.statSync(modeProf).mode & 0o777, mode);
      const res = spawnSync('/bin/sh', ['-c', `umask ${umask} && "$1" models set --role qa --effort low --host claude-code`, '_', MONO_LAUNCHER], {
        cwd: outsideCwd,
        env: { ...cleanEnv, HOME: home, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: modeProf },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.statSync(modeProf).mode & 0o777, mode, `mode ${mode.toString(8)} under umask ${umask}`);
    }
  }
});

test('MONO-1559 r2: CLAUDE_SESSION_ID without MONO_HOST detects Workbench in linked Git worktree of registered checkout only', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-models-r2-wt-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mainRepo = path.join(dir, 'registered-main');
  const mainWt = path.join(dir, 'registered-wt');
  const foreignRepo = path.join(dir, 'foreign-main');
  const foreignWt = path.join(dir, 'foreign-wt');
  const plainDir = path.join(dir, 'no-git');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(foreignRepo, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  const cfgObj = {
    schemaVersion: 1, projectName: 'R2', linearTeam: 'R2', languages: { linear: 'Russian', repo: 'English' },
    models: {
      roles: {
        'stage-idea': {
          engine: 'claude',
          model: 'opus',
          effort: 'high',
          provider: { id: 'custom-gw', endpoint: 'https://gw.example.test', credentialEnv: 'MONO_TEST_TOKEN' },
        },
      },
    },
  };
  for (const repo of [mainRepo, foreignRepo]) {
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(cfgObj));
    execFileSync('git', ['init', '-q', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', repo, 'add', CONFIG_FILE]);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  }
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-q', '-b', 'wt-reg', mainWt]);
  execFileSync('git', ['-C', foreignRepo, 'worktree', 'add', '-q', '-b', 'wt-foreign', foreignWt]);
  const mainWtSub = path.join(mainWt, 'nested');
  fs.mkdirSync(mainWtSub, { recursive: true });
  const cfgFile = path.join(mainRepo, CONFIG_FILE);

  const readyFile = path.join(home, '.mono', 'orchestrator', 'mono', 'workbench', 'ready.json');
  fs.mkdirSync(path.dirname(readyFile), { recursive: true });
  fs.writeFileSync(readyFile, JSON.stringify({
    products: [{ binding: { checkouts: [{ dir: mainRepo, common: { dir: path.join(mainRepo, '.git') } }] } }],
  }));

  const absentProf = path.join(dir, 'absent.json');
  const cleanEnv = Object.fromEntries(Object.entries(monoLauncherEnv(process.env)).filter(([k]) =>
    !k.startsWith('CLAUDE') && !k.startsWith('ANTIGRAVITY_') && !k.startsWith('MONO_HOST') &&
    k !== 'MONO_WORKBENCH_CLIENT' && k !== 'CODEX_THREAD_ID' && k !== 'TERM_PROGRAM' && k !== 'TMUX' && k !== 'SSH_TTY' && k !== 'ELECTRON_RUN_AS_NODE'));
  const showAt = (cwd, extraEnv = {}) => spawnSync(MONO_LAUNCHER, ['models', 'show', '--config', cfgFile], {
    cwd,
    env: { ...cleanEnv, HOME: home, CLAUDE_SESSION_ID: 'sess-r2', MONO_MODEL_PROFILES_FILE: absentProf, ...extraEnv },
    encoding: 'utf8',
  });

  // 1. Linked worktree of registered checkout (and subdir inside it): Workbench (Claude Code), non-subscription stage blocked.
  for (const cwd of [mainWt, mainWtSub]) {
    const res = showAt(cwd);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^Среда: Workbench \(Claude Code\)$/m, `expected Workbench in ${cwd}:\n${res.stdout}`);
    assert.match(res.stdout, /Здесь \(Workbench\) не запустятся:[\s\S]*Этап Idea: .*только по подписке/);
  }

  // 2. Registered regular checkout: Workbench (Claude Code), stage blocked.
  const regMain = showAt(mainRepo);
  assert.equal(regMain.status, 0, regMain.stderr);
  assert.match(regMain.stdout, /^Среда: Workbench \(Claude Code\)$/m);
  assert.match(regMain.stdout, /Здесь \(Workbench\) не запустятся:[\s\S]*Этап Idea: .*только по подписке/);

  // 3. Linked worktree of foreign checkout, foreign regular checkout, and folder without git: Claude Code, stage available.
  for (const cwd of [foreignWt, foreignRepo, plainDir]) {
    const res = showAt(cwd);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^Среда: Claude Code$/m, `expected non-Workbench in ${cwd}:\n${res.stdout}`);
    assert.doesNotMatch(res.stdout, /Здесь \(Workbench\) не запустятся/);
    assert.match(res.stdout, /Действует на новые запуски:[\s\S]*Этап Idea:/);
  }

  // 4. Works identically even when git in PATH fails (no dependency on spawning git).
  const fakeBin = path.join(dir, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(path.join(fakeBin, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const noGitPath = `${fakeBin}:${cleanEnv.PATH ?? '/usr/bin:/bin'}`;
  const regNoGit = showAt(mainWt, { PATH: noGitPath });
  assert.equal(regNoGit.status, 0, regNoGit.stderr);
  assert.match(regNoGit.stdout, /^Среда: Workbench \(Claude Code\)$/m);
  const plainNoGit = showAt(plainDir, { PATH: noGitPath });
  assert.equal(plainNoGit.status, 0, plainNoGit.stderr);
  assert.match(plainNoGit.stdout, /^Среда: Claude Code$/m);

  // 5. Damaged sibling entries in binding.checkouts (number dir, null, {}, []) are skipped; valid checkout still activates Workbench.
  for (const badEntry of [{ dir: 12 }, null, {}, []]) {
    fs.writeFileSync(readyFile, JSON.stringify({
      products: [{ binding: { checkouts: [{ dir: mainRepo, common: { dir: path.join(mainRepo, '.git') } }, badEntry] } }],
    }));
    const atMain = showAt(mainRepo);
    assert.equal(atMain.status, 0, atMain.stderr);
    assert.match(atMain.stdout, /^Среда: Workbench \(Claude Code\)$/m, `damaged sibling ${JSON.stringify(badEntry)} in main`);
    const atWt = showAt(mainWt);
    assert.equal(atWt.status, 0, atWt.stderr);
    assert.match(atWt.stdout, /^Среда: Workbench \(Claude Code\)$/m, `damaged sibling ${JSON.stringify(badEntry)} in worktree`);
    const atPlain = showAt(plainDir);
    assert.equal(atPlain.status, 0, atPlain.stderr);
    assert.match(atPlain.stdout, /^Среда: Claude Code$/m, `damaged sibling ${JSON.stringify(badEntry)} in plain`);
  }
});

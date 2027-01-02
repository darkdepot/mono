import './test-fixtures/orphan-guard.mjs';
// MONO-546: the settings show command over the reader. The Mono-shaped config here is synthetic: the same fields as
// the product file, fixture names, and model names taken from the defaults file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as runtime from './runtime.mjs';
import { agentRoute, launchView } from './agent-launch.mjs';
import { activeProfile } from './model-profiles.mjs';
import { MONO_LAUNCHER, monoLauncherEnv } from './mono-parity.mjs';
import { packDefaults } from './settings.mjs';
import { settingsView, renderText } from './settings-show.mjs';

const own = path.resolve(import.meta.dirname, '..');
const defaults = packDefaults();
const model = (role, family) => defaults.models.roles[role][family].model;
const effort = (role, family) => defaults.models.roles[role][family].effort;
const pinnedOldWorker = ['gpt', '6.2', 'sol'].join('-');
const pinnedOldClaude = ['claude', 'opus', '5'].join('-');
const pairings = config => ['autoreview', 'code-review'].flatMap(reviewerRole => runtime.requiredPairings(config, { reviewerRole }))
  .map(pair => ({ ...pair, linearDecision: 'https://linear.app/fixture/issue/FIX-1#comment-1', by: 'fixture', date: '2026-11-27' }));
const withPairings = config => { config.models.pairingAccepted = pairings(config); return config; };
// Mono shape: workers and Second Voice named with the engine, the legacy reviewer pinned, host verification, QA off.
const monoShape = () => withPairings({
  schemaVersion: 1, projectName: 'Fixture Pack', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' }, artifactRoots: ['plans'],
  workflows: { implementation: null, ship: 'fixture ship', documentation: null, reviewFeedback: 'fixture feedback' },
  prerequisites: { autoreviewHelper: true }, deploy: { targets: [{ kind: 'pack' }] },
  orchestration: { transport: 'codex-cli', maxParallelWorkers: 3, delivery: { evidenceLimitSec: 5400, hostVerification: true } },
  issueOnlyLane: { enabled: true, ownerPrincipal: '00000000-0000-4000-8000-000000000001' },
  models: { roles: {
    'worker-default': { engine: 'codex', model: model('worker-default', 'gpt'), effort: effort('worker-default', 'gpt') },
    'worker-complex': { engine: 'codex', model: model('worker-complex', 'gpt'), effort: effort('worker-complex', 'gpt') },
    'second-voice': { engine: 'codex', model: model('second-voice', 'gpt'), effort: effort('second-voice', 'gpt') },
    'worker-claude': { engine: 'claude', model: model('worker-claude', 'claude'), effort: effort('worker-claude', 'claude') },
    autoreview: { engine: 'codex', model: pinnedOldWorker, effortByRisk: defaults.models.roles.autoreview.claude.effortByRisk },
  } },
  qa: { mode: 'terminal', install: [], start: 'node fixture verify', ready: { command: 'pwd', identity: 'fixture copy' }, data: { source: 'synthetic', description: 'fixtures only' },
    forbiddenActions: ['No publication'], beforeMerge: false },
});
const scratchFile = (dir, config) => {
  const file = path.join(dir, '.agents', 'mono-workflow.config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
};
const show = (...args) => spawnSync(MONO_LAUNCHER, ['settings', 'show', ...args], { cwd: own, env: monoLauncherEnv(), encoding: 'utf8' });
const showWithEnv = (env, ...args) => spawnSync(MONO_LAUNCHER, ['settings', 'show', ...args], { cwd: own, env: monoLauncherEnv(env), encoding: 'utf8' });

test('the Mono shape shows the С2 lines, deprecated fields in their own block, and --json with value, resolved and source', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-'));
  try {
    const file = scratchFile(dir, monoShape());
    const text = show('--repo', dir);
    assert.equal(text.status, 0, text.stderr);
    for (const stage of ['Idea', 'Research', 'Discovery', 'Design', 'Tech Evaluation', 'Handoff']) {
      assert.ok(text.stdout.includes(`Этап ${stage}: ${model('stage-idea', 'claude')}, глубина high, следует за паком`));
    }
    assert.ok(text.stdout.includes(`Ревьюер кода: ${model('code-review', 'claude')}, глубина ${effort('code-review', 'claude')}, следует за паком`), text.stdout);
    assert.ok(text.stdout.includes(`Исполнитель Claude: семья Claude закреплена продуктом, модель ${model('worker-claude', 'claude')} закреплена продуктом (равна стандарту)`), text.stdout);
    assert.ok(text.stdout.includes(`Основной исполнитель: семья GPT закреплена продуктом, модель ${model('worker-default', 'gpt')} следует за паком`), text.stdout);
    assert.ok(text.stdout.includes('Тестировщик перед вливанием: выключен, закреплено продуктом'), text.stdout);
    assert.ok(text.stdout.includes('Доставка, hostVerification: true, закреплено продуктом'));
    assert.ok(text.stdout.includes('Доставка, releaseVerification: false, следует за паком'));
    // Deprecated fields only in their own block, after the values.
    const [values, deprecated] = text.stdout.split('\nУстаревшее:\n');
    assert.ok(deprecated, text.stdout);
    for (const field of ['workflows.ship', 'prerequisites.autoreviewHelper', 'models.roles.autoreview', 'models.pairingAccepted'])
      assert.match(deprecated, new RegExp(`^${field.replaceAll('.', '\\.')}: `, 'm'));
    assert.doesNotMatch(values, /^workflows\.ship:/m);
    assert.doesNotMatch(text.stdout, /сменится/);
    // The same view through the config tool.
    const viaConfig = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', dir, '--show'], { cwd: own, encoding: 'utf8' });
    assert.equal(viaConfig.status, 0, viaConfig.stderr);
    assert.equal(viaConfig.stdout, text.stdout);

    const json = show('--config', file, '--json');
    assert.equal(json.status, 0, json.stderr);
    const view = JSON.parse(json.stdout);
    const worker = view.roles['worker-default'].codex;
    assert.deepEqual(worker.family, { value: 'codex', resolved: 'gpt', engine: 'codex', source: 'product' });
    assert.deepEqual(worker.model, { value: 'gpt-latest', resolved: 'gpt-latest', source: 'pack', standard: 'gpt-latest', alias: 'gpt-latest' });
    assert.deepEqual(view.roles['worker-claude'].codex.model, { value: 'opus', resolved: 'opus', source: 'product', standard: 'opus' });
    assert.deepEqual(view.roles['code-review'].codex.model, { value: null, resolved: model('code-review', 'claude'), source: 'pack', standard: model('code-review', 'claude') });
    const tester = view.values.find(row => row.key === 'qa.beforeMerge');
    assert.deepEqual(tester, { key: 'qa.beforeMerge', label: 'Тестировщик перед вливанием', value: false, resolved: false, source: 'product' });
    for (const row of view.values) for (const field of ['value', 'resolved', 'source']) assert.ok(Object.hasOwn(row, field), `${row.key} ${field}`);
    assert.ok(view.deprecated.some(entry => entry.field === 'models.roles.autoreview' && entry.kind === 'warn'));
    assert.equal(view.comparison, null);
    // Text and JSON are one view.
    assert.equal(renderText(settingsView({ file })), text.stdout.trimEnd());
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// MONO-566: unknown top-level sections of either file in their own block and in `unknown` of --json.
test('unknown sections are shown with the file and a close known name; none gives an empty list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-unknown-'));
  try {
    const base = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
    const file = scratchFile(dir, { ...base, QA: { steps: ['npm test'] }, foo: 1, deployApproval: { required: true } });
    fs.writeFileSync(path.join(dir, '.agents', 'mono-workflow.choices.json'), JSON.stringify({ dsign: {} }));
    const json = show('--repo', dir, '--json');
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout).unknown, [
      { field: 'QA', file: 'config', suggestion: 'qa' }, { field: 'foo', file: 'config', suggestion: null },
      { field: 'dsign', file: 'choices', suggestion: 'design' }]);
    const text = show('--repo', dir);
    assert.equal(text.status, 0, text.stderr);
    const block = text.stdout.split('\nНеизвестные разделы:\n')[1];
    assert.ok(block, text.stdout);
    assert.deepEqual(block.split('\n').slice(0, 3), ['QA: в файле настроек, пак его не читает; может быть, qa?',
      'foo: в файле настроек, пак его не читает', 'dsign: в файле выборов, пак его не читает; может быть, design?']);
    // The unknown section changes nothing in the reading: the tester recipe still follows the pack.
    assert.ok(text.stdout.includes('Рецепт тестировщика: нет, следует за паком'), text.stdout);
    fs.writeFileSync(file, JSON.stringify(base));
    fs.rmSync(path.join(dir, '.agents', 'mono-workflow.choices.json'));
    assert.deepEqual(JSON.parse(show('--repo', dir, '--json').stdout).unknown, []);
    assert.ok(!show('--repo', dir).stdout.includes('Неизвестные разделы'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('an alias shows what it resolves to; a pinned older version is not marked as legacy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-alias-'));
  try {
    const config = { schemaVersion: 1, projectName: 'Fixture', models: { roles: {
      'worker-default': { model: 'gpt-latest' },
      'worker-complex': { model: pinnedOldWorker, effort: 'xhigh' },
      qa: { model: 'claude-latest' },
      'stage-idea': { model: 'gemini-latest' },
      'stage-research': { model: pinnedOldClaude },
    } } };
    const file = scratchFile(dir, config);
    const view = settingsView({ file });
    assert.deepEqual(view.errors, []);
    assert.equal(Object.hasOwn(view, 'legacyModels'), false, 'legacyModels must be removed');
    const worker = view.roles['worker-default'].codex;
    assert.equal(worker.model.alias, 'gpt-latest');
    assert.equal(worker.model.resolved, 'gpt-latest');
    assert.equal(worker.model.source, 'pack');
    assert.equal(worker.family.source, 'product');
    assert.equal(view.roles.qa.codex.model.alias, 'claude-latest');
    assert.equal(view.roles.qa.codex.model.resolved, 'opus');
    assert.equal(view.roles['stage-idea'].antigravity.model.alias, 'gemini-latest');
    assert.equal(view.roles['stage-idea'].antigravity.model.resolved, 'gemini-latest');
    assert.equal(Object.hasOwn(view.roles['worker-complex'].codex.model, 'legacy'), false);
    assert.equal(Object.hasOwn(view.roles['stage-research']['claude-code'].model, 'legacy'), false);
    const text = renderText(view);
    assert.ok(text.includes('Основной исполнитель: семья GPT закреплена продуктом, модель gpt-latest следует за паком'), text);
    assert.ok(text.includes('Тестировщик (модель): семья Claude закреплена продуктом, модель claude-latest → opus следует за паком'), text);
    assert.ok(text.includes('Этап Idea: семья Antigravity закреплена продуктом, модель gemini-latest следует за паком'), text);
    assert.ok(text.includes(`модель ${pinnedOldWorker} закреплена продуктом, глубина`), text);
    assert.doesNotMatch(text, /старое имя|пак выпускает/);
    assert.doesNotMatch(text, /\nУстаревшее:\n/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('MONO-1548: retired --to/--to-ref flags are refused and settings-show.mjs has no CLI entrypoint; temp HOME profile is read-only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-profile-home-'));
  try {
    const repo = path.join(dir, 'product');
    const home = path.join(dir, 'home');
    const file = scratchFile(repo, monoShape());
    const profPath = path.join(home, '.mono', 'model-profiles.json');
    fs.mkdirSync(path.dirname(profPath), { recursive: true });
    const profBytes = JSON.stringify({
      active: 'astra', previous: null,
      profiles: { astra: { roles: { qa: { model: 'claude-latest', effort: 'low' }, 'stage-idea': { engine: 'antigravity' } } } },
    }, null, 2) + '\n';
    fs.writeFileSync(profPath, profBytes);

    // --to and --to-ref are not carried over into native `mono settings show`.
    for (const flag of ['--to', '--to-ref']) {
      const refused = show('--config', file, flag, own);
      assert.equal(refused.status, 1, flag);
      assert.match(refused.stderr, new RegExp(`unknown argument ${flag}`));
    }

    // Library-only settings-show.mjs produces no CLI output when executed directly.
    const directJs = spawnSync(process.execPath, ['scripts/settings-show.mjs', '--config', file], { cwd: own, encoding: 'utf8' });
    assert.equal(directJs.status, 0);
    assert.equal(directJs.stdout, '');

    // Personal profile loaded from temp HOME/.mono/model-profiles.json matches JS view byte-for-byte and is never modified.
    const env = { ...process.env, HOME: home, MONO_HOST: 'cli' };
    delete env.MONO_MODEL_PROFILES_FILE;
    delete env.MONO_WORKFLOW_STATE_ROOT;
    const natText = showWithEnv(env, '--config', file);
    const natJson = showWithEnv(env, '--config', file, '--json');
    assert.equal(natText.status, 0, natText.stderr);
    assert.equal(natJson.status, 0, natJson.stderr);
    assert.equal(fs.readFileSync(profPath, 'utf8'), profBytes, 'profile file must remain read-only');

    const prevProf = process.env.MONO_MODEL_PROFILES_FILE;
    process.env.MONO_MODEL_PROFILES_FILE = profPath;
    try {
      const jsView = settingsView({ file, profile: activeProfile() });
      assert.equal(natText.stdout.trimEnd(), renderText(jsView));
      assert.equal(natJson.stdout.trimEnd(), JSON.stringify(jsView, null, 2));
    } finally {
      if (prevProf === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
      else process.env.MONO_MODEL_PROFILES_FILE = prevProf;
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a provider override, an invalid recipe and an invalid rule date are shown as the product set them; bad arguments refuse', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-errors-'));
  try {
    const provider = { id: 'openai', endpoint: 'https://fixture.example/v1', credentialEnv: 'FIXTURE_KEY' };
    const file = scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', models: { roles: { 'idea-helper': { engine: 'codex', model: model('idea-helper', 'gpt'), provider } } } });
    const view = settingsView({ file });
    assert.deepEqual(view.errors, []);
    assert.deepEqual(view.roles['idea-helper'].codex.provider, { value: provider, resolved: { id: 'openai', endpoint: provider.endpoint, credentialEnv: 'FIXTURE_KEY' }, source: 'product' });
    assert.ok(renderText(view).includes('провайдер openai https://fixture.example/v1 (ключ из FIXTURE_KEY) закреплён продуктом'));
    assert.equal(view.roles['code-review'].codex.provider.source, 'pack');

    // MONO-532: the switch alone is valid (no recipe); a started recipe without its fields is not.
    scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', qa: { beforeMerge: false, mode: 'web' } });
    const broken = show('--repo', dir, '--json');
    assert.equal(broken.status, 1);
    const brokenView = JSON.parse(broken.stdout);
    const recipe = brokenView.values.find(row => row.key === 'qa.recipe');
    assert.deepEqual([recipe.value, recipe.resolved, recipe.source], [{ beforeMerge: false, mode: 'web' }, null, 'product']);
    assert.ok(brokenView.errors.some(error => error.startsWith('qa: ')));

    assert.equal(show('--repo', dir, '--config', file).status, 1);
    assert.match(show('--repo', dir, '--bogus').stderr, /unknown argument --bogus/);
    scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', design: { tool: 'bogus' } });
    assert.ok(settingsView({ file: path.join(dir, '.agents', 'mono-workflow.config.json') }).errors.some(error => error.startsWith('design: ')));
    // Legacy ideaGate/researchGate keys are accepted silently; design.tool: null still fails.
    scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' }, ideaGate: { since: null }, researchGate: { since: null } });
    const legacyOk = show('--repo', dir, '--json');
    assert.equal(legacyOk.status, 0, legacyOk.stdout + legacyOk.stderr);
    assert.deepEqual(JSON.parse(legacyOk.stdout).errors, []);
    // An explicit null is checked before the defaults fill in, as the config check reads it.
    for (const [field, config] of [['design', { design: { tool: null } }]]) {
      scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', ...config });
      const run = show('--repo', dir, '--json');
      assert.equal(run.status, 1, field);
      assert.ok(JSON.parse(run.stdout).errors.some(error => error.includes(field)), `${field}: ${run.stdout}`);
      const check = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', dir, '--check'], { cwd: own, encoding: 'utf8' });
      assert.equal(check.status, 1, `${field} config check`);
    }
    // MONO-1162: an old config may still carry the removed polishGate; it is ignored, never an error.
    for (const config of [{}, { polishGate: { since: null } }, { polishGate: { since: '2026-12-03T10:00:00Z' } }]) {
      scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', ...config });
      const view = settingsView({ file: path.join(dir, '.agents', 'mono-workflow.config.json') });
      assert.deepEqual(view.errors, []);
      assert.ok(!JSON.stringify(view).includes('unknown section') && !view.values.some(row => /olish/.test(row.key)));
      const check = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', dir, '--check'], { cwd: own, encoding: 'utf8' });
      assert.ok(!/polish/i.test(check.stdout + check.stderr), check.stdout + check.stderr);
    }
    for (const args of [['--print', '--json'], ['--print', '--show', '--json'], ['--check', '--json'], ['--show', '--write'], ['--show', '--clean'], ['--project-name', '--show']]) {
      const run = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', dir, ...args], { cwd: own, encoding: 'utf8' });
      assert.equal(run.status, 2, args.join(' '));
    }
    // MONO-978: linearEstimates.scale defaults to tshirt (pack), shows product override, and fails on invalid scale.
    const defText = show('--repo', dir);
    assert.equal(defText.status, 0, defText.stderr);
    assert.ok(defText.stdout.includes('Шкала оценок Linear: tshirt, следует за паком'), defText.stdout);
    scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', linearEstimates: { scale: 'linear' } });
    const customText = show('--repo', dir);
    assert.equal(customText.status, 0, customText.stderr);
    assert.ok(customText.stdout.includes('Шкала оценок Linear: linear, закреплено продуктом'), customText.stdout);
    scratchFile(dir, { schemaVersion: 1, projectName: 'Fixture', linearEstimates: { scale: 'unknown' } });
    const badScale = show('--repo', dir, '--json');
    assert.equal(badScale.status, 1);
    assert.ok(JSON.parse(badScale.stdout).errors.some(err => err.includes('linearEstimates.scale')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('MONO-1266: settings-show warns once when both config files exist and omits warnings with one file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-dual-'));
  try {
    const base = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
    const oldFile = scratchFile(dir, { ...base, projectName: 'Ignored Old' });
    fs.writeFileSync(path.join(dir, '.agents', 'mono.config.json'), JSON.stringify(base, null, 2));

    const text = show('--repo', dir);
    assert.equal(text.status, 0, text.stderr);
    const lines = text.stdout.split('\n').filter(line => line.includes('.agents/mono.config.json') && line.includes('.agents/mono-workflow.config.json'));
    assert.equal(lines.length, 1, text.stdout);
    assert.match(lines[0], /не читается/);

    const json = JSON.parse(show('--config', oldFile, '--json').stdout);
    assert.equal(json.warnings?.length, 1);
    assert.match(json.warnings[0], /\.agents\/mono\.config\.json.*\.agents\/mono-workflow\.config\.json.*не читается/);

    fs.rmSync(oldFile);
    assert.equal(JSON.parse(show('--repo', dir, '--json').stdout).warnings, undefined);
    assert.doesNotMatch(show('--repo', dir).stdout, /оба файла настроек/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('MONO-1338: settings-show includes Antigravity and collapses identical 3-host roles', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-agy-'));
  try {
    const file = scratchFile(path.join(scratch, 'product'), {
      schemaVersion: 1, projectName: 'Fixture Agy', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
    });
    const text = show('--config', file);
    assert.equal(text.status, 0, text.stderr);
    // Host-dependent roles show all three hosts.
    for (const [label, role] of [['Помощник идей', 'idea-helper'], ['Разведчик', 'scout']]) {
      assert.ok(text.stdout.includes(`${label} (Claude Code): ${model(role, 'claude')}, глубина ${effort(role, 'claude')}, следует за паком`), text.stdout);
      assert.ok(text.stdout.includes(`${label} (Codex): ${model(role, 'gpt')}, глубина ${effort(role, 'gpt')}, следует за паком`), text.stdout);
      assert.ok(text.stdout.includes(`${label} (Antigravity): ${model(role, 'antigravity')}, глубина ${effort(role, 'antigravity')}, следует за паком`), text.stdout);
    }
    assert.ok(text.stdout.includes(`Второй голос (Claude Code): ${model('second-voice', 'gpt')}`), text.stdout);
    assert.ok(text.stdout.includes(`Второй голос (Codex): ${model('second-voice', 'claude')}`), text.stdout);
    assert.ok(text.stdout.includes(`Второй голос (Antigravity): ${model('second-voice', 'gpt')}`), text.stdout);
    // Host-independent roles collapse into one line without host labels.
    assert.match(text.stdout, /^Этап Idea: [^(\n]+следует за паком$/m);
    assert.doesNotMatch(text.stdout, /^Этап Idea \(/m);

    const json = JSON.parse(show('--config', file, '--json').stdout);
    assert.deepEqual(Object.keys(json.roles.scout), ['claude-code', 'codex', 'antigravity']);
    assert.equal(json.roles.scout.antigravity.model.resolved, model('scout', 'antigravity'));
    assert.equal(json.roles['idea-helper'].antigravity.model.resolved, model('idea-helper', 'antigravity'));
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('MONO-1338: a broken role in product config is isolated in settings-show and engine "gpt" hints codex', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-iso-'));
  try {
    const file = scratchFile(dir, {
      schemaVersion: 1, projectName: 'Fixture Iso', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
      models: { roles: { 'stage-idea': { engine: 'gpt' }, qa: { effort: 'low' } } },
    });
    const run = show('--config', file);
    assert.equal(run.status, 1);
    assert.match(run.stdout, /^Этап Idea: ошибка: models: stage-idea: unsupported engine\/transport.*engine: "codex"/m);
    assert.match(run.stdout, /Тестировщик \(модель\): .*глубина low закреплена продуктом/);
    assert.match(run.stdout, /^Этап Handoff: .*следует за паком$/m);
    assert.doesNotMatch(run.stdout, /not resolved/);

    const view = JSON.parse(show('--config', file, '--json').stdout);
    assert.match(view.roles['stage-idea'].antigravity.error, /unsupported engine\/transport.*codex/);
    assert.equal(view.roles.qa.antigravity.effort.resolved, 'low');
    assert.equal(view.roles.qa.antigravity.effort.source, 'product');
    assert.equal(view.roles['stage-handoff'].codex.error, undefined);

    // Broken alias on one role also stays isolated from the other roles.
    scratchFile(dir, {
      schemaVersion: 1, projectName: 'Fixture Alias Iso', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
      models: { roles: { 'stage-idea': { engine: 'claude', model: 'gpt-latest' }, qa: { model: 'claude-latest' } } },
    });
    const aliasView = JSON.parse(show('--config', file, '--json').stdout);
    assert.match(aliasView.roles['stage-idea'].codex.error, /gpt-latest names the gpt family/);
    assert.equal(aliasView.roles.qa.codex.model.alias, 'claude-latest');
    assert.equal(aliasView.roles.qa.codex.model.resolved, model('qa', 'claude'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('MONO-1339: incompatible model reports modelMismatch error in text and --json, with and without profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-mismatch-'));
  const profileFile = path.join(dir, 'model-profiles.json');
  const prevProfile = process.env.MONO_MODEL_PROFILES_FILE;
  const run = (...args) => showWithEnv({ ...process.env, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile }, ...args);
  try {
    const base = { schemaVersion: 1, projectName: 'Fixture Mismatch', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
    const file = scratchFile(dir, base);
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'astra', previous: null,
      profiles: { astra: { roles: { 'stage-design': { engine: 'antigravity', model: 'sonnet' } } } },
    }));
    process.env.MONO_MODEL_PROFILES_FILE = profileFile;
    const { problem } = await launchView({ role: 'stage-design', host: 'claude-code', file, workbench: false });
    assert.equal(problem, 'stage-design (sonnet): модель другой семьи, выбран Antigravity');

    const withProfText = run('--config', file);
    assert.equal(withProfText.status, 0, withProfText.stderr);
    assert.ok(withProfText.stdout.includes(`Этап Design: ошибка: ${problem}`), withProfText.stdout);
    const withProfJson = JSON.parse(run('--config', file, '--json').stdout);
    for (const h of ['claude-code', 'codex', 'antigravity']) assert.deepEqual(withProfJson.roles['stage-design'][h], { error: problem });
    assert.equal(withProfJson.roles['stage-idea'].codex.error, undefined);

    // Without personal profile, the same mismatch in product config reports the same error.
    fs.rmSync(profileFile, { force: true });
    scratchFile(dir, { ...base, models: { roles: { 'stage-design': { engine: 'antigravity', model: 'sonnet' } } } });
    const prodText = run('--config', file);
    assert.equal(prodText.status, 0, prodText.stderr);
    assert.ok(prodText.stdout.includes(`Этап Design: ошибка: ${problem}`), prodText.stdout);
    const prodJson = JSON.parse(run('--config', file, '--json').stdout);
    for (const h of ['claude-code', 'codex', 'antigravity']) assert.deepEqual(prodJson.roles['stage-design'][h], { error: problem });
  } finally {
    if (prevProfile === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
    else process.env.MONO_MODEL_PROFILES_FILE = prevProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1339: Antigravity fused model effort shows low without effort field, with and without profile, and keeps explicit effort', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-show-agy-effort-'));
  const profileFile = path.join(dir, 'model-profiles.json');
  const prevProfile = process.env.MONO_MODEL_PROFILES_FILE;
  const run = (...args) => showWithEnv({ ...process.env, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile }, ...args);
  try {
    process.env.MONO_MODEL_PROFILES_FILE = profileFile;
    const base = { schemaVersion: 1, projectName: 'Fixture Agy Effort', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
    const file = scratchFile(dir, { ...base, models: { roles: { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon-low' } } } });
    assert.equal(agentRoute({ role: 'stage-idea', host: 'codex', file }).effort, 'low');

    const prodText = run('--config', file);
    assert.equal(prodText.status, 0, prodText.stderr);
    assert.ok(prodText.stdout.includes('Этап Idea: семья Antigravity закреплена продуктом, модель gemini-4-neon-low закреплена продуктом, глубина low закреплена продуктом'), prodText.stdout);
    const prodJson = JSON.parse(run('--config', file, '--json').stdout);
    assert.deepEqual(prodJson.roles['stage-idea'].codex.effort, { value: null, resolved: 'low', source: 'product' });

    // Same via personal profile.
    scratchFile(dir, base);
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'astra', previous: null,
      profiles: { astra: { roles: { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon-low' } } } },
    }));
    const profText = run('--config', file);
    assert.equal(profText.status, 0, profText.stderr);
    assert.ok(profText.stdout.includes('Этап Idea: семья Antigravity из личного профиля, модель gemini-4-neon-low из личного профиля, глубина low из личного профиля'), profText.stdout);
    const profJson = JSON.parse(run('--config', file, '--json').stdout);
    assert.deepEqual(profJson.roles['stage-idea'].codex.effort, { value: null, resolved: 'low', source: 'profile' });

    // Explicit effort overrides the suffix.
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'astra', previous: null,
      profiles: { astra: { roles: { 'stage-idea': { engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high' } } } },
    }));
    const explicitJson = JSON.parse(run('--config', file, '--json').stdout);
    assert.deepEqual(explicitJson.roles['stage-idea'].codex.effort, { value: 'high', resolved: 'high', source: 'profile' });
  } finally {
    if (prevProfile === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
    else process.env.MONO_MODEL_PROFILES_FILE = prevProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1346: broken JSON names file without leaking secrets; unknown role names role without blaming credentials', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-1346-'));
  const profileFile = path.join(dir, 'model-profiles.json');
  const env = { ...process.env, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile };
  const run = (script, ...args) => script === 'settings-show.mjs'
    ? showWithEnv(env, ...args)
    : spawnSync(process.execPath, [path.join(own, 'scripts', script), ...args], { cwd: own, env, encoding: 'utf8' });
  const configPath = path.join(dir, '.agents', 'mono.config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  try {
    // 1. Broken JSON syntax in .agents/mono.config.json: names the file, says JSON is broken, keeps exit code 1, leaks no secret.
    const secret = 'sk-ant-fixture0123456789abcdef0123456789';
    fs.writeFileSync(configPath, `{"projectName": "Fixture", "apiKey": ${secret}}\n`);
    for (const [label, res] of [
      ['settings-show --config', run('settings-show.mjs', '--config', configPath)],
      ['settings-show --repo', run('settings-show.mjs', '--repo', dir)],
      ['model-profiles show', run('model-profiles.mjs', 'show', '--host', 'claude-code', '--config', configPath)],
    ]) {
      assert.equal(res.status, 1, `${label}: expected exit 1`);
      assert.ok(res.stderr.includes('.agents/mono.config.json'), `${label}: stderr must name file (${res.stderr})`);
      assert.match(res.stderr, /сломан JSON/i, `${label}: stderr must say JSON is broken (${res.stderr})`);
      assert.doesNotMatch(res.stdout + res.stderr, /sk-ant-/, `${label}: must not leak secret or its prefix`);
    }

    // 2. Extra/unknown role name: names the role and does not mention credentials/secrets.
    fs.writeFileSync(configPath, JSON.stringify({
      projectName: 'Fixture',
      models: { roles: { 'stage-reseach': { engine: 'codex' } } },
    }, null, 2));
    assert.throws(() => runtime.validateModels({ models: { roles: { 'stage-reseach': { engine: 'codex' } } } }), error => {
      assert.match(error.message, /stage-reseach/);
      assert.doesNotMatch(error.message, /credential/i);
      return true;
    });
    const unknownShow = run('settings-show.mjs', '--config', configPath);
    assert.equal(unknownShow.status, 1);
    assert.match(unknownShow.stdout, /stage-reseach/);
    assert.doesNotMatch(unknownShow.stdout + unknownShow.stderr, /credential|секрет/i);
    const unknownProf = run('model-profiles.mjs', 'show', '--host', 'claude-code', '--config', configPath);
    assert.equal(unknownProf.status, 0, unknownProf.stderr);
    assert.match(unknownProf.stdout, /stage-reseach/);
    assert.doesNotMatch(unknownProf.stdout + unknownProf.stderr, /credential|секрет/i);

    // 3. Real credential fields remain forbidden with their own message and without leaking the secret value.
    fs.writeFileSync(configPath, JSON.stringify({
      projectName: 'Fixture',
      models: { roles: { qa: { apiKey: secret } } },
    }, null, 2));
    assert.throws(() => runtime.validateModels({ models: { roles: { qa: { apiKey: secret } } } }), error => {
      assert.match(error.message, /credential values\/fields forbidden/);
      assert.ok(!error.message.includes(secret));
      return true;
    });
    const credShow = run('settings-show.mjs', '--config', configPath);
    assert.equal(credShow.status, 1);
    assert.match(credShow.stdout, /credential values\/fields forbidden/);
    assert.ok(!(credShow.stdout + credShow.stderr).includes(secret));

    // 4. Secret-like strings placed in role names, models, or engines are redacted from both blocked and active output.
    const ghSecret = 'ghp_fixture0123456789abcdef0123456789';
    for (const roles of [
      { [secret]: { engine: 'codex' } },
      { 'stage-idea': { model: secret } },
      { 'stage-idea': { model: ghSecret } },
      { 'stage-idea': { engine: secret, model: 'gpt-latest' } },
      { 'code-review': { model: ghSecret } },
    ]) {
      fs.writeFileSync(configPath, JSON.stringify({ projectName: 'Fixture', models: { roles } }, null, 2));
      const ss = run('settings-show.mjs', '--config', configPath);
      const ssJson = run('settings-show.mjs', '--config', configPath, '--json');
      const mp = run('model-profiles.mjs', 'show', '--host', 'codex', '--config', configPath);
      assert.doesNotThrow(() => JSON.parse(ssJson.stdout), `valid JSON for ${JSON.stringify(roles)}`);
      const combined = ss.stdout + ss.stderr + ssJson.stdout + ssJson.stderr + mp.stdout + mp.stderr;
      assert.ok(!combined.includes(secret) && !combined.includes(ghSecret), `secret leaked for ${JSON.stringify(roles)}:\n${combined}`);
    }

    // 5. Redaction in settings-show --json runs on string values before serialization, so Cookie text stays valid JSON.
    fs.writeFileSync(configPath, JSON.stringify({
      projectName: 'Fixture',
      qa: {
        mode: 'terminal', install: [], start: 'node fixture',
        ready: { command: 'pwd', identity: 'fixture' },
        data: { source: 'synthetic', description: 'Cookie: theme=dark' },
        forbiddenActions: ['No publication'],
      },
    }, null, 2));
    const cookieJson = run('settings-show.mjs', '--config', configPath, '--json');
    assert.equal(cookieJson.status, 0, cookieJson.stderr);
    const parsedCookie = JSON.parse(cookieJson.stdout);
    const recipeRow = parsedCookie.values.find(row => row.key === 'qa.recipe');
    assert.equal(recipeRow.value.data.description, 'Cookie: theme=[REDACTED]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1457 r1: settings-show webScout matches helperLaunch across product, profile, and fallback cases', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-web-scout-show-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const terminal = new URL('./fixtures/terminal-ancestry.mjs', import.meta.url).href;
  const profileFile = path.join(dir, 'model-profiles.json');
  const env = { ...process.env, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile };
  const base = { schemaVersion: 1, projectName: 'Fixture Web', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  const runShow = (...args) => showWithEnv(env, ...args);
  const checkWeb = (file, host) => {
    const res = spawnSync(process.execPath, [
      '--import', terminal, '--input-type=module', '-e',
      'import { helperLaunch } from "./scripts/agent-launch.mjs"; console.log(JSON.stringify(helperLaunch({ role: "scout", kind: "web", host: process.env.CHECK_HOST, file: process.env.CHECK_FILE })));',
    ], { cwd: own, env: { ...env, CHECK_HOST: host, CHECK_FILE: file }, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const cases = [
    ['default', null, null],
    ['profile claude-latest', null, { model: 'claude-latest' }],
    ['bare gpt-fixture-only', { model: 'gpt-fixture-only', effort: 'low' }, null],
    ['bare gemini-fixture', { model: 'gemini-fixture', effort: 'low' }, null],
    ['explicit sonnet', { model: 'sonnet' }, null],
    ['explicit opus', { model: 'opus' }, null],
    ['product effort only', { effort: 'low' }, null],
    ['profile effort only', null, { effort: 'xhigh' }],
    ['product claude + profile effort', { engine: 'claude', model: 'haiku', effort: 'low' }, { effort: 'high' }],
    ['product codex fallback', { engine: 'codex', model: 'gpt-latest', effort: 'low' }, null],
    ['product claude + profile gpt fallback', { engine: 'claude', model: 'haiku', effort: 'low' }, { model: 'gpt-latest', effort: 'high' }],
    ['product sonnet + profile engine claude', { model: 'sonnet', effort: 'low' }, { engine: 'claude' }],
  ];
  for (const [label, productScout, profileScout] of cases) {
    await t.test(label, () => {
      const cfg = productScout ? { ...base, models: { roles: { scout: productScout } } } : base;
      const file = scratchFile(path.join(dir, label.replace(/[^a-z0-9]+/gi, '-')), cfg);
      if (profileScout) fs.writeFileSync(profileFile, JSON.stringify({ active: 'p', previous: null, profiles: { p: { roles: { scout: profileScout } } } }));
      else fs.rmSync(profileFile, { force: true });

      const textRes = runShow('--config', file), jsonRes = runShow('--config', file, '--json');
      assert.equal(textRes.status, 0, `${label}: ${textRes.stderr}`);
      assert.equal(jsonRes.status, 0, `${label}: ${jsonRes.stderr}`);
      const shown = JSON.parse(jsonRes.stdout).webScout;
      const webLine = textRes.stdout.split('\n').find(line => line.startsWith('Веб-разведчик (карантин Claude): '));
      assert.ok(shown && !shown.error && webLine, `${label}: webScout missing or errored (${JSON.stringify(shown)})`);
      for (const host of ['claude-code', 'codex', 'antigravity']) {
        const launch = checkWeb(file, host);
        assert.deepEqual([shown.family.engine, shown.model.resolved, shown.effort.resolved, shown.modelFallback ?? null],
          [launch.engine, launch.model, launch.effort, launch.modelFallback ?? null], `${label} (${host})`);
      }
      if (shown.modelFallback) assert.match(webLine, /в карантине не используется/, `${label}: fallback note missing (${webLine})`);
      if (label === 'explicit sonnet') assert.doesNotMatch(webLine, /равна стандарту/, webLine);
      if (label === 'explicit opus') assert.match(webLine, /равна стандарту/, webLine);
    });
  }
});

test('MONO-1478: broken worker-default stays out of review lines, while review errors remain visible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-1478-iso-'));
  const home = path.join(dir, 'home');
  const profileFile = path.join(dir, 'model-profiles.json');
  fs.mkdirSync(home, { recursive: true });
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile };
  const run = (...args) => showWithEnv(env, ...args);
  const base = { schemaVersion: 1, projectName: 'Fixture 1478', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  try {
    // 1. Product config: invalid short Claude model only on worker-default in Antigravity.
    for (const shortName of ['opus', 'sonnet', 'haiku', 'fable']) {
      const file = scratchFile(dir, {
        ...base,
        models: { roles: { 'worker-default': { engine: 'antigravity', model: shortName } } },
      });
      const text = run('--config', file);
      const json = run('--config', file, '--json');
      assert.equal(text.status, 0, `${shortName}: ${text.stderr}`);
      assert.equal(json.status, 0, `${shortName}: ${json.stderr}`);
      const view = JSON.parse(json.stdout);
      const expectedErr = `worker-default (${shortName}): модель другой семьи, выбран Antigravity`;
      for (const host of ['claude-code', 'codex', 'antigravity']) {
        assert.equal(view.roles['worker-default'][host].error, expectedErr, `${shortName}/${host}: worker-default error`);
        assert.equal(view.roles['code-review'][host].error, undefined, `${shortName}/${host}: code-review must not fail`);
        assert.equal(view.roles['code-review'][host].model.resolved, model('code-review', 'claude'));
        assert.equal(view.roles['code-review-checker'][host].error, undefined, `${shortName}/${host}: checker must not fail`);
      }
      assert.ok(text.stdout.includes(`Основной исполнитель: ошибка: ${expectedErr}`), text.stdout);
      assert.ok(text.stdout.includes(`Ревьюер кода: ${model('code-review', 'claude')}, глубина ${effort('code-review', 'claude')}, следует за паком`), text.stdout);
      assert.doesNotMatch(text.stdout, /^Ревьюер кода: ошибка:/m);
    }

    // 2. Personal profile: invalid model only on worker-default; custom valid code-review still shows its model.
    const cleanFile = scratchFile(dir, base);
    for (const badWorker of [{ engine: 'codex', model: 'sonnet' }, { engine: 'antigravity', model: 'opus' }]) {
      fs.writeFileSync(profileFile, JSON.stringify({
        active: 'p', previous: null,
        profiles: { p: { roles: { 'worker-default': badWorker, 'code-review': { engine: 'codex', model: 'gpt-latest' } } } },
      }));
      const text = run('--config', cleanFile);
      const view = JSON.parse(run('--config', cleanFile, '--json').stdout);
      assert.match(view.roles['worker-default'].codex.error ?? '', /worker-default .*модель другой семьи/);
      assert.equal(view.roles['code-review'].codex.error, undefined);
      assert.equal(view.roles['code-review'].codex.model.resolved, model('code-review', 'gpt'));
      assert.equal(view.roles['code-review-checker'].codex.error, undefined);
      assert.match(text.stdout, /^Основной исполнитель: ошибка: worker-default /m);
      assert.doesNotMatch(text.stdout, /^Ревьюер кода: ошибка:/m);
      assert.ok(text.stdout.includes('Ревьюер кода: семья GPT из личного профиля'), text.stdout);
    }
    fs.rmSync(profileFile, { force: true });

    // 3. Invalid model on code-review itself: review error is shown, worker-default line keeps its existing behavior.
    const revFile = scratchFile(dir, {
      ...base,
      models: { roles: { 'code-review': { engine: 'antigravity', model: 'opus' } } },
    });
    const revText = run('--config', revFile);
    const revJson = JSON.parse(run('--config', revFile, '--json').stdout);
    const revErr = 'code-review (opus): модель другой семьи, выбран Antigravity';
    assert.equal(revText.status, 1);
    assert.equal(revJson.roles['code-review'].codex.error, revErr);
    assert.ok(revText.stdout.includes(`Ревьюер кода: ошибка: ${revErr}`), revText.stdout);
    assert.equal(revJson.roles['worker-default'].codex.error, revErr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1478: settings-show matches launch for own-family models, warns on foreign family in-row only, and accepts opus-x-low in Antigravity from config and profile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-1478-parity-'));
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const profileFile = path.join(dir, 'model-profiles.json');
  const prevProfile = process.env.MONO_MODEL_PROFILES_FILE;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const env = {
    ...process.env, HOME: home, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }).stdout.trim();
  const run = (...args) => showWithEnv(env, ...args);
  const base = { schemaVersion: 1, projectName: 'Fixture 1478 Parity', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  const transports = { claude: 'claude-cli', codex: 'codex-cli', antigravity: 'agy-cli' };
  const hostName = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
  const isForeignFamily = (engine, candidate) =>
    (engine === 'claude' && /^(gpt|gemini)-/u.test(candidate)) ||
    (engine === 'codex' && (/^(claude-|gemini-)/u.test(candidate) || /^(opus|sonnet|haiku)/u.test(candidate) || candidate === 'fable')) ||
    (engine === 'antigravity' && (/^gpt-/u.test(candidate) || /^(opus|sonnet|haiku|fable)$/u.test(candidate)));
  const models = [
    'opus', 'sonnet', 'haiku', 'fable',
    'opus-x-low', 'sonnet-x-low', 'haiku-x-low', 'fable-x-low',
    pinnedOldClaude, `${pinnedOldClaude}-low`,
    'gpt-fixture-model', 'gemini-4-neon', 'gemini-4-neon-low', 'custom-x-low',
  ];
  try {
    process.env.MONO_MODEL_PROFILES_FILE = profileFile;
    for (const role of ['worker-default', 'worker-complex', 'code-review', 'code-review-checker']) {
      for (const engine of ['claude', 'codex', 'antigravity']) {
        for (const candidate of models) {
          const cfg = { ...base, models: { roles: { [role]: { engine, model: candidate } } } };
          const file = scratchFile(dir, cfg);
          let launchOk = true, launchRoute = null;
          try {
            if (role === 'worker-default' || role === 'worker-complex') {
              launchRoute = runtime.resolveWorkerRole(role, cfg, transports[engine], { packRoot: own });
            } else {
              launchRoute = agentRoute({ role, file });
            }
          } catch {
            launchOk = false;
          }
          const view = settingsView({ file, packRoot: own });
          const shown = view.roles[role].codex;
          const foreign = isForeignFamily(engine, candidate);
          const tag = `${role} ${engine}/${candidate}`;
          if (foreign) {
            assert.ok(shown.error, `${tag}: foreign family must show an error`);
            if (launchOk) {
              assert.equal(shown.error, `${role} (${candidate}): модель другой семьи, выбран ${hostName[engine]}`, `${tag}: foreign mismatch error`);
            }
            if (role === 'worker-default') {
              assert.equal(view.roles['code-review'].codex.error, undefined, `${tag}: foreign worker-default must not leak to code-review`);
              assert.equal(view.roles['code-review-checker'].codex.error, undefined, `${tag}: foreign worker-default must not leak to checker`);
            }
          } else {
            assert.equal(!shown.error, launchOk, `${tag}: own-family settings-show ok=${!shown.error} (${shown.error}) vs launch ok=${launchOk}`);
            if (launchOk) {
              assert.equal(shown.model.resolved, launchRoute.model, `${tag}: model`);
              assert.equal(shown.effort.resolved, launchRoute.effort, `${tag}: effort`);
            }
          }
        }
      }
    }

    // Explicit CLI check for opus-x-low in Antigravity from product config AND from personal profile (including launch pins).
    const repoFile = path.join(repo, '.agents', 'mono.config.json');
    git('init', '-q', '-b', 'main');
    const commitCfg = cfg => {
      fs.writeFileSync(repoFile, JSON.stringify(cfg, null, 2));
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', 'cfg');
      return git('rev-parse', 'HEAD');
    };
    commitCfg({
      ...base,
      models: {
        roles: {
          'worker-default': { engine: 'antigravity', model: 'opus-x-low' },
          'code-review': { engine: 'antigravity', model: 'opus-x-low' },
        },
      },
    });
    const prodText = run('--config', repoFile);
    const prodJson = JSON.parse(run('--config', repoFile, '--json').stdout);
    assert.equal(prodText.status, 0, prodText.stderr);
    for (const role of ['worker-default', 'code-review']) {
      assert.equal(prodJson.roles[role].codex.error, undefined, `product ${role}`);
      assert.equal(prodJson.roles[role].codex.model.resolved, 'opus-x-low', `product ${role}`);
      assert.equal(prodJson.roles[role].codex.effort.resolved, 'low', `product ${role}`);
    }
    assert.ok(prodText.stdout.includes('Основной исполнитель: семья Antigravity закреплена продуктом, модель opus-x-low закреплена продуктом, глубина low закреплена продуктом'), prodText.stdout);
    assert.ok(prodText.stdout.includes('Ревьюер кода: семья Antigravity закреплена продуктом, модель opus-x-low закреплена продуктом, глубина low закреплена продуктом'), prodText.stdout);

    // Same opus-x-low in Antigravity from personal profile: settings-show accepts it, while exact opus still rejects.
    commitCfg(base);
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'p', previous: null,
      profiles: { p: { roles: { 'worker-default': { engine: 'antigravity', model: 'opus-x-low' }, 'code-review': { engine: 'antigravity', model: 'opus-x-low' } } } },
    }));
    const profText = run('--config', repoFile);
    const profJson = JSON.parse(run('--config', repoFile, '--json').stdout);
    assert.equal(profText.status, 0, profText.stderr);
    for (const role of ['worker-default', 'code-review']) {
      assert.equal(profJson.roles[role].codex.error, undefined, `profile ${role}`);
      assert.equal(profJson.roles[role].codex.model.resolved, 'opus-x-low', `profile ${role}`);
      assert.equal(profJson.roles[role].codex.effort.resolved, 'low', `profile ${role}`);
    }
    assert.ok(profText.stdout.includes('Основной исполнитель: семья Antigravity из личного профиля, модель opus-x-low из личного профиля, глубина low из личного профиля'), profText.stdout);
    assert.ok(profText.stdout.includes('Ревьюер кода: семья Antigravity из личного профиля, модель opus-x-low из личного профиля, глубина low из личного профиля'), profText.stdout);

    // Exact opus in Antigravity from profile still rejects in settings-show; codex still rejects opus-x-low prefix.
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'p', previous: null,
      profiles: { p: { roles: { 'worker-default': { engine: 'antigravity', model: 'opus' } } } },
    }));
    assert.equal(JSON.parse(run('--config', repoFile, '--json').stdout).roles['worker-default'].codex.error, 'worker-default (opus): модель другой семьи, выбран Antigravity');

    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'p', previous: null,
      profiles: { p: { roles: { 'worker-default': { engine: 'codex', model: 'opus-x-low' } } } },
    }));
    assert.equal(JSON.parse(run('--config', repoFile, '--json').stdout).roles['worker-default'].codex.error, 'worker-default (opus-x-low): модель другой семьи, выбран Codex');
  } finally {
    if (prevProfile === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
    else process.env.MONO_MODEL_PROFILES_FILE = prevProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1478 r1: broken product worker-default alias with profile fix, without profile, and with broken review', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-1478-r1-'));
  const home = path.join(dir, 'home');
  const repo = path.join(dir, 'repo');
  const profileFile = path.join(dir, 'model-profiles.json');
  const prevProfile = process.env.MONO_MODEL_PROFILES_FILE;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const env = {
    ...process.env, HOME: home, MONO_HOST: 'cli', MONO_MODEL_PROFILES_FILE: profileFile,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' }).stdout.trim();
  const runScript = (script, ...args) => script === 'settings-show.mjs'
    ? showWithEnv(env, ...args)
    : spawnSync(process.execPath, [path.join(own, 'scripts', script), ...args], { cwd: own, env, encoding: 'utf8' });
  const base = { schemaVersion: 1, projectName: 'Fixture 1478 R1', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
  const file = path.join(repo, '.agents', 'mono.config.json');
  const commitCfg = cfg => {
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'cfg');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  try {
    process.env.MONO_MODEL_PROFILES_FILE = profileFile;

    // Case 1: Product has worker-default = codex + claude-latest, personal profile fixes worker-default = codex + gpt-latest.
    // Real resolveWorkerPins and resolveReviewRoles succeed; settings-show (text & --json) and model-profiles show must show both review models and their sources.
    const brokenWorkerCfg = { ...base, models: { roles: { 'worker-default': { engine: 'codex', model: 'claude-latest' } } } };
    const baseSha1 = commitCfg(brokenWorkerCfg);
    fs.writeFileSync(profileFile, JSON.stringify({
      active: 'fix', previous: null,
      profiles: { fix: { roles: { 'worker-default': { engine: 'codex', model: 'gpt-latest' } } } },
    }));
    const { config: reviewCfg1 } = runtime.layPersonalRoles({ raw: brokenWorkerCfg, merged: brokenWorkerCfg }, { 'worker-default': { engine: 'codex', model: 'gpt-latest' } }, own);
    const rev1 = {
      'code-review': runtime.resolveRole('code-review', reviewCfg1, { packRoot: own }),
      'code-review-checker': runtime.resolveRole('code-review-checker', reviewCfg1, { packRoot: own }),
    };
    assert.equal(rev1['code-review'].model, model('code-review', 'claude'));
    assert.equal(rev1['code-review-checker'].model, model('code-review-checker', 'gpt'));

    const text1 = runScript('settings-show.mjs', '--config', file);
    const json1 = runScript('settings-show.mjs', '--config', file, '--json');
    const view1 = JSON.parse(json1.stdout);
    for (const role of ['worker-default', 'code-review', 'code-review-checker']) {
      assert.equal(view1.roles[role].codex.error, undefined, `case1 ${role} json error`);
    }
    assert.equal(view1.roles['code-review'].codex.model.resolved, rev1['code-review'].model);
    assert.equal(view1.roles['code-review'].codex.model.source, 'pack');
    assert.equal(view1.roles['code-review-checker'].codex.model.resolved, rev1['code-review-checker'].model);
    assert.equal(view1.roles['code-review-checker'].codex.model.source, 'pack');
    assert.ok(text1.stdout.includes(`Ревьюер кода: ${rev1['code-review'].model}, глубина ${rev1['code-review'].effort}, следует за паком`), text1.stdout);
    assert.ok(text1.stdout.includes(`Проверяющий находок ревью: ${rev1['code-review-checker'].model}, глубина ${rev1['code-review-checker'].effort}, следует за паком`), text1.stdout);
    const prof1 = runScript('model-profiles.mjs', 'show', '--host', 'claude-code', '--config', file);
    assert.equal(prof1.status, 0, prof1.stderr);
    assert.ok(prof1.stdout.includes(`- Ревьюер кода: ${rev1['code-review'].model}, глубина ${rev1['code-review'].effort}, следует за паком`), prof1.stdout);
    assert.ok(prof1.stdout.includes(`- Проверяющий находок ревью: ${rev1['code-review-checker'].model}, глубина ${rev1['code-review-checker'].effort}, следует за паком`), prof1.stdout);

    // Case 2: Same broken product worker-default without profile.
    // settings-show does not hide worker-default's refusal and names worker-default.
    fs.rmSync(profileFile, { force: true });
    let realRevErr2 = null;
    try { runtime.resolveRole('code-review', brokenWorkerCfg, { packRoot: own }); } catch (err) { realRevErr2 = err.message; }
    assert.match(realRevErr2 ?? '', /worker-default: claude-latest names the claude family; engine codex is another family/);
    const text2 = runScript('settings-show.mjs', '--config', file);
    const view2 = JSON.parse(runScript('settings-show.mjs', '--config', file, '--json').stdout);
    assert.equal(view2.roles['worker-default'].codex.error, realRevErr2);
    assert.equal(view2.roles['code-review'].codex.error, realRevErr2);
    assert.equal(view2.roles['code-review-checker'].codex.error, realRevErr2);
    assert.match(text2.stdout, /^Основной исполнитель: ошибка: models: worker-default: claude-latest/m);
    assert.match(text2.stdout, /^Ревьюер кода: ошибка: models: worker-default: claude-latest/m);

    // Case 3: Broken product worker-default alias PLUS broken code-review (antigravity + opus), no profile.
    // Review rows show review's own error (not masked by worker-default), while worker-default keeps its own error.
    const bothBrokenCfg = {
      ...base,
      models: {
        roles: {
          'worker-default': { engine: 'codex', model: 'claude-latest' },
          'code-review': { engine: 'antigravity', model: 'opus' },
        },
      },
    };
    commitCfg(bothBrokenCfg);
    const ownRevErr3 = 'code-review (opus): модель другой семьи, выбран Antigravity';
    assert.throws(() => agentRoute({ role: 'code-review', file }), /code-review.*другой семьи|worker-default: claude-latest/);
    const text3 = runScript('settings-show.mjs', '--config', file);
    const view3 = JSON.parse(runScript('settings-show.mjs', '--config', file, '--json').stdout);
    assert.equal(view3.roles['code-review'].codex.error, ownRevErr3);
    assert.equal(view3.roles['code-review-checker'].codex.error, ownRevErr3);
    assert.match(view3.roles['worker-default'].codex.error ?? '', /worker-default: claude-latest/);
    assert.ok(text3.stdout.includes(`Ревьюер кода: ошибка: ${ownRevErr3}`), text3.stdout);
    assert.match(text3.stdout, /^Основной исполнитель: ошибка: models: worker-default: claude-latest/m);
  } finally {
    if (prevProfile === undefined) delete process.env.MONO_MODEL_PROFILES_FILE;
    else process.env.MONO_MODEL_PROFILES_FILE = prevProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MONO-1548 r1: empty CODEX_HOME redacts auth.json, Cyrillic-adjacent tokens redact, legacy .mono-agent-workflow paths normalize, numeric design.parts match JS order, and hints name bin/mono settings show', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-1548-r1-'));
  try {
    const home = path.join(dir, 'home');
    const codexDir = path.join(home, '.codex');
    const realMono = path.join(home, '.mono');
    const oldMono = path.join(home, '.mono-agent-workflow');
    const repo = path.join(realMono, 'product');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.symlinkSync('.mono', oldMono);

    const authSecret = ['codex', 'Auth', 'Secret987654321'].join('_');
    const ghSecret = ['ghp', '_', 'fixture0123456789abcdef0123456789'].join('');
    fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: authSecret }));
    fs.writeFileSync(path.join(realMono, 'model-profiles.json'), '{broken');

    const cfg = {
      schemaVersion: 1, projectName: 'Fixture R1', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
      design: { tool: 'paper', parts: { ios: { path: './ios' }, 2: { path: './2' }, 1: { path: './1' } } },
      qa: {
        mode: 'terminal', install: [], start: 'node fixture',
        ready: { command: 'pwd', identity: 'fixture' },
        data: { source: 'synthetic', description: `секрет${ghSecret} и ${authSecret}` },
        forbiddenActions: ['No publication'],
      },
    };
    const canonicalFile = path.join(repo, '.agents', 'mono.config.json');
    fs.writeFileSync(canonicalFile, JSON.stringify(cfg, null, 2));
    const oldRepo = path.join(oldMono, 'product');
    const oldFile = path.join(oldRepo, '.agents', 'mono.config.json');

    const env = { ...process.env, HOME: home, CODEX_HOME: '', MONO_WORKFLOW_STATE_ROOT: oldMono, MONO_HOST: 'cli' };
    delete env.MONO_MODEL_PROFILES_FILE;

    for (const [label, args] of [['--repo', ['--repo', oldRepo]], ['--config', ['--config', oldFile]]]) {
      const txt = showWithEnv(env, ...args);
      const jsOut = showWithEnv(env, ...args, '--json');
      assert.equal(txt.status, 0, `${label} text: ${txt.stderr}`);
      assert.equal(jsOut.status, 0, `${label} json: ${jsOut.stderr}`);

      // 1. Secrets from $HOME/.codex/auth.json (with CODEX_HOME="") and Cyrillic-attached ghp_ token redacted in both forms.
      const combined = txt.stdout + txt.stderr + jsOut.stdout + jsOut.stderr;
      assert.ok(!combined.includes(authSecret), `${label}: auth.json secret leaked`);
      assert.ok(!combined.includes(ghSecret), `${label}: Cyrillic-adjacent ghp_ token leaked`);
      const parsed = JSON.parse(jsOut.stdout);
      const qaRow = parsed.values.find(row => row.key === 'qa.recipe');
      assert.equal(qaRow.value.data.description, 'секрет[REDACTED] и [REDACTED]');

      // 3. Legacy ~/.mono-agent-workflow normalized to ~/.mono in file, first text line, and profile diagnostic.
      assert.equal(parsed.file, canonicalFile, `${label}: parsed.file`);
      assert.ok(txt.stdout.startsWith(`Настройки продукта: ${canonicalFile} `), `${label}: first line (${txt.stdout.split('\n')[0]})`);
      assert.ok(parsed.profile.problem.includes(path.join(realMono, 'model-profiles.json')), `${label}: profile problem`);
      assert.ok(!txt.stdout.includes('.mono-agent-workflow'), `${label}: old path leaked in text`);
      assert.ok(!jsOut.stdout.includes('.mono-agent-workflow'), `${label}: old path leaked in json`);

      // 4. Numeric design.parts keys (1, 2, ios) match JS Object.entries order and settingsView/renderText.
      const partKeys = parsed.values.filter(row => row.key.startsWith('design.parts.')).map(row => row.key);
      assert.deepEqual(partKeys, ['design.parts.1.path', 'design.parts.2.path', 'design.parts.ios.path'], `${label}: design.parts order`);
    }

    // 2. Hints in project-config.mjs --print and model-profiles.mjs point to bin/mono settings show.
    const printed = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--print'], { cwd: own, encoding: 'utf8' });
    assert.equal(printed.status, 0, printed.stderr);
    assert.ok(printed.stderr.includes(`bin/mono settings show --repo ${repo}`), printed.stderr);
    assert.doesNotMatch(printed.stderr, /settings-show\.mjs/);

    const badCfg = path.join(dir, 'bad-role.json');
    fs.writeFileSync(badCfg, JSON.stringify({ ...cfg, models: { roles: { 'stage-idea': { model: 'bad model with space' } } } }));
    const mpHint = spawnSync(process.execPath, ['scripts/model-profiles.mjs', 'show', '--host', 'claude-code', '--config', badCfg], {
      cwd: own, env: { ...process.env, MONO_MODEL_PROFILES_FILE: path.join(dir, 'absent.json'), MONO_HOST: 'cli' }, encoding: 'utf8',
    });
    assert.equal(mpHint.status, 0, mpHint.stderr);
    assert.ok(mpHint.stdout.includes(`bin/mono settings show --config ${badCfg}`), mpHint.stdout);
    assert.doesNotMatch(mpHint.stdout + mpHint.stderr, /settings-show\.mjs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

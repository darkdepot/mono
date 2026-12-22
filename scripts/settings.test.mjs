// MONO-545: the settings reader over the pack's defaults file. Product-shaped configs here are synthetic: the same
// fields as the four products' files, with fixture names and ids, and model names taken from the defaults file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import * as runtime from './runtime.mjs';
import { packDefaults, readSettings, deprecatedFields, isOldShape, writeChoice, resolveAliases, CHOICES_FILE, CONFIG_FILE } from './settings.mjs';
import { legacyOffers, rewritePlan } from './settings-check.mjs';
import { settingsView } from './settings-show.mjs';
import { copyDesignSnapshot } from './orchestrator/design-snapshot.mjs';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname;
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname;

const defaults = packDefaults();
const model = (role, family) => defaults.models.roles[role][family].model;
const owner = '00000000-0000-4000-8000-000000000001';
const decision = 'https://linear.app/fixture/issue/FIX-1#comment-1';
// The old shape every product carries today (S1), plus the product-specific blocks of each.
const base = name => ({
  schemaVersion: 1, projectName: name, linearTeam: name, languages: { linear: 'Russian', repo: 'English' }, artifactRoots: [],
  workflows: { implementation: null, ship: 'gstack ship', documentation: null, reviewFeedback: 'compound-engineering:ce-resolve-pr-feedback' },
  prerequisites: { autoreviewHelper: true },
});
const pairings = config => ['autoreview', 'code-review'].flatMap(reviewerRole => runtime.requiredPairings(config, { reviewerRole }))
  .map(pair => ({ ...pair, linearDecision: decision, by: 'fixture', date: '2026-11-27' }));
const productShapes = {
  // Zeni shape: delivery windows from before MONO-505, a QA recipe, deploy targets, role overrides and a pairing record.
  zeniShape: {
    ...base('Fixture Mobile'), workflows: { ...base('x').workflows, deploy: 'fixture deploy text' }, deployApproval: 'risky-only',
    issueOnlyLane: { enabled: true, ownerPrincipal: owner }, landing: { serialPaths: ['VERSION', 'CHANGELOG.md'] },
    qa: { mode: 'mobile', install: ['node fixture install'], start: 'FIXTURE_PORT=$QA_PORT node fixture start', ready: { command: 'node fixture ready', identity: 'node fixture identity' },
      data: { source: 'synthetic', description: 'Synthetic fixture accounts only' }, forbiddenActions: ['Do not touch real data'] },
    orchestration: { delivery: { collectionTimeoutSec: 4500, confirmationTimeoutSec: 5400, evidenceLimitSec: 6000 } },
    deploy: { targets: [{ kind: 'none', paths: ['mobile/**'], reason: 'fixture' }] },
    models: {
      roles: {
        'worker-default': { model: model('worker-default', 'gpt'), effort: 'high' },
        'worker-complex': { model: model('second-voice', 'gpt'), effort: 'xhigh' },
        'idea-helper': { engine: 'codex', model: model('idea-helper', 'gpt'), effort: 'high' },
      },
    },
  },
  // Red shape: the smallest old file.
  redShape: { ...base('Fixture Skills'), workflows: { ...base('x').workflows, ship: null, reviewFeedback: null, deploy: 'fixture merge text' }, deployApproval: 'always' },
  // CallCatch shape: transport, attempt cap, landing with fragments, deploy command and workflows.qa text.
  callcatchShape: {
    ...base('Fixture Desktop'), artifactRoots: ['docs/fixture'], workflows: { ...base('x').workflows, deploy: 'fixture install text', qa: 'fixture qa text' }, deployApproval: 'risky-only',
    orchestration: { transport: 'codex-cli', maxParallelWorkers: 2, delivery: { attemptCap: 4 } },
    landing: { serialPaths: ['CHANGELOG.md'], changelog: { fragmentDir: 'changelog.d', target: 'CHANGELOG.md', heading: '## [Unreleased]' }, validation: { check: 'build-test', timeoutSec: 1800 }, install: 'per-merge' },
    issueOnlyLane: { enabled: true, ownerPrincipal: owner }, deploy: { targets: [{ kind: 'local', command: 'node fixture install', check: 'node fixture health' }] },
  },
  // Mono shape: host verification, legacy reviewer override with its pairing, QA with skills and the switch off.
  monoShape: {
    ...base('Fixture Pack'), artifactRoots: ['plans'], deploy: { targets: [{ kind: 'pack' }] },
    orchestration: { transport: 'codex-cli', maxParallelWorkers: 3, delivery: { evidenceLimitSec: 5400, hostVerification: true } },
    issueOnlyLane: { enabled: true, ownerPrincipal: owner },
    models: { roles: { autoreview: { engine: 'codex', model: model('code-review', 'gpt'), effortByRisk: defaults.models.roles.autoreview.claude.effortByRisk } } },
    qa: { mode: 'terminal', install: [], start: 'node fixture verify', ready: { command: 'pwd', identity: 'fixture copy' }, data: { source: 'synthetic', description: 'fixtures only' },
      forbiddenActions: ['No publication'], beforeMerge: false },
  },
};
for (const name of ['zeniShape', 'monoShape']) productShapes[name].models.pairingAccepted = pairings(productShapes[name]);

test('MONO-580 keeps the byte representation of existing Mono routes, fingerprints and attempt pins', t => {
  const baseline = JSON.parse(fs.readFileSync(new URL('./test-fixtures/mono-580-model-routes.json', import.meta.url)));
  const config = JSON.parse(fs.readFileSync(new URL('./test-fixtures/mono-580-source-config.json', import.meta.url), 'utf8'));
  const oldRoles = JSON.parse(fs.readFileSync(new URL('./test-fixtures/mono-580-source-settings-defaults.json', import.meta.url), 'utf8')).models.roles;
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-580-routes-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
  git('init', '-q');
  fs.mkdirSync(path.join(repo, '.agents'));
  for (const [name, overrides] of Object.entries({
    mono: {},
    legacyWorker: { 'worker-claude': { transport: 'claude-cli', model: oldRoles['worker-claude'].claude.model, effort: 'medium' } },
    kimi: { autoreview: { engine: 'kimi', model: 'example-kimi', effortByRisk: Object.fromEntries(runtime.RISK_KEYS.map(risk => [risk, 'on'])) } },
    pi: { autoreview: { engine: 'pi', model: 'example-pi', effortByRisk: Object.fromEntries(runtime.RISK_KEYS.map(risk => [risk, 'high'])) } },
  })) {
    const main = { ...config, models: { ...config.models, roles: { ...config.models.roles, ...overrides } } };
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(main));
    git('add', '.');
    git('commit', '-qm', name);
    const base = git('rev-parse', 'HEAD');
    const routes = ['codex', 'claude-code'].map(host => Object.keys(oldRoles).sort().map(role => runtime.resolveRole(role, main, { host })));
    const pins = [];
    for (const choices of [false, true]) for (const legacyReviewer of [false, true]) {
      for (const role of ['worker-default', 'worker-complex', 'worker-claude', 'second-voice']) {
        const pin = runtime.resolveModelRoutes(repo, base, role, { choices, legacyReviewer });
        assert.equal(pin.base, base);
        pins.push({ ...pin, base: '<fixture commit>' });
      }
    }
    assert.equal(sha(routes), baseline.hashes[name].routes, `${name} routes`);
    assert.equal(sha(pins), baseline.hashes[name].pins, `${name} pins`);
  }
});

const stages = ['idea', 'research', 'discovery', 'design', 'tech-evaluation', 'handoff'].map(stage => `stage-${stage}`);
test('MONO-580 resolves each selectable role on both U14 families and keeps the orchestrator on Claude', () => {
  const opus = ['claude', 'opus', '5', '5'].join('-');
  const packGpt = model('worker-default', 'gpt');
  const expected = {
    'second-voice': [opus, packGpt, 'high', 'high'],
    'worker-default': [opus, packGpt, 'high', 'high'],
    'worker-complex': [opus, packGpt, 'xhigh', 'xhigh'],
    'idea-helper': [opus, packGpt, 'high', 'high'],
    scout: ['sonnet', packGpt, 'medium', 'high'],
    qa: [opus, packGpt, 'high', 'high'],
    'code-review': [opus, packGpt, 'high', 'high'],
    'code-review-checker': [opus, packGpt, 'high', 'high'],
    ...Object.fromEntries(stages.map(role => [role, [opus, packGpt, 'high', 'high']])),
  };
  const selectable = Object.keys(defaults.models.roles).filter(role =>
    !defaults.models.roles[role].legacyFor && !['orchestrator', 'autoreview'].includes(role));
  assert.deepEqual(selectable.sort(), Object.keys(expected).sort());
  for (const [role, [claude, gpt, claudeEffort, gptEffort]] of Object.entries(expected)) {
    for (const [family, engine, model, effort] of [['claude', 'claude', claude, claudeEffort], ['gpt', 'codex', gpt, gptEffort]]) {
      const roles = { [role]: { model: `${family}-latest` } };
      const opposite = family === 'claude' ? 'gpt-latest' : 'claude-latest';
      if (role === 'code-review') roles['code-review-checker'] = { model: opposite };
      if (role === 'code-review-checker') roles['code-review'] = { model: opposite };
      for (const host of ['claude-code', 'codex']) {
        const config = { models: { roles } };
        const route = runtime.resolveRole(role, config, { host });
        assert.deepEqual([route.engine, route.model, route.effort], [engine, model, effort], `${role} on ${host}`);
      }
    }
  }
  for (const host of ['claude-code', 'codex']) {
    for (const role of stages) {
      const { engine, model, effort } = runtime.resolveRole(role, {}, { host });
      assert.deepEqual([engine, model, effort], ['claude', opus, 'high']);
    }
    assert.equal(runtime.resolveRole('orchestrator', {}, { host }).engine, 'claude');
    for (const override of [{ model: 'gpt-latest' }, { engine: 'codex', model: packGpt }]) {
      assert.throws(() => runtime.resolveRole('orchestrator', { models: { roles: { orchestrator: override } } }, { host }), /orchestrator/);
    }
  }
});

test('legacy choices supply Claude models while Second Voice defaults to the opposite family of each host', () => {
  const config = { models: { roles: {
    'worker-claude': { model: defaults.models.legacyNames['worker-claude'].claude[0], effort: 'medium' },
    'second-voice-alt': { model: defaults.models.legacyNames['second-voice-alt'].claude[0] },
  } } };
  const roles = config.models.roles;
  assert.deepEqual(legacyOffers(config), []);
  const voice = host => runtime.resolveRole('second-voice', config, { host });
  assert.equal(voice('claude-code').engine, 'codex');
  assert.equal(voice('claude-code').model, model('second-voice', 'gpt'));
  assert.equal(voice('codex').engine, 'claude');
  assert.equal(voice('codex').model, roles['second-voice-alt'].model);
  assert.equal(runtime.resolveRole('worker-default', config).engine, 'codex');
  assert.equal(runtime.resolveRole('worker-claude', config).effort, 'medium');
  roles['worker-default'] = { engine: 'claude' };
  assert.equal(runtime.resolveRole('worker-default', config).model, roles['worker-claude'].model);
  roles['worker-default'].model = roles['worker-claude'].model;
  assert.equal(rewritePlan(config, null).standard.some(({ role }) => role === 'worker-default'), false);
  delete roles['worker-default'].model;
  roles['worker-claude'].model = 'claude-latest';
  const view = settingsView({ config, choices: null }).roles['worker-default'].codex;
  assert.deepEqual([view.model.source, view.model.alias], ['pack', 'claude-latest']);
  roles['worker-default'].model = 'claude-latest';
  assert.equal(runtime.resolveRole('worker-default', config).model, model('worker-default', 'claude'));
  roles['second-voice'] = { model: model('second-voice', 'gpt') };
  assert.equal(voice('codex').engine, 'codex');
});

test('MONO-602 preserves Claude family for exact Claude model names on Second Voice on host Codex', () => {
  const voice = (override, host = 'codex', extraRoles = {}) =>
    runtime.resolveRole('second-voice', { models: { roles: { ...extraRoles, 'second-voice': override } } }, { host });
  const claudeNames = [
    model('second-voice', 'claude'),
    defaults.models.legacyNames['second-voice-alt'].claude[0],
    'sonnet',
    'claude-fixture-custom',
  ];
  for (const name of claudeNames) {
    const route = voice({ model: name }, 'codex');
    assert.equal(route.engine, 'claude', name);
    assert.equal(route.model, name);
    assert.deepEqual(route.provider, { id: 'anthropic', endpoint: null });
    assert.equal(route.credentialEnv, null);
  }
  const anthropic = { id: 'anthropic', endpoint: null, credentialEnv: null };
  const openai = { id: 'openai', endpoint: null, credentialEnv: null };
  assert.equal(voice({ model: claudeNames[0], provider: anthropic }, 'codex').engine, 'claude');
  const providerOnly = voice({ provider: anthropic }, 'codex', { 'second-voice-alt': { model: claudeNames[1] } });
  assert.deepEqual([providerOnly.engine, providerOnly.model], ['claude', claudeNames[1]]);
  // Contradictory model/provider combinations fail instead of flipping engine.
  assert.throws(() => voice({ model: claudeNames[0], provider: openai }, 'codex'), /second-voice/);
  assert.throws(() => voice({ model: model('second-voice', 'gpt'), provider: anthropic }, 'codex'), /second-voice/);
  // Legacy GPT overrides without engine still resolve to codex on both hosts.
  assert.equal(voice({ model: model('second-voice', 'gpt') }, 'codex').engine, 'codex');
  assert.equal(voice({ provider: openai }, 'codex').engine, 'codex');
  // Explicit engine override still takes precedence, and claude-code keeps its codex default without engine.
  assert.equal(voice({ engine: 'codex', model: claudeNames[0] }, 'codex').engine, 'codex');
  assert.equal(voice({ model: claudeNames[0] }, 'claude-code').engine, 'codex');
});

test('the reader gives the four product shapes the same result as the existing exports', () => {
  for (const [name, config] of Object.entries(productShapes)) {
    const settings = readSettings({ config, overlay: false });
    assert.deepEqual(settings.errors, [], name);
    assert.equal(settings.shape, 'old', name);
    for (const host of ['claude-code', 'codex']) for (const role of Object.keys(defaults.models.roles)) {
      const { fingerprint, ...route } = runtime.resolveRole(role, config, { host });
      assert.deepEqual(settings.effective.models[host][role], route, `${name} ${host} ${role}`);
    }
    assert.deepEqual(settings.effective.delivery, runtime.deliveryConfig(config), name);
    assert.deepEqual(settings.effective.reviewBots, runtime.shipBotChecks(config), name);
    assert.deepEqual(settings.effective.landing, runtime.validateLanding(config), name);
  }
  // The defaults themselves: delivery timings and Ship bots come from the defaults file.
  assert.deepEqual(runtime.deliveryConfig({}), defaults.delivery);
  assert.deepEqual(runtime.shipBotChecks({}), defaults.reviewBots.ship);
  const mono = readSettings({ config: productShapes.monoShape, overlay: false });
  assert.equal(mono.sources['delivery.evidenceLimitSec'], 'product');
  assert.equal(mono.sources['delivery.pollSec'], 'pack');
  assert.equal(mono.sources['models.codex.autoreview.model'], 'product');
  assert.equal(mono.sources['models.codex.worker-default.model'], 'pack');
  assert.equal(mono.effective.qa.beforeMerge, false);
});

test('BASE reads keep the raw main file: baseModelConfig, pins and fingerprints ignore the choices file', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-base-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(repo, '.agents'));
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(productShapes.zeniShape, null, 2) + '\n');
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'main');
    const before = git('rev-parse', 'HEAD'), pinsBefore = runtime.resolveModelRoutes(repo, before, 'worker-default');
    const choice = { models: { roles: { 'worker-default': { model: 'gpt-latest' } } }, design: { tool: 'figma' } };
    fs.writeFileSync(path.join(repo, CHOICES_FILE), JSON.stringify(choice));
    git('add', '.'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'choices');
    const after = git('rev-parse', 'HEAD');
    assert.deepEqual(runtime.baseModelConfig(repo, after), productShapes.zeniShape);
    assert.deepEqual(runtime.resolveModelRoutes(repo, after, 'worker-default'), { ...pinsBefore, base: after });
    // The reader at the same base overlays the choices; the raw stays the main file.
    const settings = readSettings({ worktree: repo, base: after });
    assert.deepEqual(settings.raw, productShapes.zeniShape);
    assert.equal(settings.effective.design.tool, 'figma');
    assert.equal(settings.sources['design.tool'], 'product');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('aliases follow the pack model of the role and family; the family is the product\'s', () => {
  const config = { models: { roles: { 'worker-default': { model: 'gpt-latest' }, qa: { model: 'claude-latest', effort: 'medium' }, scout: { model: 'gpt-latest' } } } };
  const settings = readSettings({ config, overlay: false });
  assert.deepEqual(settings.errors, []);
  assert.equal(settings.effective.models.codex['worker-default'].model, model('worker-default', 'gpt'));
  assert.equal(settings.effective.models.codex['worker-default'].effort, defaults.models.roles['worker-default'].gpt.effort);
  assert.equal(settings.effective.models.codex.qa.effort, 'medium');
  // A scout alias names the GPT family even on the Claude Code host.
  assert.equal(settings.effective.models['claude-code'].scout.engine, 'codex');
  assert.equal(settings.effective.models['claude-code'].scout.model, model('scout', 'gpt'));
  assert.equal(settings.sources['models.codex.worker-default.engine'], 'product');
  assert.equal(settings.sources['models.codex.worker-default.model'], 'pack');
  assert.equal(settings.sources['models.codex.worker-default.effort'], 'pack');
  assert.throws(() => resolveAliases({ models: { roles: { 'worker-default': { engine: 'claude', model: 'gpt-latest' } } } }), /another family/);
  assert.throws(() => resolveAliases({ models: { roles: { 'orchestrator': { model: 'gpt-latest' } } } }), /no gpt model/);
});

test('deprecated fields warn once each through the config check; pairing records and the lane switch stay quiet', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-deprecated-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const config = structuredClone(productShapes.monoShape);
    Object.assign(config, { deployApproval: 'risky-only' });
    config.workflows = { ...config.workflows, deploy: 'text', qa: 'text' };
    config.orchestration.delivery = { ...config.orchestration.delivery, attemptCap: 4, collectionTimeoutSec: 1, confirmationTimeoutSec: 1 };
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(config));
    const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const warnings = result.stdout.split('\n').filter(line => line.startsWith('Warning: '));
    const expected = [...defaults.deprecatedFields.warn, ...defaults.deprecatedFields.humanText];
    assert.deepEqual(warnings.map(line => line.split(' ')[1]).sort(), [...expected].sort());
    for (const field of defaults.deprecatedFields.silent) assert.doesNotMatch(result.stdout, new RegExp(field.replace('.', '\\.')));
    assert.deepEqual(deprecatedFields(config).map(entry => entry.field).sort(), [...expected, ...defaults.deprecatedFields.silent].sort());
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a new product gets a minimal file of explicit choices that passes the check in the new shape', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-new-'));
  try {
    const write = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--project-name', 'Fixture New', '--write'], { encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    const config = JSON.parse(fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8'));
    assert.deepEqual(Object.keys(config), ['schemaVersion', 'projectName', 'linearTeam', 'languages']);
    assert.equal(isOldShape(config), false);
    const check = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.doesNotMatch(check.stdout, /Warning/);
    // design.tool figma is accepted ahead of the Figma stage (U17).
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ ...config, design: { tool: 'figma' } }));
    assert.equal(spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' }).status, 0);
    // An alias naming one family with an engine of the other fails the check.
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify({ ...config, models: { roles: { 'worker-default': { engine: 'claude', model: 'gpt-latest' } } } }));
    const alias = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
    assert.equal(alias.status, 1); assert.match(alias.stderr, /worker-default: gpt-latest names the gpt family; engine claude is another family/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a choice goes to the choices file while the main file is old, to the main file once it is new, and concurrent writers keep both', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-choice-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
    fs.writeFileSync(main, JSON.stringify(productShapes.redShape, null, 2) + '\n');
    const bytes = fs.readFileSync(main);
    const run = set => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', set], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = '';
      child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
      child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(err)));
    });
    const written = await Promise.all([run('design.tool="figma"'), run('orchestration.ship.botChecks=[]'), run(`models.roles.worker-default.model=${JSON.stringify(model('worker-default', 'gpt'))}`)]);
    assert.deepEqual(written, [choices, choices, choices]);
    assert.deepEqual(fs.readFileSync(main), bytes);
    const saved = JSON.parse(fs.readFileSync(choices, 'utf8'));
    assert.equal(saved.design.tool, 'figma'); assert.deepEqual(saved.orchestration.ship.botChecks, []); assert.equal(saved.models.roles['worker-default'].model, model('worker-default', 'gpt'));
    const settings = readSettings({ file: main });
    assert.equal(settings.effective.design.tool, 'figma');
    assert.deepEqual(settings.effective.reviewBots, []);
    assert.equal(settings.effective.models.codex['worker-default'].model, model('worker-default', 'gpt'));
    assert.deepEqual(readSettings({ file: main, overlay: false }).effective.design, { tool: null });
    // The config check covers main and choices together.
    assert.equal(spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' }).status, 0);
    // A new-shape main file takes the choice itself.
    fs.rmSync(choices);
    fs.writeFileSync(main, JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } }));
    assert.equal(writeChoice(repo, { 'design.tool': 'wonder' }), main);
    assert.equal(JSON.parse(fs.readFileSync(main, 'utf8')).design.tool, 'wonder');
    assert.equal(fs.existsSync(choices), false);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('the scout helper takes the product scout override on the Claude Code host', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-scout-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const file = path.join(repo, CONFIG_FILE);
    fs.writeFileSync(file, JSON.stringify({ models: { roles: { scout: { model: 'haiku', effort: 'low' } } } }));
    const result = spawnSync(process.execPath, ['scripts/idea-gate.mjs', 'helper', '--host', 'claude-code', '--config', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const route = JSON.parse(result.stdout);
    assert.equal(route.model, 'haiku'); assert.equal(route.effort, 'low'); assert.equal(route.engine, 'claude');
    const { fingerprint, ...expected } = runtime.resolveRole('scout', JSON.parse(fs.readFileSync(file, 'utf8')), { host: 'claude-code' });
    assert.deepEqual(route, { ...expected, fingerprint });
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a Design record with tool=figma passes the design gate and the worker design snapshot (U17)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-figma-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  try {
    const project = '11111111-1111-1111-1111-111111111111', recordId = '44444444-4444-4444-4444-444444444444';
    const images = '0e66fc587d5356f31cdfea5131276c0d91a3fb207004689e65920d7c964e5b73';
    const source = path.join(root, 'source'), target = path.join(root, 'snapshot'), repo = path.join(root, 'product'), dump = path.join(source, 'design-input');
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(new URL('./fixtures/design-gate/valid/', import.meta.url), dump, { recursive: true });
    const comments = path.join(dump, 'comments-1.json');
    const text = fs.readFileSync(comments, 'utf8');
    assert.match(text, /paper=https:\/\/app\.paper\.design\/file\/demo/);
    fs.writeFileSync(comments, text.replace('paper=https://app.paper.design/file/demo', 'canvas=https://www.figma.com/design/FixtureKey0000000000000/Fixture-design?node-id=0-1 tool=figma'));
    const directory = path.join(root, '.mono-agent-workflow/design/demo-product');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'memory.md'), `Репозиторий: ${repo}\n`);
    fs.cpSync(path.join(dump, 'approved'), path.join(directory, 'approved', project), { recursive: true });
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    const config = path.join(repo, CONFIG_FILE);
    fs.writeFileSync(config, JSON.stringify({ projectName: 'Demo Product', design: { tool: 'figma' } }));
    fs.writeFileSync(path.join(source, 'design.json'), JSON.stringify({ issue: 'MONO-999', recordId, images, dump: 'design-input' }));
    const body = `# Прочитать сначала\nДизайн: запись mono-design ${recordId}, images ${images}\n\n# Снимок контекста\nПравило.\n`;
    const result = copyDesignSnapshot(source, target, 'MONO-999', body, config, project);
    assert.equal(result.recordId, recordId);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the comparison command reports same for one pack and a difference when the defaults change', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-compare-'));
  try {
    const files = Object.entries(productShapes).map(([name, config]) => {
      const file = path.join(scratch, `${name}.json`); fs.writeFileSync(file, JSON.stringify(config)); return file;
    });
    const own = path.resolve(import.meta.dirname, '..');
    const same = spawnSync(process.execPath, ['scripts/settings-compare.mjs', '--old', own, '--json', ...files], { encoding: 'utf8' });
    assert.equal(same.status, 0, same.stderr);
    const rows = JSON.parse(same.stdout);
    assert.equal(rows.length, 4);
    for (const row of rows) { assert.equal(row.same, true); assert.match(row.sha256, /^[a-f0-9]{64}$/); }
    const changed = path.join(scratch, 'pack');
    for (const name of ['scripts', 'references']) fs.cpSync(path.join(own, name), path.join(changed, name), { recursive: true });
    fs.copyFileSync(path.join(own, 'VERSION'), path.join(changed, 'VERSION'));
    const file = path.join(changed, 'scripts/settings-defaults.json'), edited = JSON.parse(fs.readFileSync(file, 'utf8'));
    edited.delivery.pollSec = 11;
    fs.writeFileSync(file, JSON.stringify(edited));
    const differs = spawnSync(process.execPath, ['scripts/settings-compare.mjs', '--old', changed, '--json', files[1]], { encoding: 'utf8' });
    assert.equal(differs.status, 1, differs.stderr);
    const [row] = JSON.parse(differs.stdout);
    assert.equal(row.sections.delivery, false);
    assert.equal(row.sections.models, true);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('the choice writer refuses prototype keys, keeps file permissions and keeps writing to an existing choices file', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-guard-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
    fs.writeFileSync(main, JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } }));
    fs.chmodSync(main, 0o600);
    for (const field of ['__proto__.polluted', 'design.constructor.x', 'a..b', '']) assert.throws(() => writeChoice(repo, { [field]: true }), /invalid field|nothing/);
    assert.equal({}.polluted, undefined);
    assert.equal(writeChoice(repo, { 'design.tool': 'wonder' }), main);
    assert.equal(fs.statSync(main).mode & 0o777, 0o600);
    // A choices file left from the old shape still overlays the main file, so later choices go there too.
    fs.writeFileSync(choices, JSON.stringify({ design: { tool: 'figma' } }));
    assert.equal(writeChoice(repo, { 'design.tool': 'paper' }), choices);
    assert.equal(readSettings({ file: main }).effective.design.tool, 'paper');
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('the comparison sees choices and aliases as a difference and refuses two old packs', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-compare-reader-'));
  try {
    const own = path.resolve(import.meta.dirname, '..');
    const legacy = path.join(scratch, 'legacy');
    for (const name of ['scripts', 'references']) fs.cpSync(path.join(own, name), path.join(legacy, name), { recursive: true });
    fs.copyFileSync(path.join(own, 'VERSION'), path.join(legacy, 'VERSION'));
    // A pack without the reader sees the raw file: hide the reader view (resolveAliases) in the copy.
    const reader = path.join(legacy, 'scripts/settings.mjs');
    // The export stays (runtime.mjs imports it since MONO-548) but is empty, as in a pack without the reader view.
    fs.writeFileSync(reader, fs.readFileSync(reader, 'utf8').replace('export function resolveAliases(', 'export const resolveAliases = undefined;\nfunction hiddenResolveAliases('));
    const repo = path.join(scratch, 'product'); fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    const file = path.join(repo, CONFIG_FILE);
    fs.writeFileSync(file, JSON.stringify({ projectName: 'Fixture' }));
    let result = spawnSync(process.execPath, ['scripts/settings-compare.mjs', '--old', legacy, '--json', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    fs.writeFileSync(path.join(repo, CHOICES_FILE), JSON.stringify({ models: { roles: { scout: { model: 'gpt-latest' } } } }));
    result = spawnSync(process.execPath, ['scripts/settings-compare.mjs', '--old', legacy, '--json', file], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout)[0].sections.models, false);
    result = spawnSync(process.execPath, ['scripts/settings-compare.mjs', '--old', legacy, '--old-ref', 'HEAD', file], { encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, /not both/);
    assert.ok(fs.existsSync(legacy));
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('the config check and the launch agree on aliases (MONO-548): the alias passes and launches as the pack model', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-alias-check-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const file = path.join(repo, CONFIG_FILE), check = () => spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
    const minimal = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };
    fs.writeFileSync(file, JSON.stringify({ ...minimal, models: { roles: { 'worker-default': { model: 'gpt-latest' }, 'code-review': { model: 'gpt-latest' } } } }));
    const accepted = check();
    assert.equal(accepted.status, 0, accepted.stderr);
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const named = readSettings({ file, overlay: false }).effective.models.codex['worker-default'].model;
    assert.equal(named, model('worker-default', 'gpt'));
    assert.equal(runtime.resolveRole('worker-default', config).model, named, 'the launch resolves the alias the reader shows');
    // The code reviewer follows its own role's pack model, not the worker's (U3: each role separately).
    assert.equal(runtime.resolveRole('code-review', config).model, model('code-review', 'gpt'));
    // A name equal to the pack's model is pinned by the product: the same route, its own fingerprint input.
    fs.writeFileSync(file, JSON.stringify({ ...minimal, models: { roles: { 'worker-default': { model: named } } } }));
    assert.equal(check().status, 0);
    assert.equal(runtime.resolveRole('worker-default', JSON.parse(fs.readFileSync(file, 'utf8'))).model, named);
    // The orchestrator has no GPT route.
    fs.writeFileSync(file, JSON.stringify({ ...minimal, models: { roles: { orchestrator: { model: 'gpt-latest' } } } }));
    const refused = check();
    assert.equal(refused.status, 1); assert.match(refused.stderr, /orchestrator/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('skills selection reads the product settings with the choices file over them', () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-skills-select-'));
  try {
    const own = path.resolve(import.meta.dirname, '..');
    fs.mkdirSync(path.join(scratch, '.agents'));
    const file = path.join(scratch, CONFIG_FILE);
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' }, workflows: { implementation: null } }));
    const select = () => {
      const request = path.join(scratch, `request-${crypto.randomUUID()}.json`);
      fs.writeFileSync(request, JSON.stringify({ configFile: file, worktree: own, base: 'HEAD', head: 'HEAD', purpose: 'change' }));
      const result = spawnSync(process.execPath, ['scripts/skills-select.mjs', request], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.deepEqual(select().hosts, []);
    // The tester's skills set chosen in the choices file (the main file is old-shape and stays as it is).
    const qa = JSON.parse(fs.readFileSync(path.join(own, '.agents/mono-workflow.config.json'), 'utf8')).qa;
    fs.writeFileSync(path.join(scratch, CHOICES_FILE), JSON.stringify({ qa: { ...qa, skills: { ...qa.skills, perChange: false } } }));
    assert.deepEqual(select().hosts, qa.skills.hosts);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

test('review round 2: runtime signatures, list values, prototype keys in choices, per-role errors, placeholders in deprecated text', () => {
  // The runtime exports keep one argument: mapping over configs still works.
  assert.deepEqual([{}].map(runtime.deliveryConfig), [defaults.delivery]);
  assert.deepEqual([{}].map(runtime.shipBotChecks), [defaults.reviewBots.ship]);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-round2-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
    const minimal = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' }, qa: { install: ['one', 'two'] } };
    fs.writeFileSync(main, JSON.stringify(minimal));
    assert.throws(() => writeChoice(repo, { 'qa.install.0': 'replacement' }), /not an object/);
    assert.deepEqual(JSON.parse(fs.readFileSync(main, 'utf8')).qa.install, ['one', 'two']);
    // A prototype key in the choices file is refused, never merged.
    fs.writeFileSync(choices, '{"__proto__": {"design": {"tool": "figma"}}}');
    assert.throws(() => readSettings({ file: main }), /invalid field/);
    fs.rmSync(choices);
    // A present null keeps the pack's value and its source.
    assert.equal(readSettings({ config: { orchestration: { delivery: { pollSec: null } } }, overlay: false }).sources['delivery.pollSec'], 'pack');
    // Old text with a placeholder in a deprecated field warns, never fails.
    fs.writeFileSync(main, JSON.stringify({ ...minimal, qa: undefined, workflows: { ship: '<old-ship-command>' } }));
    const result = spawnSync(process.execPath, ['scripts/project-config.mjs', '--repo', repo, '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Warning: workflows\.ship is deprecated/);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  // Pairing records do not change the effective routes.
  const config = { models: { roles: { 'code-review': { engine: 'claude', model: model('code-review-checker', 'claude'), effort: 'high' } } } };
  config.models.pairingAccepted = runtime.requiredPairings(config, {}).map(pair => ({ ...pair, linearDecision: decision, by: 'fixture', date: '2026-11-27' }));
  const settings = readSettings({ config, overlay: false });
  assert.deepEqual(settings.errors, []);
  assert.equal(settings.effective.models.codex['code-review'].engine, 'claude');
  assert.equal(settings.effective.models.codex.scout.model, model('scout', 'gpt'));
});

test('MONO-528 qa.seats: the product value, else the pack default 1; a pack defaults file without the qa section gives 1', t => {
  assert.equal(defaults.qa.seats, 1);
  const product = readSettings({ config: { projectName: 'Fixture', qa: { seats: 3 } }, overlay: false });
  assert.deepEqual([product.effective.qa.seats, product.sources['qa.seats']], [3, 'product']);
  const plain = readSettings({ config: { projectName: 'Fixture' }, overlay: false });
  assert.deepEqual([plain.effective.qa.seats, plain.sources['qa.seats']], [1, 'pack']);
  // The QA host and the seat queue read the recipe from the main file: a choices file does not change the seats.
  const chosen = readSettings({ config: { projectName: 'Fixture', qa: { seats: 1 } }, choices: { qa: { seats: 3 } } });
  assert.deepEqual([chosen.effective.qa.seats, chosen.sources['qa.seats']], [1, 'product']);
  // An earlier pack (settings-show --to) has no qa section in its defaults.
  const older = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-older-'));
  t.after(() => fs.rmSync(older, { recursive: true, force: true }));
  fs.mkdirSync(path.join(older, 'scripts'));
  fs.mkdirSync(path.join(older, 'references'));
  fs.copyFileSync(new URL('../references/model-policy.md', import.meta.url), path.join(older, 'references/model-policy.md'));
  assert.equal(runtime.resolveRole('qa', {}, { packRoot: older }).engine, 'claude');
  const { qa, ...rest } = defaults;
  fs.writeFileSync(path.join(older, 'scripts/settings-defaults.json'), JSON.stringify(rest));
  assert.equal(readSettings({ config: { projectName: 'Fixture' }, overlay: false, packRoot: older }).effective.qa.seats, 1);
});

// MONO-572: choosing a delivery worker that cannot deliver on this computer is refused when the choice is saved.
test('choosing a delivery worker without a Linear path on this computer is refused, with the file unchanged', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-transport-'));
  try {
    fs.mkdirSync(path.join(repo, '.agents'));
    const main = path.join(repo, CONFIG_FILE);
    fs.writeFileSync(main, JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } }));
    const bytes = fs.readFileSync(main);
    for (const field of ['models.roles.worker-claude.model=claude-latest', 'models.roles.stage-idea.model=gpt-latest']) {
      const unavailable = spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', field], { encoding: 'utf8' });
      assert.equal(unavailable.status, 3, unavailable.stderr);
      assert.deepEqual(fs.readFileSync(main), bytes);
    }
    const choose = (value, linear) => spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', `orchestration.transport=${value}`],
      { encoding: 'utf8', env: { ...process.env, MONO_CLAUDE_PROBE_BIN: path.resolve('scripts/test-fixtures/fake-claude-linear.mjs'), MONO_FAKE_CLAUDE_LINEAR: JSON.stringify(linear) } });
    const refused = choose('claude-cli', { connector: 'absent' });
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, /^choice: claude-cli cannot deliver on this computer: linear-unavailable: no Linear connection in Claude Code/);
    assert.deepEqual(fs.readFileSync(main), bytes);
    const chosen = choose('claude-cli', {});
    assert.equal(chosen.status, 0, chosen.stderr);
    assert.equal(JSON.parse(fs.readFileSync(main, 'utf8')).orchestration.transport, 'claude-cli');
    // The sets apply in order: the transport they leave is the one checked.
    const later = spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', 'orchestration.transport=codex-cli',
      '--set', 'orchestration={"transport":"claude-cli"}'], { encoding: 'utf8', env: { ...process.env,
        MONO_CLAUDE_PROBE_BIN: path.resolve('scripts/test-fixtures/fake-claude-linear.mjs'), MONO_FAKE_CLAUDE_LINEAR: JSON.stringify({ connector: 'absent' }) } });
    assert.equal(later.status, 3, later.stderr);
    assert.match(later.stderr, /claude-cli cannot deliver/);
    // An old-shape file would take the choice into the choices file, which dispatch does not read: refused.
    fs.writeFileSync(main, JSON.stringify(productShapes.redShape, null, 2) + '\n');
    const old = choose('claude-cli', {});
    assert.equal(old.status, 3, old.stderr);
    assert.match(old.stderr, /read from the main settings file/);
    assert.equal(fs.existsSync(path.join(repo, CHOICES_FILE)), false);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test('MONO-581 AE1: choose checks the QA model, program and subscription and preserves both files on refusal', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-ae1-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
  fs.writeFileSync(main, JSON.stringify(productShapes.redShape));
  fs.writeFileSync(choices, '{"design":{"tool":"figma"}}\n');
  const before = [fs.readFileSync(main), fs.readFileSync(choices)];
  const catalog = path.join(repo, 'codex-catalog');
  const qa = model('qa', 'gpt');
  const known = { models: [{ slug: qa, supported_reasoning_levels: [{ effort: 'high' }] }] };
  fs.writeFileSync(catalog, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(known))});\n`, { mode: 0o755 });
  const run = (route, env = {}) => spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set',
    `models.roles.qa=${JSON.stringify({ engine: 'codex', model: qa, effort: 'high', ...route })}`],
  { encoding: 'utf8', env: { ...process.env, MONO_MODEL_CATALOG_BIN: catalog, MONO_FAKE_LOGIN: '{}', ...env } });
  const cases = [
    [{ model: 'gpt-typo-qa' }, {}, /qa \(gpt-typo-qa\): живой список недоступен/],
    [{}, { MONO_FAKE_LOGIN: '{"codex":false}' }, /qa .*войди в Codex/],
    [{}, { MONO_MODEL_CATALOG_BIN: path.join(repo, 'absent-codex') }, /qa .*Codex не установлен/],
    [{}, { MONO_FAKE_LOGIN: '{"codex":"api-key"}' }, /qa .*нужен вход по подписке/],
    [{ model: model('qa', 'claude') }, {}, /qa .*модель другой семьи/],
    [{ engine: 'claude' }, {}, /qa .*модель другой семьи/],
    [{ engine: 'claude', model: 'claude-unknown' }, {}, /claude-unknown \(qa\) неизвестна/],
    [{ effort: 'medium' }, {}, /qa .*глубина medium не поддерживается во встроенном списке/],
    [{ effort: 'wrong-effort' }, {}, /qa: unsupported effort/],
  ];
  for (const [route, env, reason] of cases) {
    const result = run(route, env);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stderr, reason);
    assert.deepEqual([fs.readFileSync(main), fs.readFileSync(choices)], before);
  }
  const applied = run({});
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(applied.stdout.trim(), choices);
  assert.equal(applied.stderr, '');
  assert.deepEqual(fs.readFileSync(main), before[0]);
  assert.deepEqual(JSON.parse(fs.readFileSync(choices)).models.roles.qa, { engine: 'codex', model: qa, effort: 'high' });
});

test('MONO-711: CLI choose refuses GPT for each stage and scout in either settings file', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-deferred-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
  const roles = ['stage-idea', 'stage-research', 'stage-discovery', 'stage-design', 'stage-tech-evaluation', 'stage-handoff', 'scout'];
  const choose = role => spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo,
    '--set', `models.roles.${role}.model=gpt-latest`], { encoding: 'utf8' });
  for (const [settings, otherSettings] of [[main, choices], [choices, main]]) {
    fs.rmSync(choices, { force: true });
    fs.writeFileSync(main, '{}\n');
    for (const role of roles) {
      const before = [main, choices].map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
      const result = choose(role);
      assert.equal(result.status, 3, result.stderr);
      assert.equal(result.stderr.trim(), `choice: ${role} (${model(role, 'gpt')}): вынесено в отдельный проект`);
      assert.deepEqual([main, choices].map(file => fs.existsSync(file) ? fs.readFileSync(file) : null), before);

      // Retrying an already stored choice must also refuse when the effective route would stay the same.
      const stored = JSON.stringify({ models: { roles: { [role]: { model: 'gpt-latest' } } } }) + '\n';
      fs.writeFileSync(settings, stored);
      const repeated = choose(role);
      assert.equal(repeated.status, 3, repeated.stderr);
      assert.equal(repeated.stderr, result.stderr);
      assert.equal(fs.readFileSync(settings, 'utf8'), stored);
      assert.deepEqual(fs.existsSync(otherSettings) ? fs.readFileSync(otherSettings) : null, before[settings === main ? 1 : 0]);
    }
  }
});

test('MONO-645: CLI choose uses the main transport, refuses a new conflict in either worker and permits repairs', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-worker-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
  fs.writeFileSync(main, JSON.stringify({ orchestration: { transport: 'codex-cli' }, models: { roles: Object.fromEntries(
    ['worker-default', 'worker-complex'].map(role => [role, { model: defaults.models.legacyNames[role].gpt[0] }]),
  ) } }));
  fs.writeFileSync(choices, '{"design":{"tool":"figma"},"orchestration":{"transport":"claude-cli"}}\n');
  const before = [fs.readFileSync(main), fs.readFileSync(choices)];
  const catalog = path.join(repo, 'codex-catalog');
  const known = { models: ['worker-default', 'worker-complex'].map(role => ({
    slug: model(role, 'gpt'), supported_reasoning_levels: [{ effort: 'high' }, { effort: 'xhigh' }],
  })) };
  fs.writeFileSync(catalog, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(known))});\n`, { mode: 0o755 });
  const choose = (role, alias) => spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo,
    '--set', `models.roles.${role}.model=${alias}`],
  { encoding: 'utf8', env: { ...process.env, MONO_MODEL_CATALOG_BIN: catalog, MONO_FAKE_LOGIN: '{}' } });
  for (const role of ['worker-default', 'worker-complex']) {
    const refused = choose(role, 'claude-latest');
    assert.equal(refused.status, 3, refused.stderr);
    assert.match(refused.stderr, new RegExp(`${role} .*orchestration\\.transport=codex-cli`));
    assert.deepEqual([fs.readFileSync(main), fs.readFileSync(choices)], before);
  }
  const conflictingChoices = { ...JSON.parse(before[1]), models: { roles: { 'worker-complex': { model: 'claude-latest' } } } };
  fs.writeFileSync(choices, JSON.stringify(conflictingChoices));
  const savedQa = choose('qa', 'claude-latest');
  assert.equal(savedQa.status, 0, savedQa.stderr);
  assert.equal(savedQa.stdout.trim(), choices);
  assert.match(savedQa.stderr, /Проверка настроек: worker-complex .*выбранная семья противоречит orchestration\.transport=codex-cli.*не запустится до исправления/);
  assert.deepEqual(JSON.parse(fs.readFileSync(choices)), {
    ...conflictingChoices, models: { roles: { ...conflictingChoices.models.roles, qa: { model: 'claude-latest' } } },
  });
  const withQa = fs.readFileSync(choices);
  const refused = choose('worker-default', 'gpt-latest');
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /worker-complex .*orchestration\.transport=codex-cli/);
  assert.deepEqual([fs.readFileSync(main), fs.readFileSync(choices)], [before[0], withQa]);
  for (const role of ['worker-complex', 'worker-default']) {
    const saved = choose(role, 'gpt-latest');
    assert.equal(saved.status, 0, saved.stderr);
    assert.equal(saved.stdout.trim(), choices);
    assert.equal(JSON.parse(fs.readFileSync(choices)).models.roles[role].model, 'gpt-latest');
  }
  assert.deepEqual(fs.readFileSync(main), before[0]);
});

test('MONO-978: linearEstimates.scale defaults to tshirt, validates all 4 scales, and keeps zero/extended values unreachable', async t => {
  const {
    ESTIMATE_SCALES, ESTIMATE_TABLES, estimateForSize, resolveEstimateScale,
    validateLinearEstimatesConfig,
  } = await import('./linear-estimates.mjs');
  const { TSHIRT_SIZES } = await import('./change-size.mjs');

  assert.deepEqual(ESTIMATE_SCALES, ['tshirt', 'fibonacci', 'exponential', 'linear']);
  assert.deepEqual(TSHIRT_SIZES.map(s => estimateForSize(s, 'tshirt')), [1, 2, 3, 5, 8]);
  assert.deepEqual(TSHIRT_SIZES.map(s => estimateForSize(s, 'fibonacci')), [1, 2, 3, 5, 8]);
  assert.deepEqual(TSHIRT_SIZES.map(s => estimateForSize(s, 'exponential')), [1, 2, 4, 8, 16]);
  assert.deepEqual(TSHIRT_SIZES.map(s => estimateForSize(s, 'linear')), [1, 2, 3, 4, 5]);

  // Zero and extended scale values (0, 6, 13, 21, 32) are unreachable across every scale/size.
  const reachable = new Set(ESTIMATE_SCALES.flatMap(scale => Object.values(ESTIMATE_TABLES[scale])));
  for (const forbidden of [0, 6, 13, 21, 32]) assert.equal(reachable.has(forbidden), false, String(forbidden));
  assert.throws(() => estimateForSize('XXL', 'tshirt'), /unknown size/);
  assert.throws(() => estimateForSize('больше XL', 'tshirt'), /unknown size/);
  assert.throws(() => estimateForSize('M', 'points'), /unknown scale/);

  // Absent setting defaults to tshirt; explicit valid scales are read as product choices.
  assert.equal(resolveEstimateScale({}), 'tshirt');
  const defaultRead = readSettings({ config: { projectName: 'Fixture' }, overlay: false });
  assert.deepEqual(defaultRead.effective.linearEstimates, { scale: 'tshirt' });
  assert.equal(defaultRead.sources['linearEstimates.scale'], 'pack');
  assert.deepEqual(defaultRead.errors, []);

  for (const scale of ESTIMATE_SCALES) {
    const read = readSettings({ config: { projectName: 'Fixture', linearEstimates: { scale } }, overlay: false });
    assert.deepEqual(read.effective.linearEstimates, { scale });
    assert.equal(read.sources['linearEstimates.scale'], 'product');
    assert.deepEqual(read.errors, []);
  }

  for (const bad of [null, 'tshirt', [], { scale: 'points' }, { scale: null }, { scale: 'tshirt', allowZero: true }]) {
    assert.throws(() => validateLinearEstimatesConfig(bad), /linearEstimates:/);
    const read = readSettings({ config: { projectName: 'Fixture', linearEstimates: bad }, overlay: false });
    assert.ok(read.errors.some(err => err.startsWith('linearEstimates:')), JSON.stringify(bad));
  }

  // `settings.mjs choose` rejects invalid scale and keeps config untouched, accepts valid scale.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-estimates-choose-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  const main = path.join(repo, CONFIG_FILE);
  fs.writeFileSync(main, JSON.stringify({ schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } }));
  const beforeBytes = fs.readFileSync(main);
  const badChoose = spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', 'linearEstimates.scale=points'], { encoding: 'utf8' });
  assert.equal(badChoose.status, 3, badChoose.stderr);
  assert.match(badChoose.stderr, /linearEstimates\.scale/);
  assert.deepEqual(fs.readFileSync(main), beforeBytes);
  const okChoose = spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', repo, '--set', 'linearEstimates.scale=exponential'], { encoding: 'utf8' });
  assert.equal(okChoose.status, 0, okChoose.stderr);
  assert.equal(JSON.parse(fs.readFileSync(main, 'utf8')).linearEstimates.scale, 'exponential');

  // Old-shape repo: `settings.mjs choose` writes exponential into choices.json; effective settings & settings-show read L = 8.
  const oldRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-estimates-old-'));
  t.after(() => fs.rmSync(oldRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(oldRepo, '.agents'));
  fs.writeFileSync(path.join(oldRepo, CONFIG_FILE), JSON.stringify(productShapes.redShape));
  const oldChoose = spawnSync(process.execPath, ['scripts/settings.mjs', 'choose', '--repo', oldRepo, '--set', 'linearEstimates.scale=exponential'], { encoding: 'utf8' });
  assert.equal(oldChoose.status, 0, oldChoose.stderr);
  assert.equal(oldChoose.stdout.trim(), path.join(oldRepo, CHOICES_FILE));
  assert.equal(JSON.parse(fs.readFileSync(path.join(oldRepo, CONFIG_FILE), 'utf8')).linearEstimates, undefined);
  const effectiveOld = readSettings({ worktree: oldRepo }).effective.linearEstimates.scale;
  assert.equal(effectiveOld, 'exponential');
  assert.equal(estimateForSize('L', effectiveOld), 8);
  const shownOld = spawnSync(process.execPath, ['scripts/settings-show.mjs', '--repo', oldRepo, '--json'], { encoding: 'utf8' });
  assert.equal(shownOld.status, 0, shownOld.stderr);
  const row = JSON.parse(shownOld.stdout).values.find(item => item.key === 'linearEstimates.scale');
  assert.deepEqual([row.resolved, row.source], ['exponential', 'product']);
});

test('MONO-978: Linear estimate write/read-back protocol covers creation, S1 failures, lost response, and polish', async () => {
  const { createIssueWithEstimate, applyLinearEstimate, applyPolishEstimate, POLISH_NO_PR_LINE } = await import('./linear-estimates.mjs');

  // 1. Create without estimate, read back, then set estimate separately and read back.
  {
    const log = [];
    let stored = null;
    const res = await createIssueWithEstimate({
      issuePayload: { title: 'Task 1', team: 'Mono', estimate: 99 },
      size: 'M',
      scale: 'tshirt',
      createIssue: async payload => {
        log.push(['create', Object.hasOwn(payload, 'estimate')]);
        stored = { id: 'MONO-1001', estimate: null };
        return stored;
      },
      getIssue: async id => { log.push(['get', id]); return { ...stored }; },
      updateEstimate: async (id, value) => { log.push(['update', id, value]); stored.estimate = value; },
    });
    assert.deepEqual(log, [['create', false], ['get', 'MONO-1001'], ['update', 'MONO-1001', 3], ['get', 'MONO-1001']]);
    assert.equal(res.estimate.ok, true);
    assert.equal(res.estimate.status, 'confirmed');
    assert.equal(res.estimate.expected, 3);
    assert.equal(res.estimate.actual, 3);
  }

  // 2. Polish issue at package creation (size: null) never calls updateEstimate.
  {
    let updates = 0;
    const res = await createIssueWithEstimate({
      issuePayload: { title: 'Доводка', team: 'Mono' },
      size: null,
      createIssue: async () => ({ id: 'MONO-1002', estimate: null }),
      getIssue: async () => ({ id: 'MONO-1002', estimate: null }),
      updateEstimate: async () => { updates += 1; },
    });
    assert.equal(updates, 0);
    assert.equal(res.estimate.status, 'omitted');
  }

  // 3. Refusal on write -> «без оценки», no retry.
  {
    let updates = 0;
    const res = await applyLinearEstimate({
      issueId: 'MONO-1003',
      size: 'L',
      scale: 'tshirt',
      updateEstimate: async () => { updates += 1; throw new Error('forbidden'); },
      readEstimate: async () => { throw new Error('should not read'); },
    });
    assert.equal(updates, 1);
    assert.equal(res.ok, false);
    assert.equal(res.summary, 'без оценки');
  }

  // 4a. Mismatched read-back -> clear with null and read back -> «оценку сняли».
  {
    const calls = [];
    let current = 4;
    const res = await applyLinearEstimate({
      issueId: 'MONO-1004',
      size: 'M',
      scale: 'tshirt',
      updateEstimate: async (_id, val) => { calls.push(['update', val]); if (val === null) current = null; },
      readEstimate: async () => { calls.push(['read']); return current; },
    });
    assert.deepEqual(calls, [['update', 3], ['read'], ['update', null], ['read']]);
    assert.equal(res.ok, false);
    assert.equal(res.cleared, true);
    assert.equal(res.summary, 'оценка не подтверждена: записали M (3), прочитали 4; оценку сняли');
  }

  // 4b. Mismatched read-back where clear fails -> «снять не удалось».
  {
    const res = await applyLinearEstimate({
      issueId: 'MONO-1005',
      size: 'M',
      scale: 'tshirt',
      updateEstimate: async (_id, val) => { if (val === null) throw new Error('clear failed'); },
      readEstimate: async () => 4,
    });
    assert.equal(res.cleared, false);
    assert.equal(res.summary, 'оценка не подтверждена: записали M (3), прочитали 4; снять не удалось');
  }

  // 4c. Mismatched read-back where estimate remains non-null after clear -> «снять не удалось».
  {
    const res = await applyLinearEstimate({
      issueId: 'MONO-1006',
      size: 'M',
      scale: 'tshirt',
      updateEstimate: async () => {},
      readEstimate: async () => 4,
    });
    assert.equal(res.cleared, false);
    assert.equal(res.summary, 'оценка не подтверждена: записали M (3), прочитали 4; снять не удалось');
  }

  // 5a. Read-back unavailable -> send null once; accepted -> «оценку сняли без проверки» (no second read).
  {
    const calls = [];
    const res = await applyLinearEstimate({
      issueId: 'MONO-1007',
      size: 'S',
      scale: 'tshirt',
      updateEstimate: async (_id, val) => { calls.push(['update', val]); },
      readEstimate: async () => { calls.push(['read']); throw new Error('network down'); },
    });
    assert.deepEqual(calls, [['update', 2], ['read'], ['update', null]]);
    assert.equal(res.cleared, true);
    assert.equal(res.summary, 'оценка не подтверждена: чтение недоступно; оценку сняли без проверки');
  }

  // 5b. Read-back unavailable + clear refused -> «снять не удалось».
  {
    const res = await applyLinearEstimate({
      issueId: 'MONO-1008',
      size: 'S',
      scale: 'tshirt',
      updateEstimate: async (_id, val) => { if (val === null) throw new Error('clear refused'); },
      readEstimate: async () => { throw new Error('network down'); },
    });
    assert.equal(res.cleared, false);
    assert.equal(res.summary, 'оценка не подтверждена: чтение недоступно; снять не удалось');
  }

  // 6. Lost response on update: reads Issue by key and repeats only the update (zero duplicate createIssue).
  {
    let creates = 0, updates = 0, stored = null;
    const res = await createIssueWithEstimate({
      issuePayload: { title: 'Lost reply task', team: 'Mono' },
      size: 'L',
      scale: 'exponential',
      createIssue: async () => { creates += 1; stored = { id: 'MONO-1009', estimate: null }; return stored; },
      getIssue: async () => ({ ...stored }),
      updateEstimate: async (_id, val) => {
        updates += 1;
        if (updates === 1) throw Object.assign(new Error('socket hang up'), { lostResponse: true });
        stored.estimate = val;
      },
    });
    assert.equal(creates, 1, 'no duplicate Issue created on lost update response');
    assert.equal(updates, 2, 'only the estimate update is repeated once');
    assert.equal(res.estimate.ok, true);
    assert.equal(res.estimate.actual, 8);
  }

  // 6b. Lost response where the write actually landed -> read-back confirms without repeating update.
  {
    let updates = 0;
    const res = await applyLinearEstimate({
      issueId: 'MONO-1010',
      size: 'XL',
      scale: 'linear',
      updateEstimate: async () => {
        updates += 1;
        throw Object.assign(new Error('timeout after commit'), { lostResponse: true });
      },
      readEstimate: async () => 5,
    });
    assert.equal(updates, 1);
    assert.equal(res.ok, true);
    assert.equal(res.actual, 5);
  }

  // 7. Polish after QA: legacy packages skipped; without PR keeps/clears estimate + «без прогноза, без PR»; with PR uses U5/S1.
  {
    let legacyTouched = 0;
    const legacy = await applyPolishEstimate({
      issueId: 'MONO-1010',
      hasPr: true,
      legacyPackage: true,
      size: 'S',
      scale: 'tshirt',
      updateEstimate: async () => { legacyTouched += 1; },
      readEstimate: async () => { legacyTouched += 1; return null; },
    });
    assert.equal(legacyTouched, 0);
    assert.equal(legacy.status, 'legacy-skipped');
    assert.equal(legacy.forecast, null);
    assert.equal(legacy.commentLine, null);

    let noPrUpdates = 0, noPrReads = 0;
    const noPr = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: false,
      updateEstimate: async () => { noPrUpdates += 1; },
      readEstimate: async () => { noPrReads += 1; return null; },
    });
    assert.equal(noPrReads, 1);
    assert.equal(noPrUpdates, 0);
    assert.equal(noPr.ok, true);
    assert.equal(noPr.forecast, null);
    assert.equal(noPr.commentLine, POLISH_NO_PR_LINE);

    // If S = 2 had been set before discovering no PR is needed, hasPr: false clears it and reads back empty.
    let prior = 2;
    const clearCalls = [];
    const noPrCleared = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: false,
      updateEstimate: async (_id, val) => { clearCalls.push(['update', val]); prior = val; },
      readEstimate: async () => { clearCalls.push(['read', prior]); return prior; },
    });
    assert.deepEqual(clearCalls, [['read', 2], ['update', null], ['read', null]]);
    assert.equal(prior, null);
    assert.equal(noPrCleared.ok, true);
    assert.equal(noPrCleared.cleared, true);
    assert.equal(noPrCleared.status, 'no-pr');
    assert.equal(noPrCleared.commentLine, POLISH_NO_PR_LINE);

    // If clearing the prior estimate fails, reports clear failure explicitly alongside «без прогноза, без PR».
    const noPrClearFailed = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: false,
      updateEstimate: async () => { throw new Error('denied'); },
      readEstimate: async () => 2,
    });
    assert.equal(noPrClearFailed.ok, false);
    assert.equal(noPrClearFailed.cleared, false);
    assert.equal(noPrClearFailed.status, 'no-pr-clear-failed');
    assert.match(noPrClearFailed.commentLine, /без прогноза, без PR.*снять не удалось/);

    // If readEstimate is omitted on hasPr: false, still clears any prior estimate (S = 2 -> null) and never returns ok: true unverified.
    let priorNoReader = 2;
    const noPrWithoutReader = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: false,
      updateEstimate: async (_id, val) => { priorNoReader = val; },
    });
    assert.equal(priorNoReader, null);
    assert.equal(noPrWithoutReader.ok, false);
    assert.equal(noPrWithoutReader.cleared, true);
    assert.equal(noPrWithoutReader.status, 'no-pr-unreadable-cleared');
    assert.match(noPrWithoutReader.commentLine, /без прогноза, без PR.*оценку сняли без проверки/);

    const noPrWithoutCallbacks = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: false,
    });
    assert.equal(noPrWithoutCallbacks.ok, false);
    assert.equal(noPrWithoutCallbacks.cleared, false);
    assert.equal(noPrWithoutCallbacks.status, 'no-pr-unreadable-clear-failed');
    assert.match(noPrWithoutCallbacks.commentLine, /без прогноза, без PR.*снять оценку не удалось/);

    let stored = null;
    const withPr = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: true,
      size: 'S',
      scale: 'tshirt',
      updateEstimate: async (_id, val) => { stored = val; },
      readEstimate: async () => stored,
    });
    assert.equal(withPr.ok, true);
    assert.equal(withPr.forecast, 'S');
    assert.equal(withPr.actual, 2);
    assert.equal(withPr.commentLine, 'Прогноз доводки: S, оценка Linear: 2');

    const failedPolish = await applyPolishEstimate({
      issueId: 'MONO-1011',
      hasPr: true,
      size: 'M',
      scale: 'tshirt',
      updateEstimate: async () => { throw new Error('denied'); },
      readEstimate: async () => null,
    });
    assert.equal(failedPolish.ok, false);
    assert.equal(failedPolish.forecast, 'M');
    assert.equal(failedPolish.commentLine, 'Прогноз доводки: M, оценка Linear: без оценки');
  }
});

test('MONO-908 C11=A: orchestration.delivery.hostVerificationDarwinUserTemp defaults to false, validates boolean, and pins on dispatch', async () => {
  const { dispatchDeliveryPins } = await import('./orchestrator/dispatch.mjs');
  assert.equal(defaults.delivery.hostVerificationDarwinUserTemp, false);
  assert.equal(runtime.deliveryConfig().hostVerificationDarwinUserTemp, false);
  assert.equal(runtime.deliveryConfig({ orchestration: { delivery: { hostVerificationDarwinUserTemp: true } } }).hostVerificationDarwinUserTemp, true);
  assert.equal(runtime.deliveryConfig({ orchestration: { delivery: { hostVerificationDarwinUserTemp: null } } }).hostVerificationDarwinUserTemp, false);
  for (const bad of ['yes', 1, 'false', {}]) {
    assert.throws(
      () => runtime.deliveryConfig({ orchestration: { delivery: { hostVerificationDarwinUserTemp: bad } } }),
      /orchestration\.delivery\.hostVerificationDarwinUserTemp must be true or false/,
    );
  }
  assert.deepEqual(dispatchDeliveryPins({ orchestration: { delivery: { hostVerification: true } } }), { hostVerification: true });
  assert.deepEqual(
    dispatchDeliveryPins({ orchestration: { delivery: { hostVerification: true, hostVerificationDarwinUserTemp: true } } }),
    { hostVerification: true, hostVerificationDarwinUserTemp: true },
  );
});

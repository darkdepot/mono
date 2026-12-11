import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkModels, checkSettingsModels } from './login-preflight.mjs';
import { codexCli } from './transports/codex-cli.mjs';
import { roleInvocation } from './code-review.mjs';
import { packDefaults } from './settings.mjs';

const packRoot = path.resolve(import.meta.dirname, '..');
const fixture = path.join(import.meta.dirname, 'test-fixtures/codex-model-catalog.cjs');
const linearFixture = new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).href;
const routeFor = (model, effort) => ({ engine: 'codex', model, effort, provider: { id: 'openai', endpoint: null }, credentialEnv: null });
const row = (slug, efforts, base_instructions = 'bundled') => ({
  slug, supported_reasoning_levels: efforts.map(effort => ({ effort })), base_instructions,
});
const { roles } = packDefaults().models;
const current = roles['worker-default'].gpt.model;
const reviewer = roles['code-review'].gpt.model;
const next = 'gpt-fixture-live';
const bundled = { models: [row(current, ['high', 'medium']), row('bundled-only', ['high'])], source: 'bundled' };
const live = { models: [row(current, ['high', 'xhigh'], 'live'), row(next, ['high'], 'live')], source: 'live' };

function cli(t, { cached, ...spec }) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-model-lists-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'codex');
  fs.writeFileSync(bin, `#!${process.execPath}
if (!require(${JSON.stringify(fixture)})(process.argv.slice(2), ${JSON.stringify(spec)}))
  import(${JSON.stringify(linearFixture)});
`, { mode: 0o700 });
  const profile = path.join(cwd, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'auth.json'), '{}');
  const cache = path.join(profile, 'models_cache.json');
  if (cached === 'unreadable') fs.mkdirSync(cache);
  else if (cached) fs.writeFileSync(cache, JSON.stringify(cached));
  const env = { ...process.env, CODEX_HOME: profile, MONO_MODEL_CATALOG_BIN: bin, PATH: cwd + path.delimiter + process.env.PATH };
  return { cwd, env, bin };
}

const available = { bundled, live, cache: live };
const liveEffort = { ...bundled, models: [live.models[0], bundled.models[1]] };
const cases = [
  ['live-only', available, next, 'high', live],
  ['bundled-only', available, 'bundled-only', 'high', bundled],
  ['outside both lists', available, 'missing', 'high', /нет ни во встроенном, ни в живом списке/],
  ['effort only in live', available, current, 'xhigh', liveEffort],
  ['effort only in bundled', available, current, 'medium', /глубин.*medium.*живом списке/],
  ['live command failed, bundled works', { bundled }, current, 'medium', bundled],
  ['live command failed, unknown model', { bundled }, next, 'high', /живой список недоступен/],
  ['live returned models without cache', { bundled, live }, next, 'high', /живой список недоступен/],
  ['live returned models with malformed cache', { bundled, live, cache: '{broken' }, next, 'high', /живой список недоступен/],
  ['live returned models with unreadable cache', { bundled, live, cached: 'unreadable' }, next, 'high', /живой список недоступен/],
  ['bundled command failed', { live, cache: live }, next, 'high', live],
  ['both commands failed', {}, next, 'high', /списки моделей Codex недоступны/],
  ['offline fallback with stale cache', { bundled, live: bundled, cached: live }, next, 'high', /живой список недоступен/],
  ['offline CLI returns its fresh cache', { bundled, live, cached: live }, next, 'high', live],
  ['same slugs with different efforts', { bundled, live, cache: { models: [live.models[0], row(next, ['low'])] } },
    next, 'high', /живой список недоступен/],
  ['cache confirms live despite model order and instruction differences',
    { bundled, live, cache: { models: [row(next, ['high']), row(current, ['xhigh', 'high'])] } }, next, 'high', live],
];

test('the worker before registration and the settings check use the same admission rule', async t => {
  for (const [name, spec, model, effort, expected] of cases) await t.test(name, async t => {
    const { env } = cli(t, spec);
    const route = routeFor(model, effort);
    const launch = checkModels({ roles: { 'worker-default': route } }, { packRoot, env });
    let logins = 0;
    const login = async () => { logins++; return true; };
    const settings = await checkSettingsModels([['worker-default', route]], { packRoot, env, login });
    if (expected instanceof RegExp) {
      assert.match(launch.refusal, expected);
      assert.match(launch.refusal, /attempt is not registered/);
      assert.equal(settings.errors.length, 1);
      assert.match(settings.errors[0], expected);
      assert.equal(logins, 0);
    } else {
      assert.equal(launch.refusal, null);
      assert.deepEqual(settings, { errors: [], warnings: [] });
      assert.equal(logins, 1);
    }
  });
});

// These are the two pre-existing serializers and restrictions. Different instructions
// in the live catalog must not change any byte for today's roles.
const workerBytes = catalog => JSON.stringify({
  ...catalog, models: catalog.models.map(entry => ({ ...entry, node_repl_disabled: true })),
}, null, 2) + '\n';
const reviewBytes = catalog => JSON.stringify({
  ...catalog, models: catalog.models.map(entry => ({ ...entry,
    apply_patch_tool_type: null, experimental_supported_tools: [], tool_mode: 'direct',
    multi_agent_version: 'disabled', node_repl_disabled: true, supports_search_tool: false,
  })),
});

const oldModels = { models: [row(current, ['high']), row(reviewer, ['high'])], source: 'bundled' };
const oldModelsLive = { models: [row(current, ['high'], 'live'), row(reviewer, ['high'], 'live')], source: 'live' };
const workingLists = { bundled: oldModels, live: oldModelsLive, cache: oldModelsLive };
const launchCases = [
  ...cases,
  [`preserve worker ${current} bytes`, workingLists, current, 'high', oldModels],
  [`preserve reviewer ${reviewer} bytes`, workingLists, reviewer, 'high', oldModels],
];

test('worker invocation puts the selected catalog on disk with restrictions for every entry', async t => {
  for (const [name, spec, model, effort, expected] of launchCases) await t.test(name, async t => {
    const { cwd, env, bin } = cli(t, spec);
    const catalogFile = path.join(cwd, 'models.json');
    const entry = { worktree: cwd, tools: [{ name: 'linear' }], model_launch: { model_parameter: model, effort_parameter: effort } };
    const invocation = () => codexCli.prepareInvocation(entry,
      { reportsDir: cwd, roots: [cwd], prompt: 'fixture', catalogFile }, env, bin);
    if (expected instanceof RegExp) {
      await assert.rejects(invocation, expected);
      assert.ok(!fs.existsSync(catalogFile));
    } else {
      const { invocation: command } = await invocation();
      assert.ok(command.args.includes(`model_catalog_json=${JSON.stringify(catalogFile)}`));
      assert.equal(fs.readFileSync(catalogFile, 'utf8'), workerBytes(expected));
    }
  });
});

test('the code reviewer validates the route and rewrites all selected catalog entries', async t => {
  for (const [name, spec, model, effort, expected] of launchCases) await t.test(name, t => {
    const { cwd, env } = cli(t, spec);
    const priorPath = process.env.PATH, priorHome = process.env.CODEX_HOME;
    process.env.PATH = env.PATH;
    process.env.CODEX_HOME = env.CODEX_HOME;
    t.after(() => {
      process.env.PATH = priorPath;
      if (priorHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = priorHome;
    });
    if (spec.cached) {
      const isolated = path.join(cwd, 'codex-home');
      fs.mkdirSync(isolated);
      fs.cpSync(path.join(env.CODEX_HOME, 'models_cache.json'), path.join(isolated, 'models_cache.json'), { recursive: true });
    }
    const invoke = () => roleInvocation('code-review', routeFor(model, effort),
      { scratch: cwd, worktree: cwd, schemaFile: 'unused.json' });
    const catalogFile = path.join(cwd, 'models.json');
    if (expected instanceof RegExp) {
      assert.throws(invoke, expected);
      assert.ok(!fs.existsSync(catalogFile));
    } else {
      assert.ok(invoke().args.includes(`model_catalog_json=${JSON.stringify(catalogFile)}`));
      assert.equal(fs.readFileSync(catalogFile, 'utf8'), reviewBytes(expected));
    }
  });
});

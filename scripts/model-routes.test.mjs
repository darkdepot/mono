import './test-fixtures/orphan-guard.mjs';
import { fixturePack, registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
// MONO-548: models by name or alias, the choices file in routes and pins, availability before launch, no pair records.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { resolveModelRoutes, resolveWorkerRole, attemptModelConfig, digest, packLayout, workerDeathCause, stderrInfraCause, streamFailureCause, MODEL_CAUSE, WORKER_ROLES, REVIEW_ROUND_ROLES } from './runtime.mjs';
import { verifyModelPins } from './gate.mjs';
import { resolveReviewRoles, roleInvocation, roleFailureCause, ENVIRONMENT_CAUSES } from './code-review.mjs';
import { uncountedReason } from './orchestrator/command-state.mjs';
import { CONFIG_FILE, CHOICES_FILE } from './settings.mjs';
import { activeProfile, attemptPersonalRoles, takesProfile } from './model-profiles.mjs';
import { resolveWorkerPins, withLiveProfile } from './orchestrator/launch.mjs';
import { agentRoute, launchView, prepareAgentLaunch } from './agent-launch.mjs';
import { ROLE_LABELS, settingsView } from './settings-show.mjs';
import { spawnAgentParams, workerTransport } from './worker-transport.mjs';
import { modelMismatch } from './login-preflight.mjs';

const OWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaults = JSON.parse(fs.readFileSync(path.join(OWN, 'scripts/settings-defaults.json'), 'utf8'));
const packModel = (role, family) => defaults.models.roles[role][family].model;
// Model names come from the defaults file (validate-workflow keeps model ids out of scripts).
const WORKER = packModel('worker-default', 'gpt'), REVIEWER = 'claude-fixture-reviewer', OPUS = packModel('worker-claude', 'claude');
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-model-routes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
// A pack folder with its own defaults file; `change` edits that pack's defaults (a newer pack moving an alias).
function pack(root, name, change = () => {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.cpSync(path.join(OWN, 'references'), path.join(dir, 'references'), { recursive: true });
  fs.copyFileSync(path.join(OWN, 'VERSION'), path.join(dir, 'VERSION'));
  const settings = structuredClone(defaults); change(settings);
  fs.writeFileSync(path.join(dir, 'scripts/settings-defaults.json'), JSON.stringify(settings, null, 2));
  return dir;
}
function product(root) {
  const repo = path.join(root, 'product');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  return {
    repo,
    commit(files) {
      for (const [name, value] of Object.entries(files))
        if (value === null) fs.rmSync(path.join(repo, name), { force: true }); else fs.writeFileSync(path.join(repo, name), JSON.stringify(value, null, 2));
      git(repo, 'add', '-A'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'settings');
      return git(repo, 'rev-parse', 'HEAD');
    },
  };
}
const verify = (repo, modelRoutes, packRoot, base) => verifyModelPins({ worktree: repo, modelRoutes, packRoot, risk: 'risky', critical: null }, base);

test('С3: an alias launches as the pack model, the pin holds the name, and the attempt keeps it after the pack moves', t => {
  const root = scratch(t), before = pack(root, 'pack-before');
  const after = pack(root, 'pack-after', settings => {
    settings.models.roles['worker-default'].gpt.model = 'gpt-fixture-next';
    settings.models.roles['code-review'].gpt.model = 'gpt-fixture-review-next';
  });
  const p = product(root);
  const config = { models: { roles: { 'worker-default': { model: 'gpt-latest' }, 'code-review': { model: 'gpt-latest' } } } };
  const base = p.commit({ [CONFIG_FILE]: config });
  const pins = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: before });
  assert.equal(pins.roles['worker-default'].model, packModel('worker-default', 'gpt'), 'the pin holds the name, not the alias');
  assert.equal(pins.roles['code-review'].model, packModel('code-review', 'gpt'), 'the reviewer follows its own role');
  assert.equal(pins.configDigest, digest(config), 'configDigest is the main file');
  // A new attempt under the newer pack follows it; the running attempt verifies against its own pack.
  const next = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: after });
  assert.equal(next.roles['worker-default'].model, 'gpt-fixture-next');
  assert.equal(next.roles['code-review'].model, 'gpt-fixture-review-next');
  assert.doesNotThrow(() => verify(p.repo, pins, before, base));
  assert.throws(() => verify(p.repo, pins, after, base), /model route fingerprint mismatch/);
  // The review round runs the pinned roles, whatever the newer pack would resolve.
  assert.equal(resolveReviewRoles(config, after, pins.roles)['code-review'].model, packModel('code-review', 'gpt'));
  // A manual pin stays pinned by the product: the newer pack does not move it,
  // including a pin that matched the previous pack's default.
  const pinnedGpt = 'gpt-fixture-pinned';
  const named = p.commit({ [CONFIG_FILE]: { models: { roles: { 'worker-default': { model: pinnedGpt } } } } });
  assert.equal(resolveModelRoutes(p.repo, named, 'worker-default', { packRoot: after }).roles['worker-default'].model, pinnedGpt);
  const olderPack = pack(root, 'pack-older', settings => {
    settings.models.roles['worker-default'].gpt.model = pinnedGpt;
  });
  assert.equal(resolveModelRoutes(p.repo, named, 'worker-default', { packRoot: olderPack }).roles['worker-default'].model, pinnedGpt);
  assert.equal(resolveModelRoutes(p.repo, named, 'worker-default', { packRoot: after }).roles['worker-default'].model, pinnedGpt);
  // Old pins with the legacy reviewer stay valid across a newer base commit; a missing attempt pack folder refuses with «start a new attempt».
  const legacy = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: before, legacyReviewer: true });
  assert.deepEqual(Object.keys(legacy.roles).sort(), ['autoreview', 'worker-default']);
  assert.doesNotThrow(() => verify(p.repo, legacy, before, named));
  assert.throws(() => verify(p.repo, pins, path.join(root, 'gone'), base), /pack folder missing: .*; start a new attempt/);
});

test('the choices file joins routes and pins from the same base; configDigest stays the main file\'s', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root);
  const main = { models: { roles: { 'worker-default': { model: packModel('worker-default', 'gpt'), effort: 'high' } } } };
  const first = p.commit({ [CONFIG_FILE]: main });
  const early = resolveModelRoutes(p.repo, first, 'worker-default', { packRoot: own });
  // The pack writes a choice into the choices file (the main file stays byte for byte); the reviewer moves to another model.
  const second = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review': { model: REVIEWER } } } } });
  const chosen = resolveModelRoutes(p.repo, second, 'worker-default', { packRoot: own });
  assert.equal(chosen.roles['code-review'].model, REVIEWER);
  assert.equal(chosen.configDigest, early.configDigest, 'producer and verifier bind the main file only');
  assert.equal(chosen.configDigest, attemptModelConfig(p.repo, second).configDigest);
  assert.equal(chosen.choices, true, 'new pins say they were built with the choices file');
  // Pins from before this change were built from the main file alone (no `choices` field), even on a base that already
  // carried a choices file: they keep verifying by that rule. The same pins marked as new-shape would not.
  const old = resolveModelRoutes(p.repo, second, 'worker-default', { packRoot: own, choices: false });
  assert.equal(Object.hasOwn(old, 'choices'), false);
  assert.equal(old.roles['code-review'].model, packModel('code-review', 'claude'), 'the old rule ignores the choices file');
  assert.doesNotThrow(() => verify(p.repo, old, own, second));
  assert.throws(() => verify(p.repo, { ...old, choices: true }, own, second), /model route fingerprint mismatch: code-review/);
  const { choices: _flag, ...unmarked } = chosen;
  assert.throws(() => verify(p.repo, unmarked, own, second), /model route fingerprint mismatch: code-review/);
  // The attempt started before the choice and the new one both pass the pin check on the later base.
  assert.doesNotThrow(() => verify(p.repo, early, own, second));
  assert.doesNotThrow(() => verify(p.repo, chosen, own, second));
  // The choice changes again after the launch: the pins still hold and the review runs the attempt's model.
  const third = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review': { model: OPUS } } } } });
  assert.doesNotThrow(() => verify(p.repo, chosen, own, third));
  const now = attemptModelConfig(p.repo, third).config;
  assert.equal(resolveReviewRoles(now, own)['code-review'].model, OPUS, 'a new attempt would take the new choice');
  assert.equal(resolveReviewRoles(now, own, chosen.roles)['code-review'].model, REVIEWER, 'the attempt reviews on its own model');
  // An alias in the choices file resolves like one in the main file.
  const fourth = p.commit({ [CHOICES_FILE]: { models: { roles: { 'worker-default': { model: 'gpt-latest' } } } } });
  assert.equal(resolveModelRoutes(p.repo, fourth, 'worker-default', { packRoot: own }).roles['worker-default'].model, packModel('worker-default', 'gpt'));
});

test('U3: launch pins accept both review roles on Claude; pair records change nothing', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root);
  const same = { models: { roles: { 'code-review-checker': { engine: 'claude', model: packModel('code-review-checker', 'claude'), effort: 'high' } } } };
  const base = p.commit({ [CONFIG_FILE]: same });
  const pinned = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: own });
  assert.equal(pinned.roles['code-review'].engine, 'claude');
  assert.equal(pinned.roles['code-review-checker'].engine, 'claude');
  assert.doesNotThrow(() => verify(p.repo, pinned, own, base));
  const withRecords = { models: { ...same.models, pairingAccepted: [{ producer: { role: 'worker-default' }, reviewer: {}, riskClasses: [], linearDecision: 'x', by: 'x', date: 'x' }] } };
  const current = resolveModelRoutes(p.repo, p.commit({ [CONFIG_FILE]: withRecords }), 'worker-default', { packRoot: own });
  assert.equal(current.roles['code-review'].model, pinned.roles['code-review'].model);
  // A worker and its code reviewer of one family launch (U4 shows it in the launch record).
  const sameWorker = p.commit({ [CONFIG_FILE]: { models: { roles: { 'code-review': { model: 'gpt-latest' } } } } });
  const routes = resolveModelRoutes(p.repo, sameWorker, 'worker-default', { packRoot: own });
  assert.equal(routes.roles['worker-default'].engine, routes.roles['code-review'].engine);
});

// The owner's live profile file, in the test's own folder.
function liveProfile(t, root) {
  const previous = process.env.MONO_MODEL_PROFILES_FILE;
  const file = process.env.MONO_MODEL_PROFILES_FILE = path.join(root, 'model-profiles.json');
  t.after(() => { process.env.MONO_MODEL_PROFILES_FILE = previous; });
  return value => value === null ? fs.rmSync(file, { force: true })
    : fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify({ active: 'a', previous: null, profiles: { a: { roles: {} }, ...value } }));
}
// A new attempt: one read of the profile, then the transport and the pins from its record.
const newAttempt = (repo, base, packRoot, role) => resolveWorkerPins(withLiveProfile({ worktree: repo, base, packRoot, role }));

test('MONO-822: an attempt keeps the profile it started with, whatever happens to the profile file', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root), live = liveProfile(t, root);
  const base = p.commit({ [CONFIG_FILE]: {} });
  const plain = newAttempt(p.repo, base, own);
  assert.equal(Object.hasOwn(plain, 'personalRoles'), false, 'no profile, no new field');
  const a = { 'worker-default': { model: 'gpt-fixture-a' }, 'code-review': { model: REVIEWER }, qa: { effort: 'max' } };
  const b = { 'worker-default': { model: 'claude-fixture-b' }, 'code-review': { model: 'claude-fixture-b' }, 'code-review-checker': { model: 'claude-fixture-b' } };
  live({ a: { roles: { ...a, 'worker-complex': { effort: 'low' }, 'stage-idea': { engine: 'antigravity', model: 'gemini-fixture' } } } });
  const started = newAttempt(p.repo, base, own);
  assert.deepEqual(started.personalRoles, a, 'only the roles this attempt needs, whole');
  assert.equal(started.roles['worker-default'].model, 'gpt-fixture-a');
  assert.equal(started.roles['code-review'].model, REVIEWER);
  assert.equal(started.configDigest, plain.configDigest, 'the digest stays the main settings file');
  const later = { b: [{ active: 'b', profiles: { a: { roles: a }, b: { roles: b } } }, 'claude-fixture-b'], off: [{ active: null, profiles: { a: { roles: a } } }],
    'edited under the same name': [{ active: 'a', profiles: { a: { roles: b } } }, 'claude-fixture-b'], deleted: [null], broken: ['{"active":'] };
  for (const [name, [value, next]] of Object.entries(later)) {
    live(value && typeof value === 'object' ? JSON.stringify(value) : value);
    for (const pins of [started, plain]) {
      assert.doesNotThrow(() => verify(p.repo, pins, own, base), name);
      const { config } = attemptModelConfig(p.repo, base, { personalRoles: pins.personalRoles, packRoot: own });
      assert.equal(resolveReviewRoles(config, own, pins.roles)['code-review'].model, pins.roles['code-review'].model, name);
    }
    const fresh = newAttempt(p.repo, base, own);
    if (next) assert.deepEqual([fresh.roles[fresh.workerTransport === 'claude-cli' ? 'worker-claude' : 'worker-default'].model, fresh.workerTransport], [next, 'claude-cli'], name);
    else assert.deepEqual(fresh, plain, name);
  }
  // Pins written before this change carry neither the profile nor the transport.
  const { workerTransport: _transport, ...old } = plain;
  assert.doesNotThrow(() => verify(p.repo, old, own, base));
  const { personalRoles: _roles, ...stripped } = started;
  assert.throws(() => verify(p.repo, stripped, own, base), /fingerprint mismatch/, 'the record itself is what the check answers to');
});

test('MONO-822: a profile that names the worker family outranks the product transport, effort alone does not', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root), live = liveProfile(t, root);
  const base = p.commit({ [CONFIG_FILE]: { orchestration: { transport: 'codex-cli' }, models: { roles: { 'worker-claude': { model: 'claude-fixture-product' } } } } });
  const worker = entry => { live({ a: { roles: { 'worker-default': entry } } }); const pins = newAttempt(p.repo, base, own);
    live(null); assert.doesNotThrow(() => verify(p.repo, pins, own, base)); return [pins.workerTransport, Object.values(pins.roles)[0].model, Object.values(pins.roles)[0].effort]; };
  const gpt = defaults.models.roles['worker-default'].gpt;
  assert.deepEqual(worker({ model: 'claude-fixture-own', effort: 'max' }), ['claude-cli', 'claude-fixture-own', 'max']);
  assert.deepEqual(worker({ effort: 'low' }), ['codex-cli', gpt.model, 'low']);
  assert.deepEqual(worker({ model: 'gpt-fixture-own' }).slice(0, 2), ['codex-cli', 'gpt-fixture-own']);
  // A review role the round cannot run refuses the new task by name; it is not swapped for another model.
  live({ a: { roles: { 'code-review': { engine: 'claude', model: 'gemini-fixture' } } } });
  assert.throws(() => newAttempt(p.repo, base, own), /code-review: model gemini-fixture does not run on engine claude/);
  // MONO-1222: the review roles run on Antigravity, Claude inside it included, and the attempt keeps that record.
  for (const model of ['gemini-fixture', 'claude-fixture-own']) {
    live({ a: { roles: { 'code-review': { engine: 'antigravity', model } } } });
    const { engine, model: pinned } = newAttempt(p.repo, base, own).roles['code-review'];
    assert.deepEqual([engine, pinned], ['antigravity', model]);
  }
  // An engine without a model is that family's standard model, not the product's legacy one.
  assert.deepEqual(worker({ engine: 'claude' }).slice(0, 2), ['claude-cli', defaults.models.roles['worker-default'].claude.model]);
  const onClaude = p.commit({ [CONFIG_FILE]: { orchestration: { transport: 'claude-cli' }, models: { roles: { 'worker-claude': { model: 'claude-fixture-product' } } } } });
  live({ a: { roles: { 'worker-default': { effort: 'low' } } } });
  const { model, effort } = newAttempt(p.repo, onClaude, own).roles['worker-claude'];
  assert.deepEqual([model, effort], ['claude-fixture-product', 'low']);
});

test('MONO-822: the old role names follow the profile family, and the complex worker stays complex', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root), live = liveProfile(t, root);
  const onCodex = p.commit({ [CONFIG_FILE]: { orchestration: { transport: 'codex-cli' } } });
  const onClaude = p.commit({ [CONFIG_FILE]: { orchestration: { transport: 'claude-cli' } } });
  const started = (base, role) => { const pins = newAttempt(p.repo, base, own, role); assert.doesNotThrow(() => verify(p.repo, pins, own, base)); return [pins.workerTransport, Object.keys(pins.roles)[0]]; };
  live({ a: { roles: { 'worker-default': { model: 'claude-latest' }, 'worker-complex': { model: 'claude-latest' } } } });
  assert.deepEqual(started(onCodex, 'worker-default'), ['claude-cli', 'worker-claude']);
  assert.deepEqual(started(onCodex, 'worker-complex'), ['claude-cli', 'worker-complex']);
  live({ a: { roles: { 'worker-default': { model: 'gpt-latest' } } } });
  assert.deepEqual(started(onClaude, 'worker-claude'), ['codex-cli', 'worker-default']);
  live(null);
  assert.throws(() => newAttempt(p.repo, onClaude, own, 'worker-default'), /unsupported managed worker role/, 'without a profile the rule is the old one');
});

test('MONO-822: the attempt, the command answer and settings-show name one worker model', async t => {
  const root = scratch(t), p = product(root), live = liveProfile(t, root), file = path.join(p.repo, CONFIG_FILE);
  const legacy = { orchestration: { transport: 'claude-cli' }, models: { roles: { 'worker-claude': { model: 'sonnet', effort: 'low' } } } };
  const worker = entry => ({ 'worker-default': entry });
  const same = async (config, roles, expected, role = 'worker-default') => {
    const base = p.commit({ [CONFIG_FILE]: config, [CHOICES_FILE]: { orchestration: { transport: 'agy-cli' } } });
    live({ a: { roles } });
    const pinned = Object.values(newAttempt(p.repo, base, OWN, role === 'worker-complex' ? role : undefined).roles)[0];
    const { route, problem } = await launchView({ role, host: 'codex', file });
    const shown = settingsView({ file, profile: activeProfile() }).roles[role].codex;
    assert.equal(problem, null);
    for (const [model, effort] of [[pinned.model, pinned.effort], [route.model, route.effort], [shown.model.resolved, shown.effort.resolved]])
      assert.deepEqual([model, effort], expected);
    return shown;
  };
  const { claude, gpt } = defaults.models.roles['worker-default'];
  // The same family keeps the effort the product's worker really has, the legacy Claude role included.
  await same(legacy, worker({ model: 'claude-latest' }), [claude.model, 'low']);
  await same(legacy, worker({ engine: 'claude' }), [claude.model, 'low']);
  const shown = await same(legacy, worker({ effort: 'max' }), ['sonnet', 'max']);
  assert.deepEqual([shown.family.source, shown.model.source, shown.effort.source], ['product', 'product', 'profile']);
  await same(legacy, worker({ model: 'gpt-latest' }), [gpt.model, gpt.effort]);
  await same(legacy, { scout: { effort: 'low' } }, ['sonnet', 'low']);
  const complex = defaults.models.roles['worker-complex'].claude;
  await same(legacy, { 'worker-complex': { effort: 'low' } }, [complex.model, 'low'], 'worker-complex');
  await same({}, worker({ effort: 'low' }), [gpt.model, 'low']);
  const family = async (config, effort) => (await same(config, {}, [gpt.model, effort])).family.source;
  assert.equal(await family({}, gpt.effort), 'pack');
  assert.equal(await family({ models: { roles: worker({ effort: 'low' }) } }, 'low'), 'pack');
  assert.equal(await family({ orchestration: { transport: 'codex-cli' }, models: { roles: worker({ effort: 'low' }) } }, 'low'), 'product');
});

test('MONO-1224: Workbench opens QA and a scout on GPT', async t => {
  const root = scratch(t), p = product(root), file = path.join(p.repo, CONFIG_FILE);
  liveProfile(t, root)({ a: { roles: { qa: { engine: 'codex' }, scout: { engine: 'codex' } } } });
  p.commit({ [CONFIG_FILE]: {} });
  const view = role => launchView({ role, host: 'claude-code', file, workbench: true });
  assert.equal((await view('qa')).problem, null);
  assert.equal((await view('scout')).problem, null);
  liveProfile(t, root)({ a: { roles: { qa: { engine: 'claude', model: REVIEWER } } } });
  assert.equal((await view('qa')).problem, null, 'the QA session takes a full model name');
  // MONO-1226: role qa accepts Antigravity (default model, fused effort, and Claude inside Antigravity).
  const agyDefault = defaults.models.roles.qa.antigravity;
  liveProfile(t, root)({ a: { roles: { qa: { engine: 'antigravity' } } } });
  const agy = await view('qa');
  assert.deepEqual([agy.problem, agy.route.engine, agy.route.model, agy.route.effort], [null, 'antigravity', agyDefault.model, agyDefault.effort]);
  liveProfile(t, root)({ a: { roles: { qa: { engine: 'antigravity', model: `${agyDefault.model}-xhigh` } } } });
  const fused = await view('qa');
  assert.deepEqual([fused.problem, fused.route.engine, fused.route.effort], [null, 'antigravity', 'xhigh']);
});

test('MONO-822: a profile model of another family stops the new attempt by role, as the command says', async t => {
  const root = scratch(t), p = product(root), live = liveProfile(t, root), file = path.join(p.repo, CONFIG_FILE);
  const base = p.commit({ [CONFIG_FILE]: {} });
  live(null);
  const started = newAttempt(p.repo, base, OWN);
  live({ a: { roles: { 'worker-default': { engine: 'codex', model: 'sonnet' } } } });
  const { problem } = await launchView({ role: 'worker-default', host: 'codex', file });
  assert.match(problem, /^worker-default \(sonnet\): модель другой семьи/);
  assert.throws(() => newAttempt(p.repo, base, OWN), { message: problem });
  assert.equal(settingsView({ file, profile: activeProfile() }).roles['worker-default'].codex.error, problem);
  assert.deepEqual(resolveWorkerPins({ worktree: p.repo, base, packRoot: OWN, modelRoutes: started }), started);
});

test('U5: Claude Code refusing a known name at first run keeps its model failure diagnosis', t => {
  const root = scratch(t);
  const result = { type: 'result', subtype: 'success', is_error: true, api_error_status: null, result: 'There is a problem' };
  // The provider has no such model: the result's own status or error type names it.
  assert.equal(streamFailureCause(JSON.stringify({ ...result, api_error_status: 404 })), MODEL_CAUSE);
  assert.equal(streamFailureCause(JSON.stringify({ ...result, error: { type: 'not_found_error' } })), MODEL_CAUSE);
  // Claude Code's own stderr line (captured live 02.12.2026 with an unknown --model).
  assert.equal(stderrInfraCause('[claude-code:unrecognized_model] {"model":"claude-fixture-unknown","query_source":"sdk"}'), MODEL_CAUSE);
  assert.equal(roleFailureCause({ processFailure: true, infra: MODEL_CAUSE }), MODEL_CAUSE);
  assert.ok(ENVIRONMENT_CAUSES.includes(MODEL_CAUSE), 'a review role refused this way does not spend the round');
  // A worker log ending on an error result with that stderr line beside it.
  const logs = path.join(root, 'logs'); fs.mkdirSync(logs);
  const log = path.join(logs, 'MONO-1-mono-deliver-a1.jsonl');
  fs.writeFileSync(log, JSON.stringify({ type: 'system', subtype: 'init' }) + '\n' + JSON.stringify(result) + '\n');
  assert.equal(workerDeathCause(log), 'other', 'without the stderr line the cause stays with the work');
  fs.writeFileSync(log.replace(/\.jsonl$/, '.stderr.log'), '[claude-code:unrecognized_model] {"model":"claude-fixture-unknown","query_source":"sdk"}\n');
  assert.equal(workerDeathCause(log), MODEL_CAUSE);
  assert.equal(uncountedReason(root, 'MONO-1', 1), 'attempt 1: cause=model');
});

test('the review round runs the reviewer the attempt pinned, not the one a later base chooses', async t => {
  const { runReviewRound } = await import('./code-review.mjs');
  const root = scratch(t), own = pack(root, 'pack'), p = product(root);
  const base = p.commit({ [CONFIG_FILE]: {} });
  const pins = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: own });
  // A later main moves the reviewer; the attempt keeps its own.
  fs.writeFileSync(path.join(p.repo, 'change.mjs'), 'export const value = 1;\n');
  const head = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review': { model: 'claude-fixture-later' } } } } });
  const later = attemptModelConfig(p.repo, head).config;
  const seenWith = async roles => {
    const seen = new Set();
    await runReviewRound({ worktree: p.repo, base, head, contract: 'Export value.', config: later, packRoot: OWN, ...(roles ? { roles } : {}) },
      { ensureLogin: async () => ({ status: 'fresh' }), runRole: async ({ route }) => { seen.add(route.model); throw new Error('fixture stop'); } });
    return [...seen];
  };
  assert.deepEqual(await seenWith(pins.roles), [pins.roles['code-review'].model]);
  assert.deepEqual(await seenWith(null), ['claude-fixture-later']);
});

test('MONO-1341: all 14 roles agree across real launch, model-profiles show, and settings-show (text and --json)', async t => {
  const root = scratch(t), p = product(root), live = liveProfile(t, root), file = path.join(p.repo, CONFIG_FILE);
  const host = 'claude-code', roles = Object.keys(defaults.models.roles).filter(takesProfile);
  assert.equal(roles.length, 14);
  const whole = role => WORKER_ROLES.includes(role) || REVIEW_ROUND_ROLES.includes(role);
  const runCli = (script, ...args) => spawnSync(process.execPath, [path.join(OWN, 'scripts', script), ...args],
    { cwd: p.repo, env: { ...process.env, MONO_HOST: 'cli' }, encoding: 'utf8' });
  const realLaunch = (base, role) => {
    try {
      if (whole(role)) {
        const pins = newAttempt(p.repo, base, OWN, role === 'worker-complex' ? role : undefined);
        const key = role === 'worker-default' && pins.workerTransport === 'claude-cli' ? 'worker-claude' : role;
        return { ok: true, route: pins.roles[key] };
      }
      return { ok: true, route: agentRoute({ role, host, file }) };
    } catch (error) { return { ok: false, error: error.message }; }
  };
  const realReviewLaunch = (base, role) => {
    try {
      const personalRoles = attemptPersonalRoles(role, activeProfile()) ?? {};
      const { config } = attemptModelConfig(p.repo, base, { personalRoles, packRoot: OWN });
      const route = resolveReviewRoles(config, OWN)[role];
      const mismatch = Object.hasOwn(personalRoles, role) && modelMismatch(role, route);
      if (mismatch) throw new Error(mismatch);
      return { ok: true, route };
    } catch (error) { return { ok: false, error: error.message }; }
  };
  const parseShow = stdout => {
    const out = new Map();
    let bucket = null;
    for (const line of stdout.split('\n')) {
      if (line === 'Действует на новые запуски:') { bucket = 'ok'; continue; }
      if (/^Здесь .* не запустятся:$/.test(line)) { bucket = 'blocked'; continue; }
      if (bucket && line.startsWith('- ')) {
        const at = line.indexOf(': ');
        out.set(line.slice(2, at), { ok: bucket === 'ok', detail: line.slice(at + 2) });
      }
    }
    return out;
  };
  const showLine = (stdout, label) => stdout.split('\n').find(line => line.startsWith(`${label}: `) || line.startsWith(`${label} (Claude Code): `));
  const cases = [
    ['broken stage-research, no profile', { models: { roles: { 'stage-research': { engine: 'gpt' } } } }, null, 'stage-research', 'product'],
    ['broken stage-research, profile overrides stage-research', { models: { roles: { 'stage-research': { engine: 'gpt' } } } }, { 'stage-research': { engine: 'codex' }, 'worker-default': { model: 'opus' } }, 'stage-research', 'product'],
    ['broken worker-complex, no profile', { models: { roles: { 'worker-complex': { engine: 'gpt' } } } }, null, 'worker-complex', 'product'],
    ['broken worker-complex, profile fixes worker-complex', { models: { roles: { 'worker-complex': { engine: 'gpt' } } } }, { 'worker-complex': { engine: 'codex' } }, 'worker-complex', 'product'],
    ['broken worker-default alias, profile fixes worker-default', { models: { roles: { 'worker-default': { engine: 'codex', model: 'claude-latest' } } } }, { 'worker-default': { engine: 'codex', model: 'gpt-latest' } }, 'worker-default', 'product'],
    ['broken code-review, no profile', { models: { roles: { 'code-review': { engine: 'claude', model: 'gpt-fixture' } } } }, null, 'code-review', 'product'],
    ['broken code-review, profile fixes code-review', { models: { roles: { 'code-review': { engine: 'claude', model: 'gpt-fixture' } } } }, { 'code-review': { engine: 'claude', model: OPUS } }, null, null],
    ['clean settings, no profile', { models: { roles: { qa: { effort: 'low' } } } }, null, null, null],
    ['clean settings, healthy profile', { models: { roles: { qa: { effort: 'low' } } } }, { 'worker-default': { model: 'opus' }, 'code-review': { engine: 'codex' }, 'stage-idea': { effort: 'low' } }, null, null],
    ['clean settings, profile breaks code-review', { models: { roles: { qa: { effort: 'low' } } } }, { 'code-review': { engine: 'claude', model: 'gpt-fixture' }, 'stage-idea': { effort: 'low' } }, 'code-review', 'profile'],
    ['clean settings, profile has incompatible worker-default', { models: { roles: { qa: { effort: 'low' } } } }, { 'worker-default': { engine: 'codex', model: 'sonnet' } }, 'worker-default', 'profile'],
    ['clean settings, profile has incompatible worker-complex', { models: { roles: { qa: { effort: 'low' } } } }, { 'worker-complex': { engine: 'codex', model: 'sonnet' } }, 'worker-complex', 'profile'],
    ['orchestration.transport conflict with worker-default', { orchestration: { transport: 'codex-cli' }, models: { roles: { 'worker-default': { model: 'claude-latest' } } } }, null, 'worker-default', 'product'],
    ['typo in product role name with healthy worker profile', { models: { roles: { 'stage-reseach': { engine: 'codex' } } } }, { 'worker-default': { model: 'opus' } }, 'stage-reseach', 'product'],
    ['MONO-1342: legacy transport fallback', { orchestration: { transport: 'fallback' } }, null, 'orchestration.transport', 'product', 'unsupported managed worker role/transport'],
    ['MONO-1342: legacy transport claude-code-desktop', { orchestration: { transport: 'claude-code-desktop' } }, null, 'orchestration.transport', 'product', 'unsupported managed worker role/transport'],
    ['MONO-1342: legacy transport codex with Claude worker', { orchestration: { transport: 'codex' }, models: { roles: { 'worker-default': { model: 'claude-latest' } } } }, null, 'orchestration.transport', 'product', 'unsupported managed worker role/transport'],
    ['MONO-1342: typo in product role name with model alias', { models: { roles: { 'stage-reseach': { model: 'gpt-latest' } } } }, null, 'stage-reseach', 'product'],
    ['MONO-1342: typo in product role name with trailing dot and model alias', { models: { roles: { 'stage-research.': { model: 'gpt-latest' } } } }, null, 'stage-research.', 'product'],
    ['MONO-1342: typo in product role name with model alias and healthy worker profile', { models: { roles: { 'stage-reseach': { model: 'gpt-latest' } } } }, { 'worker-default': { model: 'opus' } }, 'stage-reseach', 'product'],
  ];
  for (const [name, extra, profileRoles, culprit, blame, reasonText = culprit] of cases) {
    await t.test(name, () => {
      const base = p.commit({ [CONFIG_FILE]: { projectName: 'Fixture', ...extra } });
      live(profileRoles ? { a: { roles: profileRoles } } : null);
      const profShow = runCli('model-profiles.mjs', 'show', '--host', host, '--config', file);
      assert.equal(profShow.status, 0, `${name}: ${profShow.stderr}`);
      const shown = parseShow(profShow.stdout);
      const settingsJson = JSON.parse(runCli('settings-show.mjs', '--config', file, '--json').stdout);
      const settingsText = runCli('settings-show.mjs', '--config', file).stdout;
      for (const role of roles) {
        const tag = `${name} / ${role}`, label = ROLE_LABELS[role];
        const real = realLaunch(base, role);
        // MONO-1478: settings-show isolates review rows from worker-default/transport errors and matches review launch.
        const showExpected = REVIEW_ROUND_ROLES.includes(role) ? realReviewLaunch(base, role) : real;
        const row = shown.get(label), view = settingsJson.roles[role][host], textRow = showLine(settingsText, label);
        assert.ok(row && textRow, `${tag}: missing output row`);
        assert.equal(row.ok, real.ok, `${tag}: show=${row.ok} vs real=${real.ok} (${real.error ?? row.detail})`);
        assert.equal(!view.error, showExpected.ok, `${tag}: settings-show --json=${!view.error} vs expected=${showExpected.ok}`);
        assert.equal(!textRow.includes(': ошибка: '), showExpected.ok, `${tag}: settings-show text vs expected=${showExpected.ok} (${textRow})`);
        if (real.ok) {
          assert.ok(row.detail.includes(real.route.model), `${tag}: show model (${row.detail})`);
        } else {
          assert.ok(row.detail.includes(reasonText), `${tag}: show reason names ${reasonText} (${row.detail})`);
          const hint = row.detail.split('Что исправить: ')[1] ?? '';
          assert.ok(hint.includes(culprit), `${tag}: hint names ${culprit}, not ${role} (${hint})`);
          assert.match(hint, blame === 'profile' ? new RegExp(`--role ${culprit}`) : /в настройках продукта/, `${tag}: hint blames ${blame} (${hint})`);
        }
        if (showExpected.ok) {
          assert.equal(view.model.resolved, showExpected.route.model, `${tag}: settings-show model`);
        } else {
          assert.ok(view.error.includes(reasonText), `${tag}: json error names ${reasonText} (${view.error})`);
          assert.ok(textRow.includes(reasonText), `${tag}: text error names ${reasonText} (${textRow})`);
        }
      }
      if (name.includes('incompatible worker-complex')) {
        for (const role of ['worker-default', 'code-review', 'code-review-checker']) assert.equal(shown.get(ROLE_LABELS[role]).ok, true, `${name}: ${role} stays working`);
      }
    });
  }
});

test('MONO-1467 p1: fused Antigravity model effort applies across worker, scout, and reviewer; explicit effort wins; started pins stay intact', async t => {
  const root = scratch(t), p = product(root), file = path.join(p.repo, CONFIG_FILE);
  liveProfile(t, root)(null);
  const claudeLow = ['claude', 'opus', '5', '5', 'low'].join('-');
  const agy = workerTransport('agy-cli');
  const argVal = (args, flag) => args[args.indexOf(flag) + 1];

  for (const model of ['gemini-4-neon-low', claudeLow]) {
    const cfg = {
      models: {
        roles: {
          'worker-default': { engine: 'antigravity', model },
          'worker-complex': { engine: 'antigravity', model },
          scout: { engine: 'antigravity', model },
          'code-review': { engine: 'antigravity', model },
          'code-review-checker': { engine: 'antigravity', model },
        },
      },
    };
    const base = p.commit({ [CONFIG_FILE]: cfg });
    const worker = resolveWorkerRole('worker-default', cfg, 'agy-cli', { packRoot: OWN });
    const complex = resolveWorkerRole('worker-complex', cfg, 'agy-cli', { packRoot: OWN });
    const scout = agentRoute({ role: 'scout', host: 'codex', file });
    const review = resolveReviewRoles(cfg, OWN);
    assert.deepEqual(
      [worker.effort, complex.effort, scout.effort, review['code-review'].effort, review['code-review-checker'].effort],
      ['low', 'low', 'low', 'low', 'low'],
      `${model}: fused effort must apply to every role`,
    );

    const cliInv = agy.invocation(
      { worktree: p.repo, model_launch: { model_parameter: worker.model, effort_parameter: worker.effort } },
      { reportsDir: p.repo, prompt: 'go', resume: false },
    );
    assert.equal(argVal(cliInv.args, '--effort'), 'low', `${model}: agy-cli worker --effort`);
    const wbParams = spawnAgentParams(
      { issue: 'MONO-1', worktree: p.repo, dispatchFile: '/tmp/d.md', transport: 'agy-cli', model: worker.model, effort: worker.effort },
      { title: 'Demo', timing: 't' },
    );
    assert.equal(wbParams.effort, 'low', `${model}: Workbench spawn effort`);
    const revInv = roleInvocation('code-review', review['code-review'], { scratch: root, worktree: p.repo, schemaFile: 's.json' });
    assert.equal(argVal(revInv.args, '--effort'), 'low', `${model}: reviewer --effort`);

    const view = settingsView({ file, packRoot: OWN });
    assert.deepEqual(view.roles['worker-default'].codex.effort, { value: null, resolved: 'low', source: 'product' });
    assert.deepEqual(view.roles['code-review'].codex.effort, { value: null, resolved: 'low', source: 'product' });

    // Explicit effort beats embedded suffix across all roles.
    const explicitCfg = {
      models: {
        roles: {
          'worker-default': { engine: 'antigravity', model, effort: 'high' },
          scout: { engine: 'antigravity', model, effort: 'high' },
          'code-review': { engine: 'antigravity', model, effort: 'high' },
        },
      },
    };
    p.commit({ [CONFIG_FILE]: explicitCfg });
    assert.equal(resolveWorkerRole('worker-default', explicitCfg, 'agy-cli', { packRoot: OWN }).effort, 'high');
    assert.equal(agentRoute({ role: 'scout', host: 'codex', file }).effort, 'high');
    assert.equal(resolveReviewRoles(explicitCfg, OWN)['code-review'].effort, 'high');

    // Started attempts (pins) preserve their model & effort:
    // 1) A pin created on the new rule survives later product config changes.
    const newPins = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: OWN, workerTransport: 'agy-cli' });
    assert.equal(newPins.roles['worker-default'].effort, 'low');
    assert.equal(newPins.roles['code-review'].effort, 'low');
    const changed = p.commit({ [CONFIG_FILE]: { models: { roles: { 'worker-default': { engine: 'antigravity', model, effort: 'high' } } } } });
    assert.doesNotThrow(() => verify(p.repo, newPins, OWN, changed));
    assert.equal(resolveReviewRoles(explicitCfg, OWN, newPins.roles)['code-review'].effort, 'low');

    // 2) A full historical pin set recorded by the base version (all Antigravity roles at effort='high') stays valid,
    //    while mixed old/new efforts (high/low/low or low/high/high) and tampered routes are rejected.
    const legacyRoute = route => {
      const bare = { ...route, effort: 'high' };
      delete bare.fingerprint;
      return { ...bare, fingerprint: digest({ route: bare, configDigest: newPins.configDigest }) };
    };
    const historicalAll = {
      ...newPins,
      roles: Object.fromEntries(Object.entries(newPins.roles).map(([name, route]) => [name, legacyRoute(route)])),
    };
    assert.doesNotThrow(() => verify(p.repo, historicalAll, OWN, changed));
    assert.deepEqual(
      resolveWorkerPins({ worktree: p.repo, base, packRoot: OWN, role: 'worker-default', modelRoutes: historicalAll }),
      historicalAll,
    );
    const mixedWorkerHigh = {
      ...newPins,
      roles: { ...newPins.roles, 'worker-default': legacyRoute(newPins.roles['worker-default']) },
    };
    const mixedReviewHigh = {
      ...newPins,
      roles: {
        ...newPins.roles,
        'code-review': legacyRoute(newPins.roles['code-review']),
        'code-review-checker': legacyRoute(newPins.roles['code-review-checker']),
      },
    };
    for (const mixed of [mixedWorkerHigh, mixedReviewHigh]) {
      assert.throws(() => verify(p.repo, mixed, OWN, changed), /fingerprint mismatch/);
      assert.throws(
        () => resolveWorkerPins({ worktree: p.repo, base, packRoot: OWN, role: 'worker-default', modelRoutes: mixed }),
        /fingerprint mismatch/,
      );
    }
    const tampered = {
      ...newPins,
      roles: {
        ...newPins.roles,
        'worker-default': { ...newPins.roles['worker-default'], effort: 'medium' },
      },
    };
    assert.throws(() => verify(p.repo, tampered, OWN, changed), /fingerprint mismatch/);
  }
});

test('MONO-1467 r1: historical pins (3-role spawn --pins, second-voice, Antigravity short-Claude reviewers) and fable-custom-low', async t => {
  const root = scratch(t), p = product(root), file = path.join(p.repo, CONFIG_FILE);
  const prevHost = process.env.MONO_HOST;
  process.env.MONO_HOST = 'cli';
  t.after(() => { if (prevHost === undefined) delete process.env.MONO_HOST; else process.env.MONO_HOST = prevHost; });
  liveProfile(t, root)(null);

  const pinRoute = (route, configDigest) => ({ ...route, fingerprint: digest({ route, configDigest }) });
  const google = { id: 'google', endpoint: null };
  const openai = { id: 'openai', endpoint: null };
  const anthropic = { id: 'anthropic', endpoint: null };

  // Defect 2 + mixture guard: full 3-role Antigravity pin set from base passes resolveModelRoutes, resolveWorkerPins, and spawn.mjs --pins.
  await t.test('defect 2: full 3-role base pin set passes resolveModelRoutes and spawn --pins; mixed high/low/low and tampering fail', () => {
    const agy3Cfg = {
      models: {
        roles: {
          'worker-default': { engine: 'antigravity', model: 'gemini-4-neon-low' },
          'code-review': { engine: 'antigravity', model: 'gemini-4-neon-low' },
          'code-review-checker': { engine: 'antigravity', model: 'gemini-4-neon-low' },
        },
      },
    };
    const agy3Base = p.commit({ [CONFIG_FILE]: agy3Cfg });
    const agy3Digest = digest(agy3Cfg);
    const agy3High = pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: google, credentialEnv: null }, agy3Digest);
    const agy3Low = pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'low', provider: google, credentialEnv: null }, agy3Digest);
    const base3Pins = {
      base: agy3Base, configDigest: agy3Digest, choices: true, workerTransport: 'agy-cli',
      roles: { 'worker-default': agy3High, 'code-review': agy3High, 'code-review-checker': agy3High },
    };
    assert.deepEqual(
      resolveModelRoutes(p.repo, agy3Base, 'worker-default', { packRoot: OWN, workerTransport: 'agy-cli', pinnedRoles: base3Pins.roles }),
      base3Pins,
    );
    const pinsReqFile = path.join(root, 'spawn-pins-req.json');
    fs.writeFileSync(pinsReqFile, JSON.stringify({ worktree: p.repo, base: agy3Base, packRoot: OWN, role: 'worker-default', modelRoutes: base3Pins }));
    const spawnOk = spawnSync(process.execPath, [path.join(OWN, 'scripts/orchestrator/spawn.mjs'), '--pins', pinsReqFile], { encoding: 'utf8' });
    assert.equal(spawnOk.status, 0, spawnOk.stderr);
    assert.deepEqual(JSON.parse(spawnOk.stdout), base3Pins);

    const mixedReqFile = path.join(root, 'spawn-pins-mixed.json');
    fs.writeFileSync(mixedReqFile, JSON.stringify({
      worktree: p.repo, base: agy3Base, packRoot: OWN, role: 'worker-default',
      modelRoutes: { ...base3Pins, roles: { 'worker-default': agy3High, 'code-review': agy3Low, 'code-review-checker': agy3Low } },
    }));
    const spawnMixed = spawnSync(process.execPath, [path.join(OWN, 'scripts/orchestrator/spawn.mjs'), '--pins', mixedReqFile], { encoding: 'utf8' });
    assert.notEqual(spawnMixed.status, 0, 'mixed high/low/low pins must fail spawn --pins');
    assert.match(spawnMixed.stderr, /fingerprint mismatch/);

    // Tampering model, engine, provider, or settings still fails.
    for (const [label, mutated] of [
      ['tampered model', pinRoute({ engine: 'antigravity', model: 'gemini-4-carbon-low', effort: 'high', provider: google, credentialEnv: null }, agy3Digest)],
      ['tampered engine', pinRoute({ engine: 'codex', model: 'gemini-4-neon-low', effort: 'high', provider: openai, credentialEnv: null }, agy3Digest)],
      ['tampered provider', pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: { id: 'custom', endpoint: 'https://api.example.invalid' }, credentialEnv: 'CUSTOM_KEY' }, agy3Digest)],
    ]) {
      const bad = { ...base3Pins, roles: { ...base3Pins.roles, 'code-review': mutated } };
      assert.throws(() => verify(p.repo, bad, OWN, agy3Base), /fingerprint mismatch/, label);
    }
  });

  // Defect 3: historical second-voice pin on Antigravity (effort='high' from base) passes verifyModelPins on both hosts.
  await t.test('defect 3: historical second-voice pin passes verifyModelPins on both hosts and rejects tampering', () => {
    const voiceCfg = { models: { roles: { 'second-voice': { engine: 'antigravity', model: 'gemini-4-neon-low' } } } };
    const voiceBase = p.commit({ [CONFIG_FILE]: voiceCfg });
    const voiceDigest = digest(voiceCfg);
    const voicePins = {
      base: voiceBase, configDigest: voiceDigest, choices: true,
      roles: {
        'second-voice': pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: google, credentialEnv: null }, voiceDigest),
        'code-review': pinRoute({ engine: 'claude', model: 'opus', effort: 'high', provider: anthropic, credentialEnv: null }, voiceDigest),
        'code-review-checker': pinRoute({ engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null }, voiceDigest),
      },
    };
    assert.doesNotThrow(() => verify(p.repo, voicePins, OWN, voiceBase));
    const voiceBad = {
      ...voicePins,
      roles: {
        ...voicePins.roles,
        'second-voice': pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'medium', provider: google, credentialEnv: null }, voiceDigest),
      },
    };
    assert.throws(() => verify(p.repo, voiceBad, OWN, voiceBase), /fingerprint mismatch/);
  });

  // Defect 1: historical pins with short Claude names on Antigravity reviewers pass verifyModelPins and resolveWorkerPins, while new selections still reject.
  await t.test('defect 1: historical Antigravity short-Claude reviewer pins pass verifyModelPins and resolveWorkerPins', () => {
    for (const [revRole, shortModel] of [['code-review', 'opus'], ['code-review-checker', 'fable']]) {
      const cfg = { models: { roles: { [revRole]: { engine: 'antigravity', model: shortModel } } } };
      const base = p.commit({ [CONFIG_FILE]: cfg });
      const cfgDigest = digest(cfg);
      const oldPins = {
        base, configDigest: cfgDigest, choices: true, workerTransport: 'codex-cli',
        roles: {
          'worker-default': pinRoute({ engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null }, cfgDigest),
          'code-review': pinRoute(revRole === 'code-review'
            ? { engine: 'antigravity', model: shortModel, effort: 'high', provider: google, credentialEnv: null }
            : { engine: 'claude', model: 'opus', effort: 'high', provider: anthropic, credentialEnv: null }, cfgDigest),
          'code-review-checker': pinRoute(revRole === 'code-review-checker'
            ? { engine: 'antigravity', model: shortModel, effort: 'high', provider: google, credentialEnv: null }
            : { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null }, cfgDigest),
        },
      };
      assert.throws(() => resolveWorkerPins({ worktree: p.repo, base, packRoot: OWN }), new RegExp(`${revRole} \\(${shortModel}\\): модель другой семьи, выбран Antigravity`));
      assert.doesNotThrow(() => verify(p.repo, oldPins, OWN, base), `${revRole}=${shortModel}: verifyModelPins`);
      assert.deepEqual(
        resolveWorkerPins({ worktree: p.repo, base, packRoot: OWN, role: 'worker-default', modelRoutes: oldPins }),
        oldPins,
        `${revRole}=${shortModel}: resolveWorkerPins`,
      );
      const tamperedEffort = {
        ...oldPins,
        roles: { ...oldPins.roles, [revRole]: pinRoute({ engine: 'antigravity', model: shortModel, effort: 'low', provider: google, credentialEnv: null }, cfgDigest) },
      };
      assert.throws(() => verify(p.repo, tamperedEffort, OWN, base), /fingerprint mismatch|модель другой семьи/, `${revRole}=${shortModel}: tampered effort`);
    }
  });

  // Round 2 defect 3: impossible combination (old short Claude reviewer + new fused low worker) is rejected everywhere.
  await t.test('r2 defect 3: mixed short-Claude reviewer and new fused worker effort is rejected', () => {
    const mixCfg = {
      models: {
        roles: {
          'worker-default': { engine: 'antigravity', model: 'gemini-4-neon-low' },
          'code-review': { engine: 'antigravity', model: 'opus' },
        },
      },
    };
    const mixBase = p.commit({ [CONFIG_FILE]: mixCfg });
    const mixDigest = digest(mixCfg);
    const workerLow = pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'low', provider: google, credentialEnv: null }, mixDigest);
    const workerHigh = pinRoute({ engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: google, credentialEnv: null }, mixDigest);
    const reviewOpus = pinRoute({ engine: 'antigravity', model: 'opus', effort: 'high', provider: google, credentialEnv: null }, mixDigest);
    const checkerDefault = pinRoute({ engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null }, mixDigest);
    const impossible = {
      base: mixBase, configDigest: mixDigest, choices: true, workerTransport: 'agy-cli',
      roles: { 'worker-default': workerLow, 'code-review': reviewOpus, 'code-review-checker': checkerDefault },
    };
    assert.throws(() => verify(p.repo, impossible, OWN, mixBase), /модель другой семьи|fingerprint mismatch/);
    assert.throws(() => resolveWorkerPins({ worktree: p.repo, base: mixBase, packRoot: OWN, role: 'worker-default', modelRoutes: impossible }), /модель другой семьи|fingerprint mismatch/);
    assert.throws(() => resolveModelRoutes(p.repo, mixBase, 'worker-default', { packRoot: OWN, workerTransport: 'agy-cli', pinnedRoles: impossible.roles }), /модель другой семьи|fingerprint mismatch/);

    const authenticOld = { ...impossible, roles: { ...impossible.roles, 'worker-default': workerHigh } };
    assert.doesNotThrow(() => verify(p.repo, authenticOld, OWN, mixBase));
    assert.deepEqual(
      resolveWorkerPins({ worktree: p.repo, base: mixBase, packRoot: OWN, role: 'worker-default', modelRoutes: authenticOld }),
      authenticOld,
    );
  });

  // Round 2 defect 1: retrying a saved spawn.json via `spawn.mjs --request` preserves legacy pins for worker suffix, reviewer suffix, and code-review=opus.
  await t.test('r2 defect 1: spawn.mjs --request retry of saved spawn.json keeps legacy pins across worker suffix, reviewer suffix, and code-review=opus', () => {
    const binDir = path.join(root, 'stub-bin');
    const modeFile = path.join(root, 'stub-mode');
    fs.mkdirSync(binDir, { recursive: true });
    const makeStub = (name, initLine) => {
      const target = path.join(binDir, name);
      fs.writeFileSync(target, `#!${process.execPath}
const fs = require('node:fs');
if (fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() === 'fail') {
  console.error('transient launch failure');
  process.exit(1);
}
console.log(${JSON.stringify(initLine)});
`, { mode: 0o700 });
    };
    makeStub('agy', JSON.stringify({ event: 'init', conversation_id: '11111111-2222-4333-8444-555555555555', init: { model: 'gemini-4-neon-high' } }));
    makeStub('codex', JSON.stringify({ type: 'thread.started', thread_id: '22222222-3333-4444-8555-666666666666' }));
    const packDir = fixturePack();
    const installed = packLayout(packDir).identity();
    const gitDir = fs.realpathSync(git(p.repo, 'rev-parse', '--absolute-git-dir'));
    const spawnEnv = { ...process.env, HOME: path.join(root, 'fake-home'), MONO_HOST: 'cli', PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
    fs.mkdirSync(spawnEnv.HOME, { recursive: true });
    registerFixtureCatalog(root, { t, home: spawnEnv.HOME });

    const cases = [
      ['worker-suffix', 'AGY-1', 'agy-cli', { 'worker-default': { engine: 'antigravity', model: 'gemini-4-neon-low' } }, {
        'worker-default': { engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: google, credentialEnv: null },
        'code-review': { engine: 'claude', model: 'opus', effort: 'high', provider: anthropic, credentialEnv: null },
        'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null },
      }],
      ['reviewer-suffix', 'AGY-2', 'codex-cli', { 'code-review': { engine: 'antigravity', model: 'gemini-4-neon-low' } }, {
        'worker-default': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null },
        'code-review': { engine: 'antigravity', model: 'gemini-4-neon-low', effort: 'high', provider: google, credentialEnv: null },
        'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null },
      }],
      ['reviewer-opus', 'AGY-3', 'codex-cli', { 'code-review': { engine: 'antigravity', model: 'opus' } }, {
        'worker-default': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null },
        'code-review': { engine: 'antigravity', model: 'opus', effort: 'high', provider: google, credentialEnv: null },
        'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: openai, credentialEnv: null },
      }],
    ];
    for (const [label, issue, workerTransport, roleOverrides, rawRoles] of cases) {
      const cfg = { models: { roles: roleOverrides } };
      const base = p.commit({ [CONFIG_FILE]: cfg });
      const cfgDigest = digest(cfg);
      const modelRoutes = {
        base, configDigest: cfgDigest, choices: true, workerTransport,
        roles: Object.fromEntries(Object.entries(rawRoles).map(([r, route]) => [r, pinRoute(route, cfgDigest)])),
      };
      const stateDir = path.join(root, `spawn-${label}`);
      const reportsDir = path.join(stateDir, 'reports'), evidenceDir = path.join(root, `evidence-${label}`), tempDir = path.join(root, `tmp-${label}`);
      for (const dir of [reportsDir, evidenceDir, tempDir]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'control.json'), JSON.stringify({ state: 'active', halt: false }));
      fs.writeFileSync(path.join(stateDir, 'workers.json'), '{}');
      const dispatchFile = path.join(stateDir, 'dispatch.md');
      fs.writeFileSync(dispatchFile, '# Fixture dispatch\n');
      const spawnJson = path.join(stateDir, 'spawn.json');
      const branch = `sasha/${label}`;
      git(p.repo, 'checkout', '-q', '-B', branch);
      const req = {
        root: stateDir, issue, worktree: p.repo, branch, base, packRoot: packDir, skillsRoot: path.join(packDir, 'skills'),
        ...installed, role: 'worker-default', transport: workerTransport, modelRoutes,
        dispatchFile, evidenceRoot: evidenceDir, writable_roots: [tempDir],
        workerWritableRoots: [...new Set([p.repo, reportsDir, gitDir, tempDir].map(d => fs.realpathSync(d)))].sort(),
        lifecycle_moves: [], config: file, product_name: `fixture-${label}`,
        profile: 'full', risk: 'standard', critical: null, afk: true, openDecisions: 0,
      };
      fs.writeFileSync(spawnJson, JSON.stringify(req));

      // First attempt fails at launch (transient CLI failure, NOT pin mismatch).
      fs.writeFileSync(modeFile, 'fail');
      const first = spawnSync(process.execPath, [path.join(packDir, 'scripts/orchestrator/spawn.mjs'), '--request', spawnJson], { env: spawnEnv, encoding: 'utf8' });
      assert.notEqual(first.status, 0, `${label}: first failed attempt exits non-zero`);
      assert.doesNotMatch(first.stderr, /fingerprint mismatch|модель другой семьи/, `${label}: first failure must not be pin rejection (${first.stderr})`);

      // Retry of the exact saved spawn.json succeeds and preserves the recorded pins.
      fs.writeFileSync(modeFile, 'ok');
      const retry = spawnSync(process.execPath, [path.join(packDir, 'scripts/orchestrator/spawn.mjs'), '--request', spawnJson], { env: spawnEnv, encoding: 'utf8' });
      assert.equal(retry.status, 0, `${label}: retry failed: ${retry.stderr}`);
      const spawned = JSON.parse(retry.stdout);
      const saved = JSON.parse(fs.readFileSync(path.join(stateDir, 'workers.json'), 'utf8'))[issue];
      assert.deepEqual(saved.modelRoutes, modelRoutes, `${label}: saved pins preserved`);
      assert.equal(saved.effort, modelRoutes.roles['worker-default'].effort, `${label}: worker effort preserved`);
      for (const pid of [spawned.pid, spawned.collector?.pid]) {
        if (pid) try { process.kill(pid, 'SIGTERM'); } catch {}
      }
    }
  });

  // Defect 4: fable-custom-low is accepted consistently across all roles (Antigravity and Codex); exact fable and opus/sonnet/haiku prefixes still reject.
  await t.test('defect 4: fable-custom-low works consistently across all roles on Antigravity and Codex', () => {
    const custom = 'fable-custom-low';
    assert.equal(modelMismatch('scout', { engine: 'antigravity', model: custom }), null);
    assert.equal(modelMismatch('scout', { engine: 'codex', model: custom }), null);
    // MONO-1478: Antigravity rejects only exact short Claude names; Codex keeps rejecting opus/sonnet/haiku prefixes too.
    for (const exactShort of ['fable', 'opus', 'sonnet', 'haiku']) {
      assert.ok(modelMismatch('scout', { engine: 'antigravity', model: exactShort }), `antigravity rejects ${exactShort}`);
      assert.ok(modelMismatch('scout', { engine: 'codex', model: exactShort }), `codex rejects ${exactShort}`);
    }
    for (const prefixed of ['opus-custom', 'sonnet-custom', 'haiku-custom']) {
      assert.equal(modelMismatch('scout', { engine: 'antigravity', model: prefixed }), null, `antigravity accepts ${prefixed}`);
      assert.ok(modelMismatch('scout', { engine: 'codex', model: prefixed }), `codex rejects ${prefixed}`);
    }
    const allAgyRoles = ['worker-default', 'worker-complex', 'code-review', 'code-review-checker', 'scout', 'idea-helper', 'second-voice', 'qa', 'stage-idea', 'stage-design'];
    const customAgyCfg = { models: { roles: Object.fromEntries(allAgyRoles.map(role => [role, { engine: 'antigravity', model: custom }])) } };
    p.commit({ [CONFIG_FILE]: customAgyCfg });
    assert.equal(resolveWorkerRole('worker-default', customAgyCfg, 'agy-cli', { packRoot: OWN }).effort, 'low');
    assert.equal(resolveWorkerRole('worker-complex', customAgyCfg, 'agy-cli', { packRoot: OWN }).effort, 'low');
    assert.equal(resolveReviewRoles(customAgyCfg, OWN)['code-review'].effort, 'low');
    assert.equal(resolveReviewRoles(customAgyCfg, OWN)['code-review-checker'].effort, 'low');
    const shownAgy = settingsView({ file, packRoot: OWN });
    for (const role of allAgyRoles) {
      assert.equal(shownAgy.roles[role]['claude-code'].error, undefined, `settingsView ${role} antigravity`);
      assert.equal(shownAgy.roles[role]['claude-code'].effort.resolved, 'low', `settingsView ${role} effort`);
    }
    for (const role of ['scout', 'idea-helper', 'second-voice', 'qa', 'stage-idea', 'stage-design']) {
      assert.equal(agentRoute({ role, host: 'claude-code', file }).effort, 'low', `agentRoute ${role} antigravity`);
    }
    const customCodexCfg = { models: { roles: { 'worker-default': { engine: 'codex', model: custom }, scout: { engine: 'codex', model: custom }, 'stage-idea': { engine: 'codex', model: custom } } } };
    p.commit({ [CONFIG_FILE]: customCodexCfg });
    const shownCodex = settingsView({ file, packRoot: OWN });
    for (const role of ['worker-default', 'scout', 'stage-idea']) {
      assert.equal(shownCodex.roles[role].codex.error, undefined, `settingsView ${role} codex`);
    }
    assert.equal(agentRoute({ role: 'scout', host: 'codex', file }).model, custom);
    assert.equal(agentRoute({ role: 'stage-idea', host: 'codex', file }).model, custom);
  });
});

test('MONO-1467 p2: short Claude names on Antigravity are rejected identically across all roles', async t => {
  const root = scratch(t), p = product(root), file = path.join(p.repo, CONFIG_FILE);
  const prevHost = process.env.MONO_HOST;
  process.env.MONO_HOST = 'cli';
  t.after(() => { if (prevHost === undefined) delete process.env.MONO_HOST; else process.env.MONO_HOST = prevHost; });
  const setProfile = liveProfile(t, root);
  setProfile(null);
  for (const shortName of ['opus', 'sonnet', 'haiku', 'fable']) {
    const expected = role => `${role} (${shortName}): модель другой семьи, выбран Antigravity`;
    assert.equal(modelMismatch('stage-idea', { engine: 'antigravity', model: shortName }), expected('stage-idea'));

    // Product config across every role family.
    const workerCfg = { models: { roles: { 'worker-default': { engine: 'antigravity', model: shortName }, 'worker-complex': { engine: 'antigravity', model: shortName } } } };
    const workerBase = p.commit({ [CONFIG_FILE]: workerCfg });
    assert.throws(() => resolveWorkerRole('worker-default', workerCfg, 'agy-cli', { packRoot: OWN }), { message: expected('worker-default') });
    assert.throws(() => resolveWorkerRole('worker-complex', workerCfg, 'agy-cli', { packRoot: OWN }), { message: expected('worker-complex') });
    assert.throws(() => resolveWorkerPins({ worktree: p.repo, base: workerBase, packRoot: OWN }), { message: expected('worker-default') });
    assert.equal(settingsView({ file, packRoot: OWN }).roles['worker-default'].codex.error, expected('worker-default'));

    const reviewCfg = { models: { roles: { 'code-review': { engine: 'antigravity', model: shortName } } } };
    assert.throws(() => resolveReviewRoles(reviewCfg, OWN), { message: expected('code-review') });
    const checkerCfg = { models: { roles: { 'code-review-checker': { engine: 'antigravity', model: shortName } } } };
    assert.throws(() => resolveReviewRoles(checkerCfg, OWN), { message: expected('code-review-checker') });

    for (const [role, extra] of [
      ['scout', { kind: 'code' }],
      ['idea-helper', {}],
      ['second-voice', {}],
      ['qa', {}],
      ['stage-idea', {}],
      ['stage-design', {}],
    ]) {
      p.commit({ [CONFIG_FILE]: { models: { roles: { [role]: { engine: 'antigravity', model: shortName } } } } });
      assert.throws(() => agentRoute({ role, host: 'claude-code', file }), { message: expected(role) }, `${role} ${shortName} agentRoute`);
      await assert.rejects(() => prepareAgentLaunch({ role, host: 'claude-code', file, ...extra }), { message: expected(role) }, `${role} ${shortName} prepareAgentLaunch`);
      assert.equal(settingsView({ file, packRoot: OWN }).roles[role]['claude-code'].error, expected(role), `${role} ${shortName} settingsView`);
    }

    // Personal profile also rejects short Claude names on Antigravity (including fable).
    p.commit({ [CONFIG_FILE]: {} });
    setProfile({ a: { roles: { 'worker-default': { engine: 'antigravity', model: shortName }, scout: { engine: 'antigravity', model: shortName } } } });
    assert.equal((await launchView({ role: 'worker-default', host: 'codex', file })).problem, expected('worker-default'));
    assert.equal((await launchView({ role: 'scout', host: 'claude-code', file })).problem, expected('scout'));
    setProfile(null);
  }
});

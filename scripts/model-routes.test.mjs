// MONO-548: models by name or alias, the choices file in routes and pins, availability before launch, no pair records.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { resolveModelRoutes, attemptModelConfig, digest, workerDeathCause, stderrInfraCause, streamFailureCause, MODEL_CAUSE } from './runtime.mjs';
import { verifyModelPins } from './gate.mjs';
import { resolveReviewRoles, roleFailureCause, ENVIRONMENT_CAUSES } from './code-review.mjs';
import { checkModels } from './login-preflight.mjs';
import { uncountedReason } from './orchestrator/command-state.mjs';
import { CONFIG_FILE, CHOICES_FILE } from './settings.mjs';

const OWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaults = JSON.parse(fs.readFileSync(path.join(OWN, 'scripts/settings-defaults.json'), 'utf8'));
const packModel = (role, family) => defaults.models.roles[role][family].model;
// Model names come from the defaults file (validate-workflow keeps model ids out of scripts).
const SOL = packModel('worker-default', 'gpt'), ASTRA = packModel('second-voice', 'gpt'), OPUS = packModel('worker-claude', 'claude');
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
  // A name equal to the pack's model is pinned by the product (AE2): the newer pack does not move it.
  const named = p.commit({ [CONFIG_FILE]: { models: { roles: { 'worker-default': { model: packModel('worker-default', 'gpt') } } } } });
  assert.equal(resolveModelRoutes(p.repo, named, 'worker-default', { packRoot: after }).roles['worker-default'].model, packModel('worker-default', 'gpt'));
  // Old pins with the legacy reviewer stay valid; a missing attempt pack folder refuses with «start a new attempt».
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
  const second = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review': { model: ASTRA } } } } });
  const chosen = resolveModelRoutes(p.repo, second, 'worker-default', { packRoot: own });
  assert.equal(chosen.roles['code-review'].model, ASTRA);
  assert.equal(chosen.configDigest, early.configDigest, 'producer and verifier bind the main file only');
  assert.equal(chosen.configDigest, attemptModelConfig(p.repo, second).configDigest);
  assert.equal(chosen.choices, true, 'new pins say they were built with the choices file');
  // Pins from before this change were built from the main file alone (no `choices` field), even on a base that already
  // carried a choices file: they keep verifying by that rule. The same pins marked as new-shape would not.
  const old = resolveModelRoutes(p.repo, second, 'worker-default', { packRoot: own, choices: false });
  assert.equal(Object.hasOwn(old, 'choices'), false);
  assert.equal(old.roles['code-review'].model, packModel('code-review', 'gpt'), 'the old rule ignores the choices file');
  assert.doesNotThrow(() => verify(p.repo, old, own, second));
  assert.throws(() => verify(p.repo, { ...old, choices: true }, own, second), /model route fingerprint mismatch: code-review/);
  const { choices: _flag, ...unmarked } = chosen;
  assert.throws(() => verify(p.repo, unmarked, own, second), /model route fingerprint mismatch: code-review/);
  // The attempt started before the choice and the new one both pass the pin check on the later base.
  assert.doesNotThrow(() => verify(p.repo, early, own, second));
  assert.doesNotThrow(() => verify(p.repo, chosen, own, second));
  // The choice changes again after the launch: the pins still hold and the review runs the attempt's model.
  const third = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review': { model: SOL } } } } });
  assert.doesNotThrow(() => verify(p.repo, chosen, own, third));
  const now = attemptModelConfig(p.repo, third).config;
  assert.equal(resolveReviewRoles(now, own)['code-review'].model, SOL, 'a new attempt would take the new choice');
  assert.equal(resolveReviewRoles(now, own, chosen.roles)['code-review'].model, ASTRA, 'the attempt reviews on its own model');
  // An alias in the choices file resolves like one in the main file.
  const fourth = p.commit({ [CHOICES_FILE]: { models: { roles: { 'worker-default': { model: 'gpt-latest' } } } } });
  assert.equal(resolveModelRoutes(p.repo, fourth, 'worker-default', { packRoot: own }).roles['worker-default'].model, packModel('worker-default', 'gpt'));
});

test('U3: launch pins accept both review roles on Claude; pair records change nothing', t => {
  const root = scratch(t), own = pack(root, 'pack'), p = product(root);
  const same = { models: { roles: { 'code-review': { engine: 'claude', model: packModel('code-review-checker', 'claude'), effort: 'high' } } } };
  const base = p.commit({ [CONFIG_FILE]: same });
  const pinned = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: own });
  assert.equal(pinned.roles['code-review'].engine, 'claude');
  assert.equal(pinned.roles['code-review-checker'].engine, 'claude');
  assert.doesNotThrow(() => verify(p.repo, pinned, own, base));
  const withRecords = { models: { ...same.models, pairingAccepted: [{ producer: { role: 'worker-default' }, reviewer: {}, riskClasses: [], linearDecision: 'x', by: 'x', date: 'x' }] } };
  const current = resolveModelRoutes(p.repo, p.commit({ [CONFIG_FILE]: withRecords }), 'worker-default', { packRoot: own });
  assert.equal(current.roles['code-review'].model, pinned.roles['code-review'].model);
  // A worker and its code reviewer of one family launch (U4 shows it in the launch record).
  const plain = p.commit({ [CONFIG_FILE]: {} });
  const routes = resolveModelRoutes(p.repo, plain, 'worker-default', { packRoot: own });
  assert.equal(routes.roles['worker-default'].engine, routes.roles['code-review'].engine);
});

test('U5: models outside the Codex catalog or the pack\'s Claude list are refused before registration', t => {
  const root = scratch(t), own = pack(root, 'pack');
  const route = (engine, model, effort) => ({ engine, model, effort, provider: { id: engine === 'codex' ? 'openai' : 'anthropic', endpoint: null }, credentialEnv: null });
  const catalog = path.join(root, 'fake-codex.mjs');
  const broken = path.join(root, 'old-codex.mjs');
  fs.writeFileSync(broken, '#!/usr/bin/env node\nconsole.error("error: unrecognized subcommand debug"); process.exit(2);\n', { mode: 0o755 });
  fs.writeFileSync(catalog, `#!/usr/bin/env node
console.log(JSON.stringify({ models: [{ slug: ${JSON.stringify(SOL)}, supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] }] }));
`, { mode: 0o755 });
  const fixture = { ...process.env, MONO_MODEL_CATALOG_BIN: catalog };
  const check = (roles, extra = {}) => checkModels({ roles }, { packRoot: own, env: { ...fixture, ...extra } }).refusal;
  assert.equal(check({ 'worker-default': route('codex', SOL, 'high'), 'code-review-checker': route('claude', OPUS, 'high') }), null);
  assert.match(check({ 'worker-default': route('codex', 'gpt-fixture-missing', 'high') }),
    /^model-unavailable: модели gpt-fixture-missing \(worker-default\) нет в каталоге установленного Codex: обнови Codex или закрепи прежнюю модель в models\.roles\.worker-default\.model; the attempt is not registered$/);
  assert.match(check({ 'code-review': route('codex', SOL, 'xhigh') }), new RegExp(`модели ${escape(SOL)} с глубиной xhigh \\(code-review\\) нет в каталоге установленного Codex`));
  assert.match(check({ 'worker-default': route('codex', SOL, 'high') }, { MONO_MODEL_CATALOG_BIN: broken }), /каталог моделей установленного Codex недоступен/);
  assert.match(check({ 'worker-claude': route('claude', 'claude-fixture-unknown', 'high') }), /модель claude-fixture-unknown \(worker-claude\) неизвестна этой версии пака: проверь имя или обнови пак/);
  assert.match(check({ 'worker-claude': route('claude', OPUS, 'turbo') }), new RegExp(`глубина turbo модели ${escape(OPUS)} \\(worker-claude\\) неизвестна этой версии пака`));
  // Every Claude name of the pack's own defaults and legacy names is on its list.
  const names = new Set();
  for (const families of Object.values(defaults.models.roles)) if (families.claude) names.add(families.claude.model);
  for (const families of Object.values(defaults.models.legacyNames)) for (const name of families.claude ?? []) names.add(name);
  names.delete('session-selected');
  for (const name of names) assert.ok(Object.hasOwn(defaults.models.claudeModels, name), name);
  // A route through another provider is not the native program's to check; without the probe the catalog is not run.
  assert.equal(check({ 'worker-default': { ...route('codex', 'gpt-fixture-missing', 'high'), provider: { id: 'openai', endpoint: 'https://models.example.invalid' }, credentialEnv: 'FIXTURE_KEY' } }), null);
  const unprobed = { ...process.env }; delete unprobed.MONO_MODEL_CATALOG_BIN;
  assert.equal(checkModels({ roles: { 'worker-default': route('codex', 'gpt-fixture-missing', 'high') } }, { packRoot: own, env: unprobed }).refusal, null);
});

test('U5: Claude Code refusing a known name at the role\'s first run is an environment cause and the next attempt does not count', t => {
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
  const reason = uncountedReason(root, 'MONO-1', 1, 1);
  assert.match(reason, /^environment: attempt 1 stopped: the installed CLI did not run the pinned model; update Claude Code \(or Codex\) or pin an earlier model in models\.roles\.<role>\.model$/);
});

test('the Ship remark check runs the checker the attempt pinned, not the one a later base chooses', async t => {
  const { runRemarkCheck } = await import('./code-review.mjs');
  const root = scratch(t), own = pack(root, 'pack'), p = product(root);
  const base = p.commit({ [CONFIG_FILE]: {} });
  const pins = resolveModelRoutes(p.repo, base, 'worker-default', { packRoot: own });
  // A later main moves the checker; the attempt keeps its own.
  fs.writeFileSync(path.join(p.repo, 'change.mjs'), 'export const value = 1;\n');
  const head = p.commit({ [CHOICES_FILE]: { models: { roles: { 'code-review-checker': { model: 'claude-fixture-later' } } } } });
  const seen = [], remark = { id: 'B1', source: 'bot', title: 'Remark', body: 'Body', urgent: false, head, decision: 'rejected', evidence: 'No defect here.' };
  const stop = async ({ route }) => { seen.push(route.model); throw new Error('fixture stop'); };
  const later = attemptModelConfig(p.repo, head).config, fresh = async () => ({ status: 'fresh' });
  await assert.rejects(runRemarkCheck({ worktree: p.repo, base, head, remarks: [remark], config: later, packRoot: OWN, roles: pins.roles }, { runRole: stop, ensureLogin: fresh }));
  const pinnedSeen = seen.length;
  await assert.rejects(runRemarkCheck({ worktree: p.repo, base, head, remarks: [remark], config: later, packRoot: OWN }, { runRole: stop, ensureLogin: fresh }));
  assert.ok(pinnedSeen > 0 && seen.length > pinnedSeen, JSON.stringify(seen));
  assert.deepEqual([...new Set(seen.slice(0, pinnedSeen))], [pins.roles['code-review-checker'].model]);
  assert.deepEqual([...new Set(seen.slice(pinnedSeen))], ['claude-fixture-later']);
});

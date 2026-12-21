// MONO-549: the old settings file check, «было / станет», the rewrite after «да» and the older-model offers. Configs
// are synthetic (fixture names and ids, the same fields as product files); installs, sessions and attempts are
// injected, so no real profile, process or state root is read or written.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { CHOICES_FILE, CONFIG_FILE, packDefaults, readSettings, writeChoice, isOldShape, settingsLockFile } from './settings.mjs';
import { settingsCheck, settingsApply, settingsChoose, settingsRefuse, readersState, rewritePlan, legacyOffers, packVersion, REFUSALS_FILE } from './settings-check.mjs';
import { probeLoginStatus } from './login-preflight.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { latestDesignApproval } from './idea-gate.mjs';
import { resolveWorkerPins, spawnWorker } from './orchestrator/launch.mjs';
import { QA_REGISTRY } from './qa-recipe.mjs';

const OWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaults = packDefaults();
const model = (role, family) => defaults.models.roles[role][family].model;
const owner = '00000000-0000-4000-8000-000000000001';
const pair = role => ({ producer: { role, engine: 'codex', model: model('worker-default', 'gpt') }, reviewer: { engine: 'codex', model: 'fixture' },
  riskClasses: ['tiny'], linearDecision: 'https://linear.app/fixture/issue/FIX-1#comment-1', by: 'fixture', date: '2026-11-27' });
const knownCodex = { models: [...new Set([
  ...Object.values(defaults.models.roles).filter(role => role.gpt).map(role => role.gpt.model),
  ...Object.values(defaults.models.legacyNames).flatMap(names => names.gpt ?? []),
  'gpt-fixture-race', 'gpt-fixture-product',
])]
  .map(slug => ({ slug, supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'].map(effort => ({ effort })) })) };
const fakeLogin = path.join(OWN, 'scripts/test-fixtures/fake-login-probe.mjs');
// An old-shape product file of the same form as the products' files.
const oldShape = (extra = {}) => ({
  schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
  artifactRoots: ['plans'],
  workflows: { implementation: null, ship: 'gstack ship', documentation: 'fixture docs workflow', reviewFeedback: 'compound-engineering:ce-resolve-pr-feedback' },
  prerequisites: { autoreviewHelper: true }, deployApproval: 'risky-only',
  issueOnlyLane: { enabled: true, ownerPrincipal: owner },
  orchestration: { delivery: { collectionTimeoutSec: 4500, confirmationTimeoutSec: 5400, evidenceLimitSec: 6000 } },
  models: {
    roles: {
      'worker-default': { engine: 'codex', model: model('worker-default', 'gpt'), effort: 'high' },
      'second-voice': { engine: 'codex', model: model('second-voice', 'gpt'), effort: 'high' },
      autoreview: { engine: 'codex', model: model('code-review', 'gpt'), effortByRisk: { tiny: 'low', standard: 'medium', deep: 'high', risky: 'high', riskyCritical: 'xhigh' } },
    },
    pairingAccepted: [pair('worker-default'), pair('worker-complex')],
  },
  ...extra,
});

function fixture(t, config = oldShape(), { greptileUnanswered = false } = {}) {
  // Ordinary settings fixtures already answered the independent Greptile question.
  if (!greptileUnanswered) config = { ...config, orchestration: { ...config.orchestration,
    ship: { greptile: { mode: 'none' }, ...config.orchestration?.ship } } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-settings-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'product'), home = path.join(tmp, 'home'), state = path.join(tmp, 'state');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
  // An older pack folder: the same defaults without the full-set marker.
  const oldPack = path.join(tmp, 'old-pack');
  fs.mkdirSync(path.join(oldPack, 'scripts'), { recursive: true });
  const { fullSet, ...older } = defaults;
  fs.writeFileSync(path.join(oldPack, 'scripts/settings-defaults.json'), JSON.stringify(older));
  const env = { MONO_WORKFLOW_STATE_ROOT: state, CODEX_HOME: path.join(tmp, 'no-codex') };
  const world = { installs: [{ installPath: OWN, version: packVersion(), lastUpdated: '2026-12-01T00:00:00.000Z' }], processes: [], cwd: {}, attempts: {} };
  const host = {
    installed: () => world.installs, profiles: () => [], copies: () => [], processes: () => world.processes,
    cwdOf: pid => { if (!world.cwd[pid]) throw new Error('gone'); return world.cwd[pid]; },
    attemptState: (root, entry) => ({ state: world.attempts[entry.issue] ?? 'active' }),
    // MONO-572: the delivery probe of this computer; fixtures decide it, the real CLIs are never asked.
    delivery: (transport, options) => { world.deliveryAsked = { transport, cwd: options.cwd }; return world.delivery ?? { ok: true }; },
    modelProbes: { catalog: () => ({ bundled: knownCodex, liveAvailable: false }), login: async () => true },
  };
  const options = { repo, home, env, host, root: path.join(state, 'orchestrator', 'fixture-product') };
  return { tmp, repo, home, state, env, world, host, oldPack, options, read: () => JSON.parse(fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8')),
    bytes: () => fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8') };
}
const effective = async config => {
  const summary = await effectiveSummary(OWN, config, null);
  for (const host of ['claude-code', 'codex']) {
    delete summary.models[host].autoreview; delete summary.efforts[host].autoreview; delete summary.pairings[host].autoreview;
    for (const route of Object.values(summary.models[host])) delete route.fingerprint;
  }
  return summary;
};
const rewriteOffer = result => result.offers.find(offer => offer.kind === 'rewrite');

test('the defaults file carries the full-set marker that this release adds (S12, U17)', () => {
  assert.equal(defaults.fullSet, true);
});

test('«было / станет»: only listed deprecated fields and pair records go; artifact roots, documentation and human text stay; effective settings are the same; a Red-form file with its deploy text gets no second offer', async t => {
  const f = fixture(t, oldShape({ workflows: { ...oldShape().workflows, deploy: 'fixture deploy text: run the fixture release by hand' } }));
  const before = f.read();
  const result = await settingsCheck(f.options);
  const offer = rewriteOffer(result);
  assert.equal(offer.waiting, false);
  assert.match(result.text, /старого вида, всё работает\. Предлагаю обновить, было \/ станет/);
  assert.match(result.text, /убрать записи пар моделей \(2\)/);
  assert.match(result.text, /текст в выкатка \(workflows\.deploy\) остаётся/);
  assert.match(result.text, /Обновить\?/);
  assert.match(result.text, /apply --repo .* --consent \S+ --rewrite/);
  assert.equal(f.bytes(), JSON.stringify(before, null, 2) + '\n', 'check writes nothing');
  await settingsApply({ ...f.options, consent: result.consent, rewrite: true });
  const after = f.read();
  assert.equal(isOldShape(after), false);
  for (const field of ['prerequisites', 'deployApproval']) assert.equal(Object.hasOwn(after, field), false);
  assert.deepEqual(after.workflows, { documentation: 'fixture docs workflow', deploy: 'fixture deploy text: run the fixture release by hand' });
  assert.deepEqual(after.artifactRoots, ['plans']);
  assert.deepEqual(after.issueOnlyLane, { ownerPrincipal: owner });
  assert.deepEqual(after.orchestration, { delivery: { evidenceLimitSec: 6000 }, ship: { greptile: { mode: 'none' } } });
  assert.equal(Object.hasOwn(after.models, 'pairingAccepted'), false);
  assert.equal(Object.hasOwn(after.models.roles, 'autoreview'), false);
  assert.deepEqual(await effective(after), await effective(before));
  // The human text stays and the rewritten file is new shape: no second offer (S1).
  const again = await settingsCheck(f.options);
  assert.equal(rewriteOffer(again), undefined);
  assert.equal(again.text, '');
});

test('AE1: «нет» leaves the file and the models; the question does not come back before the next release', async t => {
  const f = fixture(t), before = f.bytes();
  const first = await settingsCheck(f.options);
  assert.ok(rewriteOffer(first));
  const recorded = settingsRefuse({ repo: f.repo, offers: ['rewrite'], env: f.env });
  assert.equal(recorded.file, path.join(f.state, REFUSALS_FILE));
  assert.equal(f.bytes(), before);
  // A later edit in the same release does not reopen the question.
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), before.replace('"Fixture"', '"Fixture Team"'));
  const second = await settingsCheck(f.options);
  assert.equal(rewriteOffer(second), undefined);
  assert.equal(second.text, '');
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).effective.models.codex['worker-default'].model, model('worker-default', 'gpt'));
  // The next release asks again: a refusal of another release does not count.
  const refusals = JSON.parse(fs.readFileSync(recorded.file, 'utf8'));
  refusals[recorded.product] = { '0.0.1-older': refusals[recorded.product][recorded.version] };
  fs.writeFileSync(recorded.file, JSON.stringify(refusals));
  assert.ok(rewriteOffer(await settingsCheck(f.options)));
});

test('AE2: a role written with the standard model is a separate item and stays pinned without its own «да»', async t => {
  const f = fixture(t);
  const result = await settingsCheck(f.options);
  const standard = rewriteOffer(result).plan.standard.map(entry => entry.role);
  assert.deepEqual(standard.sort(), ['second-voice', 'worker-default']);
  assert.match(result.text, /роли, записанные моделью, равной стандарту: .*; оставляю закреплёнными/);
  await settingsApply({ ...f.options, consent: result.consent, rewrite: true });
  assert.equal(f.read().models.roles['worker-default'].model, model('worker-default', 'gpt'));
  const view = readSettings({ file: path.join(f.repo, CONFIG_FILE) });
  assert.equal(view.sources['models.codex.worker-default.model'], 'product');
  // With its own «да» the role follows the pack and the effective model is the same today.
  const g = fixture(t), shown = await settingsCheck(g.options);
  await settingsApply({ ...g.options, consent: shown.consent, rewrite: true, follow: ['worker-default'] });
  assert.equal(Object.hasOwn(g.read().models.roles['worker-default'], 'model'), false);
  const followed = readSettings({ file: path.join(g.repo, CONFIG_FILE) });
  assert.equal(followed.sources['models.codex.worker-default.model'], 'pack');
  assert.equal(followed.effective.models.codex['worker-default'].model, model('worker-default', 'gpt'));
  await assert.rejects(settingsApply({ ...g.options, consent: shown.consent, rewrite: true, follow: ['worker-complex'] }), /changed|изменился/);
});

test('AE5: older names in the pack list get the alias offer, another name of the family does not; a «нет» holds for the release', async t => {
  // The pack's list of older names for the role and family (two older releases of the line), its current model, and
  // another model of the same family that is the product's own choice.
  const legacy = defaults.models.legacyNames['worker-default'].gpt, [older, old] = [legacy[0], legacy.at(-1)];
  const current = model('worker-default', 'gpt'), other = 'gpt-fixture-product';
  assert.ok(older !== old && ![older, old, other].includes(current) && !legacy.includes(other));
  const config = oldShape();
  config.models.roles['worker-default'].model = older;
  config.models.roles['worker-complex'] = { engine: 'codex', model: old, effort: 'xhigh' };
  config.models.roles['idea-helper'] = { engine: 'codex', model: other, effort: 'high' };
  assert.equal(model('idea-helper', 'gpt'), current);
  assert.ok(defaults.models.legacyNames['worker-complex'].gpt.includes(old));
  assert.ok(!defaults.models.legacyNames['idea-helper'].gpt.includes(other));
  const f = fixture(t, config);
  const offers = legacyOffers(config).map(offer => [offer.role, offer.model, offer.alias, offer.packModel]);
  assert.deepEqual(offers, [['worker-default', older, 'gpt-latest', current], ['worker-complex', old, 'gpt-latest', model('worker-complex', 'gpt')]]);
  const result = await settingsCheck(f.options);
  assert.deepEqual(result.offers.filter(offer => offer.kind === 'model').map(offer => offer.role), ['worker-default', 'worker-complex']);
  assert.ok(result.text.includes(`«Основной исполнитель» закреплена как ${older}, пак для этой роли выпускает ${current}; предлагаю перейти на gpt-latest`));
  assert.doesNotMatch(result.text, /Помощник идей/);
  settingsRefuse({ repo: f.repo, offers: ['model:worker-default'], env: f.env });
  const again = await settingsCheck(f.options);
  assert.deepEqual(again.offers.filter(offer => offer.kind === 'model').map(offer => offer.role), ['worker-complex']);
  // Without «да» nothing changes; with «да» on one role only that role moves (to the choices file: the main file is old).
  const before = f.bytes();
  await settingsApply({ ...f.options, consent: again.consent, latest: ['worker-complex'] });
  assert.equal(f.bytes(), before);
  const choices = JSON.parse(fs.readFileSync(path.join(f.repo, CHOICES_FILE), 'utf8'));
  assert.deepEqual(choices, { models: { roles: { 'worker-complex': { model: 'gpt-latest' } } } });
  const settings = readSettings({ file: path.join(f.repo, CONFIG_FILE) });
  assert.equal(settings.effective.models.codex['worker-complex'].model, model('worker-complex', 'gpt'));
  assert.equal(settings.effective.models.codex['worker-default'].model, older);
});

test('an installation without the full-set marker: no rewrite is offered and the agent names what to wait for', async t => {
  const f = fixture(t);
  f.world.installs = [{ installPath: f.oldPack, version: '0.59.0' }];
  const result = await settingsCheck(f.options);
  const offer = rewriteOffer(result);
  assert.equal(offer.waiting, true);
  assert.match(result.text, /Чего дождаться:\n- установка Claude в .*: пак 0\.59\.0 читает только старый вид файла/);
  assert.doesNotMatch(result.text, /--rewrite/);
  await assert.rejects(settingsApply({ ...f.options, consent: result.consent, rewrite: true }), error => error.code === 'WAIT');
  assert.equal(isOldShape(f.read()), true);
});

test('U10: an install updated in place while an older session is still open waits for that session; a session started later does not', async t => {
  const f = fixture(t);
  const updated = Date.parse('2026-12-01T00:00:00.000Z');
  f.world.processes = [{ pid: 999001, ppid: 1, state: 'S', command: '/usr/local/bin/claude --resume', procStartEpoch: updated - 3600_000 }];
  f.world.cwd[999001] = f.repo;
  const waiting = await settingsCheck(f.options);
  assert.equal(rewriteOffer(waiting).waiting, true);
  assert.match(waiting.text, /открытая сессия claude \(pid 999001\) .* начата до обновления пака: закрой эту сессию/);
  // The old session closed, a new one loaded the compatible pack: offered.
  f.world.processes = [{ pid: 999002, ppid: 1, state: 'S', command: 'codex', procStartEpoch: Date.now() + 1000 }];
  f.world.cwd[999002] = f.repo;
  assert.equal(rewriteOffer(await settingsCheck(f.options)).waiting, false);
  // A session of another folder does not count; one whose folder cannot be read is waited for.
  f.world.processes = [{ pid: 999003, ppid: 1, state: 'S', command: 'claude', procStartEpoch: 1 }, { pid: 999004, ppid: 1, state: 'S', command: 'claude', procStartEpoch: 1 }];
  f.world.cwd[999003] = f.tmp;
  const state = readersState({ repo: f.repo, config: f.read(), home: f.home, env: f.env, host: f.host, root: f.options.root });
  assert.deepEqual(state.waits, ['сессия claude (pid 999004): папка не читается; дождаться её закрытия']);
});

test('U10: an unfinished attempt on an older pack waits; once it landed the rewrite is offered', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.options.root, { recursive: true });
  fs.writeFileSync(path.join(f.options.root, 'workers.json'), JSON.stringify({ 'FIX-1': { issue: 'FIX-1', attempt: 2, packRoot: f.oldPack, packVersion: '0.58.0' } }));
  const waiting = await settingsCheck(f.options);
  assert.match(waiting.text, /незавершённая попытка FIX-1 a2 на паке 0\.58\.0: дождаться её вливания или остановки/);
  f.world.attempts['FIX-1'] = 'landed';
  assert.equal(rewriteOffer(await settingsCheck(f.options)).waiting, false);
});

test('S8: a choice written after the show stops the write; a rewrite killed between the two files is finished without losing a choice', async t => {
  const f = fixture(t);
  writeChoice(f.repo, { 'design.tool': 'wonder' });
  const shown = await settingsCheck(f.options);
  assert.match(shown.text, /перенести выборы из \.agents\/mono-workflow\.choices\.json/);
  writeChoice(f.repo, { 'qa.beforeMerge': false });
  const before = f.bytes();
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, rewrite: true }), error => error.code === 'SHOW_AGAIN');
  assert.equal(f.bytes(), before);
  const fresh = await settingsCheck(f.options);
  // The writer died after replacing the main file: its journal and its settings lock stay, the choices file too.
  const choicesBytes = fs.readFileSync(path.join(f.repo, CHOICES_FILE));
  const output = JSON.stringify(rewritePlan(f.read(), JSON.parse(choicesBytes)).after, null, 2) + '\n';
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const journal = path.join(f.state, 'settings', `rewrite-${digest(path.resolve(f.repo)).slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ consent: fresh.consent, repo: f.repo, output: digest(output), choices: digest(choicesBytes) }));
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), output);
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(f.repo, '.agents/mono-workflow.settings.lock'), JSON.stringify({ pid: Number(dead.stdout), lockId: 'dead-writer' }));
  assert.equal(readSettings({ file: path.join(f.repo, CONFIG_FILE) }).effective.design.tool, 'wonder');
  // Another consent, or a main file that is not the journal's output, is never finished.
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, rewrite: true }), error => error.code === 'SHOW_AGAIN');
  const resumed = await settingsApply({ ...f.options, consent: fresh.consent, rewrite: true });
  assert.equal(resumed.resumed, true);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  assert.equal(fs.existsSync(journal), false);
  const after = f.read();
  assert.equal(after.design.tool, 'wonder');
  assert.equal(after.qa.beforeMerge, false);
  assert.equal(isOldShape(after), false);
  // An unrelated edit after a crash is not taken for the interrupted rewrite.
  const g = fixture(t);
  writeChoice(g.repo, { 'design.tool': 'wonder' });
  const shownG = await settingsCheck(g.options);
  const edited = { ...rewritePlan(g.read(), { design: { tool: 'wonder' } }).after, linearTeam: 'Edited' };
  fs.writeFileSync(path.join(g.repo, CONFIG_FILE), JSON.stringify(edited, null, 2) + '\n');
  await assert.rejects(settingsApply({ ...g.options, consent: shownG.consent, rewrite: true }), error => error.code === 'SHOW_AGAIN');
  assert.equal(fs.existsSync(path.join(g.repo, CHOICES_FILE)), true);
});

test('choices that are not an object, or simulator seats in them, are never merged away', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify([{ role: 'fixture' }]));
  await assert.rejects(settingsCheck(f.options), /is not a JSON object/);
  await assert.rejects(settingsApply({ ...f.options, consent: 'x.y.z', rewrite: true }), /is not a JSON object/);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), true);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ qa: { seats: 3 }, design: { tool: 'wonder' } }));
  const plan = rewritePlan(f.read(), { qa: { seats: 3 }, design: { tool: 'wonder' } });
  assert.equal(plan.after.qa, undefined, 'seats stay the main file\'s');
  assert.equal(plan.after.design.tool, 'wonder');
});

test('an unreadable refusal store offers nothing and keeps the store', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.state, 'settings'), { recursive: true });
  fs.writeFileSync(path.join(f.state, REFUSALS_FILE), '{ broken');
  await assert.rejects(settingsCheck(f.options), /память отказов/);
  assert.throws(() => settingsRefuse({ repo: f.repo, offers: ['rewrite'], env: f.env }), /память отказов/);
  assert.equal(fs.readFileSync(path.join(f.state, REFUSALS_FILE), 'utf8'), '{ broken');
});

test('rewrite folds saved design parts into the main file without losing other part fields', async t => {
  const web = { path: './web', tool: 'wonder', main: 'https://example.test/main', sandbox: 'https://example.test/sandbox' };
  const f = fixture(t, oldShape({ design: { parts: { web: { path: web.path, tool: web.tool } } } }));
  const { file } = await settingsChoose({ ...f.options, values: { 'design.parts.web.main': web.main, 'design.parts.web.sandbox': web.sandbox } });
  assert.equal(file, path.join(f.repo, CHOICES_FILE));
  const shown = await settingsCheck(f.options);
  assert.equal(rewriteOffer(shown)?.waiting, false, shown.errors.join('\n'));
  assert.match(shown.text, /design\.parts\.web\.main/);
  await settingsApply({ ...f.options, consent: shown.consent, rewrite: true });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(f.read().design.parts, { web });
  assert.deepEqual(readSettings({ worktree: f.repo }).effective.design.parts, { web });
});

test('U17: a file rewritten by this release with a later design.tool figma and a Design record with tool=figma pass this release', async t => {
  const f = fixture(t);
  const shown = await settingsCheck(f.options);
  await settingsApply({ ...f.options, consent: shown.consent, rewrite: true });
  const written = writeChoice(f.repo, { 'design.tool': 'figma' });
  assert.equal(written, path.join(f.repo, CONFIG_FILE), 'a new-shape file takes the choice itself');
  const check = spawnSync(process.execPath, [path.join(OWN, 'scripts/project-config.mjs'), '--repo', f.repo, '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const settings = readSettings({ file: path.join(f.repo, CONFIG_FILE) });
  assert.deepEqual(settings.errors, []);
  assert.equal(settings.effective.design.tool, 'figma');
  const legacy = JSON.parse(fs.readFileSync(new URL('./fixtures/design-gate/valid/comments-1.json', import.meta.url))).comments[1];
  const figma = { ...legacy, body: legacy.body.replace('paper=https://app.paper.design/file/demo', 'canvas=https://www.figma.com/design/FixtureKey0000000000000/Fixture-design?node-id=0-1').replace(' images=', ' tool=figma images=') };
  assert.equal(latestDesignApproval([figma]).fields.tool, 'figma');
  assert.equal(rewriteOffer(await settingsCheck(f.options)), undefined);
});

test('a file that already fails the config check shows that line; the rewrite does not add a failure', async t => {
  const f = fixture(t, oldShape({ issueOnlyLane: { enabled: true, ownerPrincipal: '<set team name>' } }));
  const result = await settingsCheck(f.options);
  assert.match(result.text, /файл и сейчас не проходит проверку \(Project config contains unresolved <\.\.\.> placeholder\)/);
  await settingsApply({ ...f.options, consent: result.consent, rewrite: true });
  assert.deepEqual(f.read().issueOnlyLane, { ownerPrincipal: '<set team name>' });
});

test('the command never stops a stage entry and prints nothing for a new-shape file without offers', t => {
  const f = fixture(t, { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } });
  // MONO-572: the delivery probe asks the fixture Codex (a logged-in linear server), never the real CLI.
  const catalog = path.join(f.tmp, 'catalog');
  fs.writeFileSync(catalog, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(knownCodex))});\n`, { mode: 0o755 });
  const env = { ...process.env, ...f.env, HOME: f.home, MONO_CODEX_PROBE_BIN: path.join(OWN, 'scripts/test-fixtures/fake-codex-linear.mjs'),
    MONO_MODEL_CATALOG_BIN: catalog, MONO_LOGIN_PROBE_BIN: fakeLogin, MONO_FAKE_LOGIN: '{}' };
  const run = () => spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-check.mjs'), '--repo', f.repo], { encoding: 'utf8', env });
  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  fs.writeFileSync(path.join(f.repo, CONFIG_FILE), '{ broken');
  result = run();
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^Проверка настроек не удалась: /);
});

test('every entry point with a person runs the check (U16)', () => {
  assert.match(fs.readFileSync(path.join(OWN, 'references/settings-check.md'), 'utf8'), /`node <pack-root>\/scripts\/settings-check\.mjs --repo /);
  for (const skill of ['orchestrate', 'idea', 'research', 'discovery', 'design', 'tech-evaluation', 'handoff', 'issue', 'implement'])
    assert.match(fs.readFileSync(path.join(OWN, 'skills', skill, 'SKILL.md'), 'utf8'), /scripts\/settings-check\.mjs|references\/settings-check\.md/, skill);
});

test('U10: an unreadable Codex inventory or a failed process probe is a wait, never a pass', t => {
  const f = fixture(t);
  const codexHome = path.join(f.tmp, 'codex-home');
  fs.mkdirSync(path.join(codexHome, 'plugins'), { recursive: true });
  const env = { ...f.env, CODEX_HOME: codexHome };
  const host = { ...f.host, installed: place => { if (place.kind === 'codex') throw Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }); return f.world.installs; } };
  const state = readersState({ repo: f.repo, config: f.read(), home: f.home, env, host, root: f.options.root });
  assert.match(state.waits.join('\n'), /установки Codex в .* не прочитаны/);
  // No Codex program and no plugins in its home: no Codex reader.
  fs.rmSync(path.join(codexHome, 'plugins'), { recursive: true });
  assert.equal(readersState({ repo: f.repo, config: f.read(), home: f.home, env, host, root: f.options.root }).ok, true);
  f.world.processes = [{ pid: 999010, ppid: 1, state: 'S', command: '' }, { pid: 999011, ppid: 1, state: 'S', command: '' }];
  assert.match(readersState({ repo: f.repo, config: f.read(), home: f.home, env: f.env, host: f.host, root: f.options.root }).waits.join('\n'), /список открытых сессий неполный/);
});

test('round 2: foreign choice fields, a «нет» after the show, a null choices file and the installed claude.exe', async t => {
  // A choices field the pack never writes (who approves issues) is not moved silently.
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ issueOnlyLane: { ownerPrincipal: '00000000-0000-4000-8000-000000000002' } }));
  const foreign = await settingsCheck(f.options);
  assert.equal(rewriteOffer(foreign), undefined);
  assert.match(foreign.errors.join('\n'), /поля, которые пак сам не пишет \(issueOnlyLane\.ownerPrincipal\)/);
  // The moved choices are named in «было / станет».
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ design: { tool: 'wonder' } }));
  const shown = await settingsCheck(f.options);
  assert.match(shown.text, /удалить его: design\.tool = "wonder"/);
  // A «нет» recorded after the show closes the earlier apply command.
  settingsRefuse({ repo: f.repo, offers: ['rewrite'], env: f.env });
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, rewrite: true }), error => error.code === 'SHOW_AGAIN');
  assert.equal(isOldShape(f.read()), true);
  // A choices file holding JSON null is a present, invalid file: never deleted.
  const g = fixture(t);
  fs.writeFileSync(path.join(g.repo, CHOICES_FILE), 'null');
  await assert.rejects(settingsCheck(g.options), /is not a JSON object/);
  assert.equal(fs.existsSync(path.join(g.repo, CHOICES_FILE)), true);
  // The installed Claude binary (…/claude-code/bin/claude.exe) is a session too.
  g.world.processes = [{ pid: 999020, ppid: 1, state: 'S', command: '/opt/fixture/@anthropic-ai/claude-code/bin/claude.exe --resume', procStartEpoch: 1 }];
  g.world.cwd[999020] = g.repo;
  fs.rmSync(path.join(g.repo, CHOICES_FILE));
  assert.match(readersState({ repo: g.repo, config: g.read(), home: g.home, env: g.env, host: g.host, root: g.options.root }).waits.join('\n'), /сессия claude \(pid 999020\)/);
});

test('round 2: a profile the installer added later (place extension record) is a reader too', t => {
  const f = fixture(t);
  const profile = path.join(f.tmp, 'extra-profile');
  fs.mkdirSync(profile, { recursive: true });
  const install = path.join(f.options.root, 'landing/install');
  fs.mkdirSync(path.join(install, 'v9.9.9.places'), { recursive: true });
  fs.writeFileSync(path.join(install, 'v9.9.9.json'), JSON.stringify({ tag: 'v9.9.9', sha: 'f'.repeat(40), places: [{ kind: 'claude', place: path.join(f.home, '.claude') }] }));
  fs.writeFileSync(path.join(install, 'v9.9.9.places/000001.json'), JSON.stringify({ tag: 'v9.9.9', sha: 'f'.repeat(40), places: [{ kind: 'claude', place: profile }] }));
  const host = { ...f.host, installed: place => place.place === profile ? [{ installPath: f.oldPack, version: '0.58.0' }] : f.world.installs };
  const state = readersState({ repo: f.repo, config: f.read(), home: f.home, env: f.env, host, root: f.options.root });
  assert.match(state.waits.join('\n'), new RegExp(`установка Claude в ${profile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: пак 0\\.58\\.0`));
});

test('U10: a Codex install carries its recorded install moment; without one, each open session is named to close', t => {
  const f = fixture(t);
  const codexHome = path.join(f.tmp, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const env = { ...f.env, CODEX_HOME: codexHome };
  const installedAt = '2026-12-01T00:00:00.000Z';
  let codexRows = [{ installPath: OWN, version: packVersion(), lastUpdated: installedAt }];
  const host = { ...f.host, installed: place => place.kind === 'codex' ? codexRows : f.world.installs };
  f.world.processes = [{ pid: 999030, ppid: 1, state: 'S', command: 'codex', procStartEpoch: Date.parse(installedAt) + 60_000 }];
  f.world.cwd[999030] = f.repo;
  const state = () => readersState({ repo: f.repo, config: f.read(), home: f.home, env, host, root: f.options.root });
  assert.equal(state().ok, true, 'a session started after the Codex install');
  codexRows = [{ installPath: OWN, version: packVersion(), lastUpdated: null }];
  assert.deepEqual(state().waits, [`открытая сессия codex (pid 999030) в ${f.repo}: момент установки пака неизвестен, неясно, какой пак она загрузила; закрой эту сессию`]);
});

test('pack-install reports the Codex install record time as the install moment', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-codex-record-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const folder = path.join(tmp, 'mono-marketplace'), bin = path.join(tmp, 'bin');
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(folder, '.codex-marketplace-install.json'), JSON.stringify({ revision: 'a'.repeat(40) }));
  const moment = new Date('2026-12-01T00:00:00.000Z');
  fs.utimesSync(path.join(folder, '.codex-marketplace-install.json'), moment, moment);
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh\necho '${JSON.stringify({ installed: [{ pluginId: 'mono@mono-marketplace', version: '9.9.9', source: { path: folder } }] })}'\n`, { mode: 0o755 });
  const { installed } = await import('./pack-install.mjs');
  const rows = installed({ kind: 'codex', place: tmp }, { ...process.env, PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual(rows, [{ version: '9.9.9', installPath: folder, gitCommitSha: 'a'.repeat(40), lastUpdated: moment.toISOString() }]);
});

test('pack-install reports the Antigravity install record time as the install moment and readersState classifies agy places', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-record-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const agyPlace = path.join(tmp, '.gemini/config'), folder = path.join(agyPlace, 'plugins/mono'), bin = path.join(tmp, 'bin');
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(bin);
  const meta = path.join(folder, '.mono-agy-install.json');
  fs.writeFileSync(meta, JSON.stringify({ source: 'darkdepot/mono', tag: 'v9.9.9', version: '9.9.9', revision: 'b'.repeat(40) }));
  const moment = new Date('2026-12-01T00:00:00.000Z');
  fs.utimesSync(meta, moment, moment);
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\necho '${JSON.stringify([{ name: 'mono', enabled: true, version: '9.9.9', path: folder }])}'\n`, { mode: 0o755 });
  const { installed } = await import('./pack-install.mjs');
  const rows = installed({ kind: 'agy', place: agyPlace }, { ...process.env, HOME: tmp, PATH: `${bin}:${process.env.PATH}` });
  assert.deepEqual(rows, [{ version: '9.9.9', installPath: folder, gitCommitSha: 'b'.repeat(40), lastUpdated: moment.toISOString() }]);

  // A remembered agy place in landing/install must be queried as kind 'agy', never as Claude.
  const f = fixture(t);
  const rememberedAgy = path.join(f.tmp, 'agy-home/.gemini/config');
  fs.mkdirSync(rememberedAgy, { recursive: true });
  const installDir = path.join(f.options.root, 'landing/install');
  fs.mkdirSync(installDir, { recursive: true });
  fs.writeFileSync(path.join(installDir, 'v1.0.0.json'), JSON.stringify({
    tag: 'v1.0.0', sha: 'b'.repeat(40), version: '1.0.0', createdAt: moment.toISOString(),
    places: [{ kind: 'agy', place: rememberedAgy }],
  }));
  const seen = [];
  const host = {
    ...f.host,
    installed: place => {
      seen.push(`${place.kind}:${place.place}`);
      if (place.kind === 'agy') return [{ installPath: OWN, version: packVersion(), lastUpdated: moment.toISOString() }];
      return f.world.installs;
    },
  };
  const state = readersState({ repo: f.repo, config: f.read(), home: f.home, env: f.env, host, root: f.options.root });
  assert.equal(state.ok, true, JSON.stringify(state.waits));
  assert.ok(seen.includes(`agy:${rememberedAgy}`), seen.join(', '));
  assert.ok(!seen.includes(`claude:${rememberedAgy}`), seen.join(', '));
});

// MONO-572: a delivery worker that cannot deliver on this computer is named at the settings check, not at launch.
test('settings check reports a delivery worker that cannot deliver here', async t => {
  const f = fixture(t, { ...oldShape(), orchestration: { transport: 'claude-cli' } });
  f.world.delivery = { ok: false, reason: 'claude-cli cannot deliver on this computer: linear-unavailable: no Linear connection in Claude Code' };
  const result = await settingsCheck(f.options);
  assert.deepEqual(f.world.deliveryAsked, { transport: 'claude-cli', cwd: f.repo });
  assert.equal(result.delivery.ok, false);
  assert.match(result.text.split('\n')[0], /^Исполнитель задач claude-cli \(orchestration\.transport\) не сможет вести задачи на этом компьютере: .*no Linear connection/);
  f.world.delivery = null;
  const ready = await settingsCheck(f.options);
  assert.deepEqual(ready.delivery, { transport: 'claude-cli', ok: true });
  assert.doesNotMatch(ready.text, /Исполнитель задач/);
});

const liveRules = JSON.parse(fs.readFileSync(new URL('./fixtures/greptile-branch-rules-mono.json', import.meta.url)));
function greptileProduct(t) {
  const f = fixture(t, { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'FP', languages: { linear: 'Russian', repo: 'English' } }, { greptileUnanswered: true });
  const packRoot = path.join(f.tmp, 'full-greptile-pack');
  fs.mkdirSync(path.join(packRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(packRoot, 'VERSION'), '0.99.0\n');
  const setModes = modes => fs.writeFileSync(path.join(packRoot, 'scripts/settings-defaults.json'),
    JSON.stringify({ ...defaults, greptileModes: modes }));
  setModes(['none', 'own', 'on-demand']);
  f.world.installs[0].installPath = packRoot;
  const branch = { name: liveRules.branch, classic: liveRules.classic, rules: structuredClone(liveRules.effectiveRules), calls: [] };
  f.host.github = (args, options) => {
    assert.equal(options.cwd, f.repo);
    branch.calls.push(args);
    if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: liveRules.repo, defaultBranchRef: { name: branch.name } });
    assert.deepEqual(args.slice(0, 3), ['api', '--method', 'GET']);
    const ref = encodeURIComponent(branch.name);
    if (args[3] === `repos/darkdepot/mono/branches/${ref}/protection`) {
      const stdout = JSON.stringify(branch.classic);
      if (branch.classic.status) throw Object.assign(new Error('classic request failed'), { status: 1, stdout, stderr: `gh: ${branch.classic.message} (HTTP ${branch.classic.status})` });
      return stdout;
    }
    assert.equal(args[3], `repos/darkdepot/mono/rules/branches/${ref}`);
    assert.deepEqual(args.slice(4), ['--paginate', '--slurp']);
    if (branch.unreadable) throw Object.assign(new Error('rules endpoint denied'), { status: 1, stderr: 'gh: Forbidden (HTTP 403)' });
    return JSON.stringify([branch.rules]);
  };
  return { ...f, packRoot, setModes, branch, options: { ...f.options, packRoot } };
}
test('Greptile checks both protection endpoints on a default branch containing a slash', async t => {
  const f = greptileProduct(t);
  f.branch.name = 'release/main';
  const shown = await settingsCheck(f.options);
  assert.ok(greptileOffer(shown)?.branchConsent);
  assert.ok(f.branch.calls.some(args => args[3] === 'repos/darkdepot/mono/branches/release%2Fmain/protection'));
  assert.ok(f.branch.calls.some(args => args[3] === 'repos/darkdepot/mono/rules/branches/release%2Fmain'));
});
const greptileOffer = result => result.offers.find(offer => offer.kind === 'greptile');
const none = { mode: 'none' };
const own = { mode: 'own', audience: 'external', securityReview: 'declined' };
const demand = { mode: 'on-demand', audience: 'internal', securityReview: 'on' };

test('Greptile offer checks the running pack and every reader, including unfinished attempts, before show and apply', async t => {
  const f = greptileProduct(t), bytes = f.bytes();
  assert.ok(greptileOffer(await settingsCheck({ ...f.options, packRoot: OWN }))?.branchConsent, 'the shipped pack offers on-demand');
  const shown = await settingsCheck(f.options);
  const partialRoot = path.join(f.tmp, 'partial-greptile-pack');
  fs.mkdirSync(path.join(partialRoot, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(partialRoot, 'VERSION'), '0.63.0\n');
  fs.writeFileSync(path.join(partialRoot, 'scripts/settings-defaults.json'), JSON.stringify({ ...defaults, greptileModes: ['none', 'own'] }));
  f.world.installs[0].installPath = partialRoot;
  assert.equal(greptileOffer(await settingsCheck(f.options)), undefined);
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, greptile: none }), { code: 'WAIT' });
  f.world.installs[0].installPath = f.packRoot;
  fs.mkdirSync(f.options.root, { recursive: true });
  fs.writeFileSync(path.join(f.options.root, 'workers.json'), JSON.stringify({
    'FIX-1': { issue: 'FIX-1', attempt: 1, packRoot: partialRoot, packVersion: 'partial' },
  }));
  assert.equal(greptileOffer(await settingsCheck(f.options)), undefined);
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, greptile: none }), { code: 'WAIT' });
  f.world.attempts['FIX-1'] = 'landed';
  f.setModes(['none', 'own']);
  const partial = await settingsCheck(f.options);
  assert.equal(greptileOffer(partial), undefined);
  await assert.rejects(settingsApply({ ...f.options, consent: partial.consent, greptile: none }), { code: 'WAIT' });
  assert.equal(f.bytes(), bytes);
});

test('Greptile none persists in the main file despite an existing choices file and a new release', async t => {
  const f = greptileProduct(t);
  const choices = path.join(f.repo, CHOICES_FILE), choicesBytes = '{ "design": { "tool": "none" } }\n';
  fs.writeFileSync(choices, choicesBytes);
  const shown = await settingsCheck(f.options);
  assert.ok(greptileOffer(shown));
  assert.match(shown.text, /--greptile none/);
  await settingsApply({ ...f.options, consent: shown.consent, greptile: none });
  assert.deepEqual(f.read().orchestration.ship.greptile, none);
  assert.equal(fs.readFileSync(choices, 'utf8'), choicesBytes);
  assert.equal(fs.existsSync(path.join(f.state, REFUSALS_FILE)), false);
  assert.equal(fs.existsSync(path.join(f.repo, '.greptile')), false);
  fs.writeFileSync(path.join(f.packRoot, 'VERSION'), '0.99.1\n');
  assert.equal(greptileOffer(await settingsCheck(f.options)), undefined);
});

test('Greptile own records the audience and security choice when branch rules are unavailable', async t => {
  const f = greptileProduct(t);
  f.branch.unreadable = true;
  const shown = await settingsCheck(f.options);
  assert.match(shown.text, /открыт внешним пользователям.*настоятельно/i);
  assert.match(shown.text, /внутренн.*меньше/i);
  assert.match(shown.text, /Security Review/);
  assert.match(shown.text, /правила.*не удалось прочитать|не удалось прочитать.*правила/i);
  assert.doesNotMatch(shown.text, /--greptile on-demand/);
  await settingsApply({ ...f.options, consent: shown.consent, greptile: own });
  assert.deepEqual(f.read().orchestration.ship.greptile, own);
  assert.equal(fs.existsSync(path.join(f.repo, '.greptile')), false);
});

test('Greptile on-demand applies with the live branch-rule shape and changes only autoReview in Greptile settings', async t => {
  const f = greptileProduct(t), file = path.join(f.repo, '.greptile', 'config.json');
  const greptileBefore = { autoReview: { opened: true }, rules: [{ path: 'scripts/', message: 'Keep' }], enabled: true };
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(greptileBefore));
  const shown = await settingsCheck(f.options), branchConsent = greptileOffer(shown)?.branchConsent;
  assert.ok(branchConsent);
  assert.match(shown.text, /--greptile on-demand/);
  await settingsApply({ ...f.options, consent: shown.consent, greptile: demand, branchConsent });
  assert.deepEqual(f.read().orchestration.ship.greptile, demand);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...greptileBefore, autoReview: [] });
  assert.equal(f.branch.calls.filter(args => args[3]?.endsWith('/protection')).length, 2);
  assert.equal(f.branch.calls.filter(args => args[3]?.includes('/rules/branches/')).length, 2);
});

test('Greptile on-demand rejects required checks, unreadable rules and changes between show and apply', async t => {
  const f = greptileProduct(t), bytes = f.bytes(), file = path.join(f.repo, '.greptile', 'config.json');
  const shown = await settingsCheck(f.options), branchConsent = greptileOffer(shown)?.branchConsent;
  assert.ok(branchConsent);
  const apply = () => settingsApply({ ...f.options, consent: shown.consent, greptile: demand, branchConsent });
  const assertUntouched = () => { assert.equal(f.bytes(), bytes); assert.equal(fs.existsSync(file), false); };
  const classic = { url: 'https://api.github.com/repos/darkdepot/mono/branches/main/protection',
    required_status_checks: { contexts: [], checks: [{ context: 'Greptile Review', app_id: 41 }] } };
  f.branch.classic = classic;
  const deniedClassic = await settingsCheck(f.options);
  assert.match(deniedClassic.text, /обязательн.*Greptile Review/);
  assert.doesNotMatch(deniedClassic.text, /--greptile on-demand/);
  await assert.rejects(apply(), { code: 'SHOW_AGAIN' });
  assertUntouched();
  f.branch.classic = liveRules.classic;
  f.branch.rules.at(-1).parameters.required_status_checks.push({ context: 'Greptile Review', integration_id: 41 });
  assert.match((await settingsCheck(f.options)).text, /обязательн.*Greptile Review/);
  await assert.rejects(apply(), { code: 'SHOW_AGAIN' });
  assertUntouched();
  f.branch.rules = [...liveRules.effectiveRules, { type: 'creation', ruleset_id: 99 }];
  await assert.rejects(apply(), { code: 'SHOW_AGAIN' });
  assertUntouched();
  f.branch.unreadable = true;
  await assert.rejects(apply(), { code: 'SHOW_AGAIN' });
  assertUntouched();
});

const gptQa = { engine: 'codex', model: model('qa', 'gpt'), effort: 'high' };
const chooseQa = f => settingsChoose({ ...f.options, values: { 'models.roles.qa': gptQa } });

test('MONO-581: startup checks the effective route for each requested role, with the same reason as saving', async t => {
  const f = fixture(t, { models: { roles: { 'worker-default': { effort: 'invalid' } } } });
  settingsRefuse({ ...f.options, offers: ['rewrite'] });
  const choices = path.join(f.repo, CHOICES_FILE);
  fs.writeFileSync(choices, JSON.stringify({ models: { roles: { qa: gptQa } } }));
  const calls = [], host = f.host;
  host.modelProbes.login = async engine => { calls.push(engine); return false; };
  const read = () => settingsCheck({ ...f.options, sessionHost: 'codex', roles: ['qa'] });
  const loggedOut = await read();
  assert.deepEqual(calls, ['codex']);
  assert.equal(loggedOut.errors.length, 1);
  assert.match(loggedOut.errors[0], /qa \([^)]+\): войди в Codex/);

  for (const [route, reason] of [
    [{ ...gptQa, model: 'gpt-typo' }, /qa \(gpt-typo\): живой список недоступен/],
    [{ ...gptQa, engine: 'claude' }, /qa .*модель другой семьи/],
    [{ ...gptQa, effort: 'max' }, /qa .*глубина max не поддерживается во встроенном списке/],
  ]) {
    fs.writeFileSync(choices, JSON.stringify({ models: { roles: { qa: route } } }));
    const { errors } = await read();
    assert.equal(errors.length, 1);
    assert.match(errors[0], reason);
  }
  fs.writeFileSync(choices, JSON.stringify({ models: { roles: { qa: gptQa } } }));
  host.modelProbes.catalog = () => ({ missing: true, liveAvailable: false });
  assert.match((await read()).errors[0], /qa .*Codex не установлен/);
});

test('MONO-581: choose probes only routes it changes and allows a timed-out login with a warning', async t => {
  const f = fixture(t, {});
  const lock = settingsLockFile(path.join(f.repo, CONFIG_FILE));
  const calls = [];
  f.host.modelProbes.login = async (engine, env) => {
    calls.push(engine);
    assert.equal(fs.existsSync(lock), false);
    return probeLoginStatus(engine, { ...env, PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: fakeLogin,
      MONO_FAKE_LOGIN: '{"codex":"hang"}' }, { timeoutMs: 200 });
  };
  const saved = await chooseQa(f);
  assert.deepEqual(calls, ['codex']);
  assert.deepEqual(saved.warnings, [`qa (${gptQa.model}): вход проверить не удалось`]);
  assert.deepEqual(f.read().models.roles.qa, gptQa);
  await settingsChoose({ ...f.options, values: { 'models.roles.qa.model': 'gpt-latest' } });
  assert.deepEqual(calls, ['codex'], 'same effective model does not probe again');
});

test('MONO-581: choose takes a fresh snapshot when the choices file appears, changes or disappears during a probe', async t => {
  const config = engine => JSON.stringify({ models: { roles: { qa: { engine } } } });
  for (const event of ['appears', 'changes', 'disappears']) {
    const f = fixture(t, {});
    const choices = path.join(f.repo, CHOICES_FILE), main = path.join(f.repo, CONFIG_FILE);
    const oldChoice = config('codex'), newChoice = config('claude');
    if (event !== 'appears') fs.writeFileSync(choices, oldChoice);
    const before = f.bytes();
    let probes = 0;
    f.host.modelProbes.login = async () => {
      assert.equal(fs.existsSync(settingsLockFile(main)), false);
      if (++probes === 1) {
        if (event === 'disappears') fs.unlinkSync(choices);
        else fs.writeFileSync(choices, newChoice);
      }
      return true;
    };
    const values = event === 'appears' ? { 'models.roles.qa.model': 'gpt-latest' } : { 'models.roles.qa.model': 'gpt-fixture-race' };
    // For the new choices file, a Claude engine conflicts with the alias. For the other races,
    // the old Codex engine is gone, so the exact GPT name no longer matches the effective family.
    await assert.rejects(settingsChoose({ ...f.options, values }), /qa.*(?:another family|модель другой семьи)/);
    assert.equal(probes, 1);
    assert.equal(f.bytes(), before);
    if (event === 'disappears') assert.equal(fs.existsSync(choices), false);
    else assert.equal(fs.readFileSync(choices, 'utf8'), newChoice);
  }
});

test('MONO-581: choose retries the model probe before saving after a concurrent unrelated edit, discarding a stale refusal', async t => {
  const f = fixture(t, {});
  const choices = path.join(f.repo, CHOICES_FILE);
  let probes = 0;
  f.host.modelProbes.login = async () => {
    if (++probes === 1) {
      fs.writeFileSync(choices, '{"design":{"tool":"figma"}}');
      return false;
    }
    return true;
  };
  const saved = await chooseQa(f);
  assert.equal(probes, 2);
  assert.equal(saved.file, choices);
  assert.deepEqual(JSON.parse(fs.readFileSync(choices)), { design: { tool: 'figma' }, models: { roles: { qa: gptQa } } });
});

test('MONO-581: apply checks a changed alias, preserves a refusal and invalidates consent if a file appears during the probe', async t => {
  for (const rewrite of [false, true]) {
    const f = fixture(t);
    const main = path.join(f.repo, CONFIG_FILE), choices = path.join(f.repo, CHOICES_FILE);
    const initial = f.read();
    initial.models.roles['worker-default'].model = defaults.models.legacyNames['worker-default'].gpt[0];
    fs.writeFileSync(main, JSON.stringify(initial));
    const before = f.bytes(), shown = await settingsCheck(f.options);
    const apply = () => settingsApply({ ...f.options, consent: shown.consent, rewrite, latest: ['worker-default'] });
    f.host.modelProbes.login = async engine => {
      assert.equal(engine, 'codex');
      assert.equal(fs.existsSync(settingsLockFile(main)), false);
      return false;
    };
    await assert.rejects(apply(), /worker-default .*войди в Codex/);
    assert.equal(f.bytes(), before);
    assert.equal(fs.existsSync(choices), false);
    f.host.modelProbes.login = async () => {
      fs.writeFileSync(choices, '{"design":{"tool":"figma"}}');
      return true;
    };
    await assert.rejects(apply(), { code: 'SHOW_AGAIN' });
    assert.equal(f.bytes(), before);
    assert.equal(fs.readFileSync(choices, 'utf8'), '{"design":{"tool":"figma"}}');
  }
});

test('MONO-581: apply refuses a GPT worker alias against an explicit Claude transport', async t => {
  const role = 'worker-default';
  const f = fixture(t, { orchestration: { transport: 'claude-cli' },
    models: { roles: { [role]: { model: defaults.models.legacyNames[role].gpt[0] } } } });
  const choices = path.join(f.repo, CHOICES_FILE), priorChoices = '{"design":{"tool":"figma"}}\n';
  fs.writeFileSync(choices, priorChoices);
  const before = f.bytes(), { consent } = await settingsCheck({ ...f.options, roles: [] });
  const reason = /worker-default .*orchestration\.transport/;
  await assert.rejects(settingsApply({ ...f.options, consent, latest: [role] }), reason);
  assert.equal(f.bytes(), before);
  assert.equal(fs.readFileSync(choices, 'utf8'), priorChoices);
});

test('MONO-645: saving QA, startup and a new launch agree about the worker conflict', async t => {
  for (const role of ['worker-default', 'worker-complex']) {
    for (const explicit of [true, false]) {
      const f = fixture(t, { orchestration: { transport: 'claude-cli' },
        models: { roles: { [role]: explicit ? { model: 'gpt-latest' } : { effort: 'medium' } } } });
      const before = f.read();
      const saved = await chooseQa(f);
      const conflict = new RegExp(`${role} .*выбранная семья противоречит orchestration\\.transport=claude-cli`);
      const warnings = saved.warnings.join('\n');
      if (explicit) assert.match(warnings, new RegExp(conflict.source + '.*не запустится до исправления'));
      else assert.doesNotMatch(warnings, conflict);
      assert.deepEqual(f.read(), { ...before, models: { roles: { ...before.models.roles, qa: gptQa } } });

      const startup = await settingsCheck(f.options);
      assert.doesNotMatch(startup.warnings.join('\n'), conflict);
      const callable = role === 'worker-default' ? 'worker-claude' : role;
      const scoped = await settingsCheck({ ...f.options, roles: [callable] });
      if (explicit) {
        assert.equal(startup.errors.length, 1);
        assert.match(startup.errors[0], conflict);
        assert.deepEqual(scoped.errors, startup.errors);
        assert.deepEqual((await settingsCheck({ ...f.options, roles: ['qa'] })).errors, []);
      } else {
        assert.deepEqual(startup.errors, []);
        assert.deepEqual(scoped.errors, []);
      }

      const git = (...args) => {
        const result = spawnSync('git', ['-C', f.repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
          '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        return result.stdout.trim();
      };
      git('init', '-b', 'main');
      git('add', CONFIG_FILE);
      git('commit', '-m', 'saved worker settings');
      const request = { root: f.options.root, worktree: f.repo, base: git('rev-parse', 'HEAD'),
        issue: 'MONO-645', role: callable };
      if (explicit) await assert.rejects(spawnWorker(request), conflict);
      else assert.equal(resolveWorkerPins(request).roles[callable].engine, 'claude');
    }
  }
});

test('MONO-645: apply allows a QA alias, refuses a conflicting worker alias and allows restoring inheritance', async t => {
  for (const role of ['worker-default', 'worker-complex']) {
    const roles = {
      [role]: { model: defaults.models.legacyNames[role].gpt[0] },
      qa: { model: defaults.models.legacyNames.qa.claude[0] },
    };
    const f = fixture(t, { orchestration: { transport: 'claude-cli' }, models: { roles } });
    const choices = path.join(f.repo, CHOICES_FILE), priorChoices = '{"design":{"tool":"figma"}}\n';
    fs.writeFileSync(choices, priorChoices);
    const before = f.bytes();
    const apply = async options => {
      const { consent } = await settingsCheck({ ...f.options, roles: [] });
      return settingsApply({ ...f.options, consent, ...options });
    };
    const reason = new RegExp(`${role} .*выбранная семья противоречит orchestration\\.transport=claude-cli`);
    await assert.rejects(apply({ latest: [role] }), reason);
    assert.equal(f.bytes(), before);
    assert.equal(fs.readFileSync(choices, 'utf8'), priorChoices);
    const saved = await apply({ latest: ['qa'] });
    assert.match(saved.warnings.join('\n'), new RegExp(reason.source + '.*не запустится до исправления'));
    assert.equal(f.bytes(), before);
    assert.deepEqual(JSON.parse(fs.readFileSync(choices, 'utf8')),
      { design: { tool: 'figma' }, models: { roles: { qa: { model: 'claude-latest' } } } });

    const fix = fixture(t, { orchestration: { transport: 'claude-cli' },
      models: { roles: { [role]: { model: model(role, 'gpt') } } } });
    fs.writeFileSync(path.join(fix.repo, CHOICES_FILE), priorChoices);
    const shown = await settingsCheck({ ...fix.options, roles: [] });
    const repaired = await settingsApply({ ...fix.options, consent: shown.consent, rewrite: true, follow: [role] });
    assert.doesNotMatch(repaired.warnings.join('\n'), reason);
    assert.equal(fix.read().models?.roles?.[role]?.model, undefined);
    assert.deepEqual((await settingsCheck(fix.options)).errors, []);
  }
});

test('MONO-584: either direction of a new worker conflict refuses the write', async t => {
  const role = 'worker-default';
  const reason = /worker-default .*orchestration\.transport/;
  const codex = fixture(t, { orchestration: { transport: 'codex-cli' } });
  const choices = path.join(codex.repo, CHOICES_FILE), priorChoices = '{"design":{"tool":"figma"}}\n';
  fs.writeFileSync(choices, priorChoices);
  const before = codex.bytes();
  await assert.rejects(settingsChoose({ ...codex.options, values: { 'models.roles.worker-default.model': 'claude-latest' } }), reason);
  assert.equal(codex.bytes(), before);
  assert.equal(fs.readFileSync(choices, 'utf8'), priorChoices);

  const claude = fixture(t, { models: { roles: { [role]: { model: 'claude-latest' } } } });
  const prior = claude.bytes();
  await assert.rejects(settingsChoose({ ...claude.options, values: { 'orchestration.transport': 'codex-cli' } }), reason);
  assert.equal(claude.bytes(), prior);
});

test('MONO-645: a transport or legacy worker edit must leave both workers compatible', async t => {
  const f = fixture(t, { orchestration: { transport: 'claude-cli' }, models: { roles: {
    'worker-default': { model: 'gpt-latest' },
    'worker-complex': { model: 'claude-latest' },
    'worker-claude': { model: 'sonnet' },
  } } });
  const before = f.bytes();
  const choose = values => settingsChoose({ ...f.options, values });
  await assert.rejects(choose({ 'models.roles.worker-default.effort': 'medium' }),
    /worker-default .*orchestration\.transport=claude-cli/);
  await assert.rejects(choose({ 'models.roles.worker-claude.effort': 'medium' }), /worker-default .*orchestration\.transport=claude-cli/);
  await assert.rejects(choose({ 'orchestration.transport': 'codex-cli' }), /worker-complex .*orchestration\.transport=codex-cli/);
  assert.equal(f.bytes(), before);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  await choose({ 'orchestration.transport': 'codex-cli', 'models.roles.worker-complex.model': 'gpt-latest' });
  assert.equal(f.read().orchestration.transport, 'codex-cli');
  assert.equal(f.read().models.roles['worker-complex'].model, 'gpt-latest');
});

test('MONO-584: startup probes both transports in either order and legacy worker-claude does not select a family', async t => {
  for (const families of [['gpt', 'claude'], ['claude', 'gpt']]) {
    const f = fixture(t, { orchestration: { transport: null } });
    const result = await settingsChoose({ ...f.options, values: {
      'models.roles.worker-default.model': families[0] + '-latest',
      'models.roles.worker-complex.model': families[1] + '-latest',
    } });
    assert.deepEqual(result.warnings.filter(line => /worker-/.test(line)), []);
    const probes = [];
    f.host.delivery = transport => { probes.push(transport); return { ok: true }; };
    const read = await settingsCheck({ ...f.options, roles: [] });
    const cli = { gpt: 'codex-cli', claude: 'claude-cli' };
    assert.deepEqual(probes, families.map(family => cli[family]));
    assert.equal(read.delivery.transport, cli[families[0]]);
  }
  const f = fixture(t, { orchestration: { transport: 'codex-cli' } });
  await settingsChoose({ ...f.options, values: { 'models.roles.worker-claude.model': 'sonnet' } });
  assert.equal((await settingsCheck({ ...f.options, roles: [] })).delivery.transport, 'codex-cli');
});

test('MONO-584: startup explains the implicit Codex complex route and names each delivery source', async t => {
  const warning = 'сложная попытка пойдёт через Codex; чтобы работать без Codex, выберите worker-complex на Claude';
  const roles = { 'worker-default': { model: 'claude-latest' } };
  for (const [orchestration, complex, fallback] of [
    [{}, undefined, true],
    [{}, { model: 'gpt-latest' }, false],
    [{}, { model: 'claude-latest' }, false],
    [{ transport: 'claude-cli' }, undefined, false],
  ]) {
    const f = fixture(t, { orchestration, models: { roles: {
      ...roles, ...(complex ? { 'worker-complex': complex } : {}),
    } } });
    f.host.delivery = () => ({ ok: false, reason: 'fixture unavailable' });
    const read = await settingsCheck({ ...f.options, roles: [] });
    assert.equal(read.warnings.filter(line => line === warning).length, fallback ? 1 : 0);
    assert.match(read.text, orchestration.transport
      ? /claude-cli \(orchestration\.transport\) не сможет/
      : /claude-cli \(семья роли worker-default(?:, [^)]+)?\) не сможет/);
    if (fallback) assert.match(read.text, /codex-cli \(по умолчанию для worker-complex\) не сможет/);
    if (complex?.model === 'gpt-latest') assert.match(read.text, /codex-cli \(семья роли worker-complex\) не сможет/);
  }
});

test('MONO-581: startup reports a misspelled override even when checking another callable role', async t => {
  const f = fixture(t, { models: { roles: { qaa: { model: 'gpt-latest' } } } });
  const { errors } = await settingsCheck({ ...f.options, roles: ['qa'] });
  assert.deepEqual(errors, ['models: unknown role qaa']);
});

test('MONO-581: rewrite moves a saved model, engine and effort without changing the route', async t => {
  const f = fixture(t);
  const { file } = await chooseQa(f);
  assert.equal(file, path.join(f.repo, CHOICES_FILE));
  const shown = await settingsCheck(f.options);
  assert.equal(rewriteOffer(shown)?.waiting, false, shown.errors.join('\n'));
  await settingsApply({ ...f.options, consent: shown.consent, rewrite: true });
  assert.deepEqual(f.read().models.roles.qa, gptQa);
  assert.equal(fs.existsSync(file), false);
});

test('MONO-711: rewrite refuses a saved GPT stage or scout route without changing either file', async t => {
  const roles = ['stage-idea', 'stage-research', 'stage-discovery', 'stage-design', 'stage-tech-evaluation', 'stage-handoff', 'scout'];
  for (const role of roles) {
    await t.test(role, async t => {
      const f = fixture(t, {});
      const files = [CONFIG_FILE, CHOICES_FILE].map(name => path.join(f.repo, name));
      fs.writeFileSync(files[1], JSON.stringify({ models: { roles: { [role]: { model: 'gpt-latest' } } } }) + '\n');
      const before = files.map(file => fs.readFileSync(file));
      const { consent } = await settingsCheck({ ...f.options, roles: [] });
      const unexpected = () => assert.fail('rewrite probed an unchanged role');
      f.host.modelProbes = { catalog: unexpected, login: unexpected };
      await assert.rejects(settingsApply({ ...f.options, consent, rewrite: true }), {
        message: `choice: ${role} (${model(role, 'gpt')}): вынесено в отдельный проект`,
      });
      assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
      if (role === 'stage-research' || role === 'scout') {
        const result = spawnSync(process.execPath, ['scripts/settings-check.mjs', 'apply',
          '--repo', f.repo, '--consent', consent, '--rewrite'], { encoding: 'utf8', env: { ...process.env, ...f.env } });
        assert.equal(result.status, 3, result.stderr);
        assert.equal(result.stderr.trim(), `choice: ${role} (${model(role, 'gpt')}): вынесено в отдельный проект`);
        assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
      }
    });
  }
});

test('MONO-711: rewrite preserves existing Claude route errors and still refuses a deferred GPT family', async t => {
  const roles = Object.fromEntries(['qa', 'stage-research', 'scout']
    .map(role => [role, { model: 'claude-latest', effort: 'invalid' }]));
  const f = fixture(t, oldShape({ models: { roles } }));
  const check = await settingsCheck({ ...f.options, roles: Object.keys(roles) });
  for (const role of Object.keys(roles)) {
    assert.match(check.errors.join('\n'), new RegExp(`${role}: unsupported effort`));
  }
  await settingsApply({ ...f.options, consent: check.consent, rewrite: true });
  assert.deepEqual(f.read().models.roles, roles);
  assert.deepEqual((await settingsCheck({ ...f.options, roles: Object.keys(roles) })).errors, check.errors);

  const choices = path.join(f.repo, CHOICES_FILE);
  const stored = JSON.stringify({ models: { roles: { 'stage-research': { model: 'gpt-latest', effort: 'invalid' } } } });
  fs.writeFileSync(choices, stored);
  const before = f.bytes();
  const shown = await settingsCheck({ ...f.options, roles: [] });
  await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, rewrite: true }),
    /stage-research .*вынесено в отдельный проект/);
  assert.equal(f.bytes(), before);
  assert.equal(fs.readFileSync(choices, 'utf8'), stored);
});

test('MONO-711: apply only offers legacy routes that can follow a pack alias', async t => {
  const roles = Object.fromEntries(['stage-idea', 'stage-research', 'stage-discovery', 'stage-design',
    'stage-tech-evaluation', 'stage-handoff', 'scout', 'qa'].map(role => [role, { model: model(role, 'gpt') }]));
  const worker = 'worker-default';
  roles[worker] = { model: defaults.models.legacyNames[worker].gpt[0] };
  const f = fixture(t, oldShape({ models: { roles } }));
  const shown = await settingsCheck({ ...f.options, roles: [] });
  assert.deepEqual(shown.offers.filter(offer => offer.kind === 'model').map(({ role, alias }) => [role, alias]),
    [[worker, 'gpt-latest']]);
  const before = f.bytes();
  for (const role of Object.keys(roles).filter(role => role !== worker)) {
    await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, latest: [role] }),
      { message: `no older-model offer for ${role}` });
    assert.equal(f.bytes(), before);
    assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  }
  const saved = await settingsApply({ ...f.options, consent: shown.consent, latest: [worker] });
  assert.equal(readSettings({ worktree: f.repo }).merged.models.roles[worker].model, 'gpt-latest');
  assert.deepEqual(saved.latest, [worker]);
});

test('MONO-581 U11: unreleased GPT choices fail before probing; partial scout rollout warns about the remaining kinds', async t => {
  const f = fixture(t, {});
  const before = f.bytes(), expectNoProbe = () => assert.fail('unreleased role reached a model probe');
  f.host.modelProbes = { catalog: expectNoProbe, login: expectNoProbe };
  const select = (role, packRoot = OWN) => settingsChoose({ ...f.options, packRoot, values: { [`models.roles.${role}.model`]: 'gpt-latest' } });
  await assert.rejects(select('stage-research'), /stage-research .*вынесено в отдельный проект/);
  await assert.rejects(select('scout'), /scout .*вынесено в отдельный проект/);
  assert.equal(f.bytes(), before);

  f.host.modelProbes = { catalog: () => ({ bundled: knownCodex, liveAvailable: false }), login: async () => true };
  const implicit = await settingsCheck({ ...f.options, sessionHost: 'codex', roles: ['scout'] });
  assert.deepEqual(implicit.errors, []);
  assert.deepEqual(implicit.warnings, []);

  const partial = structuredClone(defaults);
  partial.models.unreleasedGptRoles = partial.models.unreleasedGptRoles.filter(role => role !== 'scout');
  partial.models.claudeCodeGptScoutKinds = ['code'];
  const packRoot = f.oldPack;
  fs.writeFileSync(path.join(packRoot, 'scripts/settings-defaults.json'), JSON.stringify(partial));
  const result = await select('scout', packRoot);
  assert.deepEqual(result.warnings, [`scout (${model('scout', 'gpt')}): вызов из Claude Code остановится для видов: linear, web`]);
  assert.deepEqual(f.read().models.roles.scout, { model: 'gpt-latest' });
});

test('MONO-581 U12: a stage role waits for every installed reader, even one already supporting fullSet', async t => {
  const f = fixture(t, {});
  const older = structuredClone(defaults), before = f.bytes();
  delete older.models.roles['stage-research'];
  fs.writeFileSync(path.join(f.oldPack, 'scripts/settings-defaults.json'), JSON.stringify(older));
  f.world.installs.push({ installPath: f.oldPack, version: 'older' });
  const select = () => settingsChoose({ ...f.options, values: { 'models.roles.stage-research.model': 'sonnet' } });
  await assert.rejects(select(), { code: 'WAIT', message: /stage-research.*дождаться:.*пак older не поддерживает роли stage-research/ });
  assert.equal(f.bytes(), before);
  assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  f.world.installs.pop();
  await select();
  assert.deepEqual(f.read().models.roles['stage-research'], { model: 'sonnet' });
});

test('AE2: save a Claude review pair and second voice with warnings, even with an unrelated invalid route', async t => {
  const f = fixture(t, { models: { roles: { 'worker-default': { effort: 'invalid' } } } });
  await chooseQa(f);
  const values = {
    'models.roles.code-review-checker.engine': 'claude',
    'models.roles.code-review-checker.model': 'sonnet',
    'models.roles.second-voice.model': 'claude-latest',
  };
  const saved = await settingsChoose({ ...f.options, values });
  assert.equal(f.read().models.roles['code-review-checker'].model, 'sonnet');
  assert.match(saved.warnings.join('\n'), /code-review.*одна семья/u);
  assert.match(saved.warnings.join('\n'), /second-voice.*противовес той же семьи/u);
  const check = await settingsCheck({ ...f.options, sessionHost: 'claude-code', roles: ['code-review', 'code-review-checker', 'second-voice'] });
  assert.deepEqual(check.errors, []);
  assert.match(check.warnings.join('\n'), /code-review.*одна семья/u);
  const swapped = await settingsChoose({ ...f.options, values: { 'models.roles.code-review.model': 'gpt-latest' } });
  assert.doesNotMatch(swapped.warnings.join('\n'), /code-review.*одна семья/u);
});

test('MONO-581 review: startup and saves probe the default profile for Claude workers and their remark checker', async t => {
  const f = fixture(t, { orchestration: { transport: 'claude-cli' }, models: { roles: { 'code-review-checker': { engine: 'claude', model: model('code-review-checker', 'claude'), effort: 'high' } } } });
  f.env.CLAUDE_CONFIG_DIR = path.join(f.tmp, 'signed-in');
  const calls = [];
  f.host.modelProbes.login = async (engine, env) => {
    calls.push([engine, env.CLAUDE_CONFIG_DIR]);
    return Boolean(env.CLAUDE_CONFIG_DIR);
  };
  const before = f.bytes();
  const values = { 'models.roles.code-review-checker.effort': 'medium' };
  await assert.rejects(settingsChoose({ ...f.options, values }), /code-review-checker.*войди в Claude/);
  assert.equal(f.bytes(), before);
  assert.deepEqual(calls, [['claude', f.env.CLAUDE_CONFIG_DIR], ['claude', undefined]]);
  calls.length = 0;
  const read = await settingsCheck({ ...f.options, roles: ['worker-claude', 'code-review-checker'] });
  assert.match(read.errors.join('\n'), /worker-claude.*войди в Claude/);
  assert.match(read.errors.join('\n'), /code-review-checker.*войди в Claude/);
  assert.equal(calls.length, 2, 'default and custom login each probed once');
});

test('MONO-581 ship: apply checks reader compatibility after the slow probes', async t => {
  for (const rewrite of [false, true]) {
    const config = { models: { roles: { 'worker-default': { model: defaults.models.legacyNames['worker-default'].gpt[0] } } } };
    const f = fixture(t, rewrite ? oldShape(config) : config);
    const before = f.bytes(), shown = await settingsCheck(f.options);
    f.host.modelProbes.login = async () => {
      f.world.installs[0].installPath = f.oldPack;
      return true;
    };
    await assert.rejects(settingsApply({ ...f.options, consent: shown.consent, rewrite, latest: ['worker-default'] }), { code: 'WAIT' });
    assert.equal(f.bytes(), before);
    assert.equal(fs.existsSync(path.join(f.repo, CHOICES_FILE)), false);
  }
});

test('MONO-581 ship: a scoped startup check still reports an invalid models section', async t => {
  const f = fixture(t, { models: { roles: {}, pairingAccepted: {} } });
  settingsRefuse({ ...f.options, offers: ['rewrite'] });
  const result = await settingsCheck({ ...f.options, roles: ['qa'] });
  assert.deepEqual(result.errors, ['models: pairingAccepted must be an array']);
});

test('MONO-585: web and mobile refuse GPT QA during choice, settings rewrite and startup even with the merge gate off', async t => {
  const reason = /qa \(.*\): тестирование на GPT для web и mobile вынесено в отдельный проект/;
  for (const mode of ['web', 'mobile']) {
    const qa = { mode, beforeMerge: false, install: [], start: 'fixture $QA_PORT',
      ready: { command: 'fixture', identity: 'fixture' }, data: { source: 'synthetic', description: 'fixture' },
      forbiddenActions: ['No external writes'] };
    const fresh = fixture(t, { qa });
    const initial = fresh.bytes();
    await assert.rejects(chooseQa(fresh), reason);
    assert.equal(fresh.bytes(), initial);
    assert.equal(fs.existsSync(path.join(fresh.repo, CHOICES_FILE)), false);
    const f = fixture(t, oldShape({ qa, models: { roles: { qa: { model: 'gpt-latest' } } } }));
    const before = f.bytes(), choices = path.join(f.repo, CHOICES_FILE);
    fs.writeFileSync(choices, '{"design":{"tool":"figma"}}\n');
    const beforeChoices = fs.readFileSync(choices, 'utf8');
    const check = await settingsCheck({ ...f.options, roles: ['qa'] });
    assert.match(check.errors.join('\n'), reason);
    assert.match((await settingsCheck(f.options)).errors.join('\n'), reason);
    await assert.rejects(chooseQa(f), reason);
    await assert.rejects(settingsApply({ ...f.options, consent: check.consent, rewrite: true }), reason);
    assert.equal(f.bytes(), before);
    assert.equal(fs.readFileSync(choices, 'utf8'), beforeChoices);
    await settingsChoose({ ...f.options, values: { 'design.tool': 'paper' } });
    assert.equal(readSettings({ worktree: f.repo }).merged.design.tool, 'paper');

    const disabledClaude = fixture(t, { qa, models: { roles: { qa: {
      engine: 'claude', model: 'claude-fixture-removed-model', effort: 'high',
    } } } });
    assert.deepEqual((await settingsCheck(disabledClaude.options)).errors, []);
    assert.match((await settingsCheck({ ...disabledClaude.options, roles: ['qa'] })).errors.join('\n'),
      /claude-fixture-removed-model.*qa/);
  }
});

test('MONO-711: registry-only QA refuses GPT on choose, rewrite, and startup', async t => {
  for (const [heading, reason] of [
    ['terminal: example', 'рецепт QA есть только в реестре пака, перенеси рецепт в конфиг продукта'],
    ['Example without a mode', 'рецепт QA есть только в реестре пака, перенеси рецепт в конфиг продукта'],
    ['web: example', 'тестирование на GPT для web и mobile вынесено в отдельный проект'],
    ['mobile: example', 'тестирование на GPT для web и mobile вынесено в отдельный проект'],
  ]) {
    await t.test(heading, async t => {
      const projectName = 'Fixture Registry QA';
      const readFile = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...args) => file === QA_REGISTRY
        ? `## ${heading}\n<!-- mono-qa product: ${projectName} -->\n` : readFile(file, ...args));
      const f = fixture(t, { projectName, qa: { beforeMerge: false } });
      const files = [CONFIG_FILE, CHOICES_FILE].map(name => path.join(f.repo, name));
      fs.writeFileSync(files[1], '{"design":{"tool":"figma"}}\n');
      const before = files.map(file => fs.readFileSync(file));
      const message = `qa (${gptQa.model}): ${reason}`;
      await assert.rejects(chooseQa(f), { message: 'choice: ' + message });
      assert.deepEqual(files.map(file => fs.readFileSync(file)), before);

      fs.writeFileSync(files[1], JSON.stringify({ models: { roles: { qa: gptQa } } }) + '\n');
      const saved = files.map(file => fs.readFileSync(file));
      const check = await settingsCheck({ ...f.options, roles: ['qa'] });
      assert.deepEqual(check.errors, [message]);
      assert.ok((await settingsCheck(f.options)).errors.includes(message));
      await assert.rejects(chooseQa(f), { message: 'choice: ' + message });
      await assert.rejects(settingsApply({ ...f.options, consent: check.consent, rewrite: true }),
        { message: 'choice: ' + message });
      assert.deepEqual(files.map(file => fs.readFileSync(file)), saved);
    });
  }
});

test('MONO-711: a local terminal recipe allows GPT selection before origin/main allows QA launch', async t => {
  const f = fixture(t, { projectName: 'Mono Agent Workflow' });
  const main = path.join(f.repo, CONFIG_FILE), choices = path.join(f.repo, CHOICES_FILE);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', f.repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'main');
  git('add', CONFIG_FILE);
  git('commit', '-m', 'product with recipe only in pack registry');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', head);
  fs.writeFileSync(choices, JSON.stringify({ qa: { mode: 'terminal', install: [], start: 'exit 99',
    ready: { command: 'pwd', identity: 'fixture checkout' }, data: { source: 'synthetic', description: 'fixture' },
    forbiddenActions: ['No external writes'] } }));
  const saved = await settingsChoose({ ...f.options, values: {
    'models.roles.qa.model': 'gpt-latest',
    'models.roles.worker-default.model': 'gpt-latest',
    'models.roles.code-review.model': 'gpt-latest',
  } });
  assert.equal(saved.file, choices);
  assert.deepEqual(JSON.parse(fs.readFileSync(choices)).models.roles, {
    qa: { model: 'gpt-latest' }, 'worker-default': { model: 'gpt-latest' }, 'code-review': { model: 'gpt-latest' },
  });
  const check = await settingsCheck({ ...f.options, roles: ['qa', 'worker-default', 'code-review'] });
  assert.deepEqual(check.errors, []);
  await settingsApply({ ...f.options, consent: check.consent, rewrite: true });
  assert.equal(f.read().qa.mode, 'terminal');
  assert.equal(fs.existsSync(choices), false);

  const issue = 'TEST-711', expected = path.join(f.tmp, 'expected.json'), issueFile = path.join(f.tmp, 'issue.md');
  fs.mkdirSync(f.options.root, { recursive: true });
  fs.writeFileSync(expected, JSON.stringify({ issue, head, base: head, scope: 'task', mode: 'given-version',
    kind: 'behavior', recipeSource: 'config', expectedItems: ['fixture expectation'] }));
  fs.writeFileSync(issueFile, '# Fixture issue\n');
  const bin = path.join(f.tmp, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(OWN, 'scripts/test-fixtures/fake-codex-linear.mjs'), path.join(bin, 'codex'));
  const catalog = path.join(bin, 'catalog');
  fs.writeFileSync(catalog, `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify(knownCodex))});\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ['scripts/orchestrator/qa.mjs', 'launch-gpt', '--root', f.options.root,
    '--issue', issue, '--head', head, '--repo', f.repo, '--config', main, '--expected', expected, '--issue-file', issueFile],
  { encoding: 'utf8', env: { ...process.env, ...f.env, PATH: bin + path.delimiter + process.env.PATH,
    MONO_MODEL_CATALOG_BIN: catalog, MONO_LOGIN_PROBE_BIN: fakeLogin, MONO_FAKE_LOGIN: '{}' } });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /в origin\/main нужен конфиг с qa.mode terminal/);
  assert.equal(fs.existsSync(path.join(f.options.root, 'qa', issue, head, 'task-launch.json')), false);
});

test('MONO-978: settingsCheck rejects unknown linearEstimates.scale and rewrite moves valid choice into main config', async t => {
  const bad = fixture(t, { linearEstimates: { scale: 'points' } });
  const badCheck = await settingsCheck(bad.options);
  assert.ok(badCheck.errors.some(err => /linearEstimates\.scale/.test(err)), badCheck.errors.join('\n'));

  const old = fixture(t, oldShape());
  const beforeMain = old.bytes();
  await assert.rejects(
    settingsChoose({ ...old.options, values: { 'linearEstimates.scale': 'custom' } }),
    /linearEstimates\.scale/,
  );
  assert.equal(old.bytes(), beforeMain);

  const saved = await settingsChoose({ ...old.options, values: { 'linearEstimates.scale': 'fibonacci' } });
  assert.equal(saved.file, path.join(old.repo, CHOICES_FILE));
  const check = await settingsCheck(old.options);
  assert.deepEqual(check.errors, []);
  await settingsApply({ ...old.options, consent: check.consent, rewrite: true });
  assert.deepEqual(old.read().linearEstimates, { scale: 'fibonacci' });
  assert.equal(fs.existsSync(path.join(old.repo, CHOICES_FILE)), false);
});

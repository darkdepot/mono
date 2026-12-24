import './test-fixtures/orphan-guard.mjs';
// MONO-532 (U7, R9): the tester before merge on by default, the recipe the agent composes, the one-line switch and the
// earlier order of attempts green before the release. Every product here is synthetic: fixture names and ids only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { qaDeliveryState, testerMode, TESTER_DEFAULT_FILE, qaRecipeDigest } from './qa-gate.mjs';
import { qaRecipeSource, validateQaConfig, qaBeforeMerge, qaEarlyStart } from './qa-recipe.mjs';
import { setupStatus, writeRecipe, recordFailure, recordTesterDefault, greenAttempts, SETUP_LOG } from './qa-setup.mjs';
import { readGateConfig, readSettings, CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { TESTER_DEFAULT_MARKER } from './pack-install.mjs';
import { effectiveSummary } from './settings-compare.mjs';

const ISSUE = 'FIX-1', HEAD = 'a'.repeat(40);
const recipe = { mode: 'terminal', install: [], start: 'node cli.mjs',
  ready: { command: 'git rev-parse HEAD', identity: 'Detached copy and expected full SHA' },
  data: { source: 'local-fixtures', description: 'Local fixtures only' }, forbiddenActions: ['No external writes'] };
// The old shape (S1): a deprecated field, as every product file carries today.
const oldShape = extra => ({ schemaVersion: 1, projectName: 'Fixture Product', workflows: { implementation: null, ship: 'fixture ship' }, ...extra });

function product(t, config, { skills = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-setup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo'), root = path.join(dir, 'state');
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true }); fs.mkdirSync(root);
  fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(config, null, 2) + '\n');
  if (skills) { fs.mkdirSync(path.join(repo, 'skills/fixture-skill'), { recursive: true }); fs.writeFileSync(path.join(repo, 'skills/fixture-skill/SKILL.md'), '# fixture\n'); }
  return { repo, root, main: path.join(repo, CONFIG_FILE) };
}
const snapshot = dir => {
  const rows = [];
  const walk = at => { for (const name of fs.readdirSync(at).sort()) { const file = path.join(at, name); if (fs.statSync(file).isDirectory()) walk(file);
    else rows.push([path.relative(dir, file), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]); } };
  walk(dir); return rows;
};
// The host's registry with attempts whose Ship the host confirmed green (the stub stands for confirmedShip).
const OTHER = 'FIX-2', LATER = 'c'.repeat(40);
const registry = (f, rows) => fs.writeFileSync(path.join(f.root, 'workers.json'), JSON.stringify(Object.fromEntries(rows.map(([issue, head, risk = 'risky']) => [issue, { issue, head, risk }]))));
const confirm = (root, entry) => { if (!entry.head) throw new Error('not green'); return { report: { head: entry.head } }; };
const gate = (f, extra = {}) => qaDeliveryState({ root: f.root, config: readGateConfig(f.main), issue: ISSUE, head: HEAD, shipCertificate: 'fixture', ...extra });

test('the pack default turns the tester on; a product without a recipe merges with «тестировщик ещё не настроен», never silently', t => {
  assert.equal(packDefaults().qa.beforeMerge, true);
  const f = product(t, oldShape());
  assert.equal(qaBeforeMerge({}), true);
  assert.equal(qaEarlyStart({}), true);
  assert.equal(qaEarlyStart({ qa: { earlyStart: false } }), false);
  assert.equal(qaEarlyStart({ qa: { earlyStart: true } }), true);
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен', setup: 'recipe' });
  assert.equal(readSettings({ file: f.main }).effective.qa.beforeMerge, true);
  const status = setupStatus(f);
  assert.deepEqual([status.tester, status.compose, status.line], ['setup', true, 'тестировщик ещё не настроен']);
});

test('one line qa.beforeMerge: false turns the tester off without a recipe or a reason; two deliveries compose nothing', t => {
  const f = product(t, oldShape({ qa: { beforeMerge: false } }));
  const before = snapshot(f.repo);
  validateQaConfig({ beforeMerge: false });
  assert.equal(qaRecipeSource(readGateConfig(f.main)), null);
  for (let delivery = 1; delivery <= 2; delivery++) {
    assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик по запросу' });
    const status = setupStatus(f);
    assert.deepEqual([status.tester, status.compose], ['on-request', false]);
    assert.throws(() => recordFailure({ ...f, reason: 'стенд не поднялся' }), /nothing to set up: the tester is off/);
    assert.throws(() => writeRecipe({ ...f, recipe }), /tester is off/);
  }
  assert.deepEqual(snapshot(f.repo), before, 'the product files are not touched');
  assert.equal(fs.existsSync(path.join(f.root, SETUP_LOG)), false);
  // A recipe with the switch off: on request too (the polish closure on main still runs both passes).
  const g = product(t, oldShape({ qa: { ...recipe, beforeMerge: false } }));
  assert.deepEqual(gate(g), { state: 'not-connected', reason: 'тестировщик по запросу' });
});

test('the stand fails on the first delivery task: a reason line, the merge goes on; the second task writes the recipe', t => {
  const f = product(t, oldShape());
  const mainBytes = fs.readFileSync(f.main);
  const first = recordFailure({ ...f, reason: 'стенд не поднялся: порт занят', at: '2026-12-03T10:00:00.000Z' });
  assert.equal(first.line, 'тестировщик ещё не настроен: стенд не поднялся: порт занят; повторю на следующей задаче доставки');
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен', setup: 'recipe' });
  const again = setupStatus(f);
  assert.equal(again.compose, true, 'the next delivery task tries again');
  assert.equal(again.last.outcome, 'failed');
  // The setup task (FIX-1) is green and merged when the recipe is written; FIX-2 is not green yet.
  registry(f, [[ISSUE, HEAD], [OTHER, null]]);
  const written = writeRecipe({ ...f, recipe, at: '2026-12-03T11:00:00.000Z', confirm });
  // Old-shape main file: the recipe goes to the choices file, the main file stays byte for byte (U9).
  assert.equal(written.written, path.join(f.repo, CHOICES_FILE));
  assert.ok(fs.readFileSync(f.main).equals(mainBytes));
  assert.equal(written.line, `тестировщик настроен: рецепт terminal записан в ${CHOICES_FILE}`);
  const config = readGateConfig(f.main);
  assert.equal(qaRecipeSource(config), 'config');
  assert.equal(setupStatus(f).tester, 'gate');
  // The gate now holds the merge for the tester (no host state yet: not a silent merge).
  assert.notEqual(gate(f, { issue: OTHER, head: LATER }).state, 'not-connected');
  assert.notEqual(gate(f, { head: LATER }).state, 'not-connected', 'a new head of the setup task is not listed');
  // The task that set it up (green before the write) is never held afterwards: landing and installs read it as merged.
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, SETUP_LOG))).attempts.map(row => row.outcome), ['failed', 'writing', 'written']);
  // A second writer finds the recipe under the same lock and refuses.
  assert.throws(() => writeRecipe({ ...f, recipe }), /already has a recipe/);
});

test('the recipe is written field by field: a switch already chosen stays, the owner switch is never in a composed recipe', t => {
  const f = product(t, oldShape());
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ qa: { screenCheck: false } }));
  writeRecipe({ ...f, recipe });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.repo, CHOICES_FILE))).qa, { screenCheck: false, ...recipe });
  const g = product(t, oldShape());
  assert.throws(() => writeRecipe({ ...g, recipe: { ...recipe, beforeMerge: true } }), /switches are the owner's/);
  assert.throws(() => writeRecipe({ ...g, recipe: { ...recipe, mode: 'desktop' } }), /mode must be web, terminal or mobile/);
  assert.equal(fs.existsSync(path.join(g.repo, CHOICES_FILE)), false);
  // A new-shape main file takes the recipe itself.
  const h = product(t, { schemaVersion: 1, projectName: 'Fixture New' });
  assert.equal(writeRecipe({ ...h, recipe }).written, h.main);
  assert.equal(qaRecipeSource(JSON.parse(fs.readFileSync(h.main))), 'config');
});

test('a set of skills must carry the skills check; otherwise «не поддерживается» with the reason and the same repeat', t => {
  const f = product(t, oldShape(), { skills: true });
  assert.equal(setupStatus(f).skills, true);
  assert.throws(() => writeRecipe({ ...f, recipe }), /skills check in its recipe/);
  const line = recordFailure({ ...f, reason: 'проверка скиллов не запускается: нет индекса сценариев', unsupported: true }).line;
  assert.equal(line, 'тестировщик не поддерживается: проверка скиллов не запускается: нет индекса сценариев; повторю на следующей задаче доставки');
  assert.equal(setupStatus(f).compose, true);
  const skills = { indexFile: 'evals/scenarios/index.json', hosts: ['claude'], perChange: false };
  writeRecipe({ ...f, recipe: { ...recipe, skills } });
  assert.deepEqual(readGateConfig(f.main).qa.skills, skills);
});

test('status and a recorded failure write nothing into a product that only reads its file', t => {
  const f = product(t, oldShape({ projectName: 'Fixture Desktop' }));
  const before = snapshot(f.repo);
  setupStatus(f);
  recordFailure({ ...f, reason: 'настольное приложение: этот режим пак не запускает', unsupported: true });
  setupStatus(f);
  assert.deepEqual(snapshot(f.repo), before);
});

test('an attempt green before the release that turned the tester on keeps the earlier order, even with a new recipe', t => {
  const f = product(t, oldShape());
  const since = '2026-12-03T12:00:00.000Z', after = '2026-12-03T13:00:00.000Z';
  // pack-install.mjs records it only for a release whose tree carries the setup command (this one does).
  assert.ok(fs.existsSync(new URL(`../${TESTER_DEFAULT_MARKER}`, import.meta.url)));
  // At the install FIX-1 waits for merge with a green Ship; FIX-2 is still in work.
  registry(f, [[ISSUE, HEAD], [OTHER, null]]);
  assert.deepEqual(recordTesterDefault([{ root: f.root, config: f.main }], { version: '0.60.0', at: since, confirm }), { written: [path.join(f.root, TESTER_DEFAULT_FILE)], errors: [] });
  assert.deepEqual(recordTesterDefault([{ root: f.root, config: f.main }], { version: '0.61.0', at: after, confirm }), { written: [], errors: [] }, 'the moment never moves');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, TESTER_DEFAULT_FILE))), { since, packVersion: '0.60.0', connected: false, green: [{ issue: ISSUE, head: HEAD }] });
  // The polish release came earlier (polish rules still off); this PR turned green between the two releases.
  registry(f, [[ISSUE, null], [OTHER, null]]);
  writeRecipe({ ...f, recipe, confirm });
  assert.equal(testerMode(readGateConfig(f.main), { root: f.root, issue: ISSUE, head: HEAD }), 'earlier');
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик не подключён' });
  // Green after the install (not on the host's list): the new order, and a new head of the listed task too.
  assert.notEqual(gate(f, { issue: OTHER, head: LATER }).state, 'not-connected');
  assert.notEqual(gate(f, { head: LATER }).state, 'not-connected');
  // A root without the record has no earlier order.
  const g = product(t, oldShape({ qa: recipe }));
  registry(g, [[ISSUE, HEAD]]);
  assert.equal(testerMode(readGateConfig(g.main), { root: g.root, issue: ISSUE, head: HEAD }), 'gate');
});

test('a worker that backdates its Ship report gets no exception: only the host lists count', t => {
  const f = product(t, oldShape());
  registry(f, []);
  recordTesterDefault([{ root: f.root, config: f.main }], { version: '0.60.0', at: '2026-12-03T12:00:00.000Z', confirm });
  writeRecipe({ ...f, recipe, at: '2026-12-03T13:00:00.000Z', confirm });
  registry(f, [[OTHER, null]]);
  // The worker-writable mailbox claims a Ship green long before both moments.
  fs.mkdirSync(path.join(f.root, 'reports'));
  fs.writeFileSync(path.join(f.root, 'reports', `${OTHER}-phase-ship.json`), JSON.stringify({ issue: OTHER, head: LATER, phase: 'ship', status: 'green', publishedAt: '2020-01-01T00:00:00.000Z' }));
  assert.equal(testerMode(readGateConfig(f.main), { root: f.root, issue: OTHER, head: LATER }), 'gate');
  assert.notEqual(gate(f, { issue: OTHER, head: LATER }).state, 'not-connected');
});

test('a setup stopped between its intent and its finished entry strands nobody; the retry completes the record', t => {
  const f = product(t, oldShape());
  registry(f, [[ISSUE, HEAD]]);
  // Stop after the intent and the recipe: no finished entry.
  const original = writeRecipe({ ...f, recipe, confirm });
  const logFile = path.join(f.root, SETUP_LOG), log = JSON.parse(fs.readFileSync(logFile));
  log.attempts = log.attempts.filter(row => row.outcome !== 'written'); fs.writeFileSync(logFile, JSON.stringify(log));
  assert.ok(original.written);
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен' }, 'the intent already keeps the green task');
  const retry = writeRecipe({ ...f, recipe, confirm });
  assert.equal(retry.completed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(logFile)).attempts.map(row => row.outcome), ['writing', 'written']);
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен' });
  assert.throws(() => writeRecipe({ ...f, recipe, confirm }), /already has a recipe/, 'a finished setup is not repeated');
  // Stopped before the recipe: the next delivery task composes again; a refused intent grants nothing.
  const g = product(t, oldShape());
  registry(g, [[ISSUE, HEAD]]);
  fs.writeFileSync(path.join(g.repo, CHOICES_FILE), JSON.stringify({ qa: { beforeMerge: false } }));
  assert.throws(() => writeRecipe({ ...g, recipe, confirm }), /tester is off/);
  fs.rmSync(path.join(g.repo, CHOICES_FILE));
  fs.writeFileSync(path.join(g.repo, CONFIG_FILE), JSON.stringify(oldShape({ qa: recipe })));
  assert.equal(testerMode(readGateConfig(g.main), { root: g.root, issue: ISSUE, head: HEAD }), 'gate');
});

test('the host reads green attempts from its registry through the confirmed Ship check', t => {
  const f = product(t, oldShape());
  registry(f, [[ISSUE, HEAD], [OTHER, null]]);
  assert.deepEqual(greenAttempts(f.root, confirm), [{ issue: ISSUE, head: HEAD }]);
  // The real check refuses an attempt without its sealed reports.
  assert.deepEqual(greenAttempts(f.root), []);
  assert.deepEqual(greenAttempts(path.join(f.root, 'missing')), []);
});

test('a product that had a recipe at the release stays gated for every attempt; an unreadable file counts as connected', t => {
  const f = product(t, oldShape({ qa: recipe }));
  const since = '2026-12-03T12:00:00.000Z';
  registry(f, [[ISSUE, HEAD]]);
  recordTesterDefault([{ root: f.root, config: f.main }], { version: '0.60.0', at: since, confirm });
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, TESTER_DEFAULT_FILE))).connected, true);
  assert.equal(testerMode(readGateConfig(f.main), { root: f.root, issue: ISSUE, head: HEAD }), 'gate');
  const g = product(t, oldShape());
  fs.writeFileSync(g.main, '{ broken');
  // One root that cannot be written does not stop the others.
  const blocked = path.join(path.dirname(g.root), 'blocked'); fs.writeFileSync(blocked, 'not a folder');
  const both = recordTesterDefault([{ root: blocked, config: g.main }, { root: g.root, config: g.main }], { version: '0.60.0', at: since });
  assert.equal(both.written.length, 1); assert.equal(both.errors.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(g.root, TESTER_DEFAULT_FILE))).connected, true);
});

test('the switches stay out of the recipe fingerprint; simulator seats too', () => {
  const config = { projectName: 'Fixture', qa: recipe };
  const digest = qaRecipeDigest(config);
  for (const qa of [{ ...recipe, beforeMerge: false }, { ...recipe, earlyStart: true }, { ...recipe, screenCheck: false }])
    assert.equal(qaRecipeDigest({ ...config, qa }), digest);
  assert.equal(qaRecipeDigest({ ...config, qa: { ...recipe, mode: 'mobile', start: 'run $QA_PORT', seats: 3 } }), qaRecipeDigest({ ...config, qa: { ...recipe, mode: 'mobile', start: 'run $QA_PORT' } }));
});

test('the settings comparison shows the merge gate of each pack: setup for a product without a recipe', async () => {
  const own = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const summary = await effectiveSummary(own, oldShape());
  assert.equal(summary.tester.merge, 'setup');
  assert.equal((await effectiveSummary(own, oldShape({ qa: recipe }))).tester.merge, 'risky-only');
  assert.equal((await effectiveSummary(own, oldShape({ qa: { ...recipe, beforeMerge: false } }))).tester.merge, 'on-request');
});

test('Deploy keeps no review bot names of its own: they come from the defaults file', () => {
  const source = fs.readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
  for (const bot of [...packDefaults().reviewBots.ship, ...packDefaults().reviewBots.recognized])
    assert.ok(!source.includes(`'${bot}'`) && !source.includes(`"${bot}"`), `${bot} is a literal in deploy.mjs`);
});

test('the setup command prints JSON lines and refuses bad arguments', t => {
  const f = product(t, oldShape());
  const run = (...args) => spawnSync(process.execPath, [new URL('./qa-setup.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8' });
  const status = run('status', '--root', f.root, '--repo', f.repo);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).compose, true);
  const file = path.join(f.root, 'recipe.json'); fs.writeFileSync(file, JSON.stringify(recipe));
  const written = run('write', '--root', f.root, '--repo', f.repo, '--recipe', file);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(run('write', '--root', f.root, '--repo', f.repo, '--recipe', file).status, 1);
  assert.equal(run('status', '--repo', 'relative').status, 1);
  const installed = run('installed', '--root', f.root, '--config', f.main);
  assert.equal(installed.status, 0, installed.stderr);
  // The earlier pack read only the main file: a recipe in the choices file did not connect the product there.
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, TESTER_DEFAULT_FILE))).connected, false);
  assert.equal(run('nothing').status, 2);
});

test('a recipe in the choices file is the one every tester reader sees: digest, seats queue, deep overlay', async t => {
  const f = product(t, oldShape());
  const mobile = { ...recipe, mode: 'mobile', start: 'run $QA_PORT' };
  writeRecipe({ ...f, recipe: mobile });
  const qa = spawnSync(process.execPath, [new URL('./orchestrator/qa.mjs', import.meta.url).pathname, 'digest', '--config', f.main], { encoding: 'utf8' });
  assert.equal(qa.status, 0, qa.stderr);
  assert.equal(JSON.parse(qa.stdout).recipeDigest, qaRecipeDigest(readGateConfig(f.main)));
  const { configRequest } = await import('./sim-seats.mjs');
  assert.equal(configRequest(f.main).seats, 1, 'the mobile recipe of the choices file takes a seat; seats stay the main file');
  // A choice of one nested field keeps the rest of it, as in the settings reader.
  const g = product(t, oldShape({ qa: mobile }));
  fs.writeFileSync(path.join(g.repo, CHOICES_FILE), JSON.stringify({ qa: { ready: { command: 'true' } } }));
  assert.deepEqual(readGateConfig(g.main).qa.ready, { command: 'true', identity: recipe.ready.identity });
  assert.deepEqual(readGateConfig(g.main).qa.ready, readSettings({ file: g.main }).merged.qa.ready);
});

import './test-fixtures/orphan-guard.mjs';
// MONO-532, MONO-1135: the owner's consent to QA, the recipe the agent composes and the one-line switch. Every product here is synthetic: fixture names and ids only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { qaDeliveryState, qaRecipeDigest } from './qa-gate.mjs';
import { qaRecipeMode, qaRecipeSource, validateQaConfig, qaBeforeMerge } from './qa-recipe.mjs';
import { setupStatus, askOwner, recordAnswer, writeRecipe, recordFailure, SETUP_LOG } from './qa-setup.mjs';
import { readGateConfig, readSettings, CHOICES_FILE, CONFIG_FILE, packDefaults } from './settings.mjs';
import { effectiveSummary } from './settings-compare.mjs';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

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
const question = { checks: 'сценарии командной строки', place: 'отдельная копия на этом Mac', data: 'выдуманные файлы' };
// The product after the owner agreed and before the recipe.
const agreed = (t, config = oldShape(), options) => { const f = product(t, config, options); recordAnswer({ ...f, enabled: true }); return f; };
const gate = (f, extra = {}) => qaDeliveryState({ root: f.root, config: readGateConfig(f.main), issue: ISSUE, head: HEAD, shipCertificate: 'fixture', ...extra });

test('a product without the owner answer never starts QA: it is asked once, releases go on, no recipe is composed', t => {
  assert.equal(packDefaults().qa.beforeMerge, true);
  assert.equal(qaBeforeMerge({}), true);
  const f = product(t, oldShape()), before = snapshot(f.repo);
  const unanswered = { state: 'not-connected', reason: 'тестировщик не включён, нужен ответ владельца' };
  assert.deepEqual(gate(f), unanswered);
  const status = setupStatus(f);
  assert.deepEqual([status.tester, status.ask, status.compose], ['ask', true, false]);
  assert.throws(() => writeRecipe({ ...f, recipe }), /нужен ответ владельца/);
  // No safe place: nothing is asked, the reason is recorded.
  assert.throws(() => askOwner({ ...f, ...question, place: undefined }), /without a safe test place QA stays off/);
  assert.equal(setupStatus(f).asked, null);
  assert.equal(recordFailure({ ...f, reason: 'нет тестового окружения' }).line, 'тестировщик не включён, нужен ответ владельца: нет тестового окружения');
  const asked = askOwner({ ...f, ...question }).question;
  for (const part of Object.values(question)) assert.ok(asked.includes(part));
  assert.equal(setupStatus(f).ask, false);
  assert.throws(() => askOwner({ ...f, ...question }), /already asked/);
  assert.deepEqual(gate(f), unanswered, 'no answer: the merge goes on without QA');
  assert.deepEqual(snapshot(f.repo), before, 'asking writes nothing into the product');
});

test('orchestrators writing the log at once keep one question and lose no entry', async t => {
  const f = product(t, oldShape());
  const run = (command, options) => new Promise(done => execFile(process.execPath, [path.join(import.meta.dirname, 'qa-setup.mjs'), command,
    '--root', f.root, '--repo', f.repo, ...Object.entries(options).flatMap(([key, value]) => ['--' + key, value])], error => done(error ? 1 : 0)));
  const ask = () => run('ask', question), fail = () => run('fail', { reason: 'no safe place' });
  const codes = await Promise.all([fail(), ask(), fail(), ask()]);
  assert.deepEqual([codes[0], codes[2], codes[1] + codes[3]], [0, 0, 1]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, SETUP_LOG))).attempts.length, 3);
  assert.equal(setupStatus(f).ask, false);
});

test('the owner says no: QA is off with or without a recipe, even for a risky task', t => {
  const f = product(t, oldShape());
  assert.equal(recordAnswer({ ...f, enabled: false }).line, 'владелец отключил тестировщика');
  for (const g of [f, product(t, oldShape({ qa: { ...recipe, enabled: false } }))]) {
    fs.writeFileSync(path.join(g.root, 'workers.json'), JSON.stringify({ [ISSUE]: { issue: ISSUE, risk: 'risky' } }));
    assert.deepEqual(gate(g), { state: 'not-connected', reason: 'владелец отключил тестировщика' });
    assert.deepEqual([setupStatus(g).ask, setupStatus(g).compose], [false, false]);
    assert.throws(() => writeRecipe({ ...g, recipe }), /already has a recipe|владелец отключил/);
  }
  assert.throws(() => recordAnswer({ ...f, enabled: 'maybe' }), /true or false/);
});

test('a product that already has a recipe counts as agreed and gets no question', t => {
  const f = product(t, oldShape({ qa: recipe }));
  const status = setupStatus(f);
  assert.deepEqual([status.tester, status.ask, status.compose], ['gate', false, false]);
  assert.throws(() => askOwner({ ...f, ...question }), /no question needed: тестировщик подключён/);
  fs.writeFileSync(path.join(f.root, 'workers.json'), JSON.stringify({ [ISSUE]: { issue: ISSUE, risk: 'risky' } }));
  assert.notEqual(gate(f).state, 'not-connected');
});

test('after a yes the stand fails once: a reason line, the merge goes on; the next try writes the recipe', t => {
  const f = product(t, oldShape());
  const mainBytes = fs.readFileSync(f.main);
  assert.equal(recordAnswer({ ...f, enabled: true }).written, path.join(f.repo, CHOICES_FILE));
  assert.equal(recordFailure({ ...f, reason: 'порт занят' }).line, 'тестировщик ещё не настроен: порт занят');
  assert.deepEqual(gate(f), { state: 'not-connected', reason: 'тестировщик ещё не настроен', setup: 'recipe' });
  assert.equal(setupStatus(f).compose, true);
  const written = writeRecipe({ ...f, recipe });
  // Old-shape main file: the recipe goes to the choices file, the main file stays byte for byte (U9).
  assert.equal(written.written, path.join(f.repo, CHOICES_FILE));
  assert.ok(fs.readFileSync(f.main).equals(mainBytes));
  assert.equal(written.line, `тестировщик настроен: рецепт terminal записан в ${CHOICES_FILE}`);
  assert.equal(qaRecipeSource(readGateConfig(f.main)), 'config');
  assert.equal(setupStatus(f).tester, 'gate');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, SETUP_LOG))).attempts.map(row => row.outcome), ['agreed', 'failed', 'written']);
  assert.throws(() => writeRecipe({ ...f, recipe }), /already has a recipe/);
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
    assert.throws(() => recordFailure({ ...f, reason: 'стенд не поднялся' }), /nothing to set up: тестировщик по запросу/);
    assert.throws(() => writeRecipe({ ...f, recipe }), /nothing is composed: тестировщик по запросу/);
  }
  assert.deepEqual(snapshot(f.repo), before, 'the product files are not touched');
  assert.equal(fs.existsSync(path.join(f.root, SETUP_LOG)), false);
  // A recipe with the switch off: on request too (the polish closure on main still runs both passes).
  const g = product(t, oldShape({ qa: { ...recipe, beforeMerge: false } }));
  assert.deepEqual(gate(g), { state: 'not-connected', reason: 'тестировщик по запросу' });
});

test('the recipe is written field by field: a switch already chosen stays, the owner switch is never in a composed recipe', t => {
  const f = product(t, oldShape());
  fs.writeFileSync(path.join(f.repo, CHOICES_FILE), JSON.stringify({ qa: { enabled: true, screenCheck: false } }));
  writeRecipe({ ...f, recipe });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.repo, CHOICES_FILE))).qa, { enabled: true, screenCheck: false, ...recipe });
  const g = product(t, oldShape());
  assert.throws(() => writeRecipe({ ...g, recipe: { ...recipe, beforeMerge: true } }), /switches are the owner's/);
  assert.throws(() => writeRecipe({ ...g, recipe: { ...recipe, mode: 'desktop' } }), /mode must be web, terminal, mobile or macos/);
  assert.equal(fs.existsSync(path.join(g.repo, CHOICES_FILE)), false);
  // A new-shape main file takes the recipe itself.
  const h = product(t, { schemaVersion: 1, projectName: 'Fixture New', qa: { enabled: true } });
  assert.equal(writeRecipe({ ...h, recipe }).written, h.main);
  assert.equal(qaRecipeSource(JSON.parse(fs.readFileSync(h.main))), 'config');
  // MONO-1291: a macos recipe is accepted without $QA_PORT.
  const m = agreed(t);
  const macosRecipe = { ...recipe, mode: 'macos', start: 'xcodebuild test -scheme App' };
  const writtenMacos = writeRecipe({ ...m, recipe: macosRecipe });
  assert.equal(writtenMacos.line, `тестировщик настроен: рецепт macos записан в ${CHOICES_FILE}`);
  assert.equal(qaRecipeSource(readGateConfig(m.main)), 'config');
  assert.equal(qaRecipeMode(readGateConfig(m.main)), 'macos');
});

test('a set of skills must carry the skills check; otherwise «не поддерживается» with the reason and the same repeat', t => {
  const f = agreed(t, oldShape(), { skills: true });
  assert.equal(setupStatus(f).skills, true);
  assert.throws(() => writeRecipe({ ...f, recipe }), /skills check in its recipe/);
  const line = recordFailure({ ...f, reason: 'проверка скиллов не запускается: нет индекса сценариев', unsupported: true }).line;
  assert.equal(line, 'тестировщик не поддерживается: проверка скиллов не запускается: нет индекса сценариев');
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

test('the switches stay out of the recipe fingerprint; simulator seats too', () => {
  const config = { projectName: 'Fixture', qa: recipe };
  const digest = qaRecipeDigest(config);
  for (const qa of [{ ...recipe, enabled: true }, { ...recipe, beforeMerge: false }, { ...recipe, earlyStart: true }, { ...recipe, screenCheck: false }])
    assert.equal(qaRecipeDigest({ ...config, qa }), digest);
  assert.equal(qaRecipeDigest({ ...config, qa: { ...recipe, mode: 'mobile', start: 'run $QA_PORT', seats: 3 } }), qaRecipeDigest({ ...config, qa: { ...recipe, mode: 'mobile', start: 'run $QA_PORT' } }));
});

test('the settings comparison shows the merge gate of each pack: a question for a product without a recipe', async () => {
  const own = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const summary = await effectiveSummary(own, oldShape());
  assert.equal(summary.tester.merge, 'ask');
  assert.equal((await effectiveSummary(own, oldShape({ qa: { enabled: true } }))).tester.merge, 'setup');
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
  assert.equal(JSON.parse(status.stdout).ask, true);
  const where = ['--root', f.root, '--repo', f.repo];
  assert.equal(run('ask', ...where, '--checks', 'a', '--place', 'b').status, 1);
  assert.equal(run('ask', ...where, '--checks', 'a', '--place', 'b', '--data', 'c').status, 0);
  assert.equal(run('answer', ...where, '--enabled', 'true').status, 0);
  const file = path.join(f.root, 'recipe.json'); fs.writeFileSync(file, JSON.stringify(recipe));
  const written = run('write', '--root', f.root, '--repo', f.repo, '--recipe', file);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(run('write', '--root', f.root, '--repo', f.repo, '--recipe', file).status, 1);
  assert.equal(run('status', '--repo', 'relative').status, 1);
  assert.equal(run('nothing').status, 2);
});

test('a recipe in the choices file is the one every tester reader sees: digest, seats queue, deep overlay', async t => {
  const f = agreed(t);
  const mobile = { ...recipe, mode: 'mobile', start: 'run $QA_PORT' };
  writeRecipe({ ...f, recipe: mobile });
  assert.match(qaRecipeDigest(readGateConfig(f.main)), /^[a-f0-9]{64}$/);
  const nativeEnv = resolveNativeBin({ label: 'qa-setup' });
  if (nativeEnv.bin) {
    const seatsDir = path.join(f.root, 'sim-seats');
    const runSeats = (...args) => spawnSync(nativeEnv.bin, ['sim-seats', ...args], {
      encoding: 'utf8',
      env: { ...process.env, MONO_SIM_SEATS_DIR: seatsDir, MONO_PACK_ROOT: REPO_ROOT },
    });
    const held = runSeats('hold', '--config', f.main, '--kind', 'stand', '--issue', ISSUE, '--launch', 'l1', '--session', String(process.pid));
    assert.equal(held.status, 0, held.stderr);
    const tid = /ticket=(\S+)/.exec(held.stdout)?.[1];
    assert.ok(tid, held.stdout);
    const shown = JSON.parse(runSeats('show', '--ticket', tid).stdout);
    assert.equal(shown.seats, 1, 'the mobile recipe of the choices file takes a seat; seats stay the main file');
    assert.equal(runSeats('end', '--ticket', tid).status, 0);
  }
  // A choice of one nested field keeps the rest of it, as in the settings reader.
  const g = product(t, oldShape({ qa: mobile }));
  fs.writeFileSync(path.join(g.repo, CHOICES_FILE), JSON.stringify({ qa: { ready: { command: 'true' } } }));
  assert.deepEqual(readGateConfig(g.main).qa.ready, { command: 'true', identity: recipe.ready.identity });
  assert.deepEqual(readGateConfig(g.main).qa.ready, readSettings({ file: g.main }).merged.qa.ready);
});

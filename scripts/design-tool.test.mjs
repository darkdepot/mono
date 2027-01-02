import './test-fixtures/orphan-guard.mjs';
// MONO-531 (U8, U9, AE4): the mockup tool has no pack default. Design reads the product setting through the settings
// view; unset means it asks once and records the answer (or the tool the owner named in the first task) with the
// shared choice helper and `--if-unset`. Product files and ids here are synthetic.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { CONFIG_FILE, CHOICES_FILE, readBaseConfig, readSettings } from './settings.mjs';
import { digest } from './runtime.mjs';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

const OWN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nativeEnv = resolveNativeBin({ label: 'design-tool', direct: true });
const defaults = JSON.parse(fs.readFileSync(path.join(OWN, 'scripts/settings-defaults.json'), 'utf8'));
const env = { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
// The old shape (S1): a deprecated field other than the human-text ones.
const oldShape = { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' },
  workflows: { implementation: null, ship: 'fixture ship', documentation: null, reviewFeedback: null }, prerequisites: { autoreviewHelper: true },
  models: { roles: { 'worker-default': { model: defaults.models.roles['worker-default'].gpt.model, effort: 'high' } } } };
const newShape = { schemaVersion: 1, projectName: 'Fixture Product', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };

function product(t, main) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-tool-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.agents'));
  fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(main, null, 2) + '\n');
  return repo;
}
// What the Design stage reads: the settings view's `design.tool` row (main file with the choices file over it).
function tool(repo) {
  const r = spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-show.mjs'), '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).values.find(row => row.key === 'design.tool');
}
// What the Design stage writes: one answer, only while the setting is still empty.
const chooseField = (repo, set, ...flags) => spawnSync(nativeEnv.bin, ['settings', 'choose', '--repo', repo, '--set', set, ...flags], {
  encoding: 'utf8',
  env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT },
});
const choose = (repo, value) => chooseField(repo, `design.tool=${value}`, '--if-unset');

test('Design saves and reads a part, keeps the first choice, and can replace an exhausted sandbox', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, { ...oldShape, design: { tool: 'paper', parts: { web: { tool: 'wonder', path: './web', sandbox: 'https://example.test/first' }, mobile: { path: './mobile' } } } });
  const main = path.join(repo, CONFIG_FILE), choices = path.join(repo, CHOICES_FILE);
  const before = fs.readFileSync(main);
  const link = 'https://example.test/main?file=web';
  const save = chooseField(repo, `design.parts.web.main=${link}`, '--if-unset');
  assert.equal(save.status, 0, save.stderr);
  assert.equal(save.stdout.trim(), choices);
  const saved = fs.readFileSync(choices);
  assert.deepEqual(JSON.parse(saved), { design: { parts: { web: { main: link } } } });
  const show = (...flags) => spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-show.mjs'), '--repo', repo, ...flags], { encoding: 'utf8' });
  const shown = show('--json');
  assert.equal(shown.status, 0, shown.stderr);
  const rows = Object.fromEntries(JSON.parse(shown.stdout).values.map(row => [row.key, row.resolved]));
  assert.equal(rows['design.parts.web.main'], link);
  assert.equal(rows['design.parts.web.tool'], 'wonder');
  assert.equal(rows['design.parts.mobile.path'], './mobile');
  assert.equal(rows['design.tool'], 'paper');
  assert.ok(show().stdout.includes(link));

  const late = chooseField(repo, 'design.parts.web.main=https://example.test/other', '--if-unset');
  assert.equal(late.status, 3, late.stdout + late.stderr);
  assert.deepEqual(fs.readFileSync(choices), saved);
  const invalid = chooseField(repo, 'design.parts.web.sandbox=http://example.test/second');
  assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
  assert.match(invalid.stderr, /design\.parts\.web\.sandbox.*HTTPS/);
  assert.deepEqual(fs.readFileSync(choices), saved);

  const replace = chooseField(repo, 'design.parts.web.sandbox=https://example.test/second');
  assert.equal(replace.status, 0, replace.stderr);
  assert.deepEqual(fs.readFileSync(main), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(choices)), { design: { parts: { web: { main: link, sandbox: 'https://example.test/second' } } } });
});

test('Design part fields go to the choices file on a new-shape product too', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, newShape), main = path.join(repo, CONFIG_FILE);
  const before = fs.readFileSync(main);
  const written = chooseField(repo, 'design.parts.web.main=https://example.test/main', '--if-unset');
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout.trim(), path.join(repo, CHOICES_FILE));
  assert.deepEqual(fs.readFileSync(main), before);
  assert.equal(readSettings({ worktree: repo }).effective.design.parts.web.main, 'https://example.test/main');
});

test('no setting: Design asks once; the answer goes to the choices file of an old main file and the next task does not ask', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, oldShape), main = path.join(repo, CONFIG_FILE), bytes = fs.readFileSync(main);
  assert.deepEqual([tool(repo).resolved, tool(repo).source], [null, 'pack'], 'unset: the stage asks');
  const text = spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-show.mjs'), '--repo', repo], { encoding: 'utf8' }).stdout;
  assert.match(text, /Инструмент макетов: не выбран, этап Design спросит один раз/);
  const written = choose(repo, 'figma');
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout.trim(), path.join(repo, CHOICES_FILE));
  assert.deepEqual(fs.readFileSync(main), bytes, 'the old main file stays byte for byte');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, CHOICES_FILE), 'utf8')), { design: { tool: 'figma' } });
  assert.deepEqual([tool(repo).resolved, tool(repo).source], ['figma', 'product'], 'the next task opens in Figma without a question');
  // A second session that asked meanwhile keeps the first answer: nothing is written, the refusal names it.
  const late = choose(repo, 'paper');
  assert.equal(late.status, 3, late.stdout + late.stderr);
  assert.match(late.stderr, /already set: design\.tool="figma"/);
  assert.equal(tool(repo).resolved, 'figma');
  assert.equal(spawnSync(process.execPath, [path.join(OWN, 'scripts/project-config.mjs'), '--repo', repo, '--check'], { encoding: 'utf8' }).status, 0);
});

test('a configured tool is used without a question and is not replaced by a tool named for one task', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, { ...newShape, design: { tool: 'wonder' } }), main = path.join(repo, CONFIG_FILE), bytes = fs.readFileSync(main);
  assert.deepEqual([tool(repo).resolved, tool(repo).source], ['wonder', 'product']);
  const named = choose(repo, 'figma');
  assert.equal(named.status, 3, named.stdout + named.stderr);
  assert.deepEqual(fs.readFileSync(main), bytes);
  assert.equal(fs.existsSync(path.join(repo, CHOICES_FILE)), false);
});

test('the tool the owner named in the first task is recorded; a new-shape main file takes it itself', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, newShape);
  assert.equal(tool(repo).resolved, null);
  const written = choose(repo, 'wonder');
  assert.equal(written.status, 0, written.stderr);
  assert.equal(written.stdout.trim(), path.join(repo, CONFIG_FILE));
  assert.equal(fs.existsSync(path.join(repo, CHOICES_FILE)), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, CONFIG_FILE), 'utf8')), { ...newShape, design: { tool: 'wonder' } });
  assert.deepEqual([tool(repo).resolved, tool(repo).source], ['wonder', 'product']);
});

test('AE4: an attempt launched before the choice keeps its pins; the main file and its digest do not change', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = product(t, oldShape);
  git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'settings');
  const before = git(repo, 'rev-parse', 'HEAD');
  const beforeDigest = digest(readBaseConfig(repo, before));
  assert.equal(choose(repo, 'paper').status, 0);
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'design tool');
  const after = git(repo, 'rev-parse', 'HEAD');
  assert.equal(git(repo, 'diff', '--name-only', before, after), CHOICES_FILE, 'only the choices file is new');
  assert.equal(digest(readBaseConfig(repo, after)), beforeDigest);
  assert.equal(readSettings({ worktree: repo, base: after }).effective.design.tool, 'paper');
  assert.equal(readSettings({ worktree: repo, base: before }).effective.design.tool, null, 'the base before the choice has none');
});

test('a comparison with a pack before MONO-531 shows its Paper default for an unset product', t => {
  const repo = product(t, newShape), older = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-tool-pack-'));
  t.after(() => fs.rmSync(older, { recursive: true, force: true }));
  for (const name of ['scripts', 'references']) fs.cpSync(path.join(OWN, name), path.join(older, name), { recursive: true });
  const file = path.join(older, 'scripts/settings-defaults.json'), { design, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(design, { askOnce: true });
  fs.writeFileSync(file, JSON.stringify(rest, null, 2));
  const r = spawnSync(process.execPath, [path.join(OWN, 'scripts/settings-show.mjs'), '--repo', repo, '--to', older, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(r.stdout).values.find(entry => entry.key === 'design.tool');
  assert.equal(row.resolved, null);
  assert.deepEqual(row.change, { from: null, to: 'paper' });
});

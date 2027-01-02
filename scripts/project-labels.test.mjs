import './test-fixtures/orphan-guard.mjs';
// MONO-1217: the optional project label scheme in the product settings: check, reading, choice and display.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CHOICES_FILE, CONFIG_FILE, readSettings } from './settings.mjs';
import { renderText, settingsView } from './settings-show.mjs';
import { validateConfig } from './project-config.mjs';
import { validateProjectLabelsConfig } from './project-labels.mjs';
import { REPO_ROOT, resolveNativeBin } from './mono-parity.mjs';

const nativeEnv = resolveNativeBin({ label: 'project-labels', direct: true });

const label = (name, description = 'Что сюда относится') => ({ name, description });
const scheme = { group: { name: 'Area', description: 'Подходит первое совпадение' }, labels: [label('Infra'), label('Core')] };
const base = { schemaVersion: 1, projectName: 'Fixture', linearTeam: 'Fixture', languages: { linear: 'Russian', repo: 'English' } };

test('a valid scheme, the owner\'s refusal and no section are accepted; every broken scheme names its field', () => {
  const longest = { group: { name: 'x'.repeat(80) }, labels: [label('y'.repeat(80), 'z'.repeat(255))] };
  for (const good of [undefined, false, scheme, longest]) assert.equal(validateProjectLabelsConfig(good), good);
  const cases = [
    [null, /must be an object or false/], [true, /must be an object or false/], [[], /must be an object or false/],
    [{ labels: scheme.labels }, /projectLabels\.group must/],
    [{ ...scheme, group: { name: ' ' } }, /group\.name/],
    [{ ...scheme, group: { name: 'x'.repeat(81) } }, /group\.name/],
    [{ ...scheme, group: { name: 'Area', description: 'x'.repeat(256) } }, /group\.description/],
    [{ group: scheme.group }, /labels must be a nonempty list/],
    [{ ...scheme, labels: [] }, /labels must be a nonempty list/],
    [{ ...scheme, labels: [null] }, /labels\[0\]\.name/],
    [{ ...scheme, labels: [{ name: 'Infra' }] }, /labels\[0\]\.description/],
    [{ ...scheme, labels: [label('Infra', 'x'.repeat(256))] }, /labels\[0\]\.description/],
    [{ ...scheme, labels: [label('Infra'), label('INFRA')] }, /labels\[1\]\.name repeats/],
  ];
  for (const [bad, message] of cases) {
    assert.throws(() => validateProjectLabelsConfig(bad), error => error.message.startsWith('projectLabels: ') && message.test(error.message), JSON.stringify(bad));
    const failures = [];
    validateConfig({ ...base, projectLabels: bad }, failures);
    assert.ok(failures.some(text => message.test(text)), JSON.stringify(bad));
  }
});

test('the reader overlays the choices file; without the section nothing appears; a broken scheme leaves the other settings readable', () => {
  const plain = settingsView({ config: base });
  assert.equal(Object.hasOwn(readSettings({ config: base }).effective, 'projectLabels'), false);
  assert.equal(plain.values.some(row => row.key === 'projectLabels'), false);
  assert.deepEqual(plain.errors, []);

  assert.deepEqual(readSettings({ config: { ...base, projectLabels: scheme } }).effective.projectLabels, scheme);
  assert.deepEqual(readSettings({ config: base, choices: { projectLabels: scheme } }).effective.projectLabels, scheme);
  assert.equal(readSettings({ config: { ...base, projectLabels: scheme }, choices: { projectLabels: false } }).effective.projectLabels, false);

  const declined = settingsView({ config: { ...base, projectLabels: false } });
  assert.equal(declined.values.find(row => row.key === 'projectLabels').value, false);
  assert.match(renderText(declined), /Лейблы проектов: отключены, закреплено продуктом/);

  const broken = settingsView({ config: { ...base, projectLabels: { ...scheme, labels: [] } } });
  assert.deepEqual(broken.errors, ['projectLabels: projectLabels.labels must be a nonempty list']);
  assert.deepEqual(broken.unknown, []);
  assert.deepEqual(broken.values, plain.values);
  assert.deepEqual(broken.roles, plain.roles);
});

test('choose writes the scheme and refuses a broken one; settings-show gives it to agents; a file broken by hand blocks no other choice', t => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-labels-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const file = path.join(repo, CONFIG_FILE);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(base));
  const run = (script, ...args) => spawnSync(process.execPath, [`scripts/${script}`, ...args], { encoding: 'utf8' });
  const choose = (field, value) => spawnSync(nativeEnv.bin, ['settings', 'choose', '--repo', repo, '--set', `${field}=${JSON.stringify(value)}`], {
    encoding: 'utf8',
    env: { ...process.env, MONO_PACK_ROOT: REPO_ROOT },
  });
  const show = () => run('settings-show.mjs', '--repo', repo, '--json');

  const before = fs.readFileSync(file);
  const refused = choose('projectLabels', { ...scheme, labels: [] });
  assert.equal(refused.status, 3, refused.stderr);
  assert.match(refused.stderr, /projectLabels\.labels/);
  assert.deepEqual(fs.readFileSync(file), before);

  const saved = choose('projectLabels', scheme);
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(fs.existsSync(path.join(repo, CHOICES_FILE)), false);
  const shown = show();
  assert.equal(shown.status, 0, shown.stderr);
  const row = JSON.parse(shown.stdout).values.find(entry => entry.key === 'projectLabels');
  assert.deepEqual([row.value, row.resolved, row.source], [scheme, ['Infra', 'Core'], 'product']);

  fs.writeFileSync(file, JSON.stringify({ ...base, projectLabels: 'Area' }));
  const broken = JSON.parse(show().stdout);
  assert.match(broken.errors.join('\n'), /projectLabels must be an object or false/);
  const other = choose('linearEstimates.scale', 'linear');
  assert.equal(other.status, 0, other.stderr);
});

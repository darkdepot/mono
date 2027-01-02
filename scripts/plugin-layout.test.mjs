import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { packLayout, identity } from './runtime.mjs';
import { checkPlugin } from './validate-plugin.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

// U2's incompatible protocol change; expected values do not come from runtime.
const currentProtocol = 6, previousProtocol = 5;

test('plugin layout shares the repository paths and reads VERSION identity', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-layout-')));
  try {
    fs.writeFileSync(path.join(root, 'VERSION'), '0.22.0\n');
    const layout = packLayout(root);
    assert.deepEqual(layout.identity(), { packVersion: '0.22.0', surfaceRevision: currentProtocol });
    assert.equal(layout.skill('delivery'), path.join(root, 'skills/delivery/SKILL.md'));
    assert.equal(layout.template('pr-body.md'), path.join(root, 'templates/pr-body.md'));
    assert.equal(layout.file('skills/orchestrator/templates/orchestrator-report.md'), path.join(root, 'skills/orchestrator/templates/orchestrator-report.md'));
    assert.equal(layout.policyDirectory, path.join(root, 'references'));
    assert.equal(layout.script('pr-checks.mjs'), path.join(root, 'scripts/pr-checks.mjs'));
    assert.equal(identity(layout.identity()), true);
    assert.equal(identity({ ...layout.identity(), sourceCommit: null }), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('missing task pack folder requires a new attempt', () => {
  assert.throws(() => packLayout(path.join(os.tmpdir(), 'mono-plugin-folder-absent')), /pack.*missing.*new attempt/);
});

test('plugin identity accepts compatible versions and refuses a different report format', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-identity-'));
  try {
    fs.writeFileSync(path.join(root, 'VERSION'), '0.23.0\n');
    const command = ['scripts/verify-pack-state.mjs', 'identity', '--pack-root', root,
      '--pack-version', '99.0.0', '--source-commit', 'a'.repeat(40), '--surface-revision'];
    const compatible = spawnSync(process.execPath, [...command, String(currentProtocol)], { encoding: 'utf8' });
    assert.equal(compatible.status, 0, compatible.stderr);
    assert.match(compatible.stdout, /pack-state: identity verified/);
    const incompatible = spawnSync(process.execPath, [...command, String(previousProtocol)], { encoding: 'utf8' });
    assert.equal(incompatible.status, 1);
    assert.ok(incompatible.stderr.includes(`surfaceRevision expected ${previousProtocol} but installed ${currentProtocol}; start a new attempt`));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('incompatible-update quiescence requires idle control and an empty registry', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-quiescence-'));
  const run = () => spawnSync(process.execPath, ['scripts/verify-pack-state.mjs', 'quiescence', '--root', root], { encoding: 'utf8' });
  try {
    fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ state: 'idle' }));
    fs.writeFileSync(path.join(root, 'workers.json'), '{}');
    assert.equal(run().status, 0);
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ 'MONO-999': { pid: process.pid } }));
    assert.match(run().stderr, /workers.json has 1 active worker/);
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ 'MONO-999': { pid: 99999999 } }));
    assert.equal(run().status, 0, 'dead legacy worker must not fail quiescence');
    fs.writeFileSync(path.join(root, 'workers.json'), '{}');
    for (const state of ['active', 'draining', 'paused']) {
      fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ state }));
      assert.equal(run().status, 1, state);
    }
    fs.writeFileSync(path.join(root, 'control.json'), '{');
    assert.match(run().stderr, /cannot read control.json/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('plugin checks reject version drift, a root manifest and any missing skill file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-checks-'));
  const write = (file, value) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), value); };
  try {
    write('VERSION', '0.22.0\n');
    const valid = { name: 'mono', version: '0.22.0', skills: './skills/' };
    for (const tool of ['claude', 'codex']) write(`.${tool}-plugin/plugin.json`, JSON.stringify(valid));
    write('skills/fixture/SKILL.md', 'Read `references/shared.md` and run `scripts/worker.mjs`.');
    write('references/shared.md', 'shared'); write('scripts/worker.mjs', '');
    assert.deepEqual(checkPlugin(root), []);
    for (const tool of ['claude', 'codex']) {
      // Plugin entrypoint version is decoupled from bundle VERSION (MONO-1089); any valid semver passes.
      write(`.${tool}-plugin/plugin.json`, JSON.stringify({ ...valid, version: '1.0.0' }));
      assert.deepEqual(checkPlugin(root), []);
      write(`.${tool}-plugin/plugin.json`, JSON.stringify({ ...valid, version: 'not-semver' }));
      assert.match(checkPlugin(root).join('\n'), /version must be valid semver/);
      write(`.${tool}-plugin/plugin.json`, JSON.stringify({ ...valid, name: undefined }));
      assert.match(checkPlugin(root).join('\n'), /name must be mono/);
      write(`.${tool}-plugin/plugin.json`, JSON.stringify({ ...valid, skills: './absent/' }));
      assert.match(checkPlugin(root).join('\n'), /skills must resolve to the pack skills directory/);
      write(`.${tool}-plugin/plugin.json`, JSON.stringify(valid));
    }
    write('plugin.json', '{}'); assert.match(checkPlugin(root).join('\n'), /root plugin.json is forbidden/);
    fs.unlinkSync(path.join(root, 'plugin.json'));
    for (const file of ['references/shared.md', 'scripts/worker.mjs']) {
      fs.unlinkSync(path.join(root, file)); assert.match(checkPlugin(root).join('\n'), /missing pack file/); write(file, '');
    }
    write('skills/fixture/SKILL.md', 'Invoke scripts/not-present.mjs without backticks.');
    assert.match(checkPlugin(root).join('\n'), /missing pack file scripts\/not-present.mjs/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('plugin paths distinguish skill references from explicit pack-root references', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-local-paths-'));
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  try {
    write('VERSION', '0.32.0\n');
    for (const tool of ['claude', 'codex']) write(`.${tool}-plugin/plugin.json`, JSON.stringify({ name: 'mono', version: '0.32.0' }));
    write('skills/idea/SKILL.md', 'Прочитай сразу: `references/examples.md`.\nПрочитай, когда:\n- `<корень>/references/artifact-rules.md`: перед записью.\nRun `node <корень>/scripts/project-config.mjs`.');
    write('skills/idea/references/examples.md', '# Examples');
    write('references/artifact-rules.md', '# Rules');
    write('scripts/project-config.mjs', '');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'skills/idea/references/examples.md'));
    write('references/examples.md', '# Wrong source');
    assert.match(checkPlugin(root).join('\n'), /missing pack file references\/examples.md/);
    write('skills/idea/references/examples.md', '# Examples');
    fs.unlinkSync(path.join(root, 'references/artifact-rules.md'));
    write('skills/idea/references/artifact-rules.md', '# Wrong source');
    assert.match(checkPlugin(root).join('\n'), /missing pack file <корень>\/references\/artifact-rules.md/);
    write('references/artifact-rules.md', '# Rules');
    write('skills/fixture/SKILL.md', 'Read `<корень>/references/artifact-rules.md`.');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'references/artifact-rules.md'));
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <корень>\/references\/artifact-rules.md/);
    write('references/artifact-rules.md', '# Rules');
    write('skills/fixture/SKILL.md', 'Run `node <pack-root>/scripts/project-config.mjs`.');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'scripts/project-config.mjs'));
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <pack-root>\/scripts\/project-config.mjs/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MONO-1133: compatibility with pinned 0.81.0 packs and delivery records created on 0.81.0', async () => {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-compat-081-')));
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  try {
    // 1. Pinned 0.81.0 pack layout keeps old skill paths (`deliver`, `implement`, `orchestrate`, `code-review`).
    const pack081 = path.join(scratch, 'pack-0.81.0');
    write(path.join(pack081, 'VERSION'), '0.81.0\n');
    write(path.join(pack081, 'skills/deliver/SKILL.md'), '# Mono Deliver\n');
    write(path.join(pack081, 'skills/implement/SKILL.md'), '# mono:implement\n');
    write(path.join(pack081, 'skills/orchestrate/SKILL.md'), '# mono:orchestrate\n');
    write(path.join(pack081, 'skills/code-review/reviewer.md'), '# Reviewer 0.81.0\n');
    write(path.join(pack081, 'skills/code-review/reviewer.schema.json'), '{"type":"object"}\n');

    const layout081 = packLayout(pack081);
    assert.deepEqual(layout081.identity(), { packVersion: '0.81.0', surfaceRevision: currentProtocol });
    assert.equal(layout081.skill('delivery'), path.join(pack081, 'skills/deliver/SKILL.md'));
    assert.equal(layout081.skill('implementation'), path.join(pack081, 'skills/implement/SKILL.md'));
    assert.equal(layout081.skill('orchestrator'), path.join(pack081, 'skills/orchestrate/SKILL.md'));

    // Current pack resolves legacy skill aliases forward too (including merged implementation/ship -> delivery).
    const currentLayout = packLayout(checkout);
    assert.equal(currentLayout.skill('deliver'), path.join(checkout, 'skills/delivery/SKILL.md'));
    assert.equal(currentLayout.skill('implement'), path.join(checkout, 'skills/delivery/SKILL.md'));
    assert.equal(currentLayout.skill('implementation'), path.join(checkout, 'skills/delivery/SKILL.md'));
    assert.equal(currentLayout.skill('ship'), path.join(checkout, 'skills/delivery/SKILL.md'));
    assert.equal(currentLayout.skill('orchestrate'), path.join(checkout, 'skills/orchestrator/SKILL.md'));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('MONO-1485 R2: P2 #14 dead legacy attempt is not active and does not block update or cache cleanup', async t => {
  const { updateBlockers, verifyQuiescence } = await import('./verify-pack-state.mjs');
  const { attemptState } = await import('./legacy-workers.mjs');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r2-dead-legacy-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const folder = path.join(scratch, 'plugin'), product = path.join(scratch, 'demo');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(product, { recursive: true });
  const deadEntry = { issue: 'MONO-999', attempt: 1, stage: 'mono-deliver', pid: 99999999, procStart: 'Mon Jan  1 00:00:00 2001', packRoot: folder };
  fs.writeFileSync(path.join(product, 'workers.json'), JSON.stringify({ 'MONO-999': deadEntry }));
  fs.writeFileSync(path.join(product, 'control.json'), JSON.stringify({ state: 'idle' }));

  assert.notEqual(attemptState(product, deadEntry).state, 'active', 'dead legacy process must not be classified as active');
  assert.deepEqual(updateBlockers(folder, scratch).blockers, [], 'dead legacy process must not block update or cache cleanup');
  assert.doesNotThrow(() => verifyQuiescence({ state: 'idle' }, { 'MONO-999': deadEntry }), 'dead legacy process must not fail quiescence');

  // Live worker still blocks.
  const liveEntry = { ...deadEntry, pid: process.pid, procStart: null };
  fs.writeFileSync(path.join(product, 'workers.json'), JSON.stringify({ 'MONO-999': liveEntry }));
  assert.equal(updateBlockers(folder, scratch).blockers.length, 1, 'live worker must still block update');
  assert.throws(() => verifyQuiescence({ state: 'idle' }, { 'MONO-999': liveEntry }), /not quiescent/);
});

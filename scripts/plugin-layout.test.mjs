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
    assert.equal(layout.file('skills/orchestrator/templates/orchestrator-dispatch.md'), path.join(root, 'skills/orchestrator/templates/orchestrator-dispatch.md'));
    assert.equal(layout.policyDirectory, path.join(root, 'references'));
    assert.equal(layout.script('gate.mjs'), path.join(root, 'scripts/gate.mjs'));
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
    fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ 'MONO-999': {} }));
    assert.match(run().stderr, /workers.json has 1 active worker/);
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
    write('skills/idea/SKILL.md', 'Прочитай сразу: `references/examples.md`.\nПрочитай, когда:\n- `<корень>/references/contracts/project.md`: перед записью.\nRun `node <корень>/scripts/idea-gate.mjs`.');
    write('skills/idea/references/examples.md', '# Examples');
    write('references/contracts/project.md', '# Contract');
    write('scripts/idea-gate.mjs', '');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'skills/idea/references/examples.md'));
    write('references/examples.md', '# Wrong source');
    assert.match(checkPlugin(root).join('\n'), /missing pack file references\/examples.md/);
    write('skills/idea/references/examples.md', '# Examples');
    fs.unlinkSync(path.join(root, 'references/contracts/project.md'));
    write('skills/idea/references/contracts/project.md', '# Wrong source');
    assert.match(checkPlugin(root).join('\n'), /missing pack file <корень>\/references\/contracts\/project.md/);
    write('references/contracts/project.md', '# Contract');
    write('skills/fixture/SKILL.md', 'Read `<корень>/references/contracts/project.md`.');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'references/contracts/project.md'));
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <корень>\/references\/contracts\/project.md/);
    write('references/contracts/project.md', '# Contract');
    write('skills/fixture/SKILL.md', 'Run `node <pack-root>/scripts/idea-gate.mjs`.');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'scripts/idea-gate.mjs'));
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <pack-root>\/scripts\/idea-gate.mjs/);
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

    // Current pack resolves legacy skill aliases forward too, and reviewRoleAsset supports both layouts.
    const currentLayout = packLayout(checkout);
    assert.equal(currentLayout.skill('deliver'), path.join(checkout, 'skills/delivery/SKILL.md'));
    assert.equal(currentLayout.skill('implement'), path.join(checkout, 'skills/implementation/SKILL.md'));
    assert.equal(currentLayout.skill('orchestrate'), path.join(checkout, 'skills/orchestrator/SKILL.md'));

    const { reviewRoleAsset } = await import('./code-review.mjs');
    assert.equal(reviewRoleAsset(pack081, 'reviewer.md'), path.join(pack081, 'skills/code-review/reviewer.md'));
    assert.equal(reviewRoleAsset(pack081, 'reviewer.schema.json'), path.join(pack081, 'skills/code-review/reviewer.schema.json'));
    assert.equal(reviewRoleAsset(checkout, 'reviewer.md'), path.join(checkout, 'scripts/code-review/reviewer.md'));

    // 2. Saved 0.81.0 workers.json + phase report (packVersion 0.81.0, stage mono-deliver, next mono:preflight) stay valid and publishable.
    const stateRoot = path.join(scratch, 'state');
    const worktree = path.join(scratch, 'worktree');
    fs.mkdirSync(worktree, { recursive: true });
    const head = 'a'.repeat(40);
    const sourceCommit = 'b'.repeat(40);
    const workerEntry = {
      issue: 'MONO-900',
      transport: 'codex-cli',
      stage: 'mono-deliver',
      attempt: 1,
      packRoot: pack081,
      packVersion: '0.81.0',
      sourceCommit,
      surfaceRevision: currentProtocol,
      worktree,
      branch: 'owner/MONO-900-legacy',
      delivery_skill: path.join(pack081, 'skills/deliver/SKILL.md'),
      log: path.join(stateRoot, 'logs/MONO-900-mono-deliver-a1.jsonl'),
      pid: null,
    };
    write(path.join(stateRoot, 'workers.json'), { 'MONO-900': workerEntry });
    write(path.join(stateRoot, 'reports/MONO-900-criteria-a1.json'), {
      schemaVersion: 1,
      issue: 'MONO-900',
      attempt: 1,
      source: path.join(stateRoot, 'snapshots/MONO-900/issue.md'),
      source_digest: 'd'.repeat(64),
      captured_at: '2026-12-23T12:00:00.000Z',
      criteria: ['Критерий задачи'],
    });
    const legacyCodeReport = path.join(scratch, 'legacy-code-report.json');
    const publishedReport = path.join(stateRoot, 'reports/MONO-900-phase-code.json');
    write(legacyCodeReport, {
      issue: 'MONO-900',
      stage: 'mono-deliver',
      attempt: 1,
      packVersion: '0.81.0',
      sourceCommit,
      surfaceRevision: currentProtocol,
      kind: 'phase',
      phase: 'code',
      sequence: 1,
      head,
      phase_result: 'implemented-needs-preflight',
      status: 'green',
      next: 'mono:preflight',
      summary: 'Реализация готова на 0.81.0.',
      criteria: [{
        criterion: 'Критерий задачи',
        done: true,
        outcome: 'confirmed',
        proof: 'node --test scripts/plugin-layout.test.mjs',
        result: 'exit 0, тест прошёл',
        head,
        worktree_fingerprint: 'c'.repeat(64),
      }],
      not_built: [],
      not_verified: [],
      capsule: { phase: 'code', head, decisions: [], writable_roots: [worktree] },
    });
    const publish = spawnSync(process.execPath, [
      path.join(checkout, 'scripts/delivery-state.mjs'),
      'publish', '--report', legacyCodeReport, '--output', publishedReport, '--root', stateRoot,
    ], { encoding: 'utf8' });
    assert.equal(publish.status, 0, publish.stderr + publish.stdout);
    const saved = JSON.parse(fs.readFileSync(publishedReport, 'utf8'));
    assert.equal(saved.packVersion, '0.81.0');
    assert.equal(saved.stage, 'mono-deliver');
    assert.equal(saved.phase_result, 'implemented-needs-preflight');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

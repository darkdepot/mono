import assert from 'node:assert/strict';
import { ideaDispatchFixture } from './fixtures/idea-dispatch.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { packLayout, identity } from './runtime.mjs';
import { checkPlugin } from './validate-plugin.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeWatcherFixture } from './plugin-fixture.mjs';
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
    assert.equal(layout.skill('deliver'), path.join(root, 'skills/deliver/SKILL.md'));
    assert.equal(layout.template('orchestrator-dispatch.md'), path.join(root, 'templates/orchestrator-dispatch.md'));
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
      write(`.${tool}-plugin/plugin.json`, JSON.stringify({ ...valid, version: '0.23.0' }));
      assert.match(checkPlugin(root).join('\n'), /version must equal VERSION/);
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
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <корень>\/references\/contracts\/project.md/);
    write('skills/fixture/SKILL.md', 'Run `node <pack-root>/scripts/idea-gate.mjs`.');
    assert.deepEqual(checkPlugin(root), []);
    fs.unlinkSync(path.join(root, 'scripts/idea-gate.mjs'));
    assert.match(checkPlugin(root).join('\n'), /skills\/fixture\/SKILL.md: missing pack file <pack-root>\/scripts\/idea-gate.mjs/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('dispatch pins the plugin script folder and refuses resume when that folder disappears', async () => {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-dispatch-')));
  const pack = path.join(scratch, 'plugin'), repo = path.join(scratch, 'product'), root = path.join(scratch, 'state');
  const helper = path.join(scratch, 'external-skills'), bin = path.join(scratch, 'bin'), temp = path.join(scratch, 'temp');
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const run = (command, args, cwd = repo) => { const r = spawnSync(command, args, { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr + r.stdout); return r.stdout.trim(); };
  let pid;
  try {
    for (const folder of [pack, repo, root, helper, bin, temp]) fs.mkdirSync(folder, { recursive: true });
    for (const folder of ['scripts', 'references', 'templates', 'skills', 'evals/code-review']) fs.cpSync(path.join(checkout, folder), path.join(pack, folder), { recursive: true });
    fs.copyFileSync(path.join(checkout, 'VERSION'), path.join(pack, 'VERSION'));
    write(path.join(bin, 'codex'), '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"fixture"}));setInterval(()=>{},1000);\n');
    write(path.join(bin, 'ps'), '#!/usr/bin/env node\nconsole.log("fixture-start");\n');
    for (const tool of ['codex', 'ps']) fs.chmodSync(path.join(bin, tool), 0o700);
    run('git', ['init', '-b', 'main']); run('git', ['init', '--bare', path.join(scratch, 'origin.git')]); run('git', ['remote', 'add', 'origin', path.join(scratch, 'origin.git')]);
    const config = path.join(repo, '.agents/mono-workflow.config.json');
    write(config, { projectName: 'Fixture', ideaGate: { since: '2026-10-17' }, orchestration: { transport: 'codex-cli', dispatch: { product: 'fixture', evidenceRoot: path.join(scratch, 'evidence'), openDecisions: 0, verification: { command: 'node', args: ['verify.mjs'] }, lifecycle_moves: [] } } });
    write(path.join(repo, '.gitignore'), '.worktrees/\n'); run('git', ['add', '.']); run('git', ['commit', '-m', 'fixture']); run('git', ['push', 'origin', 'main']);
    write(path.join(root, 'control.json'), { state: 'active', halt: false }); write(path.join(root, 'workers.json'), {});
    writeWatcherFixture(root, env);
    const snapshot = path.join(scratch, 'snapshot');
    write(path.join(snapshot, 'issue-MONO-999.md'), '# Fixture\n# Что сделать\nPlugin dispatch\n# Готовность агента\nAFK\n# Как проверить\nRun verification\n# Ключевые контракты\nKeep roots\nРиск: risky\n');
    for (const file of ['approval.md', 'project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshot, file), 'Approved fixture');
    ideaDispatchFixture(snapshot);
    const writable = path.join(scratch, 'writable.json'); write(writable, [temp]);
    const launched = JSON.parse(run(process.execPath, [path.join(pack, 'scripts/orchestrator/dispatch.mjs'), '--issue', 'MONO-999', '--root', root, '--config', config, '--snapshot', snapshot, '--skills-root', helper, '--worker-writable-roots', writable])); pid = launched.pid;
    const saved = JSON.parse(fs.readFileSync(path.join(root, 'workers.json')))['MONO-999'];
    assert.equal(saved.packRoot, pack); assert.equal(saved.skillsRoot, helper); assert.equal(saved.sourceCommit, undefined);
    const pins = JSON.parse(fs.readFileSync(launched.pins.file)); assert.equal(pins.packRoot, pack); assert.equal(pins.surfaceRevision, currentProtocol);
    assert.equal(pins.sizeForecast, undefined, 'issue without Размер: leaves sizeForecast unset');
    // Dispatching an issue with `Размер:` in `# Зависимости` pins its T-shirt size forecast.
    const snapshotSized = path.join(scratch, 'snapshot-sized');
    write(path.join(snapshotSized, 'issue-MONO-998.md'), '# Fixture\n# Что сделать\nSized dispatch\n# Готовность агента\nAFK\n# Зависимости\n- Размер: M, около 350 строк, тесты около 40%\n# Как проверить\nRun verification\n# Ключевые контракты\nKeep roots\nРиск: risky\n');
    for (const file of ['approval.md', 'project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshotSized, file), 'Approved fixture');
    ideaDispatchFixture(snapshotSized, 'MONO-998');
    const sized = JSON.parse(run(process.execPath, [path.join(pack, 'scripts/orchestrator/dispatch.mjs'), '--issue', 'MONO-998', '--root', root, '--config', config, '--snapshot', snapshotSized, '--skills-root', helper, '--worker-writable-roots', writable]));
    try {
      assert.equal(JSON.parse(fs.readFileSync(sized.pins.file)).sizeForecast, 'M');
    } finally {
      try { process.kill(sized.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const rendered = fs.readFileSync(launched.dispatchFile, 'utf8'); assert.ok(rendered.includes(path.join(pack, 'skills/deliver/SKILL.md')));
    assert.ok(rendered.includes(`--pack-root '${pack}'`)); assert.ok(!rendered.includes('--source-commit'));
    const spawnRequest = JSON.parse(fs.readFileSync(launched.spawnFile));
    for (const [folder, reason] of [[pack, /packRoot must be outside/], [helper, /installed skillsRoot must be outside/]]) {
      const guarded = { ...spawnRequest, issue: 'MONO-997', writable_roots: [temp, folder], workerWritableRoots: [...spawnRequest.workerWritableRoots, folder].sort() };
      delete guarded.attempt; // Exercise the direct-spawn grant boundary independently of dispatch identity.
      const file = path.join(scratch, 'guarded.json'); write(file, guarded);
      const result = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/spawn.mjs'), '--request', file], { cwd: repo, env, encoding: 'utf8' });
      assert.equal(result.status, 1); assert.match(result.stderr, reason);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'workers.json')))['MONO-997'], undefined);
    }
    process.kill(pid, 'SIGTERM'); await new Promise(resolve => setTimeout(resolve, 100)); pid = null;
    saved.pid = null; write(path.join(root, 'workers.json'), { 'MONO-999': saved });
    const resume = path.join(scratch, 'resume.md'); write(resume, 'Resume');
    fs.renameSync(pack, pack + '-removed');
    const request = path.join(scratch, 'resume.json'); write(request, { root, issue: 'MONO-999', resumeFile: resume });
    const refusal = spawnSync(process.execPath, [path.join(checkout, 'scripts/orchestrator/resume.mjs'), '--request', request], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(refusal.status, 1); assert.match(refusal.stderr, /pack folder missing:.*start a new attempt/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'workers.json')))['MONO-999'], saved);
  } finally {
    if (pid) { try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

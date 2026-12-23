import { registerFixtureCatalog } from './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { ideaDispatchFixture } from './fixtures/idea-dispatch.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { guardScratch, ownerWatchdog, reapScratch } from './test-fixtures/fixture-processes.mjs';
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

test('dispatch pins the plugin script folder and refuses resume when that folder disappears', async () => {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-plugin-dispatch-')));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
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
    write(path.join(bin, 'codex'), `#!/usr/bin/env node\n${ownerWatchdog()}\nif (process.argv[2] === 'debug') process.exit(1);\nconsole.log(JSON.stringify({type:"thread.started",thread_id:"fixture"}));setInterval(()=>{},1000);\n`);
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
    // MONO-978: polish task (without `Размер:` in body) accepts orchestrator `--size-forecast`,
    // pins it into `pins.json` without changing the Issue body, and rejects invalid/conflicting forecasts.
    const snapshotPolish = path.join(scratch, 'snapshot-polish');
    const polishBody = '# Доводка\n# Что сделать\nPolish QA noise\n# Готовность агента\nAFK\n# Зависимости\n- Причина задачи: доводка\n# Как проверить\nRun verification\n# Ключевые контракты\nKeep roots\nРиск: risky\n';
    write(path.join(snapshotPolish, 'issue-MONO-996.md'), polishBody);
    for (const file of ['approval.md', 'project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshotPolish, file), 'Approved fixture');
    ideaDispatchFixture(snapshotPolish, 'MONO-996');
    const badForecast = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/dispatch.mjs'), '--issue', 'MONO-996', '--root', root, '--config', config, '--snapshot', snapshotPolish, '--skills-root', helper, '--worker-writable-roots', writable, '--size-forecast', 'XXL'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(badForecast.status, 1);
    assert.match(badForecast.stderr, /--size-forecast must be one of: XS, S, M, L, XL/);
    const conflictForecast = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/dispatch.mjs'), '--issue', 'MONO-998', '--root', root, '--config', config, '--snapshot', snapshotSized, '--skills-root', helper, '--worker-writable-roots', writable, '--size-forecast', 'S'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(conflictForecast.status, 1);
    assert.match(conflictForecast.stderr, /--size-forecast \(S\) differs from Issue Размер: \(M\)/);
    const polish = JSON.parse(run(process.execPath, [path.join(pack, 'scripts/orchestrator/dispatch.mjs'), '--issue', 'MONO-996', '--root', root, '--config', config, '--snapshot', snapshotPolish, '--skills-root', helper, '--worker-writable-roots', writable, '--size-forecast', 'S']));
    try {
      const polishPins = JSON.parse(fs.readFileSync(polish.pins.file));
      assert.equal(polishPins.sizeForecast, 'S');
      assert.equal(fs.readFileSync(path.join(polish.snapshot, 'issue-MONO-996.md'), 'utf8'), polishBody, 'polish Issue body stays unchanged');
      // Verify the pinned polish forecast reaches both the review line and merge closeout formatting.
      const { validatePreflight } = await import('./gate.mjs');
      const { formatSizeLine, summarizeEntries } = await import('./change-size.mjs');
      const size = summarizeEntries([{ path: 'src/polish.css', lines: 12, binary: false }], { forecast: polishPins.sizeForecast });
      const reviewLine = validatePreflight({
        producer: 'gate-review-v3', head: 'a'.repeat(40), base: 'b'.repeat(40),
        review: { outcome: 'clean', round: 1, limit: 2, record: { findings: [] } },
        verification: { exitCode: null }, workerVerification: { head: 'a'.repeat(40), exitCode: 0 },
        consistency: { passed: true, error: null }, size,
      }, 'a'.repeat(40), 'b'.repeat(40));
      assert.match(reviewLine, /Размер: прогноз S, факт 12 строк \(тесты 0%\), XS/);
      assert.equal(formatSizeLine(size), 'Размер: прогноз S, факт 12 строк (тесты 0%), XS');
    } finally {
      try { process.kill(polish.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const rendered = fs.readFileSync(launched.dispatchFile, 'utf8'); assert.ok(rendered.includes(path.join(pack, 'skills/delivery/SKILL.md')));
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
    await reapScratch(scratch, { graceMs: 0 });
    catalog.unregister();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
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
      branch: 'sasha/MONO-900-legacy',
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

test('MONO-1133: launch and resume keep dispatch and taskChange byte-for-byte, append delivery_skill note only when missing, and fail cold resume without dispatch.md', async () => {
  const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rebind-resume-')));
  guardScratch(scratch);
  const catalog = registerFixtureCatalog(scratch);
  const pack = path.join(scratch, 'plugins/mono');
  const repo = path.join(scratch, 'product');
  const root = path.join(scratch, 'state');
  const helper = path.join(scratch, 'external-skills');
  const bin = path.join(scratch, 'bin');
  const temp = path.join(scratch, 'temp');
  const capturedDir = path.join(scratch, 'captured');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CAPTURE_DIR: capturedDir,
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const run = (command, args, cwd = repo) => {
    const r = spawnSync(command, args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout.trim();
  };
  const waitForFile = async (file, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(file) && fs.statSync(file).size > 0) return fs.readFileSync(file, 'utf8');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(`timed out waiting for ${file}`);
  };
  const stopPid = async pid => {
    if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  try {
    for (const folder of [pack, repo, root, helper, bin, temp, capturedDir]) fs.mkdirSync(folder, { recursive: true });
    for (const folder of ['scripts', 'references', 'templates', 'skills', 'evals/code-review']) {
      fs.cpSync(path.join(checkout, folder), path.join(pack, folder), { recursive: true });
    }
    fs.copyFileSync(path.join(checkout, 'VERSION'), path.join(pack, 'VERSION'));

    // Fake codex writes the received prompt argument to CAPTURE_DIR/prompt-<n>.txt and emits thread.started.
    write(path.join(bin, 'codex'), `#!/usr/bin/env node
${ownerWatchdog()}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv[2] === 'debug') process.exit(1);
const dir = process.env.CAPTURE_DIR;
const seq = fs.readdirSync(dir).filter(f => f.startsWith('prompt-')).length + 1;
fs.writeFileSync(path.join(dir, 'prompt-' + seq + '.txt'), process.argv.at(-1) ?? '');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fixture-thread' }));
setInterval(() => {}, 1000);
`);
    write(path.join(bin, 'ps'), '#!/usr/bin/env node\nconsole.log("fixture-start");\n');
    for (const tool of ['codex', 'ps']) fs.chmodSync(path.join(bin, tool), 0o700);

    run('git', ['init', '-b', 'main']);
    run('git', ['init', '--bare', path.join(scratch, 'origin.git')]);
    run('git', ['remote', 'add', 'origin', path.join(scratch, 'origin.git')]);
    const config = path.join(repo, '.agents/mono-workflow.config.json');
    write(config, {
      projectName: 'Fixture',
      ideaGate: { since: '2026-10-17' },
      orchestration: {
        transport: 'codex-cli',
        dispatch: {
          product: 'fixture',
          evidenceRoot: path.join(scratch, 'evidence'),
          openDecisions: 0,
          verification: { command: 'node', args: ['verify.mjs'] },
          lifecycle_moves: [],
        },
      },
    });
    write(path.join(repo, '.gitignore'), '.worktrees/\n');
    run('git', ['add', '.']);
    run('git', ['commit', '-m', 'fixture']);
    run('git', ['push', 'origin', 'main']);
    write(path.join(root, 'control.json'), { state: 'active', halt: false });
    write(path.join(root, 'workers.json'), {});
    writeWatcherFixture(root, env);
    const snapshot = path.join(scratch, 'snapshot');
    const oldSkillPath = path.join(pack, 'skills/deliver/SKILL.md');
    const newSkillPath = path.join(pack, 'skills/delivery/SKILL.md');
    const backupLikePath = `/Volumes/Backup${pack}/skills/deliver/SKILL.md`;
    const bakPath = `${oldSkillPath}.bak`;
    write(path.join(snapshot, 'issue-MONO-991.md'), `# Fixture
# Что сделать
Preserve verbatim paths: ${backupLikePath}, ${bakPath}, and ${oldSkillPath}
# Готовность агента
AFK
# Как проверить
Check ${oldSkillPath} stays verbatim
# Ключевые контракты
Keep roots
Риск: risky
`);
    for (const file of ['approval.md', 'project-brief.md', 'prd.md', 'tech-spec.md']) write(path.join(snapshot, file), 'Approved fixture');
    ideaDispatchFixture(snapshot, 'MONO-991');
    const writable = path.join(scratch, 'writable.json');
    write(writable, [temp]);

    // 1. Normal launch when delivery_skill file exists on disk: no relocation note added, dispatch arrives byte-for-byte.
    const launched = JSON.parse(run(process.execPath, [
      path.join(pack, 'scripts/orchestrator/dispatch.mjs'),
      '--issue', 'MONO-991', '--root', root, '--config', config, '--snapshot', snapshot,
      '--skills-root', helper, '--worker-writable-roots', writable,
    ]));
    const initialPrompt = await waitForFile(path.join(capturedDir, 'prompt-1.txt'));
    await stopPid(launched.pid);
    const initialDispatch = fs.readFileSync(launched.dispatchFile, 'utf8');
    assert.equal(initialPrompt.includes(initialDispatch), true, 'initial dispatch must arrive byte-for-byte');
    assert.equal(initialPrompt.includes('Скилл доставки теперь здесь:'), false, 'no note when delivery_skill file exists');

    // 2. Legacy 0.81.0 dispatch after in-place upgrade (`skills/deliver/SKILL.md` removed, `skills/delivery/SKILL.md` present).
    const legacyDispatch = initialDispatch.replace(
      `- Транспорт: codex-cli | Скилл доставки: ${newSkillPath}`,
      `- Транспорт: codex-cli | Скилл доставки: ${oldSkillPath}`,
    );
    fs.writeFileSync(launched.dispatchFile, legacyDispatch);
    assert.equal(fs.existsSync(newSkillPath), true);
    assert.equal(fs.existsSync(oldSkillPath), false);

    // Cold resume (`thread_id: null`): dispatch.md and resume.md arrive byte-for-byte, plus separate service line outside assignment.
    const workers = JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'));
    workers['MONO-991'].pid = null;
    workers['MONO-991'].thread_id = null;
    delete workers['MONO-991'].delivery_skill;
    fs.writeFileSync(workers['MONO-991'].log, '');
    write(path.join(root, 'workers.json'), workers);
    const resumeFile = path.join(scratch, 'resume.md');
    const coldResumeText = `Continue verbatim: ${oldSkillPath}, ${backupLikePath}, ${bakPath}`;
    write(resumeFile, coldResumeText);
    const resumeReq = path.join(scratch, 'resume.json');
    write(resumeReq, { root, issue: 'MONO-991', resumeFile });
    const coldResumed = JSON.parse(run(process.execPath, [path.join(checkout, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq]));
    const promptCold = await waitForFile(path.join(capturedDir, 'prompt-2.txt'));
    await stopPid(coldResumed.pid);
    const expectedNote = `Скилл доставки теперь здесь: ${newSkillPath}`;
    assert.equal(promptCold.includes(expectedNote), true, 'cold resume must add separate relocation line');
    assert.equal(promptCold.includes(legacyDispatch), true, 'cold resume must keep dispatch.md byte-for-byte');
    assert.equal(promptCold.includes(coldResumeText), true, 'cold resume must keep resume.md byte-for-byte');
    assert.equal(promptCold.includes(backupLikePath), true);
    assert.equal(promptCold.includes(bakPath), true);

    // Warm resume with taskChange: resume.md and task-changes.json stay byte-for-byte, separate relocation line added outside resume.md.
    const workersWarm = JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'));
    workersWarm['MONO-991'].pid = null;
    workersWarm['MONO-991'].thread_id = 'existing-thread-1';
    workersWarm['MONO-991'].delivery_skill = oldSkillPath;
    write(path.join(root, 'workers.json'), workersWarm);
    const taskChangeUrl = 'https://linear.app/darkdepot/issue/MONO-991#comment-11330001';
    const taskChangeText = `Изменение задачи: ${taskChangeUrl}\nKeep ${oldSkillPath} and ${bakPath} verbatim.`;
    write(resumeFile, taskChangeText);
    write(resumeReq, { root, issue: 'MONO-991', resumeFile, taskChange: taskChangeUrl });
    const warmResumed = JSON.parse(run(process.execPath, [path.join(checkout, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq]));
    const promptWarm = await waitForFile(path.join(capturedDir, 'prompt-3.txt'));
    await stopPid(warmResumed.pid);
    assert.equal(promptWarm.includes(expectedNote), true, 'warm resume must add separate relocation line');
    assert.equal(promptWarm.includes(taskChangeText), true, 'warm resume with taskChange must arrive byte-for-byte');
    const recordedChanges = JSON.parse(fs.readFileSync(path.join(path.dirname(workersWarm['MONO-991'].pins.file), 'task-changes.json'), 'utf8'));
    assert.equal(recordedChanges.at(-1).text, taskChangeText, 'task-changes.json must store taskChange text byte-for-byte');

    // Warm resume when delivery_skill file exists on disk: no relocation line added.
    const workersPresent = JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'));
    workersPresent['MONO-991'].pid = null;
    workersPresent['MONO-991'].thread_id = 'existing-thread-1';
    workersPresent['MONO-991'].delivery_skill = newSkillPath;
    write(path.join(root, 'workers.json'), workersPresent);
    write(resumeFile, 'Plain continue');
    write(resumeReq, { root, issue: 'MONO-991', resumeFile });
    const presentResumed = JSON.parse(run(process.execPath, [path.join(checkout, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq]));
    const promptPresent = await waitForFile(path.join(capturedDir, 'prompt-4.txt'));
    await stopPid(presentResumed.pid);
    assert.equal(promptPresent.includes('Скилл доставки теперь здесь:'), false, 'no note when delivery_skill exists');

    // 3. Cold resume without dispatch.md must fail with the original read error (never send an empty assignment).
    const workersMissing = JSON.parse(fs.readFileSync(path.join(root, 'workers.json'), 'utf8'));
    workersMissing['MONO-991'].pid = null;
    workersMissing['MONO-991'].thread_id = null;
    fs.writeFileSync(workersMissing['MONO-991'].log, '');
    write(path.join(root, 'workers.json'), workersMissing);
    fs.unlinkSync(launched.dispatchFile);
    const failed = spawnSync(process.execPath, [path.join(checkout, 'scripts/orchestrator/resume.mjs'), '--request', resumeReq], { cwd: repo, env, encoding: 'utf8' });
    assert.notEqual(failed.status, 0, 'cold resume without dispatch.md must fail');
    assert.match(failed.stderr + failed.stdout, /ENOENT|no such file/i);
  } finally {
    await reapScratch(scratch, { graceMs: 0 });
    catalog.unregister();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { copyDesignSnapshot } from './orchestrator/design-snapshot.mjs';
import { screenCheckPinned } from './orchestrator/dispatch.mjs';
import { compositionFixture, legacyImages } from './test-fixtures/design-gate.mjs';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const project = '11111111-1111-1111-1111-111111111111';
const recordId = '44444444-4444-4444-4444-444444444444';
const images = legacyImages;
function fixture(run, withComposition = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-snapshot-'));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const source = path.join(root, 'source'), target = path.join(root, 'snapshot');
  const repo = path.join(root, 'product'), dump = path.join(source, 'design-input');
  fs.mkdirSync(target, { recursive: true });
  fs.cpSync(new URL('./fixtures/design-gate/valid/', import.meta.url), dump, { recursive: true });
  const directory = path.join(root, '.mono-agent-workflow/design/demo-product');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'memory.md'), `Репозиторий: ${repo}\n`);
  const approved = path.join(directory, 'approved', project);
  fs.cpSync(path.join(dump, 'approved'), approved, { recursive: true });
  const composition = withComposition ? compositionFixture(approved, dump) : null;
  const approvedImages = composition?.images ?? images;
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const config = path.join(repo, '.agents/mono-workflow.config.json');
  fs.writeFileSync(config, JSON.stringify({ projectName: 'Demo Product' }));
  const manifest = { issue: 'MONO-999', recordId, images: approvedImages, dump: 'design-input' };
  fs.writeFileSync(path.join(source, 'design.json'), JSON.stringify(manifest));
  const body = `# Прочитать сначала\nДизайн: запись mono-design ${recordId}, images ${approvedImages}\n\n# Снимок контекста\nПравило: иконки одного набора.\n`;
  const copy = (from = source, to = target, expectedProject = project) =>
    copyDesignSnapshot(from, to, 'MONO-999', body, config, expectedProject);
  try { run({ source, target, config, body, manifest, copy, composition }); }
  finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('dispatch copies the exact approved U2 version into the task snapshot', () => fixture(f => {
  const result = f.copy();
  assert.equal(result.recordId, recordId);
  assert.equal(result.images, images);
  assert.equal(result.directory, 'design');
  assert.deepEqual(fs.readdirSync(path.join(f.target, 'design')), ['01-screen.png']);
  assert.deepEqual(fs.readFileSync(path.join(f.target, 'design/01-screen.png')),
    fs.readFileSync(path.join(f.source, 'design-input/approved', images.slice(0, 12), '01-screen.png')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.target, 'design.json'))), result);
  const retry = path.join(f.target, '..', 'retry'); fs.mkdirSync(retry);
  assert.deepEqual(f.copy(f.target, retry), result);
}));

test('dispatch copies and lists the approved PNGs and JSON compositions byte for byte, including on retry', () => fixture(f => {
  const files = ['01-settings-default.json', '01-settings-default.png', '02-settings-empty.json', '02-settings-empty.png'];
  const result = f.copy();
  assert.equal(result.images, f.composition.images);
  assert.deepEqual(result.files, files);
  assert.deepEqual(fs.readdirSync(path.join(f.target, 'design')).sort(), files);
  for (const name of files)
    assert.deepEqual(fs.readFileSync(path.join(f.target, 'design', name)), fs.readFileSync(path.join(f.composition.version, name)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.target, 'design.json'))), result);
  const retry = path.join(f.target, '..', 'retry');
  fs.mkdirSync(retry);
  assert.deepEqual(f.copy(f.target, retry), result);
}, true));

test('a task without a design record receives no PNGs or manifest', () => fixture(f => {
  fs.rmSync(path.join(f.source, 'design.json'));
  assert.equal(copyDesignSnapshot(f.source, f.target, 'MONO-999', '# Прочитать сначала\nДизайн: нет\n', f.config, project), null);
  assert.deepEqual(fs.readdirSync(f.target), []);
}));

for (const fault of ['foreign-task', 'wrong-record', 'wrong-images', 'stale-prd', 'missing-manifest'])
  test(`dispatch refuses an unbound design snapshot: ${fault}`, () => fixture(f => {
    if (fault === 'foreign-task') f.manifest.issue = 'MONO-998';
    if (fault === 'wrong-record') f.manifest.recordId = '55555555-5555-5555-5555-555555555555';
    if (fault === 'wrong-images') f.manifest.images = 'a'.repeat(64);
    fs.writeFileSync(path.join(f.source, 'design.json'), JSON.stringify(f.manifest));
    if (fault === 'missing-manifest') fs.rmSync(path.join(f.source, 'design.json'));
    if (fault === 'stale-prd') {
      const file = path.join(f.source, 'design-input/prd.json');
      const doc = JSON.parse(fs.readFileSync(file)); doc.updatedAt = '2026-10-22T00:00:00.000Z';
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    assert.throws(() => f.copy());
    assert.deepEqual(fs.readdirSync(f.target), []);
  }));

test('MONO-522 the polish task without a project takes the design record of its source task', () => fixture(f => {
  fs.writeFileSync(path.join(f.source, 'design.json'), JSON.stringify({ ...f.manifest, polishOf: 'MONO-998' }));
  assert.equal(f.copy(f.source, f.target, null).recordId, recordId);
  // A project task still needs its own Project; a polish naming itself is refused.
  const other = path.join(f.target, '..', 'other'); fs.mkdirSync(other);
  assert.throws(() => f.copy(f.source, other, '66666666-6666-6666-6666-666666666666'), /Project/);
  assert.equal(f.copy(f.source, other).polishOf, 'MONO-998', 'a same-project polish keeps the source issue');
  fs.writeFileSync(path.join(f.source, 'design.json'), JSON.stringify({ ...f.manifest, polishOf: 'MONO-999' }));
  const self = path.join(f.target, '..', 'self'); fs.mkdirSync(self);
  assert.throws(() => f.copy(f.source, self, null), /Project/);
}));

for (const expectedProject of ['66666666-6666-6666-6666-666666666666', null])
  test(`a valid design from another Project cannot supply task screens: ${expectedProject}`, () => fixture(f => {
    assert.throws(() => f.copy(f.source, f.target, expectedProject), /Project/);
    assert.deepEqual(fs.readdirSync(f.target), []);
  }));

// MONO-481/506: dispatch pins screenCheck for a task whose snapshot holds an approved mockup and whose product has a QA
// recipe (config or registry), unless the recipe says screenCheck: false; absent means on.
const recipe = { mode: 'web', install: [], start: 'pnpm dev --port $QA_PORT', ready: { command: 'curl -s localhost:$QA_PORT', identity: 'copy id' },
  data: { source: 'synthetic', description: 'synthetic data' }, forbiddenActions: ['no external sends'] };
test('screenCheck is pinned by default for a task with a mockup; explicit false or no recipe keeps it off', () => fixture(f => {
  const design = f.copy();
  for (const config of [{ qa: recipe }, { qa: { ...recipe, screenCheck: true } }, { projectName: 'Mono' }])
    assert.equal(screenCheckPinned(config, design), true, 'mockup task without the flag: pinned on');
  assert.equal(screenCheckPinned({ qa: { ...recipe, screenCheck: false } }, design), false, 'explicit false: off');
  assert.equal(screenCheckPinned({ projectName: 'Mono', qa: { enabled: false } }, design), false, 'the owner declined QA: off');
  assert.equal(screenCheckPinned({}, design), false, 'no QA recipe: nobody can run the check, off');
  for (const config of [{ qa: recipe }, { qa: { ...recipe, screenCheck: true } }]) assert.equal(screenCheckPinned(config, null), false, 'no mockup: no screen check before review');
}));

// Codex review round 3: host verification runs worker code with host rights and could forge the screen check.
test('explicit screenCheck with hostVerification refuses dispatch; the default steps aside without an error', () => fixture(f => {
  const design = f.copy(), host = { orchestration: { delivery: { hostVerification: true } } };
  for (const snapshot of [design, null])
    assert.throws(() => screenCheckPinned({ ...host, qa: { ...recipe, screenCheck: true } }, snapshot),
      /^Error: screenCheck and hostVerification cannot both be on: host verification runs worker code with host rights and could forge the screen check$/);
  assert.equal(screenCheckPinned({ qa: { ...recipe, screenCheck: true } }, design), true, 'screenCheck alone is pinned');
  for (const qa of [recipe, { ...recipe, screenCheck: false }]) assert.equal(screenCheckPinned({ ...host, qa }, design), false, 'hostVerification: the default steps aside, no error');
}));

test('MONO-1480 R3-3: qa.mjs design-snapshot builds direct manifest accepted by screen-items and screen-check and rejects tampered PNG', () => fixture(f => {
  const stateRoot = fs.realpathSync(path.join(f.target, '..'));
  const qaScript = path.resolve('scripts/orchestrator/qa.mjs');
  const env = { ...process.env, MONO_HOST: 'cli' };
  const runQa = (...args) => spawnSync(process.execPath, [qaScript, ...args], { encoding: 'utf8', env });
  const issueFile = path.join(stateRoot, 'issue-MONO-999.md');
  fs.writeFileSync(issueFile, f.body);
  const dumpDir = path.join(f.source, 'design-input');
  const commentsFile = path.join(dumpDir, 'comments-1.json');
  fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8').replace('paper=https://app.paper.design/file/demo', 'canvas=https://wonder.app/file/demo tool=wonder'));

  // 1. Run exact CLI command documented for direct visible sessions.
  const snap = runQa(
    'design-snapshot',
    '--root', stateRoot,
    '--issue', 'MONO-999',
    '--config', f.config,
    '--issue-file', issueFile,
    '--dump', dumpDir,
    '--project-id', project,
  );
  assert.equal(snap.status, 0, snap.stderr);
  const parsedSnap = JSON.parse(snap.stdout);
  const expectedManifest = path.join(stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design.json');
  assert.equal(parsedSnap.manifest, expectedManifest);
  assert.ok(fs.existsSync(expectedManifest));
  assert.ok(fs.existsSync(path.join(stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', '01-settings-default.png')));
  assert.equal(fs.existsSync(path.join(stateRoot, 'workers.json')), false);
  assert.equal(fs.existsSync(path.join(stateRoot, 'dispatch')), false);

  // 2. screen-items --design and screen-check accept the manifest and pass.
  const head = '5'.repeat(40);
  const img1 = '01-settings-default.png';
  const itemsFile = path.join(stateRoot, 'items.json');
  fs.writeFileSync(itemsFile, JSON.stringify({
    files: [img1],
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches mockup', image: img1 }],
  }));
  const itemsRes = runQa('screen-items', '--root', stateRoot, '--issue', 'MONO-999', '--head', head, '--items', itemsFile, '--design', expectedManifest);
  assert.equal(itemsRes.status, 0, itemsRes.stderr);

  const evidenceDir = path.join(stateRoot, 'qa', 'MONO-999', head);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const shot = path.join(evidenceDir, 'build.png');
  const buildComp = path.join(evidenceDir, 'build.json');
  fs.writeFileSync(shot, 'build png');
  const approvedComp = JSON.parse(fs.readFileSync(path.join(stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', '01-settings-default.json'), 'utf8'));
  const actualComp = structuredClone(approvedComp);
  if (actualComp.children?.[1]?.props?.tone) actualComp.children[1].props.tone = 'primary';
  fs.writeFileSync(buildComp, JSON.stringify(actualComp));
  const findingsFile = path.join(stateRoot, 'findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({
    items: [{ id: 'D1', outcome: 'passed', evidence: [shot] }],
    comparison: {
      head,
      images: parsedSnap.images,
      screens: [{
        image: img1,
        screen: approvedComp.screen,
        state: approvedComp.state,
        screenshot: shot,
        composition: buildComp,
        environment: { platform: 'browser', engine: 'Chromium', theme: 'light', fonts: ['Inter'], frozenTime: '2026-12-05T12:00:00Z', width: 375, height: 812 },
        differences: [],
      }],
    },
  }));
  const checkRes = runQa('screen-check', '--root', stateRoot, '--issue', 'MONO-999', '--head', head, '--findings', findingsFile, '--report', 'https://linear.app/darkdepot/issue/MONO-999#comment-r3');
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(JSON.parse(checkRes.stdout).outcome, 'passed');

  // 3. Tampering with a PNG inside design/ is rejected.
  const pngPath = path.join(stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', img1);
  fs.appendFileSync(pngPath, 'tampered');
  const head2 = '6'.repeat(40);
  const tampered = runQa('screen-items', '--root', stateRoot, '--issue', 'MONO-999', '--head', head2, '--items', itemsFile, '--design', expectedManifest);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /approved design files changed/i);
}, true));

test('MONO-1483: legacy tool=page design fails stale-images without local archive and passes after restoring PNG and JSON from Linear comment', () => fixture(f => {
  const stateRoot = fs.realpathSync(path.join(f.target, '..'));
  const env = { ...process.env, MONO_HOST: 'cli' };
  const ideaGate = path.resolve('scripts/idea-gate.mjs');
  const qaScript = path.resolve('scripts/orchestrator/qa.mjs');
  const runNode = (script, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });

  const issueFile = path.join(stateRoot, 'issue-MONO-999.md');
  fs.writeFileSync(issueFile, f.body);
  const dumpDir = path.join(f.source, 'design-input');
  const commentsFile = path.join(dumpDir, 'comments-1.json');
  const stableCommentUrl = `https://linear.app/darkdepot/project/demo#comment-${recordId}`;
  fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8')
    .replace('paper=https://app.paper.design/file/demo', `canvas=${stableCommentUrl} tool=page`));

  // Copy approved files out as downloaded attachments, then wipe the local design archive on clean temp HOME.
  const downloaded = path.join(stateRoot, 'downloaded-from-linear');
  fs.cpSync(f.composition.version, downloaded, { recursive: true });
  fs.rmSync(path.join(process.env.HOME, '.mono-agent-workflow'), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.HOME, '.mono'), { recursive: true, force: true });

  // Without local archive: route passes, design returns stale-images, design-snapshot exits 1.
  const routeRes = runNode(ideaGate, 'route', '--mode', 'fresh', '--dump', dumpDir, '--config', f.config);
  assert.equal(routeRes.status, 0, routeRes.stdout + routeRes.stderr);
  assert.equal(JSON.parse(routeRes.stdout.trim().split('\n').at(-1)).code, 'pass');

  const missingDesign = runNode(ideaGate, 'design', '--mode', 'fresh', '--dump', dumpDir, '--config', f.config);
  assert.equal(missingDesign.status, 1, missingDesign.stdout + missingDesign.stderr);
  assert.equal(JSON.parse(missingDesign.stdout.trim().split('\n').at(-1)).code, 'stale-images');

  const missingSnap = runNode(qaScript, 'design-snapshot',
    '--root', stateRoot, '--issue', 'MONO-999', '--config', f.config,
    '--issue-file', issueFile, '--dump', dumpDir, '--project-id', project);
  assert.equal(missingSnap.status, 1);

  // Restore PNG and JSON into ~/.mono/design/<slug>/approved/<project>/<images[:12]>/ and re-check.
  const localArchive = path.join(process.env.HOME, '.mono', 'design', 'demo-product', 'approved', project, f.composition.images.slice(0, 12));
  fs.cpSync(downloaded, localArchive, { recursive: true });

  const restoredDesign = runNode(ideaGate, 'design', '--mode', 'fresh', '--dump', dumpDir, '--config', f.config);
  assert.equal(restoredDesign.status, 0, restoredDesign.stdout + restoredDesign.stderr);
  const parsedDesign = JSON.parse(restoredDesign.stdout.trim().split('\n').at(-1));
  assert.equal(parsedDesign.code, 'pass');
  assert.equal(parsedDesign.tool, 'page');

  const restoredSnap = runNode(qaScript, 'design-snapshot',
    '--root', stateRoot, '--issue', 'MONO-999', '--config', f.config,
    '--issue-file', issueFile, '--dump', dumpDir, '--project-id', project);
  assert.equal(restoredSnap.status, 0, restoredSnap.stderr);
  const parsedSnap = JSON.parse(restoredSnap.stdout);
  assert.equal(parsedSnap.tool, 'page');
  assert.equal(parsedSnap.images, f.composition.images);
}, true));

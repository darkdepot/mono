import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { checkDesignDump } from './design-artifacts.mjs';
import { MONO_LAUNCHER, monoLauncherEnv } from './mono-parity.mjs';
import { compositionFixture, legacyImages } from './test-fixtures/design-gate.mjs';
process.env.MONO_CODEX_PROBE_BIN ??= new URL('./test-fixtures/fake-codex-linear.mjs', import.meta.url).pathname; // MONO-509 Linear path probe
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login

const project = '11111111-1111-1111-1111-111111111111';
const recordId = '44444444-4444-4444-4444-444444444444';
const images = legacyImages;

function runMonoQa(args, env) {
  return spawnSync(MONO_LAUNCHER, ['qa', ...args], {
    encoding: 'utf8',
    env: monoLauncherEnv({ ...env, MONO_HOST: 'cli' }),
  });
}

function fixture(run, withComposition = false) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-design-snapshot-')));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  const source = path.join(root, 'source'), target = path.join(root, 'snapshot');
  const stateRoot = path.join(root, 'state');
  const repo = path.join(root, 'product'), dump = path.join(source, 'design-input');
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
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
  const body = `# Прочитать сначала\nДизайн: запись mono-design ${recordId}, images ${approvedImages}\n\n# Снимок контекста\nПравило: иконки одного набора.\n`;
  const issueFile = path.join(stateRoot, 'issue-MONO-999.md');
  fs.writeFileSync(issueFile, body);
  const env = { ...process.env, HOME: root, MONO_HOST: 'cli' };
  const snap = ({ issue = 'MONO-999', expectedProject = project, polishOf = null, bodyText = null, dumpDir = dump, rootDir = stateRoot } = {}) => {
    const file = bodyText !== null ? path.join(rootDir, `issue-${issue}.md`) : issueFile;
    if (bodyText !== null) fs.writeFileSync(file, bodyText);
    const args = ['design-snapshot', '--root', rootDir, '--issue', issue, '--config', config, '--issue-file', file, '--dump', dumpDir];
    if (expectedProject !== null) args.push('--project-id', expectedProject);
    if (polishOf !== null) args.push('--polish-of', polishOf);
    return runMonoQa(args, env);
  };
  const snapOk = (opts = {}) => {
    const res = snap(opts);
    if (res.status !== 0) throw new Error(res.stderr || res.stdout || `exit ${res.status}`);
    return JSON.parse(res.stdout);
  };
  try { run({ root, source, target, stateRoot, config, body, issueFile, dump, approvedImages, composition, env, snap, snapOk }); }
  finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('dispatch copies the exact approved U2 version into the task snapshot', () => fixture(f => {
  const result = f.snapOk();
  const snapDir = path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot');
  assert.equal(result.recordId, recordId);
  assert.equal(result.images, images);
  assert.equal(result.directory, path.join(snapDir, 'design'));
  assert.deepEqual(fs.readdirSync(path.join(snapDir, 'design')), ['01-screen.png']);
  assert.deepEqual(fs.readFileSync(path.join(snapDir, 'design/01-screen.png')),
    fs.readFileSync(path.join(f.source, 'design-input/approved', images.slice(0, 12), '01-screen.png')));
  const savedManifest = JSON.parse(fs.readFileSync(path.join(snapDir, 'design.json'), 'utf8'));
  assert.equal(savedManifest.directory, 'design');
  assert.equal(savedManifest.images, images);
  const retry = path.join(f.root, 'retry'); fs.mkdirSync(retry);
  assert.equal(f.snapOk({ rootDir: retry, dumpDir: path.join(snapDir, 'design-input') }).images, images);
}));

test('dispatch copies and lists the approved PNGs and JSON compositions byte for byte, including on retry', () => fixture(f => {
  const files = ['01-settings-default.json', '01-settings-default.png', '02-settings-empty.json', '02-settings-empty.png'];
  const result = f.snapOk();
  const snapDir = path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot');
  assert.equal(result.images, f.composition.images);
  assert.deepEqual(result.files, files);
  assert.deepEqual(fs.readdirSync(path.join(snapDir, 'design')).sort(), files);
  for (const name of files)
    assert.deepEqual(fs.readFileSync(path.join(snapDir, 'design', name)), fs.readFileSync(path.join(f.composition.version, name)));
  const retry = path.join(f.root, 'retry'); fs.mkdirSync(retry);
  assert.deepEqual(f.snapOk({ rootDir: retry, dumpDir: path.join(snapDir, 'design-input') }).files, files);
}, true));

test('a task without a design record receives no PNGs or manifest', () => fixture(f => {
  const res = f.snap({ bodyText: '# Прочитать сначала\nДизайн: нет\n' });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /does not bind an approved design record/);
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot')), false);
}));

for (const fault of ['foreign-task', 'wrong-record', 'wrong-images', 'stale-prd', 'missing-record'])
  test(`dispatch refuses an unbound design snapshot: ${fault}`, () => fixture(f => {
    let bodyText = f.body;
    let issue = 'MONO-999';
    if (fault === 'foreign-task') issue = 'bad_issue';
    if (fault === 'wrong-record') bodyText = bodyText.replace(recordId, '55555555-5555-5555-5555-555555555555');
    if (fault === 'wrong-images') bodyText = bodyText.replace(f.approvedImages, 'a'.repeat(64));
    if (fault === 'missing-record') bodyText = '# Прочитать сначала\nБез дизайна\n';
    if (fault === 'stale-prd') {
      const file = path.join(f.dump, 'prd.json');
      const doc = JSON.parse(fs.readFileSync(file)); doc.updatedAt = '2026-10-22T00:00:00.000Z';
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    assert.throws(() => f.snapOk({ issue, bodyText }));
    assert.equal(fs.existsSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot')), false);
  }));

test('MONO-522 the polish task without a project takes the design record of its source task', () => fixture(f => {
  assert.equal(f.snapOk({ expectedProject: null, polishOf: 'MONO-998' }).recordId, recordId);
  const other = path.join(f.root, 'other'); fs.mkdirSync(other);
  assert.throws(() => f.snapOk({ rootDir: other, expectedProject: '66666666-6666-6666-6666-666666666666', polishOf: 'MONO-998' }), /Project/);
  assert.equal(f.snapOk({ rootDir: other, expectedProject: project, polishOf: 'MONO-998' }).polishOf, 'MONO-998', 'a same-project polish keeps the source issue');
  const self = path.join(f.root, 'self'); fs.mkdirSync(self);
  assert.throws(() => f.snapOk({ rootDir: self, expectedProject: null, polishOf: 'MONO-999' }), /Project/);
}));

for (const expectedProject of ['66666666-6666-6666-6666-666666666666', null])
  test(`a valid design from another Project cannot supply task screens: ${expectedProject}`, () => fixture(f => {
    assert.throws(() => f.snapOk({ expectedProject }));
    assert.equal(fs.existsSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot')), false);
  }));

test('MONO-1480 R3-3: mono qa design-snapshot builds direct manifest accepted by screen-items and screen-check and rejects tampered PNG', () => fixture(f => {
  const commentsFile = path.join(f.dump, 'comments-1.json');
  fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8').replace('paper=https://app.paper.design/file/demo', 'canvas=https://wonder.app/file/demo tool=wonder'));

  // 1. Run exact CLI command documented for direct visible sessions.
  const snap = f.snap();
  assert.equal(snap.status, 0, snap.stderr);
  const parsedSnap = JSON.parse(snap.stdout);
  const expectedManifest = path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design.json');
  assert.equal(parsedSnap.manifest, expectedManifest);
  assert.ok(fs.existsSync(expectedManifest));
  assert.ok(fs.existsSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', '01-settings-default.png')));
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'workers.json')), false);
  assert.equal(fs.existsSync(path.join(f.stateRoot, 'dispatch')), false);

  // 2. screen-items --design and screen-check accept the manifest and pass.
  const head = '5'.repeat(40);
  const img1 = '01-settings-default.png';
  const itemsFile = path.join(f.stateRoot, 'items.json');
  fs.writeFileSync(itemsFile, JSON.stringify({
    files: [img1],
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches mockup', image: img1 }],
  }));
  const itemsRes = runMonoQa(['screen-items', '--root', f.stateRoot, '--issue', 'MONO-999', '--head', head, '--items', itemsFile, '--design', expectedManifest], f.env);
  assert.equal(itemsRes.status, 0, itemsRes.stderr);

  const evidenceDir = path.join(f.stateRoot, 'qa', 'MONO-999', head);
  fs.mkdirSync(evidenceDir, { recursive: true });
  const shot = path.join(evidenceDir, 'build.png');
  const buildComp = path.join(evidenceDir, 'build.json');
  fs.writeFileSync(shot, 'build png');
  const approvedComp = JSON.parse(fs.readFileSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', '01-settings-default.json'), 'utf8'));
  const actualComp = structuredClone(approvedComp);
  if (actualComp.children?.[1]?.props?.tone) actualComp.children[1].props.tone = 'primary';
  fs.writeFileSync(buildComp, JSON.stringify(actualComp));
  const findingsFile = path.join(f.stateRoot, 'findings.json');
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
  const checkRes = runMonoQa(['screen-check', '--root', f.stateRoot, '--issue', 'MONO-999', '--head', head, '--findings', findingsFile, '--report', 'https://linear.app/darkdepot/issue/MONO-999#comment-r3'], f.env);
  assert.equal(checkRes.status, 0, checkRes.stderr);
  assert.equal(JSON.parse(checkRes.stdout).outcome, 'passed');

  // 3. Tampering with a PNG inside design/ is rejected.
  const pngPath = path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design', img1);
  fs.appendFileSync(pngPath, 'tampered');
  const head2 = '6'.repeat(40);
  const tampered = runMonoQa(['screen-items', '--root', f.stateRoot, '--issue', 'MONO-999', '--head', head2, '--items', itemsFile, '--design', expectedManifest], f.env);
  assert.notEqual(tampered.status, 0);
  assert.match(tampered.stderr, /approved design files changed/i);
}, true));

test('MONO-1483: legacy tool=page design fails stale-images without local archive and passes after restoring PNG and JSON from Linear comment', () => fixture(f => {
  const commentsFile = path.join(f.dump, 'comments-1.json');
  const stableCommentUrl = `https://linear.app/example/project/demo#comment-${recordId}`;
  fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8')
    .replace('paper=https://app.paper.design/file/demo', `canvas=${stableCommentUrl} tool=page`));

  const downloaded = path.join(f.stateRoot, 'downloaded-from-linear');
  fs.cpSync(f.composition.version, downloaded, { recursive: true });
  fs.rmSync(path.join(process.env.HOME, '.mono-agent-workflow'), { recursive: true, force: true });
  fs.rmSync(path.join(process.env.HOME, '.mono'), { recursive: true, force: true });

  const repoDir = path.dirname(path.dirname(f.config));
  const missingDesign = checkDesignDump(f.dump, { projectName: 'Demo Product' }, repoDir);
  assert.equal(missingDesign.ok, false);
  assert.equal(missingDesign.code, 'stale-images');

  const missingSnap = f.snap();
  assert.equal(missingSnap.status, 1);

  const localArchive = path.join(process.env.HOME, '.mono', 'design', 'demo-product', 'approved', project, f.composition.images.slice(0, 12));
  fs.cpSync(downloaded, localArchive, { recursive: true });

  const restoredDesign = checkDesignDump(f.dump, { projectName: 'Demo Product' }, repoDir);
  assert.equal(restoredDesign.ok, true);
  assert.equal(restoredDesign.code, 'pass');
  assert.equal(restoredDesign.tool, 'page');

  const parsedSnap = f.snapOk();
  assert.equal(parsedSnap.tool, 'page');
  assert.equal(parsedSnap.images, f.composition.images);
}, true));

test('MONO-1499: two-zone issue binds design snapshot inside folded agent block and omits non-UI cleanly', () => fixture(f => {
  const twoZoneBody = [
    '# Зачем и что изменится', '',
    'Обновляем экран настроек, чтобы переключатели читались с телефона.', '',
    '# Готово, когда', '',
    '- Переключатели совпадают с утверждённым макетом.', '',
    '# Не входит', '',
    '- Новый раздел профиля.', '',
    'Риск: `standard` · Размер: `S` (~120 строк, тесты ~30%) · Зависимости: нет', '',
    '>>> **Для агента**', '',
    '**Контекст и ловушки (на 02.01.2027):**',
    `- Дизайн: запись mono-design ${recordId}, canvas https://wonder.app/file/demo, tool wonder, images ${f.composition.images}`, '',
    '>>>',
  ].join('\n');

  const commentsFile = path.join(f.dump, 'comments-1.json');
  fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8').replace('paper=https://app.paper.design/file/demo', 'canvas=https://wonder.app/file/demo tool=wonder'));

  const result = f.snapOk({ bodyText: twoZoneBody });
  assert.equal(result.recordId, recordId);
  assert.equal(result.images, f.composition.images);

  // Non-UI two-zone issue and UI without mockup («Дизайн: нет») leave no snapshot directory.
  const noDesignRoot = path.join(f.root, 'no-design');
  fs.mkdirSync(noDesignRoot, { recursive: true });
  assert.notEqual(f.snap({ rootDir: noDesignRoot, bodyText: '# Зачем и что изменится\n\nБез UI.\n\n>>> **Для агента**\n**Как проверить:** `npm test`\n>>>\n' }).status, 0);
  assert.notEqual(f.snap({ rootDir: noDesignRoot, bodyText: '# Зачем и что изменится\n\nUI без макета.\n\n>>> **Для агента**\n- Дизайн: нет\n>>>\n' }).status, 0);
  assert.equal(fs.existsSync(path.join(noDesignRoot, 'qa', 'MONO-999', 'design-snapshot')), false);
}, true));

test('MONO-1506 R1: design-snapshot reads RetrieveEntities entities[].comments.{page,items}', () => fixture(f => {
  const origComments = JSON.parse(fs.readFileSync(path.join(f.dump, 'comments-1.json'), 'utf8')).comments;
  fs.writeFileSync(path.join(f.dump, 'comments-1.json'), JSON.stringify({
    entities: [{
      id: project,
      entityName: 'Project',
      comments: {
        page: { offset: 0, count: origComments.length, totalCount: origComments.length, hasMore: false },
        items: origComments,
      },
    }],
  }));
  const result = f.snapOk();
  assert.equal(result.recordId, recordId);
  assert.equal(result.images, f.composition.images);
}, true));

test('MONO-1506 R2: incomplete comment pagination fails with bad-record instead of falling back', () => fixture(f => {
  const repoDir = path.dirname(path.dirname(f.config));
  const commentsFile = path.join(f.dump, 'comments-1.json');
  const orig = JSON.parse(fs.readFileSync(commentsFile, 'utf8'));

  fs.writeFileSync(commentsFile, JSON.stringify({ ...orig, hasNextPage: true }));
  const cursorRes = checkDesignDump(f.dump, { projectName: 'Demo Product' }, repoDir);
  assert.equal(cursorRes.ok, false);
  assert.equal(cursorRes.code, 'bad-record');
  assert.throws(() => f.snapOk());

  fs.writeFileSync(commentsFile, JSON.stringify({
    entities: [{
      id: project,
      entityName: 'Project',
      comments: {
        page: { offset: 0, count: orig.comments.length, totalCount: orig.comments.length + 1, hasMore: true },
        items: orig.comments,
      },
    }],
  }));
  const windowRes = checkDesignDump(f.dump, { projectName: 'Demo Product' }, repoDir);
  assert.equal(windowRes.ok, false);
  assert.equal(windowRes.code, 'bad-record');
  assert.throws(() => f.snapOk());
}, true));

test('MONO-1506 R2: corrupted latest mono-design record fails with bad-record instead of falling back to older valid record', () => fixture(f => {
  const repoDir = path.dirname(path.dirname(f.config));
  const commentsFile = path.join(f.dump, 'comments-1.json');
  const orig = JSON.parse(fs.readFileSync(commentsFile, 'utf8'));

  for (const brokenBody of [
    `mono-design: approved project=${project} broken-unfenced`,
    `\`\`\`text\nmono-design: approved project=${project} unclosed-fence`,
    `\`\`\`text\nmono-design: approved project=${project} prd=bad-uuid\n\`\`\``,
  ]) {
    fs.writeFileSync(commentsFile, JSON.stringify({
      ...orig,
      comments: [
        { id: '99999999-9999-4999-8999-999999999999', createdAt: '2026-10-21T04:00:00.000Z', body: brokenBody },
        ...orig.comments,
      ],
    }));
    const res = checkDesignDump(f.dump, { projectName: 'Demo Product' }, repoDir);
    assert.equal(res.ok, false, brokenBody);
    assert.equal(res.code, 'bad-record', brokenBody);
    assert.throws(() => f.snapOk());
  }
}, true));

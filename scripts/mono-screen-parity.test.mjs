import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { findBlood, REPO_ROOT } from './mono-parity.mjs';
import { checkDesignDump, designArtifactFingerprint, designArtifactNames } from './design-artifacts.mjs';
import { compareScreenComposition, compareScreens, readScreenDesign, screenCaptureDigest, screenFindingKey } from './qa-screen.mjs';
import { acceptScreenRemark, acceptedScreenRemarks, addRemarks, readRemarks, remarksFile, screenRoundStatus } from './qa-remarks.mjs';
import { digest } from './runtime.mjs';
import { CONFIG_FILE, readSettings } from './settings.mjs';
import { compositionFixture, legacyImages } from './test-fixtures/design-gate.mjs';
import { screenDesignFixture } from './test-fixtures/qa-screen.mjs';

const FIXTURE_FILE = path.join(REPO_ROOT, 'scripts/test-fixtures/qa-screen-parity.json');
const QA_CLI = path.join(REPO_ROOT, 'scripts/orchestrator/qa.mjs');
const PROJECT_ID = '11111111-1111-1111-1111-111111111111';
const RECORD_ID = '44444444-4444-4444-4444-444444444444';

let tempBinDir = null;
function resolveExactBin() {
  if (process.env.MONO_BIN) {
    const bin = path.resolve(process.env.MONO_BIN);
    assert.ok(fs.existsSync(bin), `MONO_BIN does not exist: ${bin}`);
    return { bin, skipReason: null };
  }
  const blood = findBlood();
  if (!blood) {
    const requireNative = Boolean(
      (process.env.CI && process.env.CI !== '0' && process.env.CI !== 'false') ||
      process.env.MONO_REQUIRE_NATIVE_PARITY === '1',
    );
    if (requireNative) {
      throw new Error('live native parity cannot be skipped when MONO_REQUIRE_NATIVE_PARITY=1 or in CI');
    }
    return { bin: null, skipReason: 'MONO_BIN is unset and blood compiler is unavailable; live native screen parity skipped' };
  }
  tempBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-screen-parity-bin-'));
  const built = path.join(tempBinDir, 'mono');
  const buildRes = spawnSync(blood, ['build', 'mono_cli.main', '-o', built], {
    cwd: path.join(REPO_ROOT, 'native'),
    encoding: 'utf8',
  });
  assert.equal(buildRes.status, 0, `blood build mono_cli.main failed:\n${buildRes.stdout}\n${buildRes.stderr}`);
  return { bin: built, skipReason: null };
}

const nativeEnv = resolveExactBin();
after(() => { if (tempBinDir) fs.rmSync(tempBinDir, { recursive: true, force: true }); });

function runMono(args, { env = process.env } = {}) {
  return spawnSync(nativeEnv.bin, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...env, MONO_PACK_ROOT: REPO_ROOT, MONO_HOST: 'cli' },
  });
}

function makeDesignEnv(t, { withComposition = false, toolReplace = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-screen-snap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const stateRoot = path.join(root, 'state');
  const repo = path.join(root, 'product');
  const dump = path.join(root, 'dump');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(stateRoot, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'scripts/fixtures/design-gate/valid'), dump, { recursive: true });
  const designDir = path.join(home, '.mono-agent-workflow/design/demo-product');
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, 'memory.md'), `Репозиторий: ${repo}\n`);
  const approved = path.join(designDir, 'approved', PROJECT_ID);
  fs.cpSync(path.join(dump, 'approved'), approved, { recursive: true });
  const composition = withComposition ? compositionFixture(approved, dump) : null;
  const approvedImages = composition?.images ?? legacyImages;
  if (toolReplace) {
    const commentsFile = path.join(dump, 'comments-1.json');
    fs.writeFileSync(commentsFile, fs.readFileSync(commentsFile, 'utf8').replace('paper=https://app.paper.design/file/demo', toolReplace));
  }
  fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const config = path.join(repo, '.agents/mono-workflow.config.json');
  fs.writeFileSync(config, JSON.stringify({ projectName: 'Demo Product' }));
  const body = `# Прочитать сначала\nДизайн: запись mono-design ${RECORD_ID}, images ${approvedImages}\n\n# Снимок контекста\nПравило: иконки одного набора.\n`;
  const issueFile = path.join(stateRoot, 'issue-MONO-999.md');
  fs.writeFileSync(issueFile, body);
  const env = { ...process.env, HOME: home, MONO_HOST: 'cli' };
  return { root, home, stateRoot, repo, dump, config, body, issueFile, approvedImages, composition, env };
}

test('18 shared qa-screen-parity.json composition cases match identically between JS and mono qa screen-compare', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-cmp-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir };

  assert.ok(fix.compositionCases.length >= 18);
  for (const c of fix.compositionCases) {
    const paper = ['paper', 'page'].includes(c.tool);
    const jsDiffs = compareScreenComposition(c.approved, c.build, { paper });
    assert.deepEqual(jsDiffs, c.expected, `JS mismatch on ${c.name}`);

    const aPath = path.join(dir, 'approved.json');
    const bPath = path.join(dir, 'build.json');
    fs.writeFileSync(aPath, JSON.stringify(c.approved));
    fs.writeFileSync(bPath, JSON.stringify(c.build));
    const nat = runMono(['qa', 'screen-compare', '--approved', aPath, '--build', bPath, '--tool', c.tool], { env });
    assert.equal(nat.status, 0, `${c.name}: ${nat.stderr}`);
    assert.deepEqual(JSON.parse(nat.stdout), { differences: jsDiffs }, `Blood mismatch on ${c.name}`);
  }
});

test('fingerprint parity (Cyrillic, emoji, floats, numeric keys) across designArtifactFingerprint, items digest, identity, captureDigest, findingKey', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-fp-parity-')));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const issue = 'MONO-881';
  const head = 'b'.repeat(40);
  const snap = path.join(dir, 'snap');
  const fixture = screenDesignFixture(snap, issue, { tool: 'wonder' });

  // Inject Cyrillic, emoji, floats, numeric keys into approved composition and re-fingerprint with JS.
  const compPath = path.join(snap, 'design', '01-settings-default.json');
  const comp = JSON.parse(fs.readFileSync(compPath, 'utf8'));
  comp.screen = 'Настройки 🚀';
  comp.tokens = { ...comp.tokens, ...fix.fingerprintPayloads[0].value };
  fs.writeFileSync(compPath, JSON.stringify(comp, null, 2));
  const files = designArtifactNames(path.join(snap, 'design'));
  const jsImages = designArtifactFingerprint(path.join(snap, 'design'), files);
  const manifest = JSON.parse(fs.readFileSync(fixture.manifest, 'utf8'));
  manifest.images = jsImages;
  fs.writeFileSync(fixture.manifest, JSON.stringify(manifest));

  // Blood screen-items validates JS-computed designArtifactFingerprint and computes identical directItemsDigest.
  const itemPayload = fix.fingerprintPayloads[1];
  const itemsFile = path.join(dir, 'items.json');
  fs.writeFileSync(itemsFile, JSON.stringify({ items: itemPayload.items, files: itemPayload.files }));
  const si = runMono(['qa', 'screen-items', '--root', dir, '--issue', issue, '--head', head, '--items', itemsFile, '--design', fixture.manifest], { env });
  assert.equal(si.status, 0, si.stderr);
  const savedItems = JSON.parse(fs.readFileSync(JSON.parse(si.stdout).file, 'utf8'));
  const expectedItemsDigest = digest({ items: itemPayload.items, files: itemPayload.files });
  assert.equal(savedItems.digest, expectedItemsDigest, 'directItemsDigest must match JS canonical digest');

  // Blood screen-check computes identical directItemIdentity and screenCaptureDigest.
  const evDir = path.join(dir, 'qa', issue, head);
  fs.mkdirSync(evDir, { recursive: true });
  const shot = path.join(evDir, 'build.png');
  const buildComp = path.join(evDir, 'build.json');
  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x42]));
  const actualComp = structuredClone(comp);
  actualComp.children[1].props.tone = 'primary';
  fs.writeFileSync(buildComp, JSON.stringify(actualComp));
  const comparisonInput = {
    head,
    images: jsImages,
    screens: [{
      image: '01-settings-default.png',
      screen: comp.screen,
      state: comp.state,
      screenshot: shot,
      composition: buildComp,
      environment: { platform: 'browser', engine: 'Chromium', theme: 'light', fonts: ['Inter'], frozenTime: '2026-12-05T12:00:00Z', width: 375, height: 812 },
      differences: [],
    }],
  };
  const findingsFile = path.join(dir, 'findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({
    items: [
      { id: 'L1', outcome: 'passed', evidence: [shot] },
      { id: 'T1', outcome: 'passed', evidence: [shot] },
    ],
    comparison: comparisonInput,
  }));
  const sc = runMono(['qa', 'screen-check', '--root', dir, '--issue', issue, '--head', head, '--findings', findingsFile, '--report', 'https://linear.app/example/issue/MONO-881#comment-1'], { env });
  assert.equal(sc.status, 0, sc.stderr);
  const scOut = JSON.parse(sc.stdout);
  assert.equal(scOut.outcome, 'passed');

  const savedCheck = JSON.parse(fs.readFileSync(scOut.file, 'utf8'));
  const jsDesign = readScreenDesign(fixture.manifest, issue);
  const jsComp = compareScreens(jsDesign, comparisonInput, { head, files: itemPayload.files, evidenceRoot: evDir });
  assert.equal(savedCheck.captureDigest, screenCaptureDigest(jsComp), 'captureDigest must match JS screenCaptureDigest');
  const expectedIdL1 = digest({ ...itemPayload.items[0] });
  const expectedIdT1 = digest({ ...itemPayload.items[1], kind: null });
  assert.equal(savedCheck.results[0].identity, expectedIdL1);
  assert.equal(savedCheck.results[1].identity, expectedIdT1);
});

test('12 design-snapshot scenarios + all 4 tools (paper, wonder, figma, page) match between JS and mono qa design-snapshot', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));

  // 1-2. Legacy PNG-only and PNG+JSON snapshots across all 4 tools (paper legacy, wonder, figma, page)
  for (const [label, withComp, replace] of [
    ['paper-legacy-png-only', false, null],
    ['wonder-composition', true, 'canvas=https://wonder.app/file/demo tool=wonder'],
    ['figma-composition', true, 'canvas=https://www.figma.com/design/FixtureKey123/Demo?node-id=0-1 tool=figma'],
    ['page-composition', true, `canvas=https://linear.app/example/project/demo#comment-${RECORD_ID} tool=page`],
  ]) {
    const f = makeDesignEnv(t, { withComposition: withComp, toolReplace: replace });
    const prevHome = process.env.HOME;
    process.env.HOME = f.home;
    try {
      const jsDump = checkDesignDump(f.dump, { projectName: 'Demo Product' }, f.repo);
      assert.equal(jsDump.ok, true, `${label}: JS checkDesignDump failed: ${JSON.stringify(jsDump)}`);
    } finally { process.env.HOME = prevHome; }

    const res = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', PROJECT_ID,
      '--session', 'ignored-session-token',
    ], { env: f.env });
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    const snap = JSON.parse(res.stdout);
    assert.equal(snap.recordId, RECORD_ID);
    assert.equal(snap.images, f.approvedImages);
    const jsRead = readScreenDesign(snap.manifest, 'MONO-999');
    assert.equal(jsRead.images, f.approvedImages);
    assert.equal(jsRead.composition, withComp);
  }

  // 3. Invalid Figma URLs (missing node-id, double node-id) rejected
  for (const badFigma of [
    'canvas=https://www.figma.com/design/FixtureKey123/Demo tool=figma',
    'canvas=https://www.figma.com/design/FixtureKey123/Demo?node-id=0-1&node-id=0-2 tool=figma',
  ]) {
    const f = makeDesignEnv(t, { withComposition: true, toolReplace: badFigma });
    const res = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', PROJECT_ID,
    ], { env: f.env });
    assert.notEqual(res.status, 0);
  }

  // 4. Polish without project (--polish-of) succeeds; foreign project & self-polish fail
  {
    const f = makeDesignEnv(t, { withComposition: true });
    const pol = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--polish-of', 'MONO-998',
    ], { env: f.env });
    assert.equal(pol.status, 0, pol.stderr);
    assert.equal(JSON.parse(pol.stdout).polishOf, 'MONO-998');

    const selfPol = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--polish-of', 'MONO-999',
    ], { env: f.env });
    assert.notEqual(selfPol.status, 0);
    assert.match(selfPol.stderr, /different Projects/);

    const foreignProj = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', '66666666-6666-6666-6666-666666666666',
    ], { env: f.env });
    assert.notEqual(foreignProj.status, 0);
    assert.match(foreignProj.stderr, /different Projects/);
  }

  // 5. Symlink in target path refused without touching target
  {
    const f = makeDesignEnv(t, { withComposition: true });
    const realTarget = path.join(f.root, 'outside');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.mkdirSync(path.join(f.stateRoot, 'qa', 'MONO-999'), { recursive: true });
    fs.symlinkSync(realTarget, path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot'));
    const symRes = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', PROJECT_ID,
    ], { env: f.env });
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stderr, /symlink in path/);
    assert.deepEqual(fs.readdirSync(realTarget), []);
  }

  // 6. Two-zone issue, RetrieveEntities window, incomplete pagination, corrupted latest record, stale PRD
  {
    const f = makeDesignEnv(t, { withComposition: true, toolReplace: 'canvas=https://wonder.app/file/demo tool=wonder' });
    const twoZone = `# Зачем\nОбновление.\n\n>>> **Для агента**\n- Дизайн: запись mono-design ${RECORD_ID}, canvas https://wonder.app/file/demo, tool wonder, images ${f.approvedImages}\n>>>\n`;
    fs.writeFileSync(f.issueFile, twoZone);
    const origComments = JSON.parse(fs.readFileSync(path.join(f.dump, 'comments-1.json'), 'utf8')).comments;
    fs.writeFileSync(path.join(f.dump, 'comments-1.json'), JSON.stringify({
      entities: [{ id: PROJECT_ID, entityName: 'Project', comments: { page: { offset: 0, count: origComments.length, totalCount: origComments.length, hasMore: false }, items: origComments } }],
    }));
    const okTwo = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', PROJECT_ID,
    ], { env: f.env });
    assert.equal(okTwo.status, 0, okTwo.stderr);

    // Stale PRD must fail and preserve previous valid design-snapshot untouched!
    const beforeSnap = fs.readFileSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design.json'), 'utf8');
    const prdFile = path.join(f.dump, 'prd.json');
    const prd = JSON.parse(fs.readFileSync(prdFile, 'utf8'));
    prd.updatedAt = '2026-10-22T00:00:00.000Z';
    fs.writeFileSync(prdFile, JSON.stringify(prd));
    const staleRes = runMono([
      'qa', 'design-snapshot', '--root', f.stateRoot, '--issue', 'MONO-999',
      '--config', f.config, '--issue-file', f.issueFile, '--dump', f.dump, '--project-id', PROJECT_ID,
    ], { env: f.env });
    assert.notEqual(staleRes.status, 0);
    assert.equal(fs.readFileSync(path.join(f.stateRoot, 'qa', 'MONO-999', 'design-snapshot', 'design.json'), 'utf8'), beforeSnap);
  }
  assert.equal(fix.designSnapshotFaults.length, 5);
});

test('design-tool cases match identically between JS readSettings and native mono settings show', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const fix = JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
  for (const c of fix.designToolCases) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-dt-parity-'));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    fs.mkdirSync(path.join(repo, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, CONFIG_FILE), JSON.stringify(c.config, null, 2) + '\n');
    const jsEff = readSettings({ worktree: repo }).effective.design.tool;
    assert.equal(jsEff, c.expectedTool, c.name);
    const nat = runMono(['settings', 'show', '--repo', repo, '--json'], { env: { ...process.env, HOME: repo } });
    assert.equal(nat.status, 0, nat.stderr);
    const row = JSON.parse(nat.stdout).values.find(r => r.key === 'design.tool');
    assert.equal(row.resolved, c.expectedTool, c.name);
    assert.equal(row.source, c.expectedSource, c.name);
  }
});

test('bidirectional cross-version continuity: old JS <-> new Blood for items, check, accept, and rounds', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-cross-screen-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const issue = 'MONO-601';
  const head1 = '1'.repeat(40);
  const head2 = '2'.repeat(40);
  const report = `https://linear.app/example/issue/${issue}#comment-1`;
  const designFix = screenDesignFixture(path.join(root, 'qa', issue, 'design-snapshot'), issue, { tool: 'wonder' });

  // Direction A: Old JS saves <head1>.items.json + accepted remark -> New Blood screen-check reads them and passes.
  const jsItems = [{ id: 'L1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches', image: '01-settings-default.png' }];
  const jsFiles = ['01-settings-default.png'];
  const itemsDir = path.join(root, 'qa', issue, 'screen-check');
  fs.mkdirSync(itemsDir, { recursive: true });
  fs.writeFileSync(path.join(itemsDir, `${head1}.items.json`), JSON.stringify({
    head: head1, issue, items: jsItems, files: jsFiles,
    design: { manifest: designFix.manifest, recordId: 'design-record', images: designFix.images },
    digest: digest({ items: jsItems, files: jsFiles }),
    recheck: [], savedAt: '2026-12-05T12:00:00.000Z',
  }, null, 2) + '\n');

  // Old JS accepts the label difference.
  acceptScreenRemark(root, issue, {
    screen: 'Settings',
    point: 'default/children/2/props/label',
    description: 'Ожидалось "Save changes". Получено "Save".',
    decision: 'accept',
    reason: 'Owner approved shorter label.',
  });

  const comp1 = designFix.capture(root, head1, actual => { actual.children[1].props.label = 'Save'; });
  const shot1 = comp1.screens[0].screenshot;
  const findings1 = path.join(root, 'findings1.json');
  fs.writeFileSync(findings1, JSON.stringify({
    items: [{ id: 'L1', outcome: 'holds', actual: 'Ожидалось "Save changes". Получено "Save".', evidence: [shot1] }],
    comparison: comp1,
  }));
  const natCheck = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', head1, '--findings', findings1, '--report', report], { env });
  assert.equal(natCheck.status, 0, natCheck.stderr);
  const natOut = JSON.parse(natCheck.stdout);
  assert.equal(natOut.outcome, 'passed', 'accepted remark written by JS must suppress holding diff in Blood');
  assert.equal(natOut.screenComparison.holding.length, 0);
  assert.equal(natOut.screenComparison.accepted.length, 1);

  // Direction B: New Blood writes screen-items + screen-accept -> Old JS reads and verifies seamlessly.
  const items2File = path.join(root, 'items2.json');
  fs.writeFileSync(items2File, JSON.stringify({ items: jsItems, files: jsFiles }));
  const natItems = runMono(['qa', 'screen-items', '--root', root, '--issue', issue, '--design', designFix.manifest, '--head', head2, '--items', items2File], { env });
  assert.equal(natItems.status, 0, natItems.stderr);
  const natItemsData = JSON.parse(fs.readFileSync(JSON.parse(natItems.stdout).file, 'utf8'));
  assert.equal(natItemsData.digest, digest({ items: jsItems, files: jsFiles }));

  const natAcc = runMono([
    'qa', 'screen-accept', '--root', root, '--issue', issue,
    '--screen', 'Settings', '--point', 'default/children/1/text',
    '--description', 'Ожидалось "Account settings". Получено "Settings".',
    '--decision', 'accept', '--reason', 'Short header accepted via Blood.',
  ], { env });
  assert.equal(natAcc.status, 0, natAcc.stderr);

  const comp2 = designFix.capture(root, head2, actual => {
    actual.children[0].text = 'Settings';
    actual.children[1].props.label = 'Save';
  });
  const jsDesign = readScreenDesign(designFix.manifest, issue);
  const jsAccepted = acceptedScreenRemarks(root, issue);
  const jsChecked = compareScreens(jsDesign, comp2, { head: head2, files: jsFiles, accepted: jsAccepted, evidenceRoot: path.join(root, 'qa', issue, head2) });
  assert.equal(jsChecked.holding.length, 0, 'both JS-accepted and Blood-accepted remarks must suppress holding diffs in JS');
  assert.equal(jsChecked.accepted.length, 2);
  assert.deepEqual(screenRoundStatus(root, issue, head2, jsChecked, { record: false, accepted: jsAccepted }), []);
});

test('two concurrent racing writes under host-mutex.db lose zero records and keep valid JSON', async (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-race-screen-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, MONO_PACK_ROOT: REPO_ROOT, MONO_HOST: 'cli' };

  const issue = 'RACE-77';
  const head = 'c'.repeat(40);
  const ev = path.join(root, 'qa', issue, head, 'shot.png');
  fs.mkdirSync(path.dirname(ev), { recursive: true });
  fs.writeFileSync(ev, 'png-bytes');

  const spawnAccept = (idx) => new Promise((resolve) => {
    const child = spawn(nativeEnv.bin, [
      'qa', 'screen-accept', '--root', root, '--issue', issue,
      '--screen', 'Home', '--point', `default/item-${idx}`,
      '--description', `Diff ${idx}`, '--decision', 'accept', '--reason', `Reason ${idx}`,
    ], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.once('exit', code => resolve({ code, out, err }));
  });

  // Launch two native screen-accept writers concurrently AND race Node addRemarks against them.
  const p1 = spawnAccept(1);
  const p2 = spawnAccept(2);
  addRemarks(root, issue, head, [
    { id: 'SC-R1', source: 'screen-check', item: 'R1', kind: 'look', evidence: [ev] },
    { id: 'SC-R2', source: 'screen-check', item: 'R2', kind: 'look', evidence: [ev] },
  ]);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.code, 0, r1.err);
  assert.equal(r2.code, 0, r2.err);

  const ledger = JSON.parse(fs.readFileSync(remarksFile(root, issue), 'utf8'));
  assert.equal(ledger.remarks.length, 4, `expected all 4 concurrent remarks to survive, got ${ledger.remarks.length}`);
  assert.ok(ledger.remarks.some(r => r.point === 'default/item-1' && r.status === 'принято'));
  assert.ok(ledger.remarks.some(r => r.point === 'default/item-2' && r.status === 'принято'));
  assert.ok(ledger.remarks.some(r => r.id === 'SC-R1'));
  assert.ok(ledger.remarks.some(r => r.id === 'SC-R2'));
  assert.equal(readRemarks(root, issue).length, 4);
});

test('removed screen/design commands in scripts/orchestrator/qa.mjs fail after migration', (t) => {
  // This check activates once scripts/orchestrator/qa.mjs drops the migrated branches.
  const src = fs.readFileSync(QA_CLI, 'utf8');
  if (src.includes("command === 'design-snapshot'")) return t.skip('migrated branches still present before cleanup');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-removed-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const cmd of ['design-snapshot', 'screen-compare', 'screen-items', 'screen-check', 'screen-accept']) {
    const res = spawnSync(process.execPath, [QA_CLI, cmd, '--root', root], { encoding: 'utf8', env: { ...process.env, MONO_HOST: 'cli' } });
    assert.notEqual(res.status, 0, `qa.mjs ${cmd} must be removed`);
  }
});

test('MONO-1562 R1 #1: lone UTF-16 surrogates are refused with exit 1 across screen-compare, screen-items, and design-snapshot', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r1-surrogate-')));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  // Unpaired high surrogates \ud800 vs \ud801 must NOT collapse into U+FFFD and report "no differences".
  const aLone = path.join(dir, 'approved-lone.json');
  const bLone = path.join(dir, 'build-lone.json');
  fs.writeFileSync(aLone, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"\\ud800"}]}');
  fs.writeFileSync(bLone, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"\\ud801"}]}');
  const cmpLone = runMono(['qa', 'screen-compare', '--approved', aLone, '--build', bLone, '--tool', 'paper'], { env });
  assert.equal(cmpLone.status, 1, `expected exit 1 on lone high surrogate, got ${cmpLone.status}: ${cmpLone.stdout} ${cmpLone.stderr}`);

  // Unpaired low surrogate \udc00 must also fail with exit 1.
  const bLow = path.join(dir, 'build-low.json');
  fs.writeFileSync(bLow, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"\\udc00"}]}');
  const aClean = path.join(dir, 'approved-clean.json');
  fs.writeFileSync(aClean, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"ok"}]}');
  const cmpLow = runMono(['qa', 'screen-compare', '--approved', aClean, '--build', bLow, '--tool', 'paper'], { env });
  assert.equal(cmpLow.status, 1, `expected exit 1 on lone low surrogate, got ${cmpLow.status}`);

  // Valid surrogate pair (\ud83d\ude80) and escaped literal (\\ud800) must still succeed.
  const aPair = path.join(dir, 'approved-pair.json');
  const bPair = path.join(dir, 'build-pair.json');
  fs.writeFileSync(aPair, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"\\ud83d\\ude80 \\\\ud800"}]}');
  fs.writeFileSync(bPair, '{"screen":"S","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"\\ud83d\\ude80 \\\\ud800"}]}');
  const cmpPair = runMono(['qa', 'screen-compare', '--approved', aPair, '--build', bPair, '--tool', 'paper'], { env });
  assert.equal(cmpPair.status, 0, cmpPair.stderr);
  assert.deepEqual(JSON.parse(cmpPair.stdout), { differences: [] });

  // screen-items must refuse lone surrogate in items JSON.
  const itemsLone = path.join(dir, 'items-lone.json');
  fs.writeFileSync(itemsLone, '[{"id":"T1","source":"task","artboard":"S","mode":"default","expectation":"\\ud800"}]');
  const resItems = runMono(['qa', 'screen-items', '--root', dir, '--issue', 'SURR-1', '--head', '1'.repeat(40), '--items', itemsLone], { env });
  assert.equal(resItems.status, 1, `expected exit 1 on lone surrogate in screen-items, got ${resItems.status}`);

  // design-snapshot must refuse lone surrogate in dump comments.
  const fx = makeDesignEnv(t);
  const c1 = path.join(fx.dump, 'comments-1.json');
  const injected = fs.readFileSync(c1, 'utf8').replace(/\}\s*$/, ', "extra": "\\ud800"}\n');
  assert.ok(injected.includes('\\ud800'), 'sanity: lone surrogate must be injected');
  fs.writeFileSync(c1, injected);
  const resSnap = runMono([
    'qa', 'design-snapshot', '--root', fx.stateRoot, '--issue', 'MONO-999',
    '--config', fx.config, '--issue-file', fx.issueFile, '--dump', fx.dump, '--project-id', PROJECT_ID,
  ], { env: fx.env });
  assert.equal(resSnap.status, 1, `expected exit 1 on lone surrogate in design-snapshot, got ${resSnap.status}`);
});

test('MONO-1562 R1 #2: empty token name "" is not dereferenced and edge JSON values match JS identically', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r1-edge-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir };

  const base = (overrides = {}) => ({
    screen: 'Edge', state: 'default', tokens: {}, children: [{ order: 1, kind: 'text', text: 'Hi', layout: {} }],
    ...overrides,
  });

  const edgeCases = [
    {
      name: 'empty token name "" must NOT dereference {"":"red"}',
      tool: 'paper',
      approved: base({ tokens: { '': 'red' }, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { color: '' } }] }),
      build: base({ tokens: {}, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { color: 'red' } }] }),
    },
    {
      name: 'empty token name "" in both approved and build with different token values',
      tool: 'figma',
      approved: base({ tokens: { '': 'red' }, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { color: '' } }] }),
      build: base({ tokens: { '': 'blue' }, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { color: '' } }] }),
    },
    {
      name: 'empty object token alias box_token="" matches JS typeof string check',
      tool: 'paper',
      approved: base({ tokens: { '': { a: 1 } }, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { box: { a: 1 }, box_token: '' } }] }),
      build: base({ tokens: {}, children: [{ order: 1, kind: 'text', text: 'Hi', layout: { box: { a: 1 } } }] }),
    },
    {
      name: 'falsy layout values: "", 0, -0, null, false, empty array, array instead of string',
      tool: 'figma',
      approved: base({
        tokens: { '': 'red', '0': 'zero', 'false': 'no' },
        children: [{ order: 1, kind: 'text', text: '', layout: { a: '', b: 0, c: 0, d: null, e: false, f: [], g: ['x'], '': 'v', color: '', color_token: 0, bg: 'x', bg_token: false } }],
      }),
      build: base({
        tokens: { '': 'red', '0': 'zero', 'false': 'no' },
        children: [{ order: 1, kind: 'text', text: '', layout: { a: 'x', b: -0, c: 1, d: '', e: 0, f: {}, g: 'x', '': 'w', color: 'red', color_token: '', bg: 'x', bg_token: '' } }],
      }),
    },
    {
      name: '0 vs -0 raw JSON strict inequality in layout',
      tool: 'paper',
      approvedRaw: '{"screen":"Edge","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"Hi","layout":{"z":0}}]}',
      buildRaw: '{"screen":"Edge","state":"default","tokens":{},"children":[{"order":1,"kind":"text","text":"Hi","layout":{"z":-0}}]}',
    },
    {
      name: 'empty key "" in props and nested layout object',
      tool: 'figma',
      approved: base({
        children: [{ order: 1, kind: 'instance', component: 'Btn', props: { '': 'a', label: '', count: 0, flag: false, empty: null }, layout: { '': { '': 0 } } }],
      }),
      build: base({
        children: [{ order: 1, kind: 'instance', component: 'Btn', props: { '': 'b', label: '', count: false, flag: null, empty: '' }, layout: { '': { '': '' } } }],
      }),
    },
  ];

  for (const c of edgeCases) {
    const aRaw = c.approvedRaw ?? JSON.stringify(c.approved);
    const bRaw = c.buildRaw ?? JSON.stringify(c.build);
    const paper = ['paper', 'page'].includes(c.tool);
    const jsDiffs = compareScreenComposition(JSON.parse(aRaw), JSON.parse(bRaw), { paper });
    if (c.name.includes('must NOT dereference')) {
      assert.ok(jsDiffs.some(d => d.point === 'children/1/layout/color'), 'sanity: JS must report color diff');
    }
    const aPath = path.join(dir, 'a.json');
    const bPath = path.join(dir, 'b.json');
    fs.writeFileSync(aPath, aRaw);
    fs.writeFileSync(bPath, bRaw);
    const nat = runMono(['qa', 'screen-compare', '--approved', aPath, '--build', bPath, '--tool', c.tool], { env });
    assert.equal(nat.status, 0, `${c.name}: ${nat.stderr}`);
    assert.deepEqual(JSON.parse(nat.stdout), { differences: jsDiffs }, `parity mismatch on: ${c.name}`);
  }
});

test('MONO-1562 R1 #3: corrupted non-string comment.body is refused with exit 1 instead of accepting older design', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);

  for (const [label, badBody] of [
    ['array-instead-of-string', ['```text\nmono-design: broken\n```']],
    ['object-instead-of-string', { text: '```text\nmono-design: broken\n```' }],
  ]) {
    const fx = makeDesignEnv(t);
    const c1Path = path.join(fx.dump, 'comments-1.json');
    const payload = JSON.parse(fs.readFileSync(c1Path, 'utf8'));
    assert.ok(Array.isArray(payload.comments) && payload.comments.length >= 1);
    payload.comments.push({
      id: '55555555-5555-5555-5555-555555555555',
      createdAt: '2027-01-01T00:00:00.000Z',
      body: badBody,
    });
    fs.writeFileSync(c1Path, JSON.stringify(payload, null, 2));

    if (label === 'array-instead-of-string') {
      const jsChecked = checkDesignDump(fx.dump, { projectName: 'Demo Product' }, fx.repo, path.join(fx.home, '.mono-agent-workflow/design'));
      assert.equal(jsChecked.ok, false, 'sanity: JS must reject array comment.body with bad-record');
      assert.equal(jsChecked.code, 'bad-record');
    }

    const nat = runMono([
      'qa', 'design-snapshot', '--root', fx.stateRoot, '--issue', 'MONO-999',
      '--config', fx.config, '--issue-file', fx.issueFile, '--dump', fx.dump, '--project-id', PROJECT_ID,
    ], { env: fx.env });
    assert.equal(nat.status, 1, `${label}: expected exit 1, got ${nat.status} (${nat.stdout} ${nat.stderr})`);
  }
});

test('MONO-1562 R1 #4: ISO frozenTime parity on initial write and continuation across valid and invalid timestamps', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r1-time-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const issue = 'TIME-1';
  const designFix = screenDesignFixture(root, issue, 'paper');
  const jsDesign = readScreenDesign(designFix.manifest, issue);
  const files = ['01-settings-default.png'];
  const report = path.join(root, 'report.md');
  fs.writeFileSync(report, '# QA\n');

  const timestamps = [
    '2026-10-21T10:00:00Z',
    '2026-10-21T10:00Z',
    '2026-10-21T10:00+08:00',
    '2026-10-21T10:00:00+0800',
    '2026-10-21T10:00+0800',
    '2026-10-21T10:00:00.5Z',
    '2026-10-21T10:00:00.123456Z',
    '2026-10-21T10:00:00.123456789+08:00',
    '2026-10-21T24:00:00Z',
    '2026-10-21T24:00Z',
    '2026-10-21T24:00:00.000Z',
    '2026-10-21T24:00:00.001Z',
    '2026-10-21T24:00:01Z',
    '2026-10-21T24:01Z',
    '2026-10-21 10:00:00Z',
    '2026-10-21',
    '2026-10-21T10:00:00+24:00',
    '2026-10-21T10:00:00+08:60',
    '2026-10-21T23:59:60Z',
    '2026-10-21T10:00:00+08',
    '2026-10-21T10:00:00.Z',
    'not-a-date',
  ];

  timestamps.forEach((ts, idx) => {
    const head = idx.toString(16).padStart(40, '0');
    const comp = designFix.capture(root, head);
    comp.screens[0].environment.frozenTime = ts;
    const shot = comp.screens[0].screenshot;

    let jsOk = true;
    try {
      compareScreens(jsDesign, comp, { head, files, evidenceRoot: path.join(root, 'qa', issue, head) });
    } catch {
      jsOk = false;
    }

    const itemsPath = path.join(root, `items-${idx}.json`);
    const findingsPath = path.join(root, `findings-${idx}.json`);
    fs.writeFileSync(itemsPath, JSON.stringify({
      items: [{ id: 'L1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches', image: files[0] }],
      files,
    }));
    const rItems = runMono(['qa', 'screen-items', '--root', root, '--issue', issue, '--design', designFix.manifest, '--head', head, '--items', itemsPath], { env });
    assert.equal(rItems.status, 0, rItems.stderr);
    fs.writeFileSync(findingsPath, JSON.stringify({
      items: [{ id: 'L1', outcome: 'passed', evidence: [shot] }],
      comparison: comp,
    }));
    const rCheck = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', head, '--findings', findingsPath, '--report', report], { env });
    assert.equal(rCheck.status === 0, jsOk, `frozenTime=${JSON.stringify(ts)}: JS=${jsOk}, Blood status=${rCheck.status} (${rCheck.stderr})`);
  });

  // Continuation on the same head with a non-RFC3339 ISO timestamp accepted by JS (no seconds + TZ).
  const contHead = 'e'.repeat(40);
  const compCont = designFix.capture(root, contHead);
  compCont.screens[0].environment.frozenTime = '2026-10-21T10:00+08:00';
  const contShot = compCont.screens[0].screenshot;
  const contItems = path.join(root, 'cont-items.json');
  fs.writeFileSync(contItems, JSON.stringify({
    items: [
      { id: 'L1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches', image: files[0] },
      { id: 'A1', source: 'design', kind: 'action', artboard: 'Settings', mode: 'default', expectation: 'Save works', image: files[0] },
    ],
    files,
  }));
  assert.equal(runMono(['qa', 'screen-items', '--root', root, '--issue', issue, '--design', designFix.manifest, '--head', contHead, '--items', contItems], { env }).status, 0);

  const f1 = path.join(root, 'cont-f1.json');
  fs.writeFileSync(f1, JSON.stringify({
    items: [
      { id: 'L1', outcome: 'passed', evidence: [contShot] },
      { id: 'A1', outcome: 'transient', reason: 'network retry' },
    ],
    comparison: compCont,
  }));
  const c1 = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', contHead, '--findings', f1, '--report', report], { env });
  assert.equal(c1.status, 0, c1.stderr);
  assert.equal(JSON.parse(c1.stdout).outcome, 'continue');

  const f2 = path.join(root, 'cont-f2.json');
  fs.writeFileSync(f2, JSON.stringify({
    items: [{ id: 'A1', outcome: 'passed', evidence: [contShot] }],
  }));
  const c2 = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', contHead, '--findings', f2, '--report', report], { env });
  assert.equal(c2.status, 0, c2.stderr);
  assert.equal(JSON.parse(c2.stdout).outcome, 'passed');
});

test('MONO-1562 R2 #1: screen-accept refuses remarks ledger with lone surrogate and preserves file bytes', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r2-ledger-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const issue = 'SURR-2';
  const rf = remarksFile(root, issue);
  fs.mkdirSync(path.dirname(rf), { recursive: true });
  const rawLedger = `{"issue":"${issue}","remarks":[{"id":"R1","status":"открыто","actual":"abc\\ud800"}]}\n`;
  fs.writeFileSync(rf, rawLedger, 'utf8');
  const before = fs.readFileSync(rf);

  const res = runMono([
    'qa', 'screen-accept', '--root', root, '--issue', issue,
    '--screen', 'Home', '--point', 'default/title',
    '--description', 'Diff', '--decision', 'accept', '--reason', 'Owner ok',
  ], { env });
  assert.equal(res.status, 1, `expected exit 1 on lone surrogate in remarks.json, got ${res.status}: ${res.stdout} ${res.stderr}`);
  assert.deepEqual(fs.readFileSync(rf), before, 'remarks.json bytes must remain unchanged after refusal');
});

test('MONO-1562 R2 #2: Date.toUTCString() and Date.toString() frozenTime continue from JS to mono qa screen-check; ISO with trailing space fails', (t) => {
  if (!nativeEnv.bin) return t.skip(nativeEnv.skipReason);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-r2-dates-')));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const issue = 'TIME-2';
  const designFix = screenDesignFixture(root, issue, 'paper');
  const jsDesign = readScreenDesign(designFix.manifest, issue);
  const files = ['01-settings-default.png'];
  const report = path.join(root, 'report.md');
  fs.writeFileSync(report, '# QA\n');

  const d = new Date('2026-10-21T02:00:00Z');
  const dateForms = [
    ['toUTCString', d.toUTCString(), 'a'.repeat(40)],
    ['toString', d.toString(), 'b'.repeat(40)],
  ];

  for (const [label, frozenTime, head] of dateForms) {
    const items = [
      { id: 'L1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches', image: files[0] },
      { id: 'A1', source: 'design', kind: 'action', artboard: 'Settings', mode: 'default', expectation: 'Save works', image: files[0] },
    ];
    const itemsDigest = digest({ items, files });
    const comp = designFix.capture(root, head);
    comp.screens[0].environment.frozenTime = frozenTime;
    const shot = comp.screens[0].screenshot;
    const jsCmp = compareScreens(jsDesign, comp, { head, files, evidenceRoot: path.join(root, 'qa', issue, head) });
    assert.equal(jsCmp.holding.length, 0, `${label}: JS compareScreens must pass`);

    // Step 1 written by old JS (continue state: L1 passed, A1 transient).
    const scDir = path.join(root, 'qa', issue, 'screen-check');
    fs.mkdirSync(scDir, { recursive: true });
    fs.writeFileSync(path.join(scDir, `${head}.items.json`), JSON.stringify({
      head, issue, items, files,
      design: { manifest: designFix.manifest, recordId: 'design-record', images: designFix.images },
      digest: itemsDigest, recheck: [], savedAt: '2026-10-21T02:00:00.000Z',
    }, null, 2) + '\n');
    const itemId = (it) => digest({ id: it.id, source: it.source, kind: it.kind ?? null, artboard: it.artboard, mode: it.mode, expectation: it.expectation, ...(it.image !== undefined ? { image: it.image } : {}) });
    fs.writeFileSync(path.join(scDir, `${head}.json`), JSON.stringify({
      head, issue, outcome: 'continue', report, items: itemsDigest,
      results: [
        { ...items[0], identity: itemId(items[0]), outcome: 'passed', evidence: [shot], head, checkedAt: '2026-10-21T02:00:00.000Z' },
        { ...items[1], identity: itemId(items[1]), outcome: 'transient', reason: 'retry', evidence: [], head, checkedAt: '2026-10-21T02:00:00.000Z' },
      ],
      comparison: comp,
      captureDigest: screenCaptureDigest(jsCmp),
      screenComparison: jsCmp,
      refinementDecisions: [],
      checks: [{ recordedAt: '2026-10-21T02:00:00.000Z', report, findings: 2 }],
      recordedAt: '2026-10-21T02:00:00.000Z',
    }, null, 2) + '\n');

    // Step 2 continued by mono qa screen-check -> must pass.
    const f2 = path.join(root, `f2-${label}.json`);
    fs.writeFileSync(f2, JSON.stringify({ items: [{ id: 'A1', outcome: 'passed', evidence: [shot] }] }));
    const res = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', head, '--findings', f2, '--report', report], { env });
    assert.equal(res.status, 0, `${label} (${frozenTime}): ${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).outcome, 'passed');
  }

  // ISO with trailing space must be rejected by both JS and Blood.
  const badHead = 'c'.repeat(40);
  const badComp = designFix.capture(root, badHead);
  badComp.screens[0].environment.frozenTime = '2026-10-21T10:00:00Z ';
  assert.throws(() => compareScreens(jsDesign, badComp, { head: badHead, files, evidenceRoot: path.join(root, 'qa', issue, badHead) }));
  const badItems = path.join(root, 'bad-items.json');
  fs.writeFileSync(badItems, JSON.stringify({
    items: [{ id: 'L1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'default', expectation: 'Matches', image: files[0] }],
    files,
  }));
  assert.equal(runMono(['qa', 'screen-items', '--root', root, '--issue', issue, '--design', designFix.manifest, '--head', badHead, '--items', badItems], { env }).status, 0);
  const badFindings = path.join(root, 'bad-findings.json');
  fs.writeFileSync(badFindings, JSON.stringify({
    items: [{ id: 'L1', outcome: 'passed', evidence: [badComp.screens[0].screenshot] }],
    comparison: badComp,
  }));
  const badRes = runMono(['qa', 'screen-check', '--root', root, '--issue', issue, '--head', badHead, '--findings', badFindings, '--report', report], { env });
  assert.equal(badRes.status, 1, `ISO with trailing space must fail, got ${badRes.status}: ${badRes.stdout}`);
});

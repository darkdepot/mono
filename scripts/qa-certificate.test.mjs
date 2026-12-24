import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { QA_MARKER, carriedItems, qaCaptureBindingsFile, qaLists, validateQaCertificate } from './qa-certificate.mjs';
import { openQaPass, recordStep, settlePass } from './qa-progress.mjs';
import { normalizeShipBinding, shipBinding } from './ship-certificate.mjs';
import { screenDesignFixture } from './test-fixtures/qa-screen.mjs';
import { buildScreenCaptureDigest, compareScreenComposition } from './qa-screen.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-certificate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const proof = path.join(root, 'session.cast'); fs.writeFileSync(proof, 'recorded session');
  const recipeFile = path.join(root, 'recipe.md');
  fs.writeFileSync(recipeFile, '# Example recipe\nMode: terminal; detached copy; local fixtures; no external writes.\n');
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const cert = { scope: 'task', issue: 'EXAMPLE-1', head, base, verdict: 'passed', mode: 'ship',
    recipeSource: 'registry', gateEligible: true, kind: 'behavior',
    items: [{ id: 'C1', source: 'task', expectation: 'Reject invalid input', outcome: 'passed', evidence: [proof] }] };
  const expected = { scope: 'task', issue: 'EXAMPLE-1', head, base, kind: 'behavior', mode: 'ship', recipeSource: 'registry',
    evidenceRoot: root, expectedItems: [{ id: 'C1', source: 'task', expectation: 'Reject invalid input' }], taskCriteria: ['C1'], recipeFile,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): EXAMPLE-1\nHead SHA: ${head}\nPR: #1` };
  const check = (c = cert, e = expected) => validateQaCertificate({ certificate: QA_MARKER + '\n' + JSON.stringify(c),
    screenCaptureDigests: c.screenComparison?.map(input => buildScreenCaptureDigest(input, root)) }, e);
  return { cert, expected, check, root, proof };
}

test('MONO-612 checks ordered screen composition on the QA head, including token values and component properties', t => {
  const f = fixture(t);
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.expected.issue);
  f.expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
  const capture = change => { f.cert.screenComparison = [design.capture(f.root, f.cert.head, change)]; };
  assert.throws(() => f.check(), /each approved design needs/);
  capture(actual => {
    actual.tokens['local/inline'] = '16px';
    actual.children[1].layout.padding_inline = 'local/inline';
  });
  assert.equal(f.check().verdict, 'passed', 'an approved literal matches a build token resolving to that value');
  capture(actual => {
    actual.state = 'loading';
    actual.tokens['space/4'] = '24px';
    actual.children[1].props.label = 'Save';
    actual.children[1].layout.padding_inline = '8px';
    actual.children.push({ order: 3, kind: 'text', text: 'Unexpected' });
  });
  f.cert.verdict = 'failed';
  assert.deepEqual(f.check().screens.holding.map(row => row.point), [
    'default/state', 'default/children/count', 'default/children/2/props/label', 'default/children/2/layout/padding_inline', 'default/tokens/space/4',
  ]);
  capture(actual => {
    actual.children.reverse().forEach((node, index) => { node.order = index + 1; });
    actual.children[0].component = 'Link';
  });
  assert.ok(f.check().screens.holding.some(row => row.point === 'default/children/1/kind'));
  f.cert.screenComparison[0].head = 'c'.repeat(40);
  assert.throws(() => f.check(), /current head/);
});

test('MONO-612 Paper checks visible text and tokens; old PNG-only approvals report the fallback and hold visual defects', t => {
  const f = fixture(t);
  const paper = screenDesignFixture(path.join(f.root, 'paper'), f.expected.issue, { tool: 'paper' });
  f.expected.screenDesigns = [{ manifest: paper.manifest, images: paper.images }];
  f.cert.screenComparison = [paper.capture(f.root, f.cert.head, actual => {
    actual.children[1] = { order: 2, kind: 'instance', component: 'Button', props: {},
      children: [{ order: 1, kind: 'text', text: 'Save changes' }] };
  })];
  assert.equal(f.check().verdict, 'passed');
  f.cert.screenComparison = [paper.capture(f.root, f.cert.head, actual => {
    actual.layout.padding = '16px';
    actual.tokens = {};
    actual.children[1] = { order: 2, kind: 'instance', component: 'Button', props: { label: 'Save changes' } };
  })];
  assert.equal(f.check().verdict, 'passed', 'the observed literal and unexpanded button label match');
  f.cert.screenComparison = [paper.capture(f.root, f.cert.head, actual => { actual.layout.padding = '24px'; })];
  f.cert.verdict = 'failed';
  assert.deepEqual(f.check().screens.holding.map(row => row.point), ['default/screen/layout/padding']);
  f.cert.verdict = 'passed';
  f.cert.screenComparison = [paper.capture(f.root, f.cert.head, actual => { actual.children[1].text = 'Save'; })];
  assert.throws(() => f.check(), /visible screen differences hold/);

  const old = screenDesignFixture(path.join(f.root, 'old'), f.expected.issue, { legacy: true });
  f.expected.screenDesigns = [{ manifest: old.manifest, images: old.images }];
  f.cert.screenComparison = [old.capture(f.root, f.cert.head)];
  assert.match(qaLists(f.check()).screenNotes[0].description, /только по картинкам/);
  f.cert.screenComparison[0].screens[0].differences.push({ point: 'card/padding', kind: 'visible', description: 'Padding is visibly larger.' });
  assert.throws(() => f.check(), /visible screen differences hold/);
});

test('MONO-612 compares a named layout token to a literal and reports a changed value once', t => {
  const f = fixture(t);
  const { approved } = screenDesignFixture(path.join(f.root, 'approved'), f.expected.issue);
  approved.children[1].props.tone = 'primary';
  approved.children[1].layout.padding_inline_token = 'space/4';
  const build = structuredClone(approved);
  build.layout.padding = '16px';
  build.tokens = {};
  delete build.children[1].layout.padding_inline_token;
  assert.deepEqual(compareScreenComposition(approved, build), []);
  approved.layout.padding = '16px';
  approved.children[1].layout.padding_inline = 'space/4';
  assert.deepEqual(compareScreenComposition(approved, build), [], 'a child alone can prove the literal value');
  approved.layout.padding = 'space/4';
  build.layout.padding = '24px';
  build.children[1].layout.padding_inline = '24px';
  assert.deepEqual(compareScreenComposition(approved, build).map(row => row.point),
    ['screen/layout/padding', 'children/2/layout/padding_inline']);
  build.layout.padding = 'space/replacement';
  build.tokens = { 'space/4': '16px', 'space/replacement': '16px' };
  build.children[1].layout.padding_inline = '16px';
  assert.deepEqual(compareScreenComposition(approved, build).map(row => row.point), ['screen/layout/padding']);
});

test('MONO-612 component property tokens match literals while visible text stays literal', t => {
  const f = fixture(t), { approved } = screenDesignFixture(path.join(f.root, 'approved'), f.expected.issue);
  approved.tokens['color/brand'] = '#ffffff';
  Object.assign(approved.children[1].props, { color: 'color/brand', label: 'color/brand' });
  const actual = structuredClone(approved);
  Object.assign(actual.children[1].props, { color: '#ffffff', tone: 'primary' });
  delete actual.tokens['color/brand'];
  assert.deepEqual(compareScreenComposition(approved, actual), []);
  Object.assign(actual.children[1].props, { color: '#000000', label: '#ffffff' });
  assert.deepEqual(compareScreenComposition(approved, actual).map(row => row.point),
    ['children/2/props/label', 'children/2/props/color']);
});

test('MONO-612 an unreachable approved image needs a current stand-gap item for that PNG', t => {
  const f = fixture(t), design = screenDesignFixture(path.join(f.root, 'approved'), f.expected.issue);
  const image = '01-settings-default.png';
  f.expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
  const look = { id: 'L1', source: 'design', kind: 'look', artboard: 'settings', mode: 'default', image, expectation: 'Drawn Settings.' };
  f.expected.expectedItems.push(look);
  f.cert.items.push({ ...look, outcome: 'unverified', standGap: true, reason: 'Unavailable on this stand.', evidence: [f.proof] });
  f.cert.screenComparison = [{ head: f.cert.head, images: design.images, screens: [{ image, screen: 'Settings', state: 'default', standGap: 'L1' }] }];
  assert.equal(f.check().verdict, 'passed');
  assert.equal(qaLists(f.check()).standGap[0].item, 'L1');
  f.cert.screenComparison[0].screens[0].standGap = 'C1';
  assert.throws(() => f.check(), /needs a matching current result/);
});

test('MONO-612 the narrowed polish pass reports repeated noise without treating it as visible', t => {
  const f = fixture(t);
  f.expected.polish = f.expected.screenNoiseOnly = true;
  f.expected.remarks = [{ id: 'N1', screen: 'Settings', point: 'default/font', kind: 'font-1px' }];
  f.cert.remarks = [{ id: 'N1', outcome: 'repeated', evidence: [f.proof] }];
  const lists = qaLists(f.check());
  assert.deepEqual([lists.holding.length, lists.polish.length, lists.screenNotes[0].kind], [0, 0, 'font-1px']);
  f.expected.remarks[0].kind = 'look';
  assert.throws(() => f.check(), /expects only reported screen noise/);
});

test('accepts task and project certificates; project composition is independently bound', t => {
  const { cert, expected, check } = fixture(t);
  assert.equal(check().gateEligible, true);
  cert.scope = expected.scope = 'project'; cert.project = expected.project = 'example-project';
  cert.build = [{ issue: 'EXAMPLE-1', head: cert.head }, { issue: 'EXAMPLE-2', head: 'c'.repeat(40) }];
  expected.build = structuredClone(cert.build).reverse();
  assert.equal(check().scope, 'project');
  cert.build[0].head = 'd'.repeat(40); assert.throws(() => check(), /build changed/);
  cert.build = []; assert.throws(() => check(), /nonempty/);
});

test('rejects missing fields, foreign identity, duplicate/empty and incomplete items', t => {
  const { cert, expected, check } = fixture(t);
  for (const key of ['scope', 'issue', 'head', 'base', 'verdict', 'mode', 'recipeSource', 'gateEligible', 'kind', 'items']) {
    const bad = structuredClone(cert); delete bad[key]; assert.throws(() => check(bad), undefined, key);
  }
  for (const [key, value] of [['issue', 'EXAMPLE-9'], ['head', 'c'.repeat(40)], ['base', 'c'.repeat(40)]]) {
    assert.throws(() => check({ ...cert, [key]: value }), /mismatch/);
  }
  assert.throws(() => check({ ...cert, items: [] }), /nonempty/);
  assert.throws(() => check({ ...cert, items: [cert.items[0], cert.items[0]] }), /unique/);
  assert.throws(() => check(cert, { ...expected, expectedItems: [expected.expectedItems[0], {...expected.expectedItems[0], id:'C2'}] }), /incomplete/);
  assert.throws(() => check(cert, { ...expected, expectedItems: [expected.expectedItems[0], expected.expectedItems[0]] }), /unique expectation/);
  assert.throws(() => check(cert, { ...expected, taskCriteria: undefined }), /taskCriteria/);
  const shipCertificate = expected.shipCertificate + '\nБот: ответил\nВызовов Greptile: 1, причины в PR\nПростой Greptile: 2 мин';
  assert.doesNotThrow(() => check(cert, { ...expected, shipCertificate }));
  assert.throws(() => check(cert, { ...expected, shipCertificate: undefined }), /green ship report/);
});

test('green rejects failed/unverified and evidence that is absent, unreadable, empty or outside root', t => {
  const { cert, check, root, proof } = fixture(t);
  for (const outcome of ['failed', 'unverified']) {
    const bad = structuredClone(cert); Object.assign(bad.items[0], { outcome, reason: 'Observed failure' });
    assert.throws(() => check(bad), /green verdict/);
    bad.verdict = outcome; assert.equal(check(bad).verdict, outcome);
  }
  const bad = structuredClone(cert); bad.items[0].evidence = [];
  assert.throws(() => check(bad), /without evidence/);
  bad.items[0].outcome = bad.verdict = 'failed'; bad.items[0].reason = 'No recording was captured';
  assert.equal(check(bad).verdict, 'failed');
  for (const file of [path.join(root, 'absent.webm'), root]) {
    cert.items[0].evidence = [file]; assert.throws(() => check());
  }
  const empty = path.join(root, 'empty.webm'); fs.writeFileSync(empty, '');
  cert.items[0].evidence = [empty]; assert.throws(() => check(), /nonempty/);
  cert.items[0].evidence = [proof]; fs.chmodSync(proof, 0o000);
  assert.throws(() => check(), /readable/); fs.chmodSync(proof, 0o600);
  cert.items[0].evidence = [path.resolve('README.md')]; assert.throws(() => check(), /escapes/);
  const link = path.join(root, 'escape'); fs.symlinkSync(path.resolve('README.md'), link);
  cert.items[0].evidence = [link]; assert.throws(() => check(), /escapes/);
});

test('excluded needs reason and successor and cannot exclude task acceptance under another source', t => {
  const { cert, expected, check } = fixture(t);
  Object.assign(cert.items[0], { source: 'heuristic', outcome: 'excluded', reason: 'Also unstable on unchanged main',
    successor: 'https://linear.app/example/issue/EXAMPLE-2/flaky' });
  expected.expectedItems[0].source='heuristic';
  assert.throws(() => check(), /cannot be excluded/);
  expected.taskCriteria = []; assert.equal(check().verdict, 'passed');
  const noProof = structuredClone(cert); noProof.items[0].evidence = [];
  assert.throws(() => check(noProof), /evidence of instability/);
  for (const key of ['reason', 'successor']) {
    const bad = structuredClone(cert); delete bad.items[0][key]; assert.throws(() => check(bad), /reason and successor/);
  }
  cert.items[0].source = expected.expectedItems[0].source = 'task'; assert.throws(() => check(), /cannot be excluded/);
});

test('short no-behavior certificate accepts reason and cannot bypass expected behavior or project coverage', t => {
  const { cert, expected, check } = fixture(t);
  cert.kind = 'no-behavior'; cert.reason = 'Only punctuation changes'; delete cert.items;
  assert.throws(() => check(), /kind mismatch/);
  expected.kind = 'no-behavior'; assert.equal(check().reason, cert.reason);
  delete cert.reason; assert.throws(() => check(), /reason/);
  cert.reason = 'Only punctuation'; cert.scope = expected.scope = 'project';
  cert.project = expected.project = 'example'; cert.build = expected.build = [{ issue: 'EXAMPLE-1', head: cert.head }];
  assert.throws(() => check(), /requires task/);
});

test('given-version accepts assignment recipe file without ship and can never open gates', t => {
  const { cert, expected, check, root } = fixture(t);
  cert.mode = expected.mode = 'given-version'; cert.recipeSource = expected.recipeSource = 'file';
  cert.gateEligible = false; delete expected.shipCertificate;
  assert.equal(check().gateEligible, false);
  assert.throws(() => check({ ...cert, gateEligible: true }), /gateEligible/);
  assert.throws(() => check(cert, { ...expected, recipeFile: path.join(root, 'missing.md') }));
  for (const recipeSource of ['config', 'registry']) {
    cert.recipeSource = expected.recipeSource = recipeSource; assert.equal(check().gateEligible, false);
  }
  cert.mode = expected.mode = 'ship'; cert.recipeSource = expected.recipeSource = 'file';
  expected.shipCertificate = `mono-ship green certificate\nShip: green\nIssue(s): EXAMPLE-1\nHead SHA: ${cert.head}\nPR: #1`;
  assert.equal(check().gateEligible, false);
});

test('CLI validates the same certificate and fails on foreign head', t => {
  const { cert, expected, root } = fixture(t);
  const reportFile = path.join(root, 'report.json'), expectedFile = path.join(root, 'expected.json');
  fs.writeFileSync(reportFile, JSON.stringify({ certificate: QA_MARKER + '\n' + JSON.stringify(cert) }));
  fs.writeFileSync(expectedFile, JSON.stringify(expected));
  const run = () => spawnSync(process.execPath, ['scripts/qa-certificate.mjs', reportFile, expectedFile], { encoding: 'utf8' });
  assert.equal(run().status, 0);
  expected.head = 'f'.repeat(40); fs.writeFileSync(expectedFile, JSON.stringify(expected));
  assert.equal(run().status, 1);
});

for (const versionFolder of [true, false]) {
  test(`MONO-641 CLI checks an unpinned screen report without writing it (${versionFolder ? 'version folder' : 'evidence root'})`, t => {
    const { cert, expected, root } = fixture(t);
    const design = screenDesignFixture(path.join(root, 'approved'), expected.issue);
    const capture = design.capture(root, cert.head);
    cert.screenComparison = [capture];
    expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
    if (versionFolder) {
      expected.evidenceRoot = path.dirname(capture.screens[0].screenshot);
      cert.items[0].evidence = [capture.screens[0].screenshot];
    }
    const reportFile = path.join(root, 'task-report.json'), expectedFile = path.join(root, 'expected.json');
    const report = { launchId: 'draft-qa', certificate: QA_MARKER + '\n' + JSON.stringify(cert) };
    const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
    fs.writeFileSync(reportFile, bytes);
    fs.writeFileSync(expectedFile, JSON.stringify(expected));
    const run = () => spawnSync(process.execPath, ['scripts/qa-certificate.mjs', reportFile, expectedFile], { encoding: 'utf8' });

    const draft = run();
    assert.equal(draft.status, 0, draft.stderr);
    assert.deepEqual(JSON.parse(draft.stdout), { valid: true, verdict: 'passed', gateEligible: true });
    assert.deepEqual(fs.readFileSync(reportFile), bytes);
    assert.equal(fs.existsSync(path.join(root, 'task-screen-captures.json')), false);

    for (const screenCaptureDigests of [['0'.repeat(64)], null]) {
      fs.writeFileSync(reportFile, JSON.stringify({ ...report, screenCaptureDigests }));
      const pinned = run();
      assert.equal(pinned.status, 1);
      assert.match(pinned.stderr, /differs from the published QA captures/);
    }

    const digests = [buildScreenCaptureDigest(capture, expected.evidenceRoot)];
    fs.writeFileSync(qaCaptureBindingsFile(reportFile), JSON.stringify({
      certificate: createHash('sha256').update(report.certificate).digest('hex'), digests,
    }));
    fs.writeFileSync(reportFile, bytes);
    assert.equal(run().status, 0, 'a report with only the published sidecar passes');
    fs.writeFileSync(reportFile, JSON.stringify({ ...report, screenCaptureDigests: ['0'.repeat(64)] }));
    const both = run();
    assert.equal(both.status, 1, 'the CLI checks the digest field even with a valid sidecar');
    assert.match(both.stderr, /differs from the published QA captures/);
  });
}


test('certificate expectations may mention the certificate marker without becoming a second header', t => {
  const { cert, expected, check } = fixture(t);
  cert.items[0].expectation = expected.expectedItems[0].expectation = 'Emits a mono-qa certificate for the tested task';
  assert.equal(check().verdict, 'passed');
});

test('MONO-279 binds expectation text and source independently of certificate', t => {
  const { cert, expected, check } = fixture(t);
  expected.expectedItems = [{ id: 'C1', source: 'task', expectation: 'Reject invalid input' }];
  assert.equal(check().verdict, 'passed');
  for (const [field,value] of [['expectation','Silently accept invalid input'],['source','heuristic']]) {
    const bad=structuredClone(cert);bad.items[0][field]=value;
    assert.throws(()=>check(bad),/expectation.*(changed|mismatch)/);
  }
});

test('scenario items cannot be excluded or bypassed with no-behavior', t => {
  const { cert, expected, check, proof } = fixture(t);
  expected.expectedItems=[{id:'C1',source:'scenario',expectation:'Idea / approve / codex'}];expected.taskCriteria=[];
  Object.assign(cert.items[0],expected.expectedItems[0]);
  assert.equal(check().verdict,'passed');
  Object.assign(cert.items[0],{outcome:'excluded',evidence:[proof],reason:'unstable',successor:'https://linear.app/example/issue/EXAMPLE-2'});
  assert.throws(()=>check(),/scenario.*excluded/);
  cert.kind=expected.kind='no-behavior';cert.reason='Only skill text';delete cert.items;
  assert.throws(()=>check(),/scenario.*no-behavior/);
});

// MONO-484: after a ship-fix only failed and touched items are checked live; the rest
// carry over from the head where they were observed, with that head's evidence.
function recheckFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-recheck-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-1', base = 'b'.repeat(40);
  const heads = { A: 'a'.repeat(40), B: 'c'.repeat(40), C: 'd'.repeat(40) };
  const ship = head => `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`;
  const items = [
    { id: 'C1', source: 'task', expectation: 'Reject invalid input' },
    { id: 'C2', source: 'heuristic', expectation: 'Empty list shows a hint' },
    { id: 'C3', source: 'task', expectation: 'Save keeps the draft' }];
  const dir = head => path.join(root, 'qa', issue, head);
  const proof = (head, name) => { fs.mkdirSync(dir(head), { recursive: true });
    const file = path.join(dir(head), name); fs.writeFileSync(file, `recording ${name}`); return file; };
  const expectedFor = (head, extra = {}) => ({ scope: 'task', issue, head, base, kind: 'behavior', mode: 'ship',
    recipeSource: 'config', evidenceRoot: dir(head), expectedItems: structuredClone(items), taskCriteria: ['C1', 'C3'],
    shipCertificate: ship(head), recipeDigest: 'e'.repeat(64), ...extra });
  const report = cert => ({ certificate: QA_MARKER + '\n' + JSON.stringify(cert) });
  const save = (head, cert, expected) => {
    fs.mkdirSync(dir(head), { recursive: true });
    const { shipCertificate, ...stored } = expected;
    fs.writeFileSync(path.join(dir(head), 'task-expected.json'), JSON.stringify(stored));
    fs.writeFileSync(path.join(dir(head), 'task-report.json'), JSON.stringify(report(cert)));
  };
  // Head A: a full pass that found one bug.
  const expectedA = expectedFor(heads.A, { purpose: 'change' });
  const certA = { scope: 'task', issue, head: heads.A, base, verdict: 'failed', mode: 'ship', recipeSource: 'config',
    gateEligible: true, kind: 'behavior', items: [
      { ...items[0], outcome: 'passed', evidence: [proof(heads.A, 'c1.cast')] },
      { ...items[1], outcome: 'passed', evidence: [proof(heads.A, 'c2.cast')] },
      { ...items[2], outcome: 'failed', reason: 'Draft is lost after save', evidence: [proof(heads.A, 'c3.cast')] }] };
  save(heads.A, certA, expectedA);
  const recheck = (previous, live = []) => ({ previousHead: previous,
    previousReport: path.join(dir(previous), 'task-report.json'),
    previousExpected: path.join(dir(previous), 'task-expected.json'), live, smoke: ['C3'] });
  // Head B: only C3 (failed on A) is checked live; C1 and C2 carry over from A.
  const expectedB = expectedFor(heads.B, { purpose: 'change', recheck: recheck(heads.A) });
  const certB = { ...certA, head: heads.B, verdict: 'passed', items: [
    { ...certA.items[0], carriedFrom: heads.A },
    { ...certA.items[1], carriedFrom: heads.A },
    { ...items[2], outcome: 'passed', evidence: [proof(heads.B, 'c3.cast')] }] };
  const check = (cert = certB, expected = expectedB) => validateQaCertificate(report(cert), expected);
  return { root, issue, heads, items, dir, proof, ship, expectedFor, recheck, save, report,
    certA, expectedA, certB, expectedB, check };
}

test('MONO-484 red: a failed full pass is valid and a scoped recheck carries its green items', t => {
  const f = recheckFixture(t);
  assert.equal(validateQaCertificate(f.report(f.certA), f.expectedA).verdict, 'failed');
  // Before MONO-484 this threw «evidence escapes evidenceRoot»: carried items had no lawful form.
  assert.equal(f.check().verdict, 'passed');
});

test('MONO-484 carry-over is refused for a failed, changed, listed or relabelled item', t => {
  const f = recheckFixture(t);
  // C3 failed on A: it cannot be carried even with A's evidence.
  let bad = structuredClone(f.certB); bad.items[2] = { ...f.certA.items[2], outcome: 'passed', carriedFrom: f.heads.A }; delete bad.items[2].reason;
  assert.throws(() => f.check(bad), /C3 must be checked live/);
  // Changed expectation text on B forces a live check.
  const changed = structuredClone(f.expectedB); changed.expectedItems[0].expectation = 'Reject invalid input with a message';
  bad = structuredClone(f.certB); bad.items[0].expectation = changed.expectedItems[0].expectation;
  assert.throws(() => f.check(bad, changed), /C1 must be checked live/);
  // The host listed C2 as touched by the fix.
  const listed = structuredClone(f.expectedB); listed.recheck.live = [{ id: 'C2', reason: 'Fix touched the empty state' }];
  assert.throws(() => f.check(f.certB, listed), /C2 must be checked live/);
  assert.throws(() => f.check(f.certB, { ...listed, recheck: { ...listed.recheck, live: [{ id: 'C9', reason: 'x' }] } }), /live entries/);
  assert.throws(() => f.check(f.certB, { ...listed, recheck: { ...listed.recheck, live: [{ id: 'C2' }] } }), /live entries/);
  // Evidence must be the item's own prior evidence, and the origin head must be named.
  bad = structuredClone(f.certB); bad.items[0].evidence = f.certA.items[1].evidence;
  assert.throws(() => f.check(bad), /C1 must keep its evidence/);
  bad = structuredClone(f.certB); bad.items[0].carriedFrom = f.heads.B;
  assert.throws(() => f.check(bad), /C1 must name the previous head/);
  // The tester may widen the live list: checking C1 live is fine, citing A's files unmarked is not.
  bad = structuredClone(f.certB); delete bad.items[0].carriedFrom;
  assert.throws(() => f.check(bad), /escapes/);
  const widened = structuredClone(f.certB);
  widened.items[0] = { ...f.items[0], outcome: 'passed', evidence: [f.proof(f.heads.B, 'c1.cast')] };
  assert.equal(f.check(widened).verdict, 'passed');
});

test('MONO-484 previous report must be this task, ship mode, non-file recipe, with evidence present', t => {
  const f = recheckFixture(t);
  // Outside qa/<KEY>/.
  const foreign = path.join(f.root, 'qa', 'EXAMPLE-9', f.heads.A); fs.mkdirSync(foreign, { recursive: true });
  for (const name of ['task-report.json', 'task-expected.json']) fs.copyFileSync(path.join(f.dir(f.heads.A), name), path.join(foreign, name));
  const outside = structuredClone(f.expectedB);
  outside.recheck.previousReport = path.join(foreign, 'task-report.json');
  outside.recheck.previousExpected = path.join(foreign, 'task-expected.json');
  assert.throws(() => f.check(f.certB, outside), /qa\/<KEY>\//);
  // The gate's trusted task folder must match the block.
  assert.throws(() => validateQaCertificate(f.report(f.certB), f.expectedB, { taskDir: path.dirname(foreign) }), /outside qa/);
  assert.equal(validateQaCertificate(f.report(f.certB), f.expectedB, { taskDir: path.join(f.root, 'qa', f.issue) }).verdict, 'passed');
  // A given-version pass or a recipe file on the previous head cannot be carried.
  for (const [mode, recipeSource] of [['given-version', 'config'], ['ship', 'file']]) {
    f.save(f.heads.A, { ...f.certA, mode, recipeSource, gateEligible: false }, { ...f.expectedA, mode, recipeSource });
    assert.throws(() => f.check(), /previous expectations must be a ship pass/);
  }
  f.save(f.heads.A, f.certA, f.expectedA); assert.equal(f.check().verdict, 'passed');
  // Missing evidence or a missing report fails loudly, never as ENOENT «waiting».
  fs.rmSync(f.certA.items[0].evidence[0]);
  assert.throws(() => f.check(), error => /previous QA report invalid|carried evidence/.test(error.message) && error.code === undefined);
  fs.rmSync(path.join(f.dir(f.heads.A), 'task-report.json'));
  assert.throws(() => f.check(), error => /previous QA report missing/.test(error.message) && error.code === undefined);
});

test('MONO-484 carry-over is refused outside a task ship pass with purpose change; full passes stay valid', t => {
  const f = recheckFixture(t);
  for (const purpose of ['release', 'acceptance', undefined]) {
    const expected = { ...f.expectedB, purpose };
    assert.throws(() => f.check(f.certB, expected), /purpose change/);
    const { recheck, ...noBlock } = expected;
    assert.throws(() => f.check(f.certB, noBlock), /carried items require a recheck/);
  }
  assert.throws(() => f.check(f.certB, { ...f.expectedB, purpose: 'other' }), /purpose must be/);
  // A full pass with purpose release is accepted as before.
  const full = structuredClone(f.certB);
  full.items = f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  const { recheck, ...release } = { ...f.expectedB, purpose: 'release' };
  assert.equal(f.check(full, release).verdict, 'passed');
  // given-version, project and no-behavior refuse the recheck block.
  assert.throws(() => f.check({ ...f.certB, mode: 'given-version', gateEligible: false }, { ...f.expectedB, mode: 'given-version' }), /recheck only/);
  const build = [{ issue: f.issue, head: f.heads.B }];
  assert.throws(() => f.check({ ...f.certB, scope: 'project', project: 'p', build },
    { ...f.expectedB, scope: 'project', project: 'p', build }), /recheck only/);
  const short = { ...f.certB, kind: 'no-behavior', reason: 'Only text' }; delete short.items;
  assert.throws(() => f.check(short, { ...f.expectedB, kind: 'no-behavior' }), /recheck only/);
});

test('MONO-1135: a release check of the next build carries a finished or an interrupted pass', t => {
  const f = recheckFixture(t), release = { mode: 'given-version', purpose: 'release' }, cert = { mode: 'given-version', gateEligible: false };
  f.save(f.heads.A, { ...f.certA, ...cert }, { ...f.expectedA, ...release });
  const certB = { ...f.certB, ...cert };
  assert.equal(f.check(certB, { ...f.expectedB, ...release }).verdict, 'passed');
  assert.throws(() => f.check(certB, { ...f.expectedB, ...release, fullPass: { reason: 'all' } }), /exclude each other/);
  // A report of a pass declared invalid carries nothing, also after its file was archived.
  f.save(f.heads.A, { ...f.certA, ...cert, pass: 1 }, { ...f.expectedA, ...release });
  for (const name of ['task-progress.json', 'task-progress-1.json']) {
    const invalid = path.join(f.dir(f.heads.A), name);
    fs.writeFileSync(invalid, JSON.stringify({ pass: 1, closedBy: 'invalid' }));
    assert.throws(() => f.check(certB, { ...f.expectedB, ...release }), /C1 must be checked live/);
    fs.rmSync(invalid);
  }
  // The pass on A ended before its report: only the progress file is left.
  fs.rmSync(path.join(f.dir(f.heads.A), 'task-report.json'));
  const file = path.join(f.dir(f.heads.A), 'task-progress.json');
  const progress = { issue: f.issue, head: f.heads.A, scope: 'task', closedAt: null, pauses: [],
    key: { pass: 'task:given-version', recipe: f.expectedA.recipeDigest },
    results: { C1: { result: 'passed', item: f.items[0], evidence: f.certA.items[0].evidence },
      C3: { result: 'failed', item: f.items[2], evidence: f.certA.items[2].evidence } } };
  const write = extra => fs.writeFileSync(file, JSON.stringify({ ...progress, ...extra }));
  write();
  const expected = { ...f.expectedB, ...release, recheck: { previousHead: f.heads.A, previousProgress: file, live: [], smoke: ['C3'] } };
  assert.deepEqual(carriedItems(expected, path.join(f.root, 'qa', f.issue)), [{ id: 'C1', evidence: f.certA.items[0].evidence, carriedFrom: f.heads.A }]);
  const started = openQaPass({ root: f.root, issue: f.issue, head: f.heads.B, scope: 'task', config: { projectName: 'Mono Agent Workflow' }, expectedInput: expected,
    family: 'claude', model: 'fixture-model', effort: 'high', mainVideo: path.join(f.dir(f.heads.B), 'pass.cast') }).progress;
  assert.deepEqual([started.carried, started.pending], [['C1'], ['C2', 'C3']], 'the pass on B starts with what A proved');
  assert.throws(() => f.check(certB, expected), /C2 must be checked live/, 'an item without a result is never carried');
  const live = { ...certB, items: [certB.items[0], { ...f.items[1], outcome: 'passed', evidence: [f.proof(f.heads.B, 'c2.cast')] }, certB.items[2]] };
  assert.equal(f.check(live, expected).verdict, 'passed');
  // The host of a GPT tester died: its lines are read from the tester's own file.
  const itemsFile = f.proof(f.heads.A, 'items.jsonl');
  fs.writeFileSync(itemsFile, JSON.stringify({ id: 'C1', outcome: 'passed', evidence: f.certA.items[0].evidence }) + '\n'
    + JSON.stringify({ id: 'C2', outcome: 'passed', evidence: [] }) + '\n{"id":"C');
  write({ results: {}, itemsFile, items: f.items });
  assert.deepEqual(carriedItems(expected, path.join(f.root, 'qa', f.issue)).map(item => item.id), ['C1']);
  // A later line takes the earlier result back, with or without evidence.
  for (const outcome of ['failed', 'unverified', 'passed']) {
    fs.writeFileSync(itemsFile, [f.certA.items[0].evidence, []].map((evidence, index) =>
      JSON.stringify({ id: 'C1', outcome: index ? outcome : 'passed', evidence, reason: 'seen again' })).join('\n') + '\n');
    assert.deepEqual(carriedItems(expected, path.join(f.root, 'qa', f.issue)), [], outcome);
  }
  // C continues the interrupted B: only what B checked itself goes on, C1 came to B from A.
  const taskDir = path.join(f.root, 'qa', f.issue), ids = value => carriedItems(value, taskDir).map(item => [item.id, item.carriedFrom]);
  const fileB = path.join(f.dir(f.heads.B), 'task-progress.json'), passB = JSON.parse(fs.readFileSync(fileB, 'utf8'));
  fs.writeFileSync(fileB, JSON.stringify({ ...passB, key: { ...passB.key, recipe: f.expectedA.recipeDigest },
    results: { ...passB.results, C2: { result: 'passed', item: f.items[1], evidence: [f.proof(f.heads.B, 'c2.cast')] } } }));
  const expectedC = f.expectedFor(f.heads.C, { ...release, recheck: { previousHead: f.heads.B, previousProgress: fileB, live: [], smoke: ['C3'] } });
  write();
  assert.deepEqual(ids(expectedC), [['C2', f.heads.B]]);
  // An invalid pass on A cancels the carry as a whole; a later pass there, green or failed, does not lift it.
  const archived = path.join(f.dir(f.heads.A), 'task-progress-1.json');
  fs.writeFileSync(archived, JSON.stringify({ ...progress, pass: 1, closedBy: 'invalid' }));
  for (const result of ['passed', 'failed']) {
    write({ pass: 2, results: { C1: { ...progress.results.C1, result } } });
    assert.deepEqual(ids(expected), [], result);
    assert.throws(() => f.check(live, expected), /C1 must be checked live/, result);
  }
  fs.rmSync(archived); write();
  // A restart on B keeps the pass's own record of any status over the carried one and never opens A again.
  const input = { root: f.root, issue: f.issue, head: f.heads.B, scope: 'task', config: { projectName: 'Example', qa: { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'pwd', identity: 'copy' },
    data: { source: 'synthetic', description: 'test' }, forbiddenActions: ['external writes'] } } };
  const open = () => openQaPass({ ...input, expectedInput: expected, family: 'claude', model: 'fixture-model',
    effort: 'high', mainVideo: path.join(f.dir(f.heads.B), 'pass.cast') });
  const proofB = [f.proof(f.heads.B, 'c1-again.cast')];
  for (const [result, evidence, kept] of [['unverified', proofB, false], ['unverified', [], false], ['failed', [], false], ['failed', proofB, true]]) {
    fs.rmSync(fileB, { force: true });
    const first = open().progress; assert.deepEqual(first.carried, ['C1']);
    recordStep({ ...input, pass: first.pass, item: 'C1', result, evidence, reason: 'seen again' });
    const second = open(), label = `${result} ${evidence.length}`;
    assert.deepEqual([second.progress.carried ?? [], second.progress.pending], kept ? [['C1'], ['C2', 'C3']] : [[], ['C1', 'C2', 'C3']], label);
    const settle = items => { fs.writeFileSync(path.join(f.dir(f.heads.B), 'task-report.json'), JSON.stringify({ ...f.report({ ...live, pass: second.progress.pass, items }), launchId: second.launch.id }));
      return settlePass(input); };
    const stale = settle(live.items);
    assert.equal(stale.action, 'waiting', label); assert.match(stale.reason, /did not carry C1/, label);
    const again = settle([{ ...f.items[0], outcome: 'passed', evidence: proofB }, live.items[1], live.items[2]]);
    if (kept) assert.match(again.reason, /other results than the pass recorded for C1/, label);
    else assert.equal(again.action, 'closed', JSON.stringify(again));
  }
  fs.rmSync(path.join(f.dir(f.heads.B), 'task-report.json'));
  const touched = { ...expected, recheck: { ...expected.recheck, live: [{ id: 'C1', reason: 'the fix touched it' }] } };
  assert.throws(() => f.check(live, touched), /C1 must be checked live/);
  for (const [extra, message] of [[{ closedBy: 'invalid' }, /C1 must be checked live/], [{ closedBy: 'certificate' }, /carry from its report/],
    [{ key: { ...progress.key, recipe: '0'.repeat(64) } }, /recipe changed/], [{ issue: 'EXAMPLE-9' }, /previous progress must be/]]) {
    write(extra); assert.throws(() => f.check(live, expected), message);
  }
});

test('MONO-1135: a recheck carries only what the previous build checked itself', t => {
  const f = recheckFixture(t);
  // B took C1 from A, saw C2 live and still fails C3.
  const certB = structuredClone(f.certB); certB.verdict = 'failed';
  certB.items[1] = { ...f.items[1], outcome: 'passed', evidence: [f.proof(f.heads.B, 'c2.cast')] };
  Object.assign(certB.items[2], { outcome: 'failed', reason: 'Still loses the draft' });
  f.save(f.heads.B, certB, f.expectedB);
  const expectedC = f.expectedFor(f.heads.C, { purpose: 'change', recheck: f.recheck(f.heads.B) });
  const c3 = { ...f.items[2], outcome: 'passed', evidence: [f.proof(f.heads.C, 'c3.cast')] };
  const certC = { ...f.certB, head: f.heads.C, items: [
    { ...f.items[0], outcome: 'passed', evidence: [f.proof(f.heads.C, 'c1.cast')] }, { ...certB.items[1], carriedFrom: f.heads.B }, c3] };
  const check = cert => validateQaCertificate(f.report(cert), expectedC);
  assert.equal(check(certC).verdict, 'passed');
  for (const head of [f.heads.A, f.heads.B])
    assert.throws(() => check({ ...certC, items: [{ ...f.certA.items[0], carriedFrom: head }, certC.items[1], c3] }), /C1 must be checked live/);
  // A pass started on B after its report leaves nothing to carry from that report.
  const laterB = path.join(f.dir(f.heads.B), 'task-progress.json');
  fs.writeFileSync(laterB, JSON.stringify({ pass: 2, closedAt: null }));
  assert.throws(() => check(certC), /C2 must be checked live/);
  fs.rmSync(laterB);
  // What B checked itself does not depend on A.
  fs.writeFileSync(path.join(f.dir(f.heads.A), 'task-progress.json'), JSON.stringify({ pass: 1, closedBy: 'invalid' }));
  assert.equal(check(certC).verdict, 'passed');
  fs.writeFileSync(path.join(f.dir(f.heads.B), 'task-progress.json'), JSON.stringify({ pass: 1, closedBy: 'invalid' }));
  assert.throws(() => check(certC), /C2 must be checked live/);
});

test('MONO-484 review: the previous pass keeps its own saved bindings and recipe fingerprint', t => {
  const f = recheckFixture(t);
  // A report relabelled ship/config cannot hide expectations saved as another mode, recipe, issue or head.
  for (const change of [{ mode: 'given-version' }, { recipeSource: 'file' }, { recipeSource: 'registry' },
    { issue: 'EXAMPLE-9' }, { head: f.heads.C }]) {
    f.save(f.heads.A, f.certA, { ...f.expectedA, ...change });
    assert.throws(() => f.check(), /previous expectations must be a ship pass/, JSON.stringify(change));
  }
  f.save(f.heads.A, f.certA, f.expectedA); assert.equal(f.check().verdict, 'passed');
  // The effective recipe must be the same on both heads.
  assert.throws(() => f.check(f.certB, { ...f.expectedB, recipeDigest: '0'.repeat(64) }), /recipe changed/);
  const { recipeDigest, ...noDigest } = f.expectedB;
  assert.throws(() => f.check(f.certB, noDigest), /recipe changed/);
});

test('MONO-484 review: a symlinked head folder cannot carry evidence from outside qa/<KEY>/', t => {
  const f = recheckFixture(t);
  const outside = path.join(f.root, 'elsewhere'); fs.renameSync(f.dir(f.heads.A), outside);
  fs.symlinkSync(outside, f.dir(f.heads.A));
  assert.throws(() => f.check(), /real folder inside qa/);
  fs.rmSync(f.dir(f.heads.A)); fs.renameSync(outside, f.dir(f.heads.A));
  assert.equal(f.check().verdict, 'passed');
});

// MONO-503: only blocking bugs hold merge; successor bugs are listed for new issues.
test('MONO-503 successor bugs do not hold the green verdict and are listed', t => {
  const f = recheckFixture(t);
  // C2 (heuristic) fails on A as a mockup delta: a successor bug next to the blocking C3.
  const certA = structuredClone(f.certA);
  Object.assign(certA.items[1], { outcome: 'failed', reason: 'Hint is 4px lower than the mockup' });
  certA.bugs = [{ id: 'B1', class: 'blocking', why: 'acceptance', item: 'C3', summary: 'Draft is lost after save' },
    { id: 'B2', class: 'successor', item: 'C2', summary: 'Hint offset against the mockup' }];
  const checkA = cert => validateQaCertificate(f.report(cert), f.expectedA);
  assert.equal(checkA(certA).verdict, 'failed');
  assert.throws(() => checkA({ ...certA, verdict: 'passed' }), /green verdict has a blocking bug/);
  // Without the blocking bug and with C3 green, the successor alone cannot hold the verdict.
  const green = structuredClone(certA); green.bugs = [certA.bugs[1]];
  green.items[2] = { ...f.items[2], outcome: 'passed', evidence: [f.proof(f.heads.A, 'c3-ok.cast')] };
  assert.throws(() => checkA(green), /successor bugs alone cannot hold/);
  green.verdict = 'passed';
  const result = checkA(green);
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(result.successors.map(({ found, ...bug }) => bug), [{ ...certA.bugs[1], head: f.heads.A }]);
  assert.deepEqual(result.successors[0].found, { expected: 'Empty list shows a hint', actual: 'Hint is 4px lower than the mockup', evidence: certA.items[1].evidence });
  // A failed item without any bug still holds; an acceptance item cannot be a successor.
  assert.throws(() => checkA({ ...green, bugs: [] }), /green verdict/);
  const acceptance = structuredClone(green);
  acceptance.items[0] = { ...f.items[0], outcome: 'failed', reason: 'Accepts invalid input', evidence: [] };
  acceptance.bugs.push({ id: 'B3', class: 'successor', item: 'C1', summary: 'Invalid input accepted' });
  assert.throws(() => checkA(acceptance), /failed acceptance item C1 is a blocking bug/);
});

test('MONO-503 a blocking bug names its class, why and the failed item it breaks', t => {
  const f = recheckFixture(t);
  const check = bugs => validateQaCertificate(f.report({ ...f.certA, bugs }), f.expectedA);
  const bug = { id: 'B1', class: 'blocking', why: 'acceptance', item: 'C3', summary: 'Draft is lost after save' };
  assert.equal(check([bug]).verdict, 'failed');
  const { item, ...noItem } = bug;
  assert.throws(() => check([noItem]), /must name the failed item it breaks/);
  assert.throws(() => check([{ ...bug, item: 'C1' }]), /must name the failed item it breaks/);
  assert.throws(() => check([{ ...bug, item: 'C9' }]), /unknown item/);
  assert.throws(() => check([{ ...bug, why: undefined }]), /requires why/);
  assert.throws(() => check([{ ...bug, class: undefined }]), /class blocking or successor/);
  assert.throws(() => check([{ ...bug, summary: '' }]), /unique id and summary/);
  assert.throws(() => check([bug, bug]), /unique id/);
  // Data, security and crash bugs may stand without an item.
  assert.equal(check([{ id: 'B1', class: 'blocking', why: 'crash', summary: 'App closes on save' }]).verdict, 'failed');
});

test('MONO-503 a regression of an item that passed on the previous head is blocking', t => {
  const f = recheckFixture(t);
  // B checks C2 live (touched) and it now fails although it passed on A.
  const expected = structuredClone(f.expectedB); expected.recheck.live = [{ id: 'C2', reason: 'Fix touched the empty state' }];
  const cert = structuredClone(f.certB);
  cert.items[1] = { ...f.items[1], outcome: 'failed', reason: 'Hint disappeared', evidence: [f.proof(f.heads.B, 'c2.cast')] };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint disappeared' }];
  assert.throws(() => f.check(cert, expected), /C2 passed on the previous head: regression/);
  cert.verdict = 'failed'; cert.bugs[0] = { ...cert.bugs[0], class: 'blocking', why: 'regression' };
  assert.equal(f.check(cert, expected).verdict, 'failed');
});

test('MONO-503 from the second pass the recheck block or a recorded full-pass reason is mandatory', t => {
  const f = recheckFixture(t);
  const full = structuredClone(f.certB);
  full.items = f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  const { recheck, ...plain } = f.expectedB;
  // Head A is on disk: a full pass on B without a reason is refused, by the folder layout and at the gate.
  assert.throws(() => f.check(full, plain), /second pass on this task requires a recheck block or fullPass.reason/);
  assert.throws(() => validateQaCertificate(f.report(full), plain, { taskDir: path.join(f.root, 'qa', f.issue) }), /second pass/);
  assert.equal(f.check(full, { ...plain, fullPass: { reason: 'Fix rewrote the shared navigation' } }).verdict, 'passed');
  assert.throws(() => f.check(full, { ...plain, fullPass: {} }), /fullPass requires a reason/);
  assert.throws(() => f.check(f.certB, { ...f.expectedB, fullPass: { reason: 'x' } }), /exclude each other/);
  // The first pass on a task needs neither; release and acceptance stay full by purpose.
  assert.equal(validateQaCertificate(f.report(f.certA), f.expectedA).verdict, 'failed');
  assert.equal(f.check(full, { ...plain, purpose: 'release' }).verdict, 'passed');
  // The recheck names a short smoke set, run live.
  assert.throws(() => f.check(f.certB, { ...f.expectedB, recheck: { ...f.expectedB.recheck, smoke: [] } }), /smoke/);
  assert.throws(() => f.check(f.certB, { ...f.expectedB, recheck: { ...f.expectedB.recheck, smoke: ['C1'] } }), /C1 must be checked live/);
  // The final full list runs once per task.
  const finalPass = { ...plain, fullPass: { reason: 'Final gate before merge', final: true } };
  assert.equal(f.check(full, finalPass).verdict, 'passed');
  f.save(f.heads.B, full, finalPass);
  const fullC = { ...full, head: f.heads.C, items: f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.C, `${item.id}.cast`)] })) };
  const finalC = f.expectedFor(f.heads.C, { purpose: 'change', fullPass: { reason: 'Final gate again', final: true } });
  assert.throws(() => validateQaCertificate(f.report(fullC), finalC), /final full pass already ran/);
});

test('MONO-503 successors found on an earlier head stay listed through a green recheck', t => {
  const f = recheckFixture(t);
  // A: C3 blocking, C2 a successor (mockup delta) and one more successor without an item.
  const certA = structuredClone(f.certA);
  Object.assign(certA.items[1], { outcome: 'failed', reason: 'Hint offset' });
  certA.bugs = [{ id: 'B1', class: 'blocking', why: 'acceptance', item: 'C3', summary: 'Draft is lost after save' },
    { id: 'B2', class: 'successor', item: 'C2', summary: 'Hint offset against the mockup' },
    { id: 'B3', class: 'successor', summary: 'Tooltip typo' }];
  f.save(f.heads.A, certA, f.expectedA);
  // B: C3 fixed live, C2 still off (failed A, so live again) and repeated; nothing else found.
  const certB = structuredClone(f.certB);
  certB.items[1] = { ...f.items[1], outcome: 'failed', reason: 'Hint offset', evidence: [f.proof(f.heads.B, 'c2.cast')] };
  certB.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint offset against the mockup' }];
  const listed = f.check(certB).successors;
  assert.deepEqual(listed.map(bug => [bug.summary, bug.head]),
    [['Tooltip typo', f.heads.A], ['Hint offset against the mockup', f.heads.B]]);
  // If C2 passes live on B, its successor is gone; the item-less one stays.
  const fixed = structuredClone(f.certB);
  fixed.items[1] = { ...f.items[1], outcome: 'passed', evidence: [f.proof(f.heads.B, 'c2-ok.cast')] };
  assert.deepEqual(f.check(fixed).successors.map(bug => bug.summary), ['Tooltip typo']);
});

test('MONO-503 review: a full second pass cannot label a regression a successor', t => {
  const f = recheckFixture(t);
  // C2 passed on A; a full pass on B (recorded reason) finds it failing and calls it a successor.
  const { recheck, ...plain } = f.expectedB;
  const expected = { ...plain, fullPass: { reason: 'Fix rewrote the shared navigation' } };
  const cert = structuredClone(f.certB);
  cert.items = f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  cert.items[1] = { ...f.items[1], outcome: 'failed', reason: 'Hint disappeared', evidence: [f.proof(f.heads.B, 'c2.cast')] };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint disappeared' }];
  assert.throws(() => f.check(cert, expected), /C2 passed on the previous head: regression/);
  cert.verdict = 'failed'; cert.bugs[0] = { ...cert.bugs[0], class: 'blocking', why: 'regression' };
  assert.equal(f.check(cert, expected).verdict, 'failed');
});

test('MONO-503 review: a successor bug cannot carry a blocking reason', t => {
  const f = recheckFixture(t);
  const certA = structuredClone(f.certA);
  certA.items[2] = { ...f.items[2], outcome: 'passed', evidence: [f.proof(f.heads.A, 'c3-ok.cast')] };
  certA.verdict = 'passed';
  for (const why of ['crash', 'data', 'security', 'regression', 'acceptance']) {
    certA.bugs = [{ id: 'B1', class: 'successor', why, summary: 'App closes on save' }];
    assert.throws(() => validateQaCertificate(f.report(certA), f.expectedA), /is a blocking bug, not a successor/, why);
  }
  certA.bugs = [{ id: 'B1', class: 'successor', summary: 'Tooltip typo' }];
  assert.equal(validateQaCertificate(f.report(certA), f.expectedA).verdict, 'passed');
});

test('MONO-503 review 2: a full second pass keeps an earlier item-less successor until resolved', t => {
  const f = recheckFixture(t);
  const certA = structuredClone(f.certA);
  certA.bugs = [{ id: 'B1', class: 'blocking', why: 'acceptance', item: 'C3', summary: 'Draft is lost after save' },
    { id: 'B2', class: 'successor', summary: 'Tooltip typo' }];
  f.save(f.heads.A, certA, f.expectedA);
  const { recheck, ...plain } = f.expectedB;
  const expected = { ...plain, fullPass: { reason: 'Fix rewrote the shared navigation' } };
  const full = structuredClone(f.certB);
  full.items = f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  assert.deepEqual(f.check(full, expected).successors.map(bug => [bug.id, bug.summary, bug.head]),
    [['B2', 'Tooltip typo', f.heads.A]]);
  assert.deepEqual(f.check({ ...full, resolved: [{ head: f.heads.A, id: 'B2' }] }, expected).successors, []);
});

test('MONO-503 review 2: a changed expectation under the same id is not a regression baseline', t => {
  const f = recheckFixture(t);
  // C2 passed on A with its old text; B rewrites C2 and the new expectation fails as a successor.
  const { recheck, ...plain } = f.expectedB;
  const expected = { ...structuredClone(plain), fullPass: { reason: 'Fix rewrote the shared navigation' } };
  expected.expectedItems[1].expectation = 'Empty list shows a hint with a link';
  const cert = structuredClone(f.certB);
  cert.items = expected.expectedItems.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  cert.items[1] = { ...expected.expectedItems[1], outcome: 'failed', reason: 'No link', evidence: [f.proof(f.heads.B, 'c2.cast')] };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint has no link' }];
  assert.equal(f.check(cert, expected).verdict, 'passed');
});

// MONO-520: mockup items carry artboard, mode and kind; look never holds, the four lists reach the gate.
function kindFixture(t, name) {
  const data = JSON.parse(fs.readFileSync(new URL(`./fixtures/qa-kinds/${name}.json`, import.meta.url)));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-kinds-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-7', head = 'a'.repeat(40), base = 'b'.repeat(40), dir = path.join(root, 'qa', issue, head);
  const abs = name => { const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, `evidence ${name}`); return file; };
  const expected = { scope: 'task', issue, head, base, kind: 'behavior', mode: 'ship', recipeSource: 'config', evidenceRoot: dir,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: #1`, ...structuredClone(data.expected) };
  const cert = { scope: 'task', issue, head, base, mode: 'ship', recipeSource: 'config', gateEligible: true, kind: 'behavior',
    ...structuredClone(data.certificate) };
  for (const item of cert.items) item.evidence = item.evidence.map(abs);
  const report = c => ({ certificate: QA_MARKER + '\n' + JSON.stringify(c) });
  const check = (c = cert, e = expected) => validateQaCertificate(report(c), e);
  const item = (c, id) => c.items.find(entry => entry.id === id);
  return { data, expected, cert, check, abs, dir, root, issue, head, base, report, item };
}
const ids = rows => rows.map(row => row.item);

test('MONO-520 pass 5 with kind: the glyph goes to polish, active count 0 passed, the clean variant holds', t => {
  const f = kindFixture(t, 'pass5-kind');
  const result = f.check();
  assert.equal(result.verdict, 'failed');
  const lists = qaLists(result);
  assert.deepEqual(ids(lists.polish), ['L04']);
  assert.equal(lists.polish[0].artboard, 'artboard-04'); assert.match(lists.polish[0].actual, /glyph/);
  assert.ok(ids(lists.passed).includes('V04'));
  assert.deepEqual(ids(lists.holding), ['S04']);
  assert.deepEqual(lists.separate.map(row => row.bug), ['S1']);
  assert.deepEqual(lists.standGap, []);
  // Without the unreached clean variant the same pass is green: the glyph alone never holds.
  const green = structuredClone(f.cert); green.verdict = 'passed';
  Object.assign(f.item(green, 'S04'), { outcome: 'passed', evidence: [f.abs('pass5/s04-ok.png')] }); delete f.item(green, 'S04').reason;
  assert.equal(f.check(green).verdict, 'passed');
  assert.throws(() => f.check({ ...f.cert, verdict: 'passed' }), /green verdict/);
});

test('MONO-520 U9: the same pass without kind keeps the old failed verdict', t => {
  const f = kindFixture(t, 'pass5-legacy');
  const result = f.check();
  assert.equal(result.verdict, 'failed');
  const lists = qaLists(result);
  assert.deepEqual(lists.holding.map(row => [row.item, row.bug]), [['D04', 'B1']]);
  assert.deepEqual(lists.polish, []);
  assert.equal(lists.passed.length, f.cert.items.length - 1);
  assert.throws(() => f.check({ ...f.cert, verdict: 'passed' }), /green verdict/);
  // Old rules: a successor cannot cover a failed design item that is a task criterion.
  const relabelled = structuredClone(f.cert); relabelled.verdict = 'passed';
  relabelled.bugs = [{ id: 'B1', class: 'successor', item: 'D04', summary: 'glyph' }];
  assert.throws(() => f.check(relabelled), /failed acceptance item D04 is a blocking bug/);
});

test('MONO-520 AE4: a stand gap on the empty look is listed, balance and top-up hold', t => {
  const f = kindFixture(t, 'ae4');
  const result = f.check();
  assert.equal(result.verdict, 'unverified');
  const lists = qaLists(result);
  assert.deepEqual(ids(lists.standGap), ['L-EMPTY']);
  assert.match(lists.standGap[0].actual, /no permitted way/);
  assert.deepEqual(ids(lists.holding).sort(), ['A-TOPUP', 'V-BALANCE']);
  assert.throws(() => f.check({ ...f.cert, verdict: 'passed' }), /green verdict/);
  // Only the look stand gap left: green, merged with a mark.
  const green = structuredClone(f.cert); green.verdict = 'passed';
  for (const id of ['V-BALANCE', 'A-TOPUP']) {
    Object.assign(f.item(green, id), { outcome: 'passed', evidence: [f.abs(`ae4/${id}.cast`)] }); delete f.item(green, id).reason;
  }
  assert.equal(f.check(green).verdict, 'passed');
  assert.deepEqual(ids(qaLists(f.check(green)).standGap), ['L-EMPTY']);
  // A stand gap alone cannot keep the verdict unverified: the pass is green with a mark.
  assert.throws(() => f.check({ ...green, verdict: 'unverified' }), /verdict unverified needs a holding item/);
});

test('MONO-520 standGap only on an unverified look or state with evidence', t => {
  const f = kindFixture(t, 'ae4');
  for (const id of ['V-BALANCE', 'A-TOPUP', 'T1']) {
    const bad = structuredClone(f.cert);
    Object.assign(f.item(bad, id), { outcome: 'unverified', standGap: true, reason: 'no way', evidence: [f.abs('ae4/recipe.md')] });
    assert.throws(() => f.check(bad), /standGap only/, id);
  }
  let bad = structuredClone(f.cert); f.item(bad, 'L-EMPTY').evidence = [];
  assert.throws(() => f.check(bad), /standGap only/);
  bad = structuredClone(f.cert); Object.assign(f.item(bad, 'L-EMPTY'), { outcome: 'passed' });
  assert.throws(() => f.check(bad), /standGap only/);
  bad = structuredClone(f.cert); f.item(bad, 'L-EMPTY').standGap = 'yes';
  assert.throws(() => f.check(bad), /standGap only/);
  // A state the recipe cannot reach is a stand gap too.
  const state = structuredClone(f.expected); state.expectedItems[0].kind = 'state'; state.taskCriteria.push('L-EMPTY');
  assert.equal(f.check(f.cert, state).verdict, 'unverified');
});

test('MONO-520 empty feed stand gap merges with a mark; search is checked on its artboard', t => {
  const f = kindFixture(t, 'feed-stand-gap');
  const result = f.check();
  assert.equal(result.verdict, 'passed');
  const lists = qaLists(result);
  assert.deepEqual(ids(lists.standGap), ['L-FEED']);
  assert.match(lists.standGap[0].actual, /up, run, reset and down/);
  const search = lists.passed.find(row => row.item === 'A-SEARCH');
  assert.equal(search.artboard, 'artboard-05'); assert.equal(search.kind, 'action');
  assert.equal(f.expected.expectedItems.some(item => /filter/i.test(item.expectation)), false);
  assert.deepEqual([lists.holding, lists.polish], [[], []]);
});

test('MONO-520 AE2: a named chart height holds as a task item, label padding goes to polish', t => {
  const f = kindFixture(t, 'ae2-chart');
  const lists = qaLists(f.check());
  assert.deepEqual(lists.holding.map(row => [row.item, row.bug, row.artboard]), [['T-CHART', 'B1', 'artboard-07']]);
  assert.deepEqual(lists.polish.map(row => [row.item, row.bug, row.artboard]), [['L07', 'R1', 'artboard-07']]);
  // The named height is a task criterion, not a look: it cannot be moved to polish.
  const moved = structuredClone(f.cert); moved.bugs[0] = { id: 'B1', class: 'successor', why: 'visual', item: 'T-CHART', summary: 'height' };
  assert.throws(() => f.check(moved), /failed acceptance item T-CHART is a blocking bug/);
});

test('MONO-520 kinded expectations: look outside taskCriteria, action, value and state inside, artboard and mode named', t => {
  const f = kindFixture(t, 'pass5-kind');
  assert.throws(() => f.check(f.cert, { ...f.expected, taskCriteria: [...f.expected.taskCriteria, 'L01'] }), /look item L01 cannot be in taskCriteria/);
  for (const id of ['V04', 'S04'])
    assert.throws(() => f.check(f.cert, { ...f.expected, taskCriteria: f.expected.taskCriteria.filter(key => key !== id) }), new RegExp(`${id} must be in taskCriteria`));
  for (const change of [{ kind: 'shape' }, { artboard: '' }, { mode: undefined }]) {
    const bad = structuredClone(f.expected); Object.assign(bad.expectedItems[0], change);
    assert.throws(() => f.check(f.cert, bad), /requires kind look, action, value or state with artboard and mode/);
  }
  // A certificate may echo the marks but never change them.
  const echoed = structuredClone(f.cert); Object.assign(f.item(echoed, 'L01'), { kind: 'look', artboard: 'artboard-01' });
  assert.equal(f.check(echoed).verdict, 'failed');
  f.item(echoed, 'L01').artboard = 'artboard-02';
  assert.throws(() => f.check(echoed), /changed\/mismatch/);
});

test('MONO-520 a look fails only as a visual successor; it never holds as acceptance or regression', t => {
  const f = kindFixture(t, 'pass5-kind');
  const bugs = (...list) => ({ ...f.cert, bugs: list });
  assert.throws(() => f.check(bugs({ id: 'R1', class: 'successor', item: 'L04', summary: 'glyph' })), /requires why visual/);
  assert.throws(() => f.check(bugs({ id: 'R1', class: 'blocking', why: 'acceptance', item: 'L04', summary: 'glyph' })), /cannot hold as acceptance/);
  assert.throws(() => f.check(bugs({ id: 'R1', class: 'successor', why: 'visual', item: 'V04', summary: 'x' })), /why visual must be a successor on a look item/);
  // An unmarked item keeps the old rules next to marked ones.
  const heuristic = bugs(f.cert.bugs[0], { id: 'R2', class: 'successor', why: 'visual', item: 'X-AXXL', summary: 'x' });
  assert.equal(f.check(heuristic).verdict, 'failed');
  // A failed look always comes with its visual remark, whatever its source.
  assert.throws(() => f.check(bugs()), /failed look item L04 requires a visual remark/);
  const acceptance = structuredClone(f.expected); acceptance.expectedItems.find(item => item.id === 'L04').source = 'acceptance';
  const relabelled = structuredClone(f.cert); f.item(relabelled, 'L04').source = 'acceptance';
  assert.deepEqual(ids(qaLists(f.check(relabelled, acceptance)).polish), ['L04']);
  // Old certificates without kind keep any successor why, visual included.
  const legacy = kindFixture(t, 'pass5-legacy');
  const old = structuredClone(legacy.cert); old.bugs[1].why = 'visual';
  assert.equal(legacy.check(old).verdict, 'failed');
});

test('MONO-520 a look that matched on the previous head and now fails is a remark, an action is still a regression', t => {
  const f = kindFixture(t, 'pass5-kind');
  // Previous head: everything green, the glyph included.
  const prev = 'c'.repeat(40), prevDir = path.join(f.root, 'qa', f.issue, prev);
  fs.mkdirSync(prevDir, { recursive: true });
  const old = structuredClone(f.cert); Object.assign(old, { head: prev, verdict: 'passed', bugs: [] });
  for (const item of old.items) { item.outcome = 'passed'; delete item.reason; }
  fs.writeFileSync(path.join(prevDir, 'task-report.json'), JSON.stringify(f.report(old)));
  fs.writeFileSync(path.join(prevDir, 'task-expected.json'), JSON.stringify({ ...f.expected, head: prev }));
  const expected = { ...f.expected, fullPass: { reason: 'Fix touched the shared empty state' } };
  const green = structuredClone(f.cert); green.verdict = 'passed';
  Object.assign(f.item(green, 'S04'), { outcome: 'passed', evidence: [f.abs('pass5/s04-ok.png')] }); delete f.item(green, 'S04').reason;
  assert.equal(f.check(green, expected).verdict, 'passed');
  // A heuristic item that passed before cannot fail as a successor: that is still a regression.
  const heuristic = structuredClone(green);
  Object.assign(f.item(heuristic, 'H-NAV'), { outcome: 'failed', reason: 'deck does not close' });
  heuristic.bugs.push({ id: 'R2', class: 'successor', item: 'H-NAV', summary: 'deck does not close' });
  assert.throws(() => f.check(heuristic, expected), /H-NAV passed on the previous head: regression/);
});

test('MONO-520 carry-over compares artboard, mode and kind of the item', t => {
  const f = recheckFixture(t);
  const marked = structuredClone(f.expectedB);
  Object.assign(marked.expectedItems[1], { kind: 'look', artboard: 'artboard-02', mode: 'light' });
  assert.throws(() => f.check(f.certB, marked), /C2 must be checked live/);
  // Marked the same on both heads, C2 carries.
  const expectedA = structuredClone(f.expectedA); Object.assign(expectedA.expectedItems[1], marked.expectedItems[1]);
  f.save(f.heads.A, f.certA, expectedA);
  assert.equal(f.check(f.certB, marked).verdict, 'passed');
  marked.expectedItems[1].mode = 'dark';
  assert.throws(() => f.check(f.certB, marked), /C2 must be checked live/);
});

test('MONO-520 every open remark handed to the pass gets an outcome', t => {
  const f = kindFixture(t, 'pass5-kind');
  const remark = { id: 'RM-1', item: 'L05', artboard: 'artboard-05', mode: 'light', expected: 'No error line',
    actual: 'An extra error line', head: 'c'.repeat(40), evidence: [] };
  const expected = { ...f.expected, remarks: [remark] };
  assert.throws(() => f.check(f.cert, expected), /open remark RM-1 has no outcome/);
  const withOutcome = outcome => ({ ...f.cert, remarks: [{ id: 'RM-1', ...outcome }] });
  let lists = qaLists(f.check(withOutcome({ outcome: 'not-rechecked' }), expected));
  assert.deepEqual(lists.polish.map(row => [row.item, row.remark ?? row.bug, row.head]), [['L04', 'R1', f.head], ['L05', 'RM-1', 'c'.repeat(40)]]);
  lists = qaLists(f.check(withOutcome({ outcome: 'repeated', evidence: [f.abs('pass5/rm-1.png')] }), expected));
  assert.equal(lists.polish.at(-1).head, f.head);
  // Repeated without fresh evidence keeps the build of the old proof.
  lists = qaLists(f.check(withOutcome({ outcome: 'repeated' }), expected));
  assert.deepEqual([lists.polish.at(-1).head, lists.polish.at(-1).seenOn], ['c'.repeat(40), f.head]);
  // A remark that names this pass's visual bug on its build is that row (MONO-529: by finding, not by item).
  const same = { ...f.expected, remarks: [{ ...remark, id: 'R1', item: 'L04', bug: 'R1', head: f.head }] };
  assert.deepEqual(qaLists(f.check({ ...f.cert, remarks: [{ id: 'R1', outcome: 'repeated' }] }, same)).polish.map(row => row.item), ['L04']);
  // Without the bug it names, a remark on the same item is another finding: two rows.
  const sameItem = { ...f.expected, remarks: [{ ...remark, id: 'R1', item: 'L04' }] };
  assert.deepEqual(qaLists(f.check({ ...f.cert, remarks: [{ id: 'R1', outcome: 'repeated' }] }, sameItem)).polish.map(row => row.item), ['L04', 'L04']);
  assert.throws(() => f.check(withOutcome({ outcome: 'closed' }), expected), /closed remark RM-1 requires evidence/);
  lists = qaLists(f.check(withOutcome({ outcome: 'closed', evidence: [f.abs('pass5/rm-1-ok.png')] }), expected));
  assert.deepEqual(ids(lists.polish), ['L04']);
  assert.throws(() => f.check(withOutcome({ outcome: 'gone' }), expected), /remark outcomes need/);
  assert.throws(() => f.check({ ...f.cert, remarks: [{ id: 'RM-9', outcome: 'not-rechecked' }] }, f.expected), /RM-9 was not handed/);
  assert.throws(() => f.check(f.cert, { ...f.expected, remarks: [remark, remark] }), /unique ids/);
  // A short certificate cannot drop open remarks.
  const short = { ...f.cert, kind: 'no-behavior', reason: 'Only text' }; delete short.items; delete short.bugs;
  assert.throws(() => f.check(short, { ...expected, kind: 'no-behavior' }), /open remarks and mockup items need a behavior pass/);
  // Mockup items never take the short form either.
  const shortKind = { ...f.cert, kind: 'no-behavior', reason: 'Only text' }; delete shortKind.items; delete shortKind.bugs;
  assert.throws(() => f.check(shortKind, { ...f.expected, kind: 'no-behavior' }), /mockup items need a behavior pass/);
  // Two remarks on one item stay two rows.
  const twice = { ...f.expected, remarks: [remark, { ...remark, id: 'RM-2' }] };
  const both = { ...f.cert, remarks: [{ id: 'RM-1', outcome: 'not-rechecked' }, { id: 'RM-2', outcome: 'not-rechecked' }] };
  assert.deepEqual(qaLists(f.check(both, twice)).polish.map(row => row.remark ?? row.bug), ['R1', 'RM-1', 'RM-2']);
});

test('MONO-520 lists of an old certificate are read as they are; carried rows name the source build', t => {
  const f = recheckFixture(t);
  const lists = qaLists(f.check());
  assert.deepEqual(ids(lists.passed), ['C1', 'C2', 'C3']);
  assert.deepEqual(lists.passed.slice(0, 2).map(row => [row.carriedFrom, row.basis, row.head]),
    [[f.heads.A, 'не задет правкой', f.heads.B], [f.heads.A, 'не задет правкой', f.heads.B]]);
  assert.deepEqual([lists.holding, lists.polish, lists.standGap, lists.separate], [[], [], [], []]);
  assert.deepEqual(qaLists(null), { passed: [], holding: [], polish: [], standGap: [], separate: [] });
});

test('MONO-520 review: an earlier visual remark keeps its own fields and takes this pass outcome', t => {
  const f = kindFixture(t, 'pass5-kind');
  // The glyph was found on an earlier build; this pass cannot reach the screen (stand gap), so the remark stays.
  const prev = 'c'.repeat(40), prevDir = path.join(f.root, 'qa', f.issue, prev);
  fs.mkdirSync(prevDir, { recursive: true });
  const old = structuredClone(f.cert); old.head = prev;
  const oldProof = path.join(prevDir, 'l04.png'); fs.writeFileSync(oldProof, 'old proof');
  f.item(old, 'L04').evidence = [oldProof];
  fs.writeFileSync(path.join(prevDir, 'task-report.json'), JSON.stringify(f.report(old)));
  fs.writeFileSync(path.join(prevDir, 'task-expected.json'), JSON.stringify({ ...f.expected, head: prev }));
  const cert = structuredClone(f.cert); cert.bugs = [f.cert.bugs[1]];
  Object.assign(f.item(cert, 'L04'), { outcome: 'unverified', standGap: true, reason: 'screen not reachable', evidence: [f.abs('pass5/recipe.md')] });
  const base = { ...f.expected, fullPass: { reason: 'Fix touched the shared empty state' } };
  const polish = (outcome, remarks) => qaLists(f.check({ ...cert, ...(outcome ? { remarks: [{ id: 'RM-1', ...outcome }] } : {}) },
    { ...base, ...(remarks ? { remarks } : {}) })).polish;
  // Saved fields of the earlier build, not the current item.
  const [row] = polish();
  assert.deepEqual([row.item, row.bug, row.head, row.artboard, row.mode, row.evidence], ['L04', 'R1', prev, 'artboard-04', 'light', [oldProof]]);
  assert.match(row.actual, /glyph differs/); assert.match(row.expected, /^Artboard 04/);
  // The host hands the same finding back as a remark: its outcome applies to that row.
  const remark = { id: 'RM-1', bug: 'R1', item: 'L04', artboard: 'artboard-04', mode: 'light', head: prev, expected: 'loop icon', actual: 'tab icon', evidence: [oldProof] };
  assert.deepEqual(polish({ outcome: 'closed', evidence: [f.abs('pass5/l04-ok.png')] }, [remark]), []);
  const repeated = polish({ outcome: 'repeated', evidence: [f.abs('pass5/l04-again.png')] }, [remark]);
  assert.deepEqual(repeated.map(entry => [entry.bug, entry.remark, entry.head, entry.seenOn, entry.evidence.length]), [['R1', 'RM-1', f.head, f.head, 1]]);
  const kept = polish({ outcome: 'not-rechecked' }, [remark]);
  assert.deepEqual(kept.map(entry => [entry.bug, entry.remark, entry.head]), [['R1', 'RM-1', prev]]);
  // Bug ids repeat across certificates: a remark R1 on another item is a different finding.
  const other = { ...remark, id: 'R1', bug: undefined, item: 'L05', artboard: 'artboard-05' };
  const both = qaLists(f.check({ ...cert, remarks: [{ id: 'R1', outcome: 'not-rechecked' }] }, { ...base, remarks: [other] })).polish;
  assert.deepEqual(both.map(entry => [entry.item, entry.bug ?? null, entry.remark ?? null]), [['L04', 'R1', null], ['L05', null, 'R1']]);
});

// MONO-522 (U8): the final pass of the polish task holds on look; main-final opens gates only for the polish closure.
const polishOf = f => {
  const expected = structuredClone(f.expected);
  expected.polish = true;
  expected.taskCriteria = [...new Set([...expected.taskCriteria, ...expected.expectedItems.filter(item => item.kind === 'look').map(item => item.id)])];
  return expected;
};
test('MONO-522 polish final pass: look is a task criterion and a failed look holds', t => {
  const f = kindFixture(t, 'pass5-kind');
  // The polish pass needs look in taskCriteria; the plain pass refuses it there.
  assert.throws(() => f.check(f.cert, { ...f.expected, polish: true }), /look item L01 must be in taskCriteria/);
  const expected = polishOf(f);
  // A visual remark cannot cover a look in the polish pass: the glyph holds as acceptance.
  assert.throws(() => f.check(f.cert, expected), /why visual must be a successor on a look item outside the polish task/);
  const holding = structuredClone(f.cert);
  holding.bugs = holding.bugs.map(bug => bug.item === 'L04' ? { ...bug, class: 'blocking', why: 'acceptance' } : bug);
  const lists = qaLists(f.check(holding, expected));
  assert.ok(ids(lists.holding).includes('L04'));
  assert.deepEqual(lists.polish, []);
  // A failed look without any bug is a failed task criterion: still holding.
  const bare = structuredClone(holding); bare.bugs = bare.bugs.filter(bug => bug.item !== 'L04');
  assert.ok(ids(qaLists(f.check(bare, expected)).holding).includes('L04'));
  // Green requires the look too.
  const green = structuredClone(bare); green.bugs = green.bugs.filter(bug => bug.class !== 'blocking'); green.verdict = 'passed';
  assert.throws(() => f.check(green, expected), /green verdict has a blocking bug, a failed or an unverified item/);
  assert.throws(() => f.check(f.cert, { ...expected, polish: 'yes' }), /polish must be a boolean/);
});

test('MONO-522 polish final pass repeats or closes every remark; a stand gap may stay with its reason', t => {
  const f = kindFixture(t, 'pass5-kind');
  const expected = polishOf(f);
  const remark = { id: 'EXAMPLE-3:RM-1', item: 'L05', artboard: 'artboard-05', mode: 'light', expected: 'No error line', actual: 'An extra error line', head: 'c'.repeat(40), evidence: [] };
  const gap = { id: 'EXAMPLE-3:stand:L09', item: 'L09', artboard: 'artboard-09', mode: 'light', expected: 'Empty feed', actual: null, head: 'c'.repeat(40), evidence: [], standGap: true };
  const cert = structuredClone(f.cert);
  cert.bugs = cert.bugs.map(bug => bug.item === 'L04' ? { ...bug, class: 'blocking', why: 'acceptance' } : bug);
  const run = outcomes => f.check({ ...cert, remarks: outcomes }, { ...expected, remarks: [remark, gap] });
  assert.throws(() => run([{ id: remark.id, outcome: 'not-rechecked' }, { id: gap.id, outcome: 'not-rechecked', reason: 'no seed for an empty feed' }]),
    /the polish pass must repeat or close remark EXAMPLE-3:RM-1/);
  assert.throws(() => run([{ id: remark.id, outcome: 'repeated' }, { id: gap.id, outcome: 'not-rechecked' }]), /stand gap with its reason/);
  assert.throws(() => run([{ id: remark.id, outcome: 'repeated' }]), /open remark EXAMPLE-3:stand:L09 has no outcome/);
  const lists = qaLists(run([{ id: remark.id, outcome: 'closed', evidence: [f.abs('polish/rm-1-ok.png')] }, { id: gap.id, outcome: 'not-rechecked', reason: 'no seed for an empty feed' }]));
  assert.deepEqual(lists.standGap.map(row => [row.remark, row.reason]), [[gap.id, 'no seed for an empty feed']]);
  assert.equal(lists.polish.some(row => row.remark === remark.id), false);
});

test('MONO-522 main-final opens gates only for the polish closure; given-version never does', t => {
  const f = fixture(t), check = f.check;
  // A polish pass carries look items of every artboard, task criteria there.
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const expected = { ...f.expected, expectedItems: [...f.expected.expectedItems, look], taskCriteria: ['C1', 'L1'] };
  const cert = { ...f.cert, items: [...f.cert.items, { id: 'L1', source: 'design', expectation: look.expectation, outcome: 'passed', evidence: [f.proof] }] };
  const mainFinal = { ...cert, mode: 'main-final', gateEligible: false };
  const plain = { ...expected, mode: 'main-final', shipCertificate: undefined };
  const bare = { ...f.expected, mode: 'main-final', shipCertificate: undefined }, bareCert = { ...f.cert, mode: 'main-final', gateEligible: false };
  assert.equal(check(bareCert, bare).gateEligible, false);
  assert.throws(() => check({ ...bareCert, gateEligible: true }, bare), /gateEligible mismatch/);
  // No ship certificate is read in main-final; the polish closure is eligible.
  assert.equal(check({ ...mainFinal, gateEligible: true }, { ...plain, polish: true }).gateEligible, true);
  assert.throws(() => check({ ...cert, mode: 'given-version', gateEligible: true }, { ...expected, mode: 'given-version', polish: true }), /gateEligible mismatch/);
  assert.equal(check({ ...cert, mode: 'given-version', gateEligible: false }, { ...expected, mode: 'given-version', polish: true }).gateEligible, false);
  // A file recipe never opens gates, main-final included.
  assert.throws(() => check({ ...mainFinal, gateEligible: true, recipeSource: 'file' }, { ...plain, polish: true, recipeSource: 'file' }), /gateEligible mismatch/);
});

test('MONO-522 review: a repeated remark holds the polish pass; the polish pass is never short or without looks', t => {
  const f = kindFixture(t, 'pass5-kind');
  const expected = polishOf(f);
  const remark = { id: 'EXAMPLE-3:RM-1', item: 'L05', artboard: 'artboard-05', mode: 'light', head: 'c'.repeat(40), evidence: [] };
  const green = structuredClone(f.cert);
  green.bugs = []; green.verdict = 'passed';
  for (const item of green.items) { item.outcome = 'passed'; delete item.reason; if (!item.evidence.length) item.evidence = [f.abs(`polish/${item.id}.png`)]; }
  const run = (outcome, verdict = 'passed') => f.check({ ...green, verdict, remarks: [{ id: remark.id, outcome, ...(outcome === 'closed' ? { evidence: [f.abs('polish/ok.png')] } : {}) }] },
    { ...expected, remarks: [remark] });
  assert.equal(run('closed').verdict, 'passed');
  assert.throws(() => run('repeated'), /repeated remark of the polish pass/);
  assert.equal(run('repeated', 'failed').verdict, 'failed');
  const short = { ...f.cert, kind: 'no-behavior', reason: 'Only text' }; delete short.items; delete short.bugs;
  assert.throws(() => f.check(short, { ...expected, kind: 'no-behavior' }), /polish pass needs a behavior pass with look items/);
});

test('MONO-522 advisor: the recheck of a polish task reads its earlier pass by the polish rules', t => {
  const f = recheckFixture(t);
  const look = { kind: 'look', artboard: 'artboard-02', mode: 'light' };
  const mark = expected => { const copy = structuredClone(expected); Object.assign(copy.expectedItems[1], look); copy.taskCriteria = ['C1', 'C2', 'C3']; return copy; };
  // Head A saved its expectations without the polish flag (the gate set it); B rechecks with it.
  f.save(f.heads.A, f.certA, mark(f.expectedA));
  const expectedB = { ...mark(f.expectedB), polish: true };
  assert.equal(f.check(f.certB, expectedB).verdict, 'passed');
});

// MONO-529: items without kind keep the rules of 0.58. The values asserted for kind-less inputs are the ones the
// v0.58.0 validator returns on the same inputs (checked against the tag when written; the tests need no tag).
test('MONO-529 finding 2: a kind-less item keeps 0.58 matching; the report may name its mode, carry ignores marks', t => {
  const { cert, expected, check } = fixture(t);
  Object.assign(cert.items[0], { mode: 'dark', artboard: 'artboard-01' });
  // v0.58.0: passed, gate eligible.
  assert.deepEqual([check().verdict, check().gateEligible], ['passed', true]);
  // With kind the marks in the report must still be those of the expectation.
  const kinded = structuredClone(expected); Object.assign(kinded.expectedItems[0], { kind: 'action', artboard: 'artboard-01', mode: 'light' });
  assert.throws(() => check(cert, kinded), /expectation text or source changed\/mismatch/);
  Object.assign(kinded.expectedItems[0], { mode: 'dark' }); assert.equal(check(cert, kinded).verdict, 'passed');
  // A recheck carries a kind-less item whose saved mode or artboard changed (v0.58.0: passed).
  const f = recheckFixture(t);
  const expectedA = structuredClone(f.expectedA); Object.assign(expectedA.expectedItems[1], { mode: 'light', artboard: 'artboard-02' });
  f.save(f.heads.A, f.certA, expectedA);
  assert.equal(f.check().verdict, 'passed');
});

test('MONO-529 review: malformed expectations beside an earlier report keep its history; a regression still holds as in 0.58', t => {
  const f = recheckFixture(t);
  const file = path.join(f.dir(f.heads.A), 'task-expected.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), expectedItems: {} }));
  const expected = f.expectedFor(f.heads.B, { purpose: 'change', fullPass: { reason: 'Fix rewrote the list' } });
  const cert = structuredClone(f.certB);
  cert.items = f.items.map(item => ({ ...item, outcome: 'passed', evidence: [f.proof(f.heads.B, `${item.id}.cast`)] }));
  cert.items[1] = { ...f.items[1], outcome: 'failed', reason: 'Hint disappeared', evidence: [f.proof(f.heads.B, 'c2-bad.cast')] };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint disappeared' }];
  // v0.58.0 rejects this successor: C2 passed on head A.
  assert.throws(() => f.check(cert, expected), /C2 passed on the previous head: regression/);
});

test('MONO-529 finding 3: a kind-less visual successor stays a separate task as in 0.58; with kind it goes to polish', t => {
  const { cert, expected, check, root } = fixture(t);
  const hint = { id: 'C2', source: 'heuristic', expectation: 'Empty list shows a hint' };
  expected.expectedItems.push(hint);
  const shot = path.join(root, 'hint.png'); fs.writeFileSync(shot, 'screenshot');
  cert.items.push({ ...hint, outcome: 'failed', reason: 'Hint is 4px lower', evidence: [shot] });
  cert.bugs = [{ id: 'B1', class: 'successor', why: 'visual', item: 'C2', summary: 'Hint offset' }];
  const old = check();
  // v0.58.0: passed with one successor, filed as its own Issue.
  assert.deepEqual([old.verdict, old.successors.length], ['passed', 1]);
  const lists = qaLists(old);
  assert.deepEqual([lists.polish.length, lists.separate.map(row => row.bug)], [0, ['B1']]);
  const kinded = structuredClone(expected);
  Object.assign(kinded.expectedItems[0], { kind: 'action', artboard: 'artboard-01', mode: 'light' });
  Object.assign(kinded.expectedItems[1], { kind: 'look', artboard: 'artboard-01', mode: 'light' });
  const fresh = qaLists(check(cert, kinded));
  assert.deepEqual([fresh.polish.map(row => row.bug), fresh.separate.length], [['B1'], 0]);
});

// MONO-529 finding 5: the screen check recorded a margin defect on look L04; the QA pass on the same SHA closes that
// remark and finds a wrong glyph on the same look. Closing one finding never erases the other.
test('MONO-529 finding 5: closing a remark removes only its own finding, not another on the same item and build', t => {
  const f = kindFixture(t, 'pass5-kind');
  const screen = { id: 'SC-L04', source: 'screen-check', item: 'L04', artboard: 'artboard-04', mode: 'light', kind: 'look',
    head: f.head, expected: 'Artboard 04 margins', actual: 'margin 12 instead of 16', evidence: [] };
  const run = (remarks, outcome, cert = f.cert) => qaLists(f.check({ ...cert, remarks: remarks.map(remark => ({ id: remark.id, ...outcome })) },
    { ...f.expected, remarks }));
  const closed = { outcome: 'closed', evidence: [f.abs('pass5/margin-ok.png')] };
  // The glyph bug R1 stays in «в доводку» with its evidence; the margin remark is closed.
  let lists = run([screen], closed);
  assert.deepEqual(lists.polish.map(row => [row.item, row.bug ?? null, row.remark ?? null]), [['L04', 'R1', null]]);
  assert.match(lists.polish[0].actual, /glyph/);
  // Repeated, the margin remark is a row of its own beside the glyph.
  lists = run([screen], { outcome: 'repeated', evidence: [f.abs('pass5/margin-again.png')] });
  assert.deepEqual(lists.polish.map(row => [row.item, row.bug ?? null, row.remark ?? null]), [['L04', 'R1', null], ['L04', null, 'SC-L04']]);
  // A remark of an earlier pass on this build names its bug and pass: bug ids repeat across passes, so R1 of pass 1
  // closed leaves R1 of this pass 2; the remark of this very finding (pass 2) removes it.
  const cert = { ...f.cert, pass: 2 };
  const earlier = { id: 'V-p1-R1', source: 'qa', bug: 'R1', scope: 'task', pass: 1, item: 'L04', head: f.head, evidence: [] };
  assert.deepEqual(run([earlier], closed, cert).polish.map(row => [row.bug, row.pass]), [['R1', 2]]);
  assert.deepEqual(run([{ ...earlier, id: 'V-p2-R1', pass: 2 }], closed, cert).polish, []);
  // A project-pass remark never applies to a task pass row with the same bug id.
  assert.deepEqual(run([{ ...earlier, scope: 'project', pass: 2 }], closed, cert).polish.map(row => row.bug), ['R1']);
});

// MONO-529 review round 1 (Codex): bug ids repeat across passes of one build. A successor carried from an earlier head
// keeps the pass that found it, so closing the remark of another pass (same id, same head) never removes it.
test('MONO-529 review: a carried successor keeps its pass; a remark of another pass on that head does not close it', t => {
  const f = kindFixture(t, 'pass5-kind');
  const prev = 'c'.repeat(40), prevDir = path.join(f.root, 'qa', f.issue, prev);
  fs.mkdirSync(prevDir, { recursive: true });
  const old = structuredClone(f.cert); old.head = prev; old.pass = 2;
  const oldProof = path.join(prevDir, 'l04.png'); fs.writeFileSync(oldProof, 'old proof');
  f.item(old, 'L04').evidence = [oldProof];
  fs.writeFileSync(path.join(prevDir, 'task-report.json'), JSON.stringify(f.report(old)));
  fs.writeFileSync(path.join(prevDir, 'task-expected.json'), JSON.stringify({ ...f.expected, head: prev }));
  const cert = structuredClone(f.cert); cert.bugs = [f.cert.bugs[1]];
  Object.assign(f.item(cert, 'L04'), { outcome: 'unverified', standGap: true, reason: 'screen not reachable', evidence: [f.abs('pass5/recipe.md')] });
  const base = { ...f.expected, fullPass: { reason: 'Fix touched the shared empty state' } };
  const run = remark => qaLists(f.check({ ...cert, remarks: [{ id: remark.id, outcome: 'closed', evidence: [f.abs('pass5/ok.png')] }] },
    { ...base, remarks: [remark] })).polish;
  const pass1 = { id: 'V-p1-R1', source: 'qa', bug: 'R1', scope: 'task', pass: 1, item: 'L04', head: prev, evidence: [] };
  assert.deepEqual(run(pass1).map(row => [row.bug, row.head, row.pass]), [['R1', prev, 2]]);
  assert.deepEqual(run({ ...pass1, id: 'V-p2-R1', pass: 2 }), []);
});

// MONO-529 review round 2 (Codex): a ledger remark written before `bug` existed still names its finding by its id.
test('MONO-529 review 2: a remark without bug fields is matched by its certificate remark id', t => {
  const f = kindFixture(t, 'pass5-kind');
  const cert = { ...f.cert, pass: 2 };
  const legacy = { id: `V-${f.head.slice(0, 12)}-p2-R1`, source: 'qa', item: 'L04', head: f.head, evidence: [] };
  const run = remark => qaLists(f.check({ ...cert, remarks: [{ id: remark.id, outcome: 'closed', evidence: [f.abs('pass5/ok.png')] }] },
    { ...f.expected, remarks: [remark] })).polish;
  assert.deepEqual(run(legacy), []);
  assert.deepEqual(run({ ...legacy, id: `V-${f.head.slice(0, 12)}-p1-R1` }).map(row => row.bug), ['R1']);
  assert.deepEqual(run({ ...legacy, item: 'L05' }).map(row => row.bug), ['R1'], 'another item is another finding');
});

test('MONO-1132 ship mode accepts canonical Ship binding without legacy certificate and rejects foreign repo/PR/prReport mismatch', t => {
  const { cert, expected, check } = fixture(t);
  const { shipCertificate: _omitted, ...withoutCert } = expected;
  const goodShip = { issue: expected.issue, head: expected.head, pr: 42, repo: 'acme/app' };
  const matchingPrReport = { repo: 'acme/app', pr: 42, head: expected.head, issue: expected.issue };
  assert.equal(check(cert, { ...withoutCert, ship: goodShip }).verdict, 'passed');
  assert.equal(check(cert, { ...withoutCert, pr: 42, repo: 'acme/app', prReport: matchingPrReport }).verdict, 'passed');
  assert.equal(validateQaCertificate({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }, { ...withoutCert, ship: goodShip }, { ship: goodShip, requireShip: true }).verdict, 'passed');
  // Mismatched prReport.pr or prReport.repo rejected.
  assert.throws(() => check(cert, { ...withoutCert, pr: 42, repo: 'acme/app', prReport: { ...matchingPrReport, pr: 99 } }), /PR number mismatch/);
  assert.throws(() => check(cert, { ...withoutCert, pr: 42, repo: 'acme/app', prReport: { ...matchingPrReport, repo: 'other/repo' } }), /repository mismatch/);
  // Mismatched head or issue rejected.
  assert.throws(() => check(cert, { ...withoutCert, shipReport: { issue: expected.issue, head: 'f'.repeat(40), pr: 42 } }), /head mismatch/);
  assert.throws(() => check(cert, { ...withoutCert, shipReport: { issue: 'EXAMPLE-99', head: expected.head, pr: 42 } }), /issue mismatch/);
  // Foreign incoming repo or PR never overwrites saved binding.
  assert.throws(() => validateQaCertificate({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }, { ...withoutCert, ship: goodShip }, { ship: { ...goodShip, pr: 99 }, requireShip: true }), /PR number mismatch/);
  assert.throws(() => validateQaCertificate({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }, { ...withoutCert, ship: goodShip }, { ship: { ...goodShip, repo: 'other/repo' }, requireShip: true }), /repository mismatch/);
  assert.throws(() => check(cert, withoutCert), /green ship report/);
});

test('MONO-1132 round 2: shipBinding normalizes repo case/.git/URLs, parses PR number/#N/URL with repo check, and preserves original spelling', t => {
  const { cert, expected, check } = fixture(t);
  const { shipCertificate: _omitted, ...withoutCert } = expected;
  const issue = expected.issue, head = expected.head;

  // Repo normalization: case-insensitive, trailing .git, GitHub HTTPS/SSH URLs, preserving original spelling in returned binding.
  for (const variant of [
    'acme/app',
    'ACME/App',
    'acme/app.git',
    'ACME/App.git',
    'https://github.com/acme/app',
    'https://github.com/ACME/App.git',
    'https://github.com/acme/app.git/',
    'git@github.com:acme/app.git',
    'ssh://git@github.com/ACME/App.git',
  ]) {
    const bound = shipBinding({ issue, head, pr: 42, repo: variant }, 'ACME/App');
    assert.deepEqual(bound, { repo: 'ACME/App', pr: 42, head }, `repo variant ${variant}`);
  }
  assert.equal(shipBinding({ issue, head, pr: 42, repo: 'ACME/App' }).repo, 'ACME/App', 'preserves original spelling without expected repo');
  assert.equal(shipBinding({ issue, head, pr: 'https://github.com/acme/app/pull/42', repo: 'ACME/App' }).repo, 'ACME/App', 'explicit repo spelling wins over URL spelling');
  assert.equal(shipBinding({ issue, head, pr: 'https://github.com/ACME/App/pull/42' }).repo, 'ACME/App', 'URL repo spelling preserved');

  // PR normalization: number, numeric string, #N, PR URL, object; URL repo participates in repo verification.
  for (const prVal of [
    42,
    '42',
    '#42',
    'https://github.com/acme/app/pull/42',
    'https://github.com/ACME/App/pull/42/',
    { number: '#42', url: 'https://github.com/acme/app/pull/42' },
  ]) {
    const bound = normalizeShipBinding({ issue, head, pr: prVal }, { issue, head, repo: 'ACME/App', pr: '#42' });
    assert.deepEqual(bound, { issue, head, pr: 42, repo: 'ACME/App' }, `pr variant ${JSON.stringify(prVal)}`);
  }

  // Legacy certificate with lowercase URL matches mixed-case expected repo and URL in report.pr, preserving original spelling.
  const legacyCert = `mono-ship green certificate\nShip: green\nIssue(s): ${issue}\nHead SHA: ${head}\nPR: https://github.com/acme/app/pull/42`;
  assert.deepEqual(
    shipBinding({ issue, head, certificate: legacyCert }, 'ACME/App'),
    { repo: 'ACME/App', pr: 42, head },
  );
  assert.deepEqual(
    shipBinding({ issue, head, certificate: legacyCert, pr: 'https://github.com/Acme/App/pull/42' }, 'ACME/App.git'),
    { repo: 'ACME/App', pr: 42, head },
  );

  // QA certificate accepts mixed-case / .git / GitHub URL / PR URL between saved expectations and incoming binding.
  assert.equal(
    validateQaCertificate(
      { certificate: QA_MARKER + '\n' + JSON.stringify(cert) },
      { ...withoutCert, ship: { issue, head, pr: 'https://github.com/acme/app/pull/42' } },
      { ship: { issue, head, pr: '#42', repo: 'https://github.com/ACME/App.git' }, requireShip: true },
    ).verdict,
    'passed',
  );
  assert.equal(
    validateQaCertificate(
      { certificate: QA_MARKER + '\n' + JSON.stringify(cert) },
      { ...withoutCert, shipCertificate: legacyCert },
      { ship: { issue, head, pr: 42, repo: 'ACME/App' }, requireShip: true },
    ).verdict,
    'passed',
  );

  // Foreign repo and foreign PR are still rejected, including when specified via PR URL or GitHub repo URL.
  assert.throws(() => shipBinding({ issue, head, pr: 'https://github.com/other/app/pull/42' }, 'ACME/App'), /repository mismatch/);
  assert.throws(() => shipBinding({ issue, head, pr: 42, repo: 'https://github.com/other/app.git' }, 'ACME/App'), /repository mismatch/);
  assert.throws(() => shipBinding({ issue, head, certificate: legacyCert, pr: 'https://github.com/other/app/pull/42' }, 'ACME/App'), /repository mismatch/);
  assert.throws(() => shipBinding({ issue, head, pr: 42, prReport: { url: 'https://github.com/other/app/pull/42' } }, 'ACME/App'), /repository mismatch/);
  assert.throws(() => normalizeShipBinding({ issue, head, pr: 'https://github.com/acme/app/pull/99' }, { issue, head, repo: 'ACME/App', pr: 42 }), /PR number mismatch/);
  assert.throws(() => normalizeShipBinding({ issue, head, pr: '#99', repo: 'ACME/App' }, { issue, head, pr: 'https://github.com/acme/app/pull/42' }), /PR number mismatch/);
  assert.throws(() => normalizeShipBinding({ issue, head, pr: 42, repo: 'ACME/App' }, { issue, head, pr: 'https://github.com/other/app/pull/42' }), /repository mismatch/);
  assert.throws(() => validateQaCertificate(
    { certificate: QA_MARKER + '\n' + JSON.stringify(cert) },
    { ...withoutCert, ship: { issue, head, pr: 42, repo: 'ACME/App' } },
    { ship: { issue, head, pr: 'https://github.com/other/app/pull/42' }, requireShip: true },
  ), /repository mismatch/);
  assert.throws(() => validateQaCertificate(
    { certificate: QA_MARKER + '\n' + JSON.stringify(cert) },
    { ...withoutCert, ship: { issue, head, pr: 'https://github.com/acme/app/pull/99' } },
    { ship: { issue, head, pr: 42, repo: 'ACME/App' }, requireShip: true },
  ), /PR number mismatch/);
  assert.throws(() => validateQaCertificate(
    { certificate: QA_MARKER + '\n' + JSON.stringify(cert) },
    { ...withoutCert, ship: { issue, head, pr: 'https://github.com/other/app/pull/42' } },
    { ship: { issue, head, pr: 42, repo: 'ACME/App' }, requireShip: true },
  ), /repository mismatch/);
});

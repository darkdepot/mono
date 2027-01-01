import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { qaRecipeMode, validateQaConfig } from './qa-recipe.mjs';
import { qaDeliveryState as readGate, qaPublicationPending, qaRecipeDigest, qaRecipeSource, requireQaPassed as requireGate, closePolish as closeGate, writeHostState, advanceHostState, keepConfirmedGate, testerMode, ungatedTester, TESTER_LINES } from './qa-gate.mjs';
import { openQaPass, startPass, recordStep, pausePass, settlePass, progressFile, progressKey, newRulesBuild, publishPassFile } from './qa-progress.mjs';
import { digest as runtimeDigest } from './runtime.mjs';
import { withTaskMutex } from './qa-mutex.mjs';
import { parsePmsetLog, detectSleep, readPmsetLog, sleepByGap, awakeWindow } from './qa-sleep.mjs';
import { readRemarks, transferCertificateRemarks, polishRemarks, addRemarks, applyRemarkOutcomes, acceptScreenRemark, screenRoundStatus } from './qa-remarks.mjs';
import { screenDesignFixture } from './test-fixtures/qa-screen.mjs';
import { designArtifactFingerprint } from './design-artifacts.mjs';
import { pinLegacyQaFixtureReports } from './test-fixtures/qa-publication.mjs';
import { writeFixtureVideo } from './fixtures/qa-publication.mjs';
import { releaseScope, sleepCheck } from './orchestrator/qa.mjs';

// MONO-529: a second process using the QA mutexes; its spec is JSON data, never code.
const probeScript = path.resolve('scripts/fixtures/qa-mutex-probe.mjs');

const fromLegacyFixture = check => input => {
  pinLegacyQaFixtureReports(input.root);
  return check(input);
};
const qaDeliveryState = fromLegacyFixture(readGate);
const requireQaPassed = fromLegacyFixture(requireGate);
const closePolish = fromLegacyFixture(closeGate);

// The gate result without the four lists (MONO-520), for shape assertions written before them.
const core = ({ lists, ...rest }) => rest;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-1', head = 'a'.repeat(40), base = 'b'.repeat(40);
  const config = { projectName: 'Example', qa: { mode: 'terminal', install: [], start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'copy SHA' },
    data: { source: 'local-fixtures', description: 'scratch' }, forbiddenActions: ['external writes'] } };
  const ship = (key, sha, pr = 1) => `mono-ship green certificate\nShip: green\nIssue(s): ${key}\nHead SHA: ${sha}\nPR: #${pr}`;
  const input = { root, config, issue, head, shipCertificate: ship(issue, head) };
  const state = { tasks: { [issue]: { head, project: null } }, projects: {} };
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const workersFile = path.join(root, 'workers.json');
  const setRisk = (key, risk = 'risky', extra = {}) => {
    let workers = {};
    try { workers = JSON.parse(fs.readFileSync(workersFile, 'utf8')); } catch {}
    if (!workers || typeof workers !== 'object' || Array.isArray(workers)) workers = {};
    workers[key] = { issue: key, ...(risk === null ? {} : { risk }), ...extra };
    write(workersFile, workers);
  };
  setRisk(issue, 'risky');
  const saveState = () => {
    write(path.join(root, 'qa/state.json'), state);
    if (fs.existsSync(workersFile)) {
      let workers;
      try { workers = JSON.parse(fs.readFileSync(workersFile, 'utf8')); } catch { workers = null; }
      if (workers && typeof workers === 'object' && !Array.isArray(workers)) {
        let changed = false;
        for (const key of Object.keys(state.tasks ?? {})) if (!workers[key]) { workers[key] = { issue: key, risk: 'risky' }; changed = true; }
        if (changed) write(workersFile, workers);
      }
    }
  };
  const save = (scope = 'task', key = issue, sha = head, build, pr = 1) => {
    const dir = path.join(root, 'qa', key, sha); fs.mkdirSync(dir, { recursive: true });
    const evidence = path.join(dir, 'session.cast'); fs.writeFileSync(evidence, 'scratch recording');
    const expected = { scope, issue: key, project: 'project', head: sha, base, kind: 'behavior', mode: 'ship',
      recipeSource: 'config', evidenceRoot: path.join(root, 'qa'), expectedItems: [{ id: 'C1', source: 'task', expectation: 'Observable behavior' }], taskCriteria: ['C1'], build,
      shipCertificate: ship(key, sha, pr) };
    const cert = { ...expected, gateEligible: true, verdict: 'passed',
      items: [{ id: 'C1', source: 'task', expectation: 'Observable behavior', outcome: 'passed', evidence: [evidence] }] };
    const report = { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) };
    write(path.join(dir, scope + '-expected.json'), expected); write(path.join(dir, scope + '-report.json'), report);
    return { expected, cert, report, dir, flush: () => {
      write(path.join(dir, scope + '-expected.json'), expected);
      write(path.join(dir, scope + '-report.json'), { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) });
    } };
  };
  return { root, state, input, save, saveState, setRisk, issue, head, config };
}

test('only config or an explicit product registry record enables QA', () => {
  assert.equal(qaRecipeSource({ projectName: 'Mono' }), 'registry');
  for (const config of [{}, { projectName: 'Example Ledger' }, { workflows: { qa: 'mono:qa' }, qaAuth: 'owner-session' }]) {
    assert.equal(qaRecipeSource(config), null);
    assert.equal(qaDeliveryState({ config }).state, 'not-connected');
  }
  assert.throws(() => qaRecipeSource({ qa: null }), /qa/);
});

test('MONO-612 the current Ship QA gate blocks a visible difference and reports noise and accepted differences', t => {
  const f = fixture(t), saved = f.save();
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.issue);
  const input = { manifest: design.manifest, images: design.images };
  f.state.tasks[f.issue].screenDesigns = [input];
  f.saveState();
  assert.match(qaDeliveryState(f.input).reason, /include the approved screen designs/);
  saved.expected.screenDesigns = [input];
  const look = { id: 'L1', source: 'design', kind: 'look', artboard: 'settings', mode: 'default', image: '01-settings-default.png',
    expectation: 'The Settings screen matches.' };
  saved.expected.expectedItems.push(look);
  const seen = { ...look, outcome: 'failed', reason: 'The live padding differs.', evidence: [path.join(saved.dir, 'session.cast')] };
  saved.cert.items.push(seen);
  const padding = { point: 'card/padding', compositionPoint: 'screen/layout/padding', description: 'Card padding is 24px instead of 16px.', kind: 'visible' };
  const noise = { point: 'heading/baseline', description: 'Font baseline shifts one pixel.', kind: 'font-1px' };
  saved.cert.screenComparison = [design.capture(f.root, f.head, build => { build.layout.padding = '24px'; }, [padding, noise])];
  saved.flush();
  const publishReport = () => publishPassFile({ ...f.input, scope: 'task', part: 'report',
    value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
  assert.throws(() => requireQaPassed(f.input), /differs from the published QA captures/);
  publishReport();
  assert.throws(() => requireQaPassed(f.input), /visible screen differences hold/);
  saved.cert.verdict = 'failed';
  publishReport();
  const red = qaDeliveryState(f.input);
  assert.equal(red.state, 'failed');
  assert.equal(red.lists.holding.length, 1);
  assert.equal(red.lists.holding[0].point, 'default/screen/layout/padding');
  assert.deepEqual(red.lists.holding[0].sources.map(source => source.origin), ['composition', 'visual']);
  for (const png of red.lists.holding[0].evidence.slice(0, 2)) assert.ok(red.reason.includes(png));
  assert.equal(red.lists.screenNotes[0].kind, 'font-1px');
  assert.throws(() => requireQaPassed(f.input), /task QA failed/);

  acceptScreenRemark(f.root, f.issue, { ...red.lists.holding[0], decision: 'accept', reason: 'Approved difference.' });
  publishPassFile({ ...f.input, scope: 'task', part: 'expected', value: saved.expected });
  saved.cert.verdict = 'passed';
  seen.outcome = 'passed';
  publishPassFile({ ...f.input, scope: 'task', part: 'report', value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
  const green = requireQaPassed(f.input);
  assert.equal(green.state, 'passed');
  assert.deepEqual(green.lists.screenNotes.map(row => [row.kind, row.status]), [['font-1px', undefined], ['visible', 'принято']]);

  fs.writeFileSync(path.join(saved.dir, 'gate.json'), JSON.stringify({ issue: f.issue, head: f.head, state: 'passed', lists: green.lists }));
  const legacy = { id: 'SC-legacy', source: 'screen-check', kind: 'look', evidence: [path.join(saved.dir, 'session.cast')] };
  addRemarks(f.root, f.issue, f.head, [legacy]);
  applyRemarkOutcomes(f.root, f.issue, f.head, [{ id: legacy.id, outcome: 'closed' }]);
  assert.equal(addRemarks(f.root, f.issue, f.head, [legacy]).length, 1, 'a new sighting of a legacy remark coexists with accepted rows');
  const polish = polishRemarks(f.root, [{ issue: f.issue, head: f.head }], { noiseOnly: true });
  assert.deepEqual(polish.map(row => [row.kind, row.actual]), [['font-1px', noise.description]]);
});

test('MONO-612 settling seals the final screen evidence and rejects a replacement PNG', t => {
  const f = fixture(t), saved = f.save();
  f.saveState();
  const scope = { ...f.input, scope: 'task' };
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.issue, { legacy: true });
  saved.expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
  const capture = design.capture(f.root, f.head);
  saved.cert.screenComparison = [capture];
  publishPassFile({ ...scope, part: 'expected', value: saved.expected });
  saved.cert.pass = startPass(scope).pass;
  const report = { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) };
  publishPassFile({ ...scope, part: 'report', value: report });
  assert.equal(settlePass(scope).action, 'closed');
  assert.equal(requireQaPassed(f.input).state, 'passed');
  fs.writeFileSync(capture.screens[0].screenshot, 'different screenshot of the same head');
  assert.throws(() => requireQaPassed(f.input), /differs from the published QA captures/);
  publishPassFile({ ...scope, part: 'report', value: report });
  assert.throws(() => requireQaPassed(f.input), /differs from the published QA captures/, 'republishing the same report keeps its binding');
});

test('MONO-641 merge and pass settlement require saved screen capture digests', t => {
  const f = fixture(t), saved = f.save();
  f.saveState();
  const scope = { ...f.input, scope: 'task' };
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.issue);
  saved.expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
  saved.cert.screenComparison = [design.capture(f.root, f.head)];
  saved.flush();
  assert.throws(() => requireQaPassed(f.input), /differs from the published QA captures/);

  saved.cert.pass = startPass(scope).pass;
  saved.flush();
  const unsettled = settlePass(scope);
  assert.equal(unsettled.action, 'waiting');
  assert.match(unsettled.reason, /differs from the published QA captures/);
});

test('MONO-612 final polish QA inherits only matching acceptance from its source task', t => {
  const f = fixture(t), original = 'EXAMPLE-2', other = 'EXAMPLE-3';
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.issue);
  fs.writeFileSync(design.manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(design.manifest, 'utf8')), polishOf: original }));
  const binding = { manifest: design.manifest, images: design.images };
  const padding = { point: 'card/padding', kind: 'visible', description: 'Card padding is 24px instead of 16px.' };
  const newPadding = { ...padding, description: 'Card padding is 32px instead of 16px.' };
  for (const [issue, finding] of [[original, padding], [other, newPadding]]) {
    acceptScreenRemark(f.root, issue, { screen: 'Settings', point: 'default/card/padding', description: finding.description,
      decision: 'accept', reason: 'Approved on that task.' });
  }
  for (const [head, finding, verdict] of [[f.head, padding, 'passed'], ['c'.repeat(40), newPadding, 'failed']]) {
    const saved = f.save('task', f.issue, head);
    const input = { ...f.input, head, scope: 'task', shipCertificate: saved.expected.shipCertificate };
    f.state.tasks[f.issue] = { head, project: null, polish: true, screenDesigns: [binding] };
    f.saveState();
    Object.assign(saved.expected, { screenDesigns: [binding], polish: true, screenNoiseOnly: true, purpose: 'acceptance' });
    Object.assign(saved.cert, { verdict, screenComparison: [design.capture(f.root, head, undefined, [finding])] });
    const published = publishPassFile({ ...input, part: 'expected', value: saved.expected });
    const { screenAccepted } = JSON.parse(fs.readFileSync(published.file, 'utf8'));
    assert.deepEqual(screenAccepted.map(row => [row.issue, row.description]), [[original, padding.description]]);
    saved.cert.pass = startPass(input).pass;
    publishPassFile({ ...input, part: 'report', value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
    const settled = settlePass(input);
    assert.equal(settled.action, 'closed', settled.reason);
    const gate = qaDeliveryState(input);
    assert.equal(gate.state, verdict, gate.reason);
    if (verdict === 'passed') assert.equal(gate.lists.screenNotes[0].status, 'принято');
    else assert.equal(gate.lists.holding[0].description, newPadding.description);
  }
  assert.deepEqual(readRemarks(f.root, f.issue), []);
});

test('MONO-612 project polish uses acceptance from the bound source member in both QA scopes', t => {
  const f = fixture(t), original = 'EXAMPLE-2', originalHead = 'e'.repeat(40);
  const design = screenDesignFixture(path.join(f.root, 'approved'), f.issue);
  fs.writeFileSync(design.manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(design.manifest, 'utf8')), polishOf: original }));
  const binding = { manifest: design.manifest, images: design.images };
  const build = [{ issue: original, head: originalHead }, { issue: f.issue, head: f.head }];
  f.state.tasks[original] = { head: originalHead, project: 'project' };
  f.state.tasks[f.issue] = { head: f.head, project: 'project', polish: true, screenDesigns: [binding] };
  f.state.projects.project = { issues: [
    { ...build[0], statusType: 'completed', mergedAt: '2026-12-05T10:00:00Z', labels: [] },
    { ...build[1], statusType: 'started', mergedAt: null, labels: ['Доводка'] },
  ] };
  f.saveState();
  const finding = { point: 'card/padding', kind: 'visible', description: 'Card padding is visibly larger.' };
  acceptScreenRemark(f.root, original, { screen: 'Settings', point: 'default/card/padding', description: finding.description,
    decision: 'accept', reason: 'Approved on the source member.' });
  for (const scope of ['task', 'project']) {
    const saved = f.save(scope, f.issue, f.head, scope === 'project' ? build : undefined);
    const input = { ...f.input, scope };
    saved.expected.screenDesigns = [binding];
    saved.expected.polish = saved.expected.screenNoiseOnly = true;
    saved.cert.screenComparison = [design.capture(f.root, f.head, undefined, [finding])];
    publishPassFile({ ...input, part: 'expected', value: saved.expected });
    saved.cert.pass = startPass(input).pass;
    publishPassFile({ ...input, part: 'report', value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
    const settled = settlePass(input);
    assert.equal(settled.action, 'closed', settled.reason);
  }
  const gate = requireQaPassed(f.input);
  assert.deepEqual(gate.lists.screenNotes.map(row => [row.scope, row.status]), [['task', 'принято'], ['project', 'принято']]);
});

test('MONO-612 refinement accounting of final QA keeps the two screens independent', t => {
  const f = fixture(t), sha = letter => letter.repeat(40);
  const screen = name => ({ screen: name });
  const both = ['Settings', 'Account'].map(screen);
  const record = (letter, blocked) => screenRoundStatus(f.root, f.issue, sha(letter), { screens: both, holding: blocked.map(screen) }, { record: true });
  assert.deepEqual(record('a', ['Settings']), []);
  assert.deepEqual(record('a', ['Settings']), []);
  assert.deepEqual(record('b', ['Settings', 'Account']), []);
  assert.deepEqual(record('c', ['Settings', 'Account']).map(row => [row.screen, row.rounds]), [['Settings', 2]]);
  assert.deepEqual(record('b', ['Settings', 'Account']).map(row => [row.screen, row.rounds]), [['Settings', 2]]);
  assert.deepEqual(record('d', ['Account']).map(row => [row.screen, row.rounds]), [['Account', 2]]);
});

test('MONO-612 settling final QA records a screen refinement and tells Deploy when the decision is due', t => {
  const f = fixture(t), design = screenDesignFixture(path.join(f.root, 'approved'), f.issue);
  for (const [index, letter] of ['a', 'b', 'c'].entries()) {
    const head = letter.repeat(40), saved = f.save('task', f.issue, head);
    const input = { ...f.input, head, shipCertificate: saved.expected.shipCertificate };
    const scope = { ...input, scope: 'task' };
    f.state.tasks[f.issue].head = head;
    f.saveState();
    saved.expected.screenDesigns = [{ manifest: design.manifest, images: design.images }];
    saved.expected.purpose = 'acceptance';
    saved.cert.verdict = 'failed';
    saved.cert.screenComparison = [design.capture(f.root, head, undefined, [{
      point: 'card/padding', description: 'Card padding is visibly larger.', kind: 'visible',
    }])];
    publishPassFile({ ...scope, part: 'expected', value: saved.expected });
    saved.cert.pass = startPass(scope).pass;
    publishPassFile({ ...scope, part: 'report', value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
    const state = settlePass(scope);
    assert.equal(state.action, 'closed');
    assert.equal(state.screenDecisions.length, index === 2 ? 1 : 0);
    const gate = qaDeliveryState(input);
    assert.equal(gate.state, 'failed');
    if (index === 2) assert.equal(gate.lists.screenDecisions[0].rounds, 2);
  }
});

test('MONO-612 project QA requires member designs and keeps screen decisions with the original task', t => {
  const f = fixture(t), original = 'EXAMPLE-2', originalHead = 'e'.repeat(40);
  const design = screenDesignFixture(path.join(f.root, 'approved'), original);
  const binding = { manifest: design.manifest, images: design.images };
  const originalRow = { issue: original, head: originalHead, statusType: 'completed', mergedAt: '2026-12-05T10:00:00Z', labels: [] };
  f.state.tasks[original] = { head: originalHead, project: 'project', screenDesigns: [binding] };
  const finding = { point: 'card/padding', kind: 'visible', description: 'Card padding is visibly larger.' };
  let last;
  for (const [index, issue] of [f.issue, 'EXAMPLE-3', 'EXAMPLE-4'].entries()) {
    const head = ['a', 'c', 'd'][index].repeat(40);
    f.state.tasks[issue] = { head, project: 'project' };
    f.state.projects.project = { issues: [originalRow, { issue, head, statusType: 'started', mergedAt: null, labels: [] }] };
    f.saveState();
    const task = f.save('task', issue, head);
    const build = [{ issue: original, head: originalHead }, { issue, head }];
    const saved = f.save('project', issue, head, build);
    const input = { ...f.input, issue, head, scope: 'project', shipCertificate: task.expected.shipCertificate };
    assert.match(qaDeliveryState(input).reason, /include the approved screen designs/);
    saved.expected.screenDesigns = [binding];
    const capture = design.capture(f.root, head, undefined, [finding]);
    for (const key of ['screenshot', 'composition']) {
      const file = capture.screens[0][key];
      const destination = path.join(saved.dir, path.basename(file));
      fs.copyFileSync(file, destination);
      capture.screens[0][key] = destination;
    }
    saved.cert.screenComparison = [capture];
    saved.cert.verdict = 'failed';
    const settle = () => {
      publishPassFile({ ...input, part: 'expected', value: saved.expected });
      saved.cert.pass = startPass(input).pass;
      publishPassFile({ ...input, part: 'report', value: { certificate: 'mono-qa certificate\n' + JSON.stringify(saved.cert) } });
      const result = settlePass(input);
      assert.equal(result.action, 'closed', result.reason);
      return qaDeliveryState(input);
    };
    const gate = settle();
    assert.equal(gate.state, 'failed');
    assert.equal(gate.lists.screenDecisions?.[0]?.rounds, index === 2 ? 2 : undefined);
    if (index === 2) assert.equal(gate.lists.screenDecisions[0].issue, original);
    last = { saved, gate, settle };
  }
  acceptScreenRemark(f.root, original, { ...last.gate.lists.holding[0], decision: 'accept', reason: 'Approved difference on the original task.' });
  last.saved.cert.verdict = 'passed';
  const resolved = last.settle();
  assert.equal(resolved.state, 'passed');
  assert.equal(resolved.lists.screenNotes[0].status, 'принято');
});

test('beforeMerge:false opens the merge gate without a certificate; absent or true keeps it', t => {
  const f = fixture(t);
  for (const beforeMerge of [undefined, true]) {
    const config = { ...f.config, qa: { ...f.config.qa, ...(beforeMerge === undefined ? {} : { beforeMerge }) } };
    assert.equal(qaDeliveryState({ ...f.input, config }).state, 'waiting');
    assert.throws(() => requireQaPassed({ ...f.input, config }), /QA: waiting/);
  }
  const config = { ...f.config, qa: { ...f.config.qa, beforeMerge: false } };
  assert.deepEqual(qaDeliveryState({ ...f.input, config }), { state: 'not-connected', reason: 'тестировщик по запросу' });
  assert.equal(requireQaPassed({ ...f.input, config }).state, 'not-connected');
  for (const beforeMerge of ['false', 0, null])
    assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, beforeMerge } }), /beforeMerge must be boolean/);
});

test('current host state is mandatory and cannot be replaced by certificate fields', t => {
  const f = fixture(t); f.save();
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  f.saveState(); assert.equal(qaDeliveryState(f.input).state, 'passed');
  f.state.tasks[f.issue].head = 'c'.repeat(40); f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'failed');
  assert.throws(() => requireQaPassed(f.input), /current task\/head/);
});

test('waiting and failed diagnostics contain exactly one QA prefix through both gate APIs', t => {
  const f = fixture(t);
  const check = (state, reason) => {
    const result = qaDeliveryState(f.input);
    assert.equal(result.state, state); assert.match(result.reason, reason);
    assert.equal(result.reason.match(/QA:/g)?.length, 1);
    assert.throws(() => requireQaPassed(f.input), error => {
      assert.match(error.message, new RegExp(state)); assert.match(error.message, reason);
      assert.equal(error.message.match(/QA:/g)?.length, 1); return true;
    });
  };
  check('waiting', /^QA: (waiting: )?ждёт проверки тестировщиком$/);
  f.state.tasks[f.issue].head = 'bad'; f.saveState();
  check('failed', /current task\/head/);
});

test('independent expectations prevent a short certificate from skipping behavior', t => {
  const f = fixture(t); f.saveState(); const saved = f.save();
  saved.cert.kind = 'no-behavior'; saved.cert.reason = 'Only text'; delete saved.cert.items; saved.flush();
  assert.match(qaDeliveryState(f.input).reason, /kind mismatch/);
});

test('earlier task QA passes while a later unstarted issue has no PR head', t => {
  const f = fixture(t); f.save(); f.state.tasks[f.issue].project = 'project';
  f.state.projects.project = { issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-2', statusType: 'unstarted', mergedAt: null, labels: [] }
  ] };
  f.saveState();
  assert.deepEqual(core(qaDeliveryState(f.input)), { state: 'passed', reason: 'task QA passed' });
});

test('final project QA still refuses a build member without a head', t => {
  const f = fixture(t); f.save(); f.state.tasks[f.issue].project = 'project';
  const merged = { issue: 'EXAMPLE-2', head: 'c'.repeat(40), statusType: 'completed',
    mergedAt: '2026-10-01T00:00:00Z', labels: [] };
  const project = f.state.projects.project = { issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] }, merged
  ] };
  f.save('project', f.issue, f.head, project.issues.map(({ issue, head }) => ({ issue, head })));
  delete merged.head; f.saveState();
  const result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed');
  assert.match(result.reason, /project build head missing/);
  merged.head = 'c'.repeat(40); f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

test('merged held chain waits for a new PR but rejects corrupt build heads first', t => {
  const f = fixture(t), next = 'EXAMPLE-3';
  f.save(); f.state.tasks[f.issue].project = 'project';
  const merged = { issue: 'EXAMPLE-2', head: 'c'.repeat(40), statusType: 'completed',
    mergedAt: '2026-10-02T00:00:00Z', labels: [] };
  const pending = { issue: next, head: null, statusType: 'unstarted', mergedAt: null, labels: [] };
  f.state.projects.project = { heldIssues: [f.issue, merged.issue], issues: [
    { issue: f.issue, head: f.head, statusType: 'completed', mergedAt: '2026-10-01T00:00:00Z', labels: [] },
    merged, pending
  ] };
  for (const missing of [null, undefined]) {
    pending.head = missing; f.saveState();
    const result = qaDeliveryState(f.input);
    assert.equal(result.state, 'waiting');
    assert.match(result.reason, /PR.*EXAMPLE-3/);
  }
  for (const invalid of ['', 'abc']) {
    pending.head = invalid; f.saveState();
    assert.equal(qaDeliveryState(f.input).state, 'failed', 'present malformed SHA is not a missing PR');
  }
  pending.head = null; delete merged.head; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'failed', 'corrupt merged head takes precedence over waiting for PR');
  merged.head = 'c'.repeat(40); pending.head = 'd'.repeat(40);
  f.state.tasks[next] = { project: 'project', head: pending.head }; f.save('task', next, pending.head); f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'waiting', 'a new PR still needs its project certificate');
  const build = f.state.projects.project.issues.map(({ issue, head }) => ({ issue, head }));
  f.save('project', next, pending.head, build);
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

test('landing progress selects the last PR despite lifecycle status and stale final hint', t => {
  const f = fixture(t); f.save(); f.state.tasks[f.issue].project = 'project';
  const project = f.state.projects.project = { issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-2', head: 'c'.repeat(40), statusType: 'unstarted', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-3', statusType: 'started', labels: ['Этап'] }
  ] };
  f.saveState(); assert.equal(qaDeliveryState(f.input).state, 'passed', 'two unfinished implementation tasks need task QA only');
  project.issues[1].statusType = 'unknown'; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'unknown status stays unfinished');
  project.issues[1].mergedAt = '2026-10-01T00:00:00Z';
  project.finalIssue = 'EXAMPLE-2'; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'waiting', 'last unmerged PR requires project QA even with stale final hint');
  const build = project.issues.filter(row => !row.labels.includes('Этап')).map(({ issue, head }) => ({ issue, head }));
  f.save('project', f.issue, f.head, build);
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  project.issues[0].mergedAt = '2026-10-02T00:00:00Z'; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'wave install retains project QA after all PRs merge');
  fs.unlinkSync(path.join(f.root, 'qa', f.issue, f.head, 'project-report.json'));
  assert.equal(qaDeliveryState(f.input).state, 'waiting', 'wave cannot install with task QA only');
  delete project.issues[1].mergedAt; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'failed', 'lifecycle status cannot substitute for missing merge progress');
});

test('held predecessor and final bug successor both require the successor project certificate', t => {
  const f = fixture(t), next = 'EXAMPLE-2', nextHead = 'c'.repeat(40);
  f.save(); f.save('task', next, nextHead, undefined, 2);
  f.state.tasks[f.issue].project = 'project'; f.state.tasks[next] = { project: 'project', head: nextHead };
  const project = f.state.projects.project = { finalIssue: next, heldIssues: [f.issue, next], issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: next, head: nextHead, statusType: 'started', mergedAt: null, labels: [] }
  ] };
  f.saveState(); assert.equal(qaDeliveryState(f.input).state, 'waiting');
  const build = project.issues.map(({ issue, head }) => ({ issue, head }));
  f.save('project', next, nextHead, build, 2);
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  const nextInput = { ...f.input, issue: next, head: nextHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${next}\nHead SHA: ${nextHead}\nPR: #2` };
  assert.equal(qaDeliveryState(nextInput).state, 'passed');
  project.issues[0].statusType = 'completed'; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'merging held predecessor does not alter source-head composition');
  project.issues[1].statusType = 'completed'; f.saveState();
  assert.equal(qaDeliveryState(nextInput).state, 'passed', 'persisted final hold survives terminal statuses until install');
  project.issues[0].mergedAt = '2026-10-01T00:00:00Z';
  project.issues[1].mergedAt = '2026-10-02T00:00:00Z';
  delete project.finalIssue; f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'held dependency order retains successor without saved final hint');
  project.issues[0].head = 'd'.repeat(40); f.state.tasks[f.issue].head = 'd'.repeat(40); f.saveState();
  assert.match(qaDeliveryState(nextInput).reason, /build changed/);
});

test('MONO-860 project QA gate rejects a member head or project mismatch between tasks and project rows', t => {
  const f = fixture(t), held = 'EXAMPLE-2', oldHead = 'c'.repeat(40), newHead = 'd'.repeat(40);
  f.save();
  f.save('task', held, oldHead);
  f.state.tasks[f.issue].project = 'project';
  f.state.tasks[held] = { project: 'project', head: newHead };
  const project = f.state.projects.project = {
    heldIssues: [held, f.issue],
    issues: [
      { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
      { issue: held, head: oldHead, statusType: 'started', mergedAt: null, labels: [] },
    ],
  };
  f.save('project', f.issue, f.head, [{ issue: f.issue, head: f.head }, { issue: held, head: oldHead }]);
  f.saveState();
  const statePath = path.join(f.root, 'qa/state.json');
  const before = fs.readFileSync(statePath, 'utf8');

  const staleHead = qaDeliveryState(f.input);
  assert.equal(staleHead.state, 'failed');
  assert.match(staleHead.reason, /EXAMPLE-2.*mismatch/);
  assert.throws(() => requireQaPassed(f.input), /EXAMPLE-2.*mismatch/);
  assert.equal(fs.readFileSync(statePath, 'utf8'), before);

  // Wrong project in tasks[held] is rejected even when the head matches.
  f.state.tasks[held] = { project: 'other', head: oldHead };
  f.saveState();
  const wrongProject = qaDeliveryState(f.input);
  assert.equal(wrongProject.state, 'failed');
  assert.match(wrongProject.reason, /EXAMPLE-2.*mismatch/);

  // Synchronizing both records and the project build passes the gate.
  f.state.tasks[held] = { project: 'project', head: newHead };
  project.issues[1].head = newHead;
  f.saveState();
  assert.match(qaDeliveryState(f.input).reason, /build changed/);
  f.save('project', f.issue, f.head, [{ issue: f.issue, head: f.head }, { issue: held, head: newHead }]);
  assert.equal(qaDeliveryState(f.input).state, 'passed');

  // An unstarted peer with head: null in both records still passes task-only QA and waits in a held chain.
  f.state.tasks[held] = { project: 'project', head: null };
  project.issues[1] = { issue: held, head: null, statusType: 'unstarted', mergedAt: null, labels: [] };
  project.heldIssues = [];
  f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  project.heldIssues = [f.issue, held];
  f.saveState();
  const waitingPr = qaDeliveryState(f.input);
  assert.equal(waitingPr.state, 'waiting');
  assert.match(waitingPr.reason, /PR.*EXAMPLE-2/);
  // Still fails when tasks[held] already has a head while the project row remains null.
  f.state.tasks[held] = { project: 'project', head: newHead };
  f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'failed');
  assert.match(qaDeliveryState(f.input).reason, /EXAMPLE-2.*mismatch/);
});

for (const held of [true, false]) {
  test(`${held ? 'held successor' : 'fresh final'} selection after successor terminal status`, t => {
    const f = fixture(t), next = 'EXAMPLE-2', nextHead = 'c'.repeat(40);
    f.save(); f.save('task', next, nextHead);
    f.state.tasks[f.issue].project = 'project'; f.state.tasks[next] = { project: 'project', head: nextHead };
    const project = f.state.projects.project = { finalIssue: next, heldIssues: held ? [f.issue, next] : [], issues: [
      { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
      { issue: next, head: nextHead, statusType: 'completed', mergedAt: '2026-10-01T00:00:00Z', labels: [] }
    ] };
    f.save('project', next, nextHead, project.issues.map(({ issue, head }) => ({ issue, head })));
    f.saveState();
    assert.equal(qaDeliveryState(f.input).state, 'waiting', 'sole unmerged task supersedes a merged held successor');
    f.save('project', f.issue, f.head, project.issues.map(({ issue, head }) => ({ issue, head })));
    assert.equal(qaDeliveryState(f.input).state, 'passed');
    project.issues.push({ issue: 'EXAMPLE-3', head: 'd'.repeat(40), statusType: 'completed',
      mergedAt: '2026-09-30T00:00:00Z', labels: [] }); f.saveState();
    assert.match(qaDeliveryState(f.input).reason, /build changed/);
  });
}

const finalCases = [
  { name: 'sole unmerged without a hold', unmerged: [2], held: [], final: 2 },
  { name: 'merged held chain cannot hide a new sole unmerged PR', unmerged: [2], held: [0, 1], final: 2 },
  { name: 'sole unmerged overrides a merged last held successor', unmerged: [0], held: [0, 1], final: 0 },
  { name: 'all merged use latest merge despite a completed held chain', unmerged: [], held: [0, 1], final: 2 },
  { name: 'all merged without hold use latest merge', unmerged: [], held: [], final: 2 },
  { name: 'multiple unmerged entirely in hold use last held', unmerged: [0, 1], held: [0, 1], final: 1 },
  { name: 'multiple unmerged entirely in hold retain a merged last held', unmerged: [0, 1], held: [0, 1, 2], final: 2 },
  { name: 'multiple unmerged with a new PR conflict with hold', unmerged: [1, 2], held: [0, 1], conflict: true },
  { name: 'multiple unmerged without hold need task QA only', unmerged: [1, 2], held: [] }
];

for (const scenario of finalCases) {
  test(`final selection: ${scenario.name}`, t => {
    const f = fixture(t);
    const rows = [0, 1, 2].map(i => ({ issue: `EXAMPLE-${i + 1}`, head: String.fromCharCode(97 + i).repeat(40),
      statusType: 'started', labels: [], mergedAt: scenario.unmerged.includes(i) ? null : `2026-10-0${i + 1}T00:00:00Z` }));
    const project = f.state.projects.project = { heldIssues: scenario.held.map(i => rows[i].issue),
      finalIssue: rows[0].issue, issues: [...rows,
        { issue: 'EXAMPLE-STAGE', statusType: 'started', labels: ['Этап'] },
        { issue: 'EXAMPLE-CANCELED', statusType: 'canceled', labels: [] },
        { issue: 'EXAMPLE-DUPLICATE', statusType: 'duplicate', labels: [] }] };
    for (const row of rows) {
      f.state.tasks[row.issue] = { head: row.head, project: 'project' };
      f.save('task', row.issue, row.head);
    }
    f.saveState();
    const target = rows[scenario.final ?? scenario.unmerged[0]];
    const input = { ...f.input, issue: target.issue, head: target.head,
      shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${target.issue}\nHead SHA: ${target.head}\nPR: #1` };
    const initial = qaDeliveryState(input);
    if (scenario.conflict) {
      assert.equal(initial.state, 'failed');
      assert.match(initial.reason, /held chain conflicts with unmerged work/);
      return;
    }
    if (scenario.final === undefined) {
      assert.equal(initial.state, 'passed');
      assert.equal(initial.reason, 'task QA passed');
      return;
    }
    assert.equal(initial.state, 'waiting', 'task certificate alone cannot authorize the final PR or install');
    const build = rows.map(({ issue, head }) => ({ issue, head }));
    f.save('project', target.issue, target.head, build.slice(0, 2));
    assert.match(qaDeliveryState(input).reason, /build changed/, 'new eligible issue invalidates the prior composition');
    f.save('project', target.issue, target.head, build);
    assert.equal(qaDeliveryState(input).state, 'passed');
    assert.equal(qaDeliveryState(input).reason, 'task and project QA passed');
  });
}

for (const laterTask of [false, true]) {
  test(`project QA survives final merge ${laterTask ? 'after a completed held chain' : 'of the held successor'}`, t => {
    const f = fixture(t);
    const rows = [0, 1, ...(laterTask ? [2] : [])].map(i => ({ issue: `EXAMPLE-${i + 1}`,
      head: String.fromCharCode(97 + i).repeat(40), statusType: 'started', labels: [],
      mergedAt: i === 2 ? null : `2026-10-0${i + 1}T00:00:00Z` }));
    const project = f.state.projects.project = { heldIssues: rows.slice(0, 2).map(row => row.issue), issues: rows };
    for (const row of rows) {
      f.state.tasks[row.issue] = { head: row.head, project: 'project' };
      f.save('task', row.issue, row.head);
    }
    const target = rows.at(-1);
    f.save('project', target.issue, target.head, rows.map(({ issue, head }) => ({ issue, head })));
    const input = row => ({ ...f.input, issue: row.issue, head: row.head,
      shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${row.issue}\nHead SHA: ${row.head}\nPR: #1` });
    f.saveState();
    assert.equal(requireQaPassed(input(target)).state, 'passed', 'current final certificate passes before installation');
    if (laterTask) { target.mergedAt = '2026-10-03T00:00:00Z'; f.saveState(); }
    for (const row of project.issues) {
      assert.equal(requireQaPassed(input(row)).reason, 'task and project QA passed',
        'latest merged final certificate authorizes the complete held wave');
    }
    fs.unlinkSync(path.join(f.root, 'qa', target.issue, target.head, 'project-report.json'));
    assert.equal(qaDeliveryState(input(target)).state, 'waiting', 'task QA alone still cannot authorize installation');
  });
}

test('all-merged held chain refuses ambiguous latest merge', t => {
  const f = fixture(t), next = 'EXAMPLE-2', nextHead = 'c'.repeat(40);
  f.state.tasks[f.issue].project = 'project'; f.state.tasks[next] = { project: 'project', head: nextHead };
  const project = f.state.projects.project = { heldIssues: [f.issue, next], issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: '2026-10-01T00:00:00Z', labels: [] },
    { issue: next, head: nextHead, statusType: 'started', mergedAt: '2026-10-01T00:00:00Z', labels: [] }
  ] };
  f.save(); f.save('project', next, nextHead, project.issues.map(({ issue, head }) => ({ issue, head })));
  f.saveState();
  const result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed');
  assert.match(result.reason, /latest project landing is ambiguous/);
});

for (const held of [false, true]) {
  test(`latest merge tie blocks only candidates and held tasks (${held ? 'with' : 'without'} chain)`, t => {
    const f = fixture(t);
    const rows = [f.issue, 'EXAMPLE-2', 'EXAMPLE-3', 'EXAMPLE-4'].map((issue, index) => ({
      issue, head: index ? String(index).repeat(40) : f.head, statusType: 'completed', labels: [],
      mergedAt: index < 2 ? '2026-10-01T09:00:00Z' : '2026-10-01T11:00:00Z'
    }));
    f.state.projects.project = { heldIssues: held ? [rows[1].issue, rows[2].issue] : [], issues: rows };
    for (const row of rows) {
      f.state.tasks[row.issue] = { project: 'project', head: row.head }; f.save('task', row.issue, row.head);
    }
    f.saveState();
    for (const [index, row] of rows.entries()) {
      const input = { ...f.input, issue: row.issue, head: row.head,
        shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${row.issue}\nHead SHA: ${row.head}\nPR: #1` };
      if (index >= 2 || (held && index === 1)) {
        const result = qaDeliveryState(input);
        assert.equal(result.state, 'failed');
        assert.match(result.reason, /latest project landing is ambiguous/);
        assert.throws(() => requireQaPassed(input), /latest project landing is ambiguous/);
      } else {
        assert.equal(qaDeliveryState(input).state, 'passed', 'earlier non-held task uses its task certificate');
        assert.equal(requireQaPassed(input).state, 'passed');
      }
    }
  });
}

test('scenario × host failures, missing items and unavailable windows hold the unchanged landing gate',t=>{
 const f=fixture(t);f.saveState();const saved=f.save();
 const scenario={id:'idea-approve:idea/approve:codex',source:'scenario',expectation:'Idea / approve / codex'};
 saved.expected.expectedItems.push(scenario);saved.cert.items.push({...scenario,outcome:'passed',evidence:[path.join(saved.dir,'session.cast')]});saved.flush();
 assert.equal(qaDeliveryState(f.input).state,'passed');
 for(const outcome of ['failed','unverified']){
  Object.assign(saved.cert.items[1],{outcome,reason:'No native answer and no live screenshot'});saved.cert.verdict=outcome;saved.flush();
  assert.equal(qaDeliveryState(f.input).state,'failed');assert.throws(()=>requireQaPassed(f.input),new RegExp(outcome));
 }
 saved.cert.items.pop();saved.cert.verdict='passed';saved.flush();assert.match(qaDeliveryState(f.input).reason,/incomplete/);
 saved.cert.kind=saved.expected.kind='no-behavior';delete saved.cert.items;saved.cert.reason='Skill prose only';saved.flush();
 assert.match(qaDeliveryState(f.input).reason,/scenario.*no-behavior/);
});

// A build that failed QA and the build with its fix, checked in full.
function secondBuildGate(t) {
  const f = fixture(t), prevHead = 'e'.repeat(40), base = 'b'.repeat(40);
  const ship = sha => `mono-ship green certificate\nShip: green\nIssue(s): ${f.issue}\nHead SHA: ${sha}\nPR: #1`;
  const items = [{ id: 'C1', source: 'task', expectation: 'Observable behavior' },
    { id: 'C2', source: 'heuristic', expectation: 'Empty state' }];
  const dir = sha => path.join(f.root, 'qa', f.issue, sha);
  const proof = (sha, name) => { fs.mkdirSync(dir(sha), { recursive: true });
    const file = path.join(dir(sha), name); fs.writeFileSync(file, 'scratch recording'); return file; };
  const write = (sha, expected, cert) => {
    fs.writeFileSync(path.join(dir(sha), 'task-expected.json'), JSON.stringify(expected));
    fs.writeFileSync(path.join(dir(sha), 'task-report.json'), JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  };
  const common = { scope: 'task', issue: f.issue, base, kind: 'behavior', mode: 'ship', recipeSource: 'config',
    expectedItems: items, taskCriteria: ['C1'], purpose: 'change', recipeDigest: qaRecipeDigest(f.config) };
  const prevCert = { ...common, head: prevHead, verdict: 'failed', gateEligible: true, items: [
    { ...items[0], outcome: 'passed', evidence: [proof(prevHead, 'c1.cast')] },
    { ...items[1], outcome: 'failed', reason: 'Hint missing', evidence: [proof(prevHead, 'c2.cast')] }] };
  write(prevHead, { ...common, head: prevHead, evidenceRoot: dir(prevHead) }, prevCert);
  const expected = { ...common, head: f.head, evidenceRoot: dir(f.head) };
  const cert = { ...common, head: f.head, verdict: 'passed', gateEligible: true, items: [
    { ...items[0], outcome: 'passed', evidence: [proof(f.head, 'c1.cast')] },
    { ...items[1], outcome: 'passed', evidence: [proof(f.head, 'c2.cast')] }] };
  delete cert.expectedItems; delete cert.taskCriteria; delete cert.purpose; delete cert.recipeDigest;
  write(f.head, expected, cert); f.saveState();
  return { ...f, prevHead, dir, ship, prevCert };
}

test('MONO-484 deploy preparation needs the green ship of the checked head itself', async t => {
  const f = secondBuildGate(t);
  pinLegacyQaFixtureReports(f.root);
  const { prepareQa } = await import('./orchestrator/qa.mjs');
  const configFile = path.join(f.root, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(f.config));
  const shipReport = (head, certificate) => { const file = path.join(f.root, `ship-${head.slice(0, 4)}.json`);
    fs.writeFileSync(file, JSON.stringify({ issue: f.issue, head, certificate })); return file; };
  const run = file => prepareQa({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipReport: file });
  assert.throws(() => run(path.join(f.root, 'absent-ship.json')));
  assert.throws(() => run(shipReport(f.prevHead, f.ship(f.prevHead))), /differs from ship/);
  const forged = path.join(f.root, 'ship-forged.json');
  fs.writeFileSync(forged, JSON.stringify({ issue: f.issue, head: f.head, certificate: f.ship(f.prevHead) }));
  assert.throws(() => run(forged));
  assert.equal(run(shipReport(f.head, f.ship(f.head))).state, 'passed');
});

test('MONO-484 qa.earlyStart is an optional boolean and never changes the merge gate', t => {
  const f = secondBuildGate(t);
  for (const earlyStart of [undefined, true, false]) {
    const config = { ...f.config, qa: { ...f.config.qa, ...(earlyStart === undefined ? {} : { earlyStart }) } };
    assert.equal(qaDeliveryState({ ...f.input, config }).state, 'passed');
    fs.renameSync(path.join(f.dir(f.head), 'task-report.json'), path.join(f.dir(f.head), 'held.json'));
    assert.equal(qaDeliveryState({ ...f.input, config }).state, 'waiting');
    fs.renameSync(path.join(f.dir(f.head), 'held.json'), path.join(f.dir(f.head), 'task-report.json'));
  }
  for (const earlyStart of ['true', 1, null])
    assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, earlyStart } }), /earlyStart must be boolean/);
});

test('MONO-481 qa.screenCheck is an optional boolean and not part of the recipe fingerprint', t => {
  const f = secondBuildGate(t);
  for (const screenCheck of [true, false]) {
    const config = { ...f.config, qa: { ...f.config.qa, screenCheck } };
    assert.equal(qaRecipeSource(config), 'config');
    assert.equal(qaDeliveryState({ ...f.input, config }).state, 'passed', 'the switch never changes the merge gate');
    assert.equal(qaRecipeDigest(config), qaRecipeDigest(f.config), 'a gate switch, not a recipe change');
  }
  assert.equal(Object.hasOwn(f.config.qa, 'screenCheck'), false);
  for (const screenCheck of ['true', 1, null, {}])
    assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, screenCheck } }), /screenCheck must be boolean/);
  assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, screenChecks: true } }), /unknown field/, 'unknown fields are still refused');
  // Codex review round 3 / MONO-506: an explicit true with host verification is refused; the default (absent) and false stay valid.
  const host = { ...f.config, orchestration: { delivery: { hostVerification: true } } };
  assert.throws(() => qaRecipeSource({ ...host, qa: { ...f.config.qa, screenCheck: true } }), /screenCheck and hostVerification cannot both be on/);
  for (const screenCheck of [false, undefined]) assert.equal(qaRecipeSource({ ...host, qa: { ...f.config.qa, ...(screenCheck === undefined ? {} : { screenCheck }) } }), 'config');
});

test('MONO-528 qa.seats: a whole number of seats only for mobile, not part of the recipe fingerprint', t => {
  const f = secondBuildGate(t);
  const mobile = { ...f.config, qa: { ...f.config.qa, mode: 'mobile', start: 'run --port $QA_PORT' } };
  const seats = { ...mobile, qa: { ...mobile.qa, seats: 3 } };
  assert.equal(qaRecipeSource(seats), 'config', 'qa.seats: 3 with mode mobile is valid');
  assert.equal(validateQaConfig(seats.qa, seats).seats, 3);
  assert.equal(qaRecipeDigest(seats), qaRecipeDigest(mobile), 'declaring seats keeps the fingerprint');
  assert.equal(qaRecipeDigest({ ...seats, qa: { ...seats.qa, seats: 1 } }), qaRecipeDigest(mobile));
  for (const bad of [0, -1, 1.5, '3', null, true])
    assert.throws(() => qaRecipeSource({ ...mobile, qa: { ...mobile.qa, seats: bad } }), /qa: seats must be a whole number of simulator seats, 1 or more/, `seats ${JSON.stringify(bad)}`);
  for (const mode of ['web', 'terminal', 'macos']) {
    const start = mode === 'web' ? f.config.qa.start : mode === 'terminal' ? 'node cli.mjs' : 'xcodebuild test';
    const qa = { ...f.config.qa, mode, start, seats: 2 };
    assert.throws(() => qaRecipeSource({ ...f.config, qa }), new RegExp(`seats applies only to mode mobile.*mode ${mode}`));
  }
  const macos = { ...f.config, qa: { ...f.config.qa, mode: 'macos', start: 'xcodebuild test -scheme App' } };
  assert.equal(qaRecipeSource(macos), 'config', 'mode macos is valid without $QA_PORT');
  assert.equal(qaRecipeMode(macos), 'macos');
  assert.notEqual(qaRecipeDigest(macos), qaRecipeDigest(mobile));
  assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, mode: 'mobile', start: 'xcodebuild test' } }), /start must use the assigned \$QA_PORT/);
  assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, mode: 'web', start: 'serve' } }), /start must use the assigned \$QA_PORT/);
  assert.throws(() => qaRecipeSource({ ...f.config, qa: { ...f.config.qa, mode: 'desktop', start: 'run' } }), /mode must be web, terminal, mobile or macos/);
  // forbiddenActions is the stand's contract: changing it changes the fingerprint (the next pass is full).
  assert.notEqual(qaRecipeDigest({ ...seats, qa: { ...seats.qa, forbiddenActions: [...seats.qa.forbiddenActions, 'Do not stop a neighbour run'] } }), qaRecipeDigest(seats));
});

test('MONO-484 review: switching the product recipe refuses the saved pass', t => {
  const f = secondBuildGate(t);
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  const mobile = { ...f.config, qa: { ...f.config.qa, mode: 'mobile', start: 'run --port $QA_PORT' } };
  const result = qaDeliveryState({ ...f.input, config: mobile });
  assert.equal(result.state, 'failed'); assert.match(result.reason, /recipe changed/);
  assert.notEqual(qaRecipeDigest(mobile), qaRecipeDigest(f.config));
  assert.equal(qaRecipeDigest({ ...f.config, qa: { ...f.config.qa, earlyStart: true, beforeMerge: true } }), qaRecipeDigest(f.config));
  assert.match(qaRecipeDigest({ projectName: 'Mono' }), /^[a-f0-9]{64}$/);
});

test('MONO-484 review 2: the saved current fingerprint must match the live recipe, not be replaced by it', t => {
  const f = secondBuildGate(t);
  const r1 = qaRecipeDigest(f.config), r2 = '0'.repeat(64);
  const file = path.join(f.dir(f.head), 'task-expected.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Prior R1, current saved R2, live config R1: refused at the gate as at the certificate check.
  fs.writeFileSync(file, JSON.stringify({ ...saved, recipeDigest: r2 }));
  let result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /recipe changed/);
  fs.writeFileSync(file, JSON.stringify({ ...saved, recipeDigest: r1 }));
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

test('MONO-484 review: an early pass on a head that never got green Ship never opens the gate', t => {
  const f = secondBuildGate(t);
  // Head A was tested early, failed, and was replaced by B before its Ship went green.
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  // A alone never opens merge: without A's own green ship certificate the gate refuses.
  f.state.tasks[f.issue].head = f.prevHead; f.saveState();
  for (const shipCertificate of [undefined, f.ship(f.head)]) {
    const result = qaDeliveryState({ ...f.input, head: f.prevHead, shipCertificate });
    assert.equal(result.state, 'failed'); assert.match(result.reason, /ship (?:report|certificate)|Head SHA|head/i);
  }
  // Even with A's ship certificate, A's own verdict is failed.
  assert.match(qaDeliveryState({ ...f.input, head: f.prevHead, shipCertificate: f.ship(f.prevHead) }).reason, /failed/);
});

test('MONO-503 the gate opens with successor bugs, and lists them', t => {
  const f = secondBuildGate(t);
  const file = path.join(f.dir(f.head), 'task-report.json');
  const cert = JSON.parse(JSON.parse(fs.readFileSync(file, 'utf8')).certificate.replace(/^mono-qa certificate\n/, ''));
  cert.items[1] = { ...cert.items[1], outcome: 'failed', reason: 'Hint offset' };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint offset against the mockup' }];
  fs.writeFileSync(file, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  assert.deepEqual(core({ ...qaDeliveryState(f.input), successors: qaDeliveryState(f.input).successors.map(({ found, ...bug }) => bug) }), { state: 'passed', reason: 'task QA passed',
    successors: [{ ...cert.bugs[0], head: f.head, scope: 'task' }] });
});

// MONO-520: the gate reads the four lists before the verdict and hands them out in every connected state.
function kindGate(t, name) {
  const f = fixture(t);
  const data = typeof name === 'string' ? JSON.parse(fs.readFileSync(new URL(`./fixtures/qa-kinds/${name}.json`, import.meta.url))) : name;
  const dir = path.join(f.root, 'qa', f.issue, f.head);
  const abs = rel => { const file = path.join(dir, rel); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `evidence ${rel}`); return file; };
  const expected = { scope: 'task', issue: f.issue, head: f.head, base: 'b'.repeat(40), kind: 'behavior', mode: 'ship',
    recipeSource: 'config', evidenceRoot: dir, ...data.expected };
  const cert = { scope: 'task', issue: f.issue, head: f.head, base: expected.base, mode: 'ship', recipeSource: 'config',
    gateEligible: true, kind: 'behavior', ...data.certificate };
  for (const item of cert.items) item.evidence = item.evidence.map(abs);
  const save = () => {
    fs.writeFileSync(path.join(dir, 'task-expected.json'), JSON.stringify(expected));
    fs.writeFileSync(path.join(dir, 'task-report.json'), JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  };
  f.saveState(); save();
  const configFile = path.join(f.root, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(f.config));
  const shipFile = path.join(f.root, 'ship.json');
  fs.writeFileSync(shipFile, JSON.stringify({ issue: f.issue, head: f.head, certificate: f.input.shipCertificate }));
  const cli = (script, args) => spawnSync(process.execPath, [path.resolve(script), ...args], { encoding: 'utf8' });
  const prepare = () => cli('scripts/orchestrator/qa.mjs', ['prepare', '--root', f.root, '--config', configFile,
    '--issue', f.issue, '--head', f.head, '--ship-report', shipFile]);
  const status = () => cli('scripts/delivery-state.mjs', ['qa-status', '--root', f.root, '--config', configFile, '--report', shipFile]);
  return { ...f, expected, cert, save, abs, prepare, status };
}
const items = rows => rows.map(row => row.item);

test('MONO-520 pass 5 with kind fails the gate and the lists reach prepare, qa-status and the error', t => {
  const f = kindGate(t, 'pass5-kind');
  const qa = qaDeliveryState(f.input);
  assert.equal(qa.state, 'failed'); assert.match(qa.reason, /task QA failed/);
  assert.deepEqual([items(qa.lists.polish), items(qa.lists.holding)], [['L04'], ['S04']]);
  assert.ok(items(qa.lists.passed).includes('V04'));
  assert.equal(qa.lists.holding[0].scope, 'task');
  assert.throws(() => requireQaPassed(f.input), error => {
    assert.match(error.message, /^QA: failed: task QA failed$/);
    assert.deepEqual(items(error.lists.holding), ['S04']); assert.equal(error.qa.state, 'failed'); return true;
  });
  for (const run of [f.prepare, f.status]) {
    const result = run();
    assert.notEqual(result.status, 0, result.stderr);
    const printed = JSON.parse(result.stdout);
    assert.equal(printed.state, 'failed');
    assert.deepEqual([items(printed.lists.polish), items(printed.lists.holding)], [['L04'], ['S04']]);
  }
});

test('MONO-520 AE4 gate: the look stand gap alone passes with a mark, unverified balance and top-up hold', t => {
  const f = kindGate(t, 'ae4');
  let qa = qaDeliveryState(f.input);
  assert.equal(qa.state, 'failed');
  assert.deepEqual([items(qa.lists.standGap), items(qa.lists.holding).sort()], [['L-EMPTY'], ['A-TOPUP', 'V-BALANCE']]);
  f.cert.verdict = 'passed';
  for (const item of f.cert.items.filter(entry => ['V-BALANCE', 'A-TOPUP'].includes(entry.id))) {
    item.outcome = 'passed'; delete item.reason; item.evidence = [f.abs(`ae4/${item.id}.cast`)];
  }
  f.save();
  qa = qaDeliveryState(f.input);
  assert.equal(qa.state, 'passed');
  assert.deepEqual([items(qa.lists.standGap), qa.lists.holding], [['L-EMPTY'], []]);
  const printed = f.prepare(); assert.equal(printed.status, 0, printed.stderr);
  assert.deepEqual(items(JSON.parse(printed.stdout).lists.standGap), ['L-EMPTY']);
});

test('MONO-520 empty feed shape opens the gate with the feed in the stand-gap list', t => {
  const f = kindGate(t, 'feed-stand-gap');
  const qa = qaDeliveryState(f.input);
  assert.equal(qa.state, 'passed');
  assert.deepEqual(items(qa.lists.standGap), ['L-FEED']);
  assert.equal(qa.lists.passed.find(row => row.item === 'A-SEARCH').artboard, 'artboard-05');
});

test('MONO-520 waiting and old certificates still carry lists; an unconnected product has none', t => {
  const f = fixture(t);
  assert.deepEqual(qaDeliveryState(f.input).lists, { passed: [], holding: [], polish: [], standGap: [], separate: [] });
  f.saveState(); f.save();
  assert.deepEqual(items(qaDeliveryState(f.input).lists.passed), ['C1']);
  assert.equal(Object.hasOwn(qaDeliveryState({ config: {} }), 'lists'), false);
});

// MONO-521 (U6 b): a pass interrupted by a transient failure continues from the first item without a result.
// Synthetic three-item pass of a task with a look remark; the old report on the same build stands for an earlier pass.
const passData = {
  expected: { expectedItems: [
    { id: 'A1', source: 'design', kind: 'action', artboard: '01', mode: 'light', expectation: 'Save stores the entry.' },
    { id: 'L1', source: 'design', kind: 'look', artboard: '01', mode: 'light', expectation: 'Artboard 01 in light mode.' },
    { id: 'V2', source: 'design', kind: 'value', artboard: '02', mode: 'dark', expectation: 'The total shows the sum.' },
  ], taskCriteria: ['A1', 'V2'] },
  certificate: { verdict: 'passed', items: [
    { id: 'A1', source: 'design', expectation: 'Save stores the entry.', outcome: 'passed', evidence: ['a1.mp4'] },
    { id: 'L1', source: 'design', expectation: 'Artboard 01 in light mode.', outcome: 'failed', reason: 'The title font is smaller.', evidence: ['l1.png'] },
    { id: 'V2', source: 'design', expectation: 'The total shows the sum.', outcome: 'passed', evidence: ['v2.png'] },
  ], bugs: [{ id: 'R1', class: 'successor', why: 'visual', item: 'L1', summary: 'Smaller title font' }] },
};
const at = minutes => new Date(Date.parse('2026-11-29T17:51:00Z') + minutes * 60000).toISOString();
function passGate(t) {
  const f = kindGate(t, structuredClone(passData));
  // Steps and pauses name their pass (MONO-529 review 3); every pass of these tests is pass 1 when it steps.
  const proof = path.join(f.root, 'qa', f.issue, f.head, 'proof.txt'); fs.writeFileSync(proof, 'seen');
  const base = { root: f.root, issue: f.issue, head: f.head, scope: 'task', pass: 1, shipCertificate: f.input.shipCertificate, evidence: [proof] };
  const publish = pass => { f.cert.pass = pass; f.save(); };
  return { ...f, proof, base, publish, progress: () => JSON.parse(fs.readFileSync(progressFile(f.root, f.issue, f.head, 'task'), 'utf8')) };
}

test('MONO-521 AE3: a pass cut by the request limit waits, resumes from the first item without a result and closes on its own certificate', t => {
  const f = passGate(t);
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'the earlier report on this build');
  assert.deepEqual(startPass({ ...f.base, config: f.config, now: at(0) }), { action: 'start', pass: 1, next: 'A1', pending: ['A1', 'L1', 'V2'],
    file: progressFile(f.root, f.issue, f.head, 'task') });
  recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(2) });
  pausePass({ ...f.base, reason: 'limit', now: at(3), journal: null });
  const waiting = qaDeliveryState(f.input);
  assert.equal(waiting.state, 'waiting', 'an open progress file holds the gate even over the earlier report');
  assert.match(waiting.reason, /task pass 1 on a{40} is not finished \(paused: limit\)/);
  assert.throws(() => requireQaPassed(f.input), /QA: waiting/);
  const resumed = startPass({ ...f.base, config: f.config, now: at(65) });
  assert.deepEqual([resumed.action, resumed.pass, resumed.next, resumed.pending], ['resume', 1, 'L1', ['L1', 'V2']]);
  recordStep({ ...f.base, item: 'L1', result: 'failed', now: at(66) });
  recordStep({ ...f.base, item: 'V2', result: 'passed', now: at(67) });
  // The earlier full report (no pass number) neither closes the file nor opens the gate.
  assert.match(settlePass({ ...f.base, config: f.config, now: at(68) }).reason, /not of pass 1/);
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  f.publish(1);
  assert.deepEqual(settlePass({ ...f.base, config: f.config, now: at(70) }), { action: 'closed', pass: 1, artboards: ['01', '02'] });
  const closed = f.progress();
  assert.deepEqual([closed.closedAt, closed.closedBy, closed.pauses.map(pause => pause.reason), closed.resumes.length, closed.artboards],
    [at(70), 'certificate', ['limit'], 1, ['01', '02']], 'the closed file stays as the record of pauses, resumes and artboards');
  assert.match(closed.certificate, /^[a-f0-9]{64}$/);
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'a closed file does not hold the gate');
  assert.deepEqual(readRemarks(f.root, f.issue).map(remark => [remark.id, remark.item, remark.artboard, remark.mode]), [[`V-${f.head.slice(0, 12)}-p1-R1`, 'L1', '01', 'light']]);
});

test('MONO-521 another key (recipe, expectations) starts the current list from nothing under a new number; the old file is kept closed', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(1) });
  pausePass({ ...f.base, reason: 'stand', now: at(2), journal: null });
  const config = { ...f.config, qa: { ...f.config.qa, start: 'node --version --changed' } };
  const restarted = startPass({ ...f.base, config, now: at(10) });
  assert.deepEqual([restarted.action, restarted.pass, restarted.next], ['start', 2, 'A1'], 'a changed recipe: nothing is kept');
  const old = JSON.parse(fs.readFileSync(path.join(f.root, 'qa', f.issue, f.head, 'task-progress-1.json'), 'utf8'));
  assert.deepEqual([old.closedBy, old.closedAt, Object.keys(old.results)], ['key-changed', at(10), ['A1']]);
  f.expected.expectedItems[2].expectation = 'The total shows the sum in the account currency.'; f.save();
  const third = startPass({ ...f.base, config, now: at(20) });
  assert.deepEqual([third.action, third.pass, third.next], ['start', 3, 'A1'], 'changed expectations: nothing is kept');
  // A complete report of pass 2 on the same build does not close pass 3.
  for (const item of f.cert.items) if (item.id === 'V2') item.expectation = f.expected.expectedItems[2].expectation;
  f.publish(2);
  assert.match(settlePass({ ...f.base, config, now: at(30) }).reason, /not of pass 3/);
  assert.equal(qaDeliveryState({ ...f.input, config }).state, 'waiting');
});

test('MONO-1199: a risky task without host QA state says it waits for the tester', t => {
  const f = fixture(t), configFile = path.join(f.root, 'config.json'), report = path.join(f.root, 'ship.json');
  fs.writeFileSync(configFile, JSON.stringify(f.config));
  fs.writeFileSync(report, JSON.stringify({ issue: f.issue, head: f.head, certificate: f.input.shipCertificate }));
  const status = spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), 'qa-status', '--root', f.root,
    '--config', configFile, '--report', report], { encoding: 'utf8' });
  assert.equal(status.status, 2, status.stderr);
  const { state, reason, waitingOn } = JSON.parse(status.stdout);
  assert.deepEqual({ state, reason, waitingOn }, { state: 'waiting', reason: 'QA: ждёт проверки тестировщиком', waitingOn: 'other' });
});

test('MONO-1199: progress step names evidence outside the pass folder at once', t => {
  const f = passGate(t), outside = path.join(f.root, 'outside.txt'), linked = path.join(path.dirname(f.proof), 'linked.txt');
  fs.writeFileSync(outside, 'seen'); fs.symlinkSync(outside, linked);
  startPass({ ...f.base, config: f.config, now: at(0) });
  const step = file => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'progress', 'step', '--root', f.root,
    '--issue', f.issue, '--head', f.head, '--pass', '1', '--item', 'A1', '--result', 'passed', '--evidence', file], { encoding: 'utf8' });
  for (const file of [outside, linked]) {
    const refused = step(file);
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(`evidence is outside the pass folder: ${file}; save it in ${f.expected.evidenceRoot}`), refused.stderr);
  }
  assert.deepEqual(f.progress().results, {}, 'nothing is recorded');
  const accepted = step(f.proof); assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(f.progress().results.A1.result, 'passed');
});

test('MONO-1297: progress step records ten evidence files inside a .mono folder passed as a comma-separated list', t => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-long-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, '.mono', 'orchestrator', 'demo');
  const issue = 'EXAMPLE-1', head = 'a'.repeat(40), base = 'b'.repeat(40);
  const config = { projectName: 'Example', qa: { mode: 'terminal', install: [], start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'copy SHA' },
    data: { source: 'local-fixtures', description: 'scratch' }, forbiddenActions: ['external writes'] } };
  const dir = path.join(root, 'qa', issue, head);
  const nested = path.join(dir, 'a'.repeat(180), 'b'.repeat(180));
  fs.mkdirSync(nested, { recursive: true });
  const files = Array.from({ length: 10 }, (_, i) => {
    const file = path.join(nested, `screen-${i}.png`);
    fs.writeFileSync(file, `proof-${i}`);
    return file;
  });
  const evidence = files.join(',');
  assert.ok(evidence.length > 4096, 'list exceeds both macOS and Linux PATH_MAX');
  const expected = { scope: 'task', issue, head, base, kind: 'behavior', mode: 'ship', recipeSource: 'config',
    evidenceRoot: dir, expectedItems: [{ id: 'L5', source: 'design', kind: 'look', artboard: '05', mode: 'light', expectation: 'Looks right.' }], taskCriteria: [] };
  fs.writeFileSync(path.join(dir, 'task-expected.json'), JSON.stringify(expected));
  startPass({ root, issue, head, scope: 'task', config, now: at(0) });
  const step = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'progress', 'step', '--root', root,
    '--issue', issue, '--head', head, '--pass', '1', '--item', 'L5', '--result', 'passed', '--evidence', evidence], { encoding: 'utf8' });
  assert.equal(step.status, 0, step.stderr);
  const recorded = JSON.parse(fs.readFileSync(progressFile(root, issue, head, 'task'), 'utf8'));
  assert.equal(recorded.results.L5.result, 'passed');
  assert.deepEqual(recorded.results.L5.evidence, files);
});

test('MONO-1135: a continued pass keeps only passed items with their evidence in place; the rest is checked again', t => {
  const f = passGate(t), gone = path.join(path.dirname(f.proof), 'gone.txt');
  const launch = now => openQaPass({ ...f.base, config: f.config, family: 'claude', model: 'fixture-model', effort: 'high',
    mainVideo: path.join(f.root, 'qa', f.issue, f.head, 'pass.mp4'), now }).progress;
  const step = (item, result, evidence = [f.proof], pass = 1) => recordStep({ ...f.base, pass, item, result, evidence, now: at(1) });
  const resume = pass => startPass({ ...f.base, pass, config: f.config, now: at(5) });
  launch(at(0));
  assert.throws(() => step('A1', 'passed', [f.proof + '.none']), /evidence is missing or empty/);
  assert.throws(() => step('A1', 'passed', []), /passed needs its evidence/);
  for (const result of ['failed', 'unverified']) {
    step('A1', result);
    assert.deepEqual(resume().pending, ['A1', 'L1', 'V2'], `${result} is not a proof`);
  }
  step('A1', 'passed'); step('L1', 'failed');
  fs.writeFileSync(gone, 'seen'); step('V2', 'passed', [gone]); fs.rmSync(gone);
  assert.deepEqual(resume().pending, ['L1', 'V2'], 'the evidence of V2 is gone');
  step('L1', 'failed');
  const second = launch(at(10));
  assert.deepEqual([second.action, second.pass, second.proved, second.pending], ['start', 2, ['A1'], ['L1', 'V2']]);
  assert.deepEqual(f.progress().results, { A1: { result: 'passed', at: at(1), evidence: [f.proof], inherited: true } });
  pausePass({ ...f.base, pass: 2, reason: 'invalid', now: at(11), journal: null });
  const dead = { ...f.base, pass: 2, now: at(11), journal: null };
  assert.throws(() => pausePass({ ...dead, reason: 'limit' }), /no open pass/, 'nothing brings an invalid pass back');
  f.publish(2);
  assert.throws(() => settlePass({ ...dead, config: f.config }), /no open pass/);
  assert.match(qaDeliveryState(f.input).reason, /declared invalid/);
  assert.deepEqual(launch(at(12)).pending, ['A1', 'L1', 'V2']);
});

test('MONO-1135: a GPT line `passed` without evidence is no result: it neither proves an item nor lifts a failure', t => {
  const f = passGate(t);
  const launch = now => openQaPass({ ...f.base, config: f.config, family: 'gpt', model: 'fixture-model', effort: 'high',
    mainVideo: path.join(f.root, 'qa', f.issue, f.head, 'pass.mp4'), now }).progress;
  const write = (...lines) => { const file = f.progress().itemsFile; fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n')); };
  const line = (id, outcome, evidence) => ({ id, outcome, evidence });
  launch(at(0));
  write(line('A1', 'failed', [f.proof]), line('A1', 'passed', []), line('V2', 'passed', [f.proof]));
  assert.deepEqual(launch(at(1)).pending, ['A1', 'L1']);
  // The second launch fails the kept item: an empty `passed` after it does not make the certificate green.
  write(line('V2', 'failed', [f.proof]), line('V2', 'passed', []));
  f.publish(2);
  assert.match(settlePass({ ...f.base, pass: 2, config: f.config, now: at(2) }).reason, /other results than the pass recorded for V2/);
});

test('MONO-1135: a pass closed with a certificate is never continued, and another build starts from nothing', t => {
  const f = passGate(t);
  const launch = (now, head = f.head) => openQaPass({ ...f.base, head, config: f.config, family: 'claude', model: 'fixture-model', effort: 'high',
    mainVideo: path.join(f.root, 'qa', f.issue, head, 'pass.mp4'), now }).progress;
  launch(at(0));
  for (const [n, item] of ['A1', 'L1', 'V2'].entries())
    recordStep({ ...f.base, item, result: item === 'L1' ? 'failed' : 'passed', now: at(n + 1) });
  // The interrupted pass has proved items; a new build does not take them.
  const next = 'c'.repeat(40), nextDir = path.join(f.root, 'qa', f.issue, next);
  fs.mkdirSync(nextDir, { recursive: true });
  fs.writeFileSync(path.join(nextDir, 'task-expected.json'), JSON.stringify({ ...f.expected, head: next, evidenceRoot: nextDir }));
  assert.deepEqual(launch(at(5), next).pending, ['A1', 'L1', 'V2']);
  f.publish(1);
  assert.equal(settlePass({ ...f.base, config: f.config, now: at(6) }).action, 'closed');
  const again = launch(at(7));
  assert.deepEqual([again.pass, again.pending, again.proved], [2, ['A1', 'L1', 'V2'], undefined]);
  assert.deepEqual(f.progress().results, {});
});

test('MONO-1135: a release check lists every change since the previous release, risky and unrecorded first', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-release-scope-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const commit = title => git('commit', '-q', '--allow-empty', '-m', title);
  commit('APP-1: shipped before'); git('tag', 'v1');
  for (const title of ['APP-2: copy', 'APP-3: payments', 'Fix a typo', 'APP-4: list']) commit(title);
  fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ 'APP-2': { risk: 'tiny' }, 'APP-3': { risk: 'risky' } }));
  // The attempt is retired: its launch file still names the risk.
  fs.mkdirSync(path.join(root, 'dispatch/APP-4-a1'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dispatch/APP-4-a1/pins.json'), JSON.stringify({ risk: 'standard' }));
  const scope = releaseScope({ root, repo: root, from: 'v1', to: 'main' });
  const list = value => value.changes.map(change => [change.issue, change.risk]);
  assert.deepEqual(list(scope), [['APP-3', 'risky'], [null, null], ['APP-2', 'tiny'], ['APP-4', 'standard']]);
  assert.deepEqual([scope.base, scope.head], [git('rev-parse', 'v1'), git('rev-parse', 'main')]);
  assert.throws(() => releaseScope({ root, repo: root, from: 'main', to: 'v1' }), /not an ancestor/);
  // A task on a merged side branch, two tasks in one title, and a later ordinary attempt of a risky task.
  git('tag', 'v2'); git('switch', '-q', '-c', 'side'); commit('APP-5: migrate'); git('switch', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Merge feature', 'side'); commit('APP-6 and APP-7: copy and auth'); commit('APP-5: copy');
  for (const [attempt, risk] of [['APP-5-a1', 'risky'], ['APP-5-a2', 'tiny'], ['APP-6-a1', 'tiny'], ['APP-7-a1', 'risky']]) {
    fs.mkdirSync(path.join(root, 'dispatch', attempt)); fs.writeFileSync(path.join(root, 'dispatch', attempt, 'pins.json'), JSON.stringify({ risk }));
  }
  const next = releaseScope({ root, repo: root, from: 'v2', to: 'main' });
  assert.deepEqual(list(next), [['APP-5', 'risky'], ['APP-7', 'risky'], [null, null], ['APP-6', 'tiny']]);
  assert.deepEqual(next.changes[0].commits.map(row => row.title), ['APP-5: migrate', 'APP-5: copy']);
  const cli = execFileSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'release-scope', '--root', root, '--repo', root, '--from', 'v1', '--to', 'v2'], { encoding: 'utf8' });
  assert.equal(JSON.parse(cli).changes.length, 4);
});

test('MONO-521 crash between the certificate and the close: the next host step moves remarks without duplicates, then closes', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  for (const [n, item] of ['A1', 'L1', 'V2'].entries()) recordStep({ ...f.base, item, result: item === 'L1' ? 'failed' : 'passed', now: at(n + 1) });
  f.publish(1);
  // The host died after moving the remarks, before closing: the gate still waits.
  transferCertificateRemarks(f.root, f.issue, f.cert, f.expected);
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  // A report missing an item of the list does not close the file either.
  const full = f.cert.items;
  f.cert.items = full.slice(0, 2); f.save();
  assert.match(settlePass({ ...f.base, config: f.config, now: at(9) }).reason, /no result for V2/);
  f.cert.items = full; f.save();
  assert.equal(settlePass({ ...f.base, config: f.config, now: at(10) }).action, 'closed');
  assert.equal(readRemarks(f.root, f.issue).length, 1, 'one remark, no duplicate after the repeated transfer');
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  assert.deepEqual(items(qaDeliveryState(f.input).lists.polish), ['L1']);
});

test('MONO-521 an unreadable or symlinked progress file holds the gate', t => {
  const f = passGate(t);
  const file = progressFile(f.root, f.issue, f.head, 'task');
  fs.writeFileSync(file, '{not json');
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  fs.rmSync(file); fs.writeFileSync(path.join(f.root, 'elsewhere.json'), JSON.stringify({ closedAt: at(1) }));
  fs.symlinkSync(path.join(f.root, 'elsewhere.json'), file);
  assert.match(qaDeliveryState(f.input).reason, /unreadable/);
});

// The power journal format of `pmset -g log`: local time with its offset, a padded type column, a tab, details.
const pmsetLines = [
  'Total Sleep/Wakes since boot:400',
  '2026-11-30 01:51:04 +0800 Assertions          \tPID 996(cloudd) Created PreventUserIdleSystemSleep "x" 00:00:00',
  '2026-11-30 02:05:00 +0800 Wake Requests       \t[process=mDNSResponder request=Maintenance deltaSecs=515]',
  '2026-11-30 03:43:29 +0800 Sleep               \tEntering Sleep state due to \'Clamshell Sleep\':TCPKeepAlive=active Using AC (Charge:80%) 4 secs',
  '2026-11-30 03:44:10 +0800 DarkWake            \tDarkWake from Deep Idle [CDNPB] : due to rtc/Maintenance Using AC (Charge:80%) 10 secs',
  '2026-11-30 03:44:20 +0800 Sleep               \tEntering Sleep state due to \'Maintenance Sleep\':TCPKeepAlive=active Using AC (Charge:80%) 68 secs',
  '2026-11-30 09:00:00 +0800 Wake                \tDarkWake to FullWake from Deep Idle [CDNVA] : due to UserActivity Assertion Using BATT (Charge:100%)',
  '2026-11-30 09:00:01 +0800 WakeDetails         \tDriverReason:UserActivity',
];

test('MONO-521 pmset journal: only Sleep, Wake and DarkWake lines, local time with its offset', () => {
  const events = parsePmsetLog(pmsetLines.join('\n'));
  assert.deepEqual(events.map(event => [event.type, new Date(event.at).toISOString(), event.reason]), [
    ['Sleep', '2026-11-29T19:43:29.000Z', 'Clamshell Sleep'],
    ['DarkWake', '2026-11-29T19:44:10.000Z', null],
    ['Sleep', '2026-11-29T19:44:20.000Z', 'Maintenance Sleep'],
    ['Wake', '2026-11-30T01:00:00.000Z', null],
  ]);
  assert.equal(parsePmsetLog('2026-11-30 03:43:29 -0500 Sleep               \tEntering Sleep state due to \'Idle Sleep\'')[0].at, Date.parse('2026-11-30T08:43:29Z'));
  // Pass 4 shape: steps passed until the lid closed, then the stand answered 500.
  assert.deepEqual(detectSleep({ journal: pmsetLines.join('\n'), from: '2026-11-29T19:06:15Z', to: '2026-11-29T20:30:00Z' }),
    { sleep: true, source: 'pmset', at: '2026-11-29T19:43:29.000Z', reason: 'Clamshell Sleep' });
  assert.deepEqual(detectSleep({ journal: pmsetLines.join('\n'), from: '2026-11-30T02:00:00Z', to: '2026-11-30T03:00:00Z' }), { sleep: false, source: 'pmset' });
  // A failed or unavailable pmset call is «no journal», never «no sleep».
  assert.equal(readPmsetLog(() => ({ status: 1, stdout: '' })), null);
  assert.equal(readPmsetLog(() => ({ status: null, error: new Error('ENOBUFS'), stdout: 'partial' })), null);
});

test('MONO-684 windows subtract all overlapping sleep and retain the awake time before sleep', () => {
  const start = Date.parse('2026-12-10T00:01:00Z');
  const events = parsePmsetLog([
    '2026-12-10 00:00:50 +0000 Sleep\tEntering Sleep state',
    '2026-12-10 00:01:10 +0000 Wake\tWake from Sleep',
    '2026-12-10 00:02:40 +0000 Sleep\tEntering Sleep state',
    '2026-12-10 00:03:00 +0000 DarkWake\tMaintenance',
    '2026-12-10 00:03:10 +0000 Sleep\tEntering Sleep state',
    '2026-12-10 00:03:40 +0000 Wake\tWake from Sleep',
  ].join('\n'));
  assert.equal(awakeWindow(start, start + 160_000, events).ms, 90_000);
  assert.equal(awakeWindow(start + 10_000, start + 189_000, events).ms, 119_000);
  assert.equal(awakeWindow(start + 10_000, start + 190_000, events).ms, 120_000);
  assert.equal(awakeWindow(start, start + 130_000, events).ms, 90_000);
  assert.match(awakeWindow(start, start + 130_000, null).text, /сон не учтён/u);
  assert.equal(awakeWindow(start, start + 130_000, null).ms, 130_000);
  // A reboot after Sleep logs `Start` (powerd started) without a `Wake`; awake time resumes at `Start`.
  const rebootEvents = parsePmsetLog([
    '2026-12-22 20:15:48 +0800 Sleep               \tEntering Sleep state due to \'Maintenance Sleep\'',
    '2026-12-22 20:18:52 +0800 Start               \tpowerd process is started',
  ].join('\n'));
  const postBoot = Date.parse('2026-12-22T12:20:00Z');
  assert.equal(awakeWindow(postBoot, postBoot + 10_000, rebootEvents).ms, 10_000);
});

test('MONO-521 sleep without a journal: a gap over 10 minutes followed by a stand failure; a long successful step is not sleep', t => {
  assert.deepEqual(sleepByGap([{ at: at(0), stand: 'ok' }, { at: at(3), stand: 'ok' }, { at: at(25), stand: 'failed' }]), { from: at(3), to: at(25), gapMs: 22 * 60000 });
  assert.equal(sleepByGap([{ at: at(0), stand: 'ok' }, { at: at(25), stand: 'ok' }, { at: at(26), stand: 'failed' }]), null, 'a long step that succeeded');
  assert.equal(sleepByGap([{ at: at(0), stand: 'ok' }, { at: at(9), stand: 'failed' }]), null, 'a short gap is a stand failure');
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(1) });
  recordStep({ ...f.base, stand: 'failed', now: at(30) });
  assert.deepEqual(pausePass({ ...f.base, reason: 'stand', now: at(31), journal: null }).reason, 'sleep', 'no journal: the gap rule');
  assert.equal(pausePass({ ...f.base, reason: 'stand', now: at(32), journal: pmsetLines.join('\n') }).reason, 'stand', 'a journal without sleep in the pass wins over the gap');
  assert.throws(() => recordStep({ ...f.base, item: 'X', result: 'passed', now: at(33) }), /unknown item X/);
  assert.throws(() => pausePass({ ...f.base, reason: 'tired', now: at(33), journal: null }), /pause reason/);
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
});

// Review round 1 on MONO-521: settle checks what the report is; a closed pass binds the report it was closed with.
test('MONO-521 settle refuses a report of another build or without outcomes; an older report put back over a closed pass holds', t => {
  const f = passGate(t);
  const older = fs.readFileSync(path.join(f.root, 'qa', f.issue, f.head, 'task-report.json'));
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.cert.pass = 1; f.cert.head = 'c'.repeat(40); f.save();
  assert.match(settlePass({ ...f.base, config: f.config, now: at(5) }).reason, /another scope, task, base or build/);
  f.cert.head = f.head; const outcome = f.cert.items[2].outcome; delete f.cert.items[2].outcome; f.save();
  assert.match(settlePass({ ...f.base, config: f.config, now: at(6) }).reason, /no result for V2/);
  f.cert.items[2].outcome = outcome; f.save();
  assert.equal(settlePass({ ...f.base, config: f.config, now: at(7) }).action, 'closed');
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  fs.writeFileSync(path.join(f.root, 'qa', f.issue, f.head, 'task-report.json'), older);
  const held = qaDeliveryState(f.input);
  assert.deepEqual([held.state, /not the certificate pass 1 was closed with/.test(held.reason)], ['waiting', true]);
});

test('MONO-521 a change and a release pass over the same items have different keys', t => {
  const f = passGate(t);
  f.expected.purpose = 'change'; f.save();
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.expected.purpose = 'release'; f.save();
  assert.deepEqual(startPass({ ...f.base, config: f.config, now: at(1) }).action, 'start');
});

// Review round 2 on MONO-521.
test('MONO-521 settle needs the results the pass recorded; no-behavior has no progress; a dead lock is taken over', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  recordStep({ ...f.base, item: 'A1', result: 'failed', now: at(1) });
  f.publish(1);
  assert.match(settlePass({ ...f.base, config: f.config, now: at(2) }).reason, /other results than the pass recorded for A1/);
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(3) });
  // A host that died inside its step (here: killed while holding the task mutex) does not block recovery.
  const killed = spawnSync(process.execPath, [probeScript, JSON.stringify({ kind: 'die', root: f.root, issue: f.issue })], { encoding: 'utf8' });
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(settlePass({ ...f.base, config: f.config, now: at(4) }).action, 'closed');
  f.expected.kind = 'no-behavior'; f.save();
  assert.throws(() => startPass({ ...f.base, config: f.config, now: at(5) }), /no-behavior pass has no items to continue/);
});

test('MONO-521 a project pass records its visual remarks apart from the task pass of the same build', t => {
  const f = passGate(t);
  transferCertificateRemarks(f.root, f.issue, { ...f.cert, pass: 1 }, f.expected);
  transferCertificateRemarks(f.root, f.issue, { ...f.cert, scope: 'project', project: 'P', pass: 1 }, f.expected);
  assert.deepEqual(readRemarks(f.root, f.issue).map(remark => remark.id),
    [`V-${f.head.slice(0, 12)}-p1-R1`, `V-${f.head.slice(0, 12)}-project-p1-R1`]);
  const [first] = readRemarks(f.root, f.issue);
  assert.ok(first.evidence.every(file => file.startsWith(path.join(fs.realpathSync(f.root), 'qa', f.issue, f.head) + path.sep)));
});

// MONO-529 finding 12: before a rollback to 0.58 the host lists every pass that would hold the 0.59 gate.
test('MONO-529 finding 12: rollback-check lists an open pass and a closed one whose report was replaced, nothing else', t => {
  const f = passGate(t);
  const run = () => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'rollback-check', '--root', f.root], { encoding: 'utf8' });
  assert.deepEqual([run().status, JSON.parse(run().stdout)], [0, { held: [], remarks: [], separate: [] }], 'a report without a progress file is read alike by both');
  const older = fs.readFileSync(path.join(f.root, 'qa', f.issue, f.head, 'task-report.json'));
  startPass({ ...f.base, config: f.config, now: at(0) });
  let out = run();
  assert.equal(out.status, 1); assert.deepEqual(JSON.parse(out.stdout).held.map(row => [row.issue, row.scope]), [[f.issue, 'task']]);
  for (const [id, minute] of [['A1', 1], ['L1', 2], ['V2', 3]]) recordStep({ ...f.base, item: id, result: id === 'L1' ? 'failed' : 'passed', now: at(minute) });
  f.publish(1);
  assert.equal(settlePass({ ...f.base, config: f.config, now: at(4) }).action, 'closed');
  assert.equal(run().status, 0);
  // MONO-529 review 3: the open visual remark the green pass left in the ledger is listed for filing before a rollback.
  assert.deepEqual(JSON.parse(run().stdout).remarks.map(row => [row.issue, row.id, row.item]), [[f.issue, `V-${f.head.slice(0, 12)}-p1-R1`, 'L1']]);
  fs.writeFileSync(path.join(f.root, 'qa', f.issue, f.head, 'task-report.json'), older);
  out = run();
  assert.equal(out.status, 1); assert.match(JSON.parse(out.stdout).held[0].reason, /not the certificate pass 1 was closed with/);
  // A dangling symlink in place of the progress file holds the gate and is listed too.
  const progress = progressFile(f.root, f.issue, f.head, 'task'); fs.rmSync(progress); fs.symlinkSync(path.join(f.root, 'gone.json'), progress);
  assert.equal(qaDeliveryState(f.input).state, 'waiting');
  assert.equal(run().status, 1);
  // A kind-less build with an open progress file reads alike in 0.58 and 0.59: not listed.
  const g = fixture(t); g.save(); g.saveState();
  fs.writeFileSync(progressFile(g.root, g.issue, g.head, 'task'), JSON.stringify({ pass: 2, closedAt: null }));
  const legacy = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'rollback-check', '--root', g.root], { encoding: 'utf8' });
  assert.deepEqual([legacy.status, JSON.parse(legacy.stdout).held], [0, []]);
});

// MONO-529 finding 8: progress files and the remark ledger of a task share one SQLite mutex (BEGIN IMMEDIATE). A live
// holder keeps it, a killed one releases it with its process, and concurrent ledger writers lose nothing.
const child = spec => spawn(process.execPath, [probeScript, JSON.stringify(spec)], { stdio: ['ignore', 'pipe', 'pipe'] });
// A stand-in `gh` that answers every `gh api` with the given main tip (close-polish reads it under its locks).
const fakeGh = (root, tip) => {
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nprintf '{"sha":"%s"}' '${tip}'\n`, { mode: 0o755 });
  return { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
};
const line = proc => new Promise((resolve, reject) => { proc.stdout.once('data', data => resolve(String(data).trim())); proc.once('exit', code => reject(new Error(`child exited ${code}`))); });
test('MONO-529 finding 8: the task mutex is held by a live host, released by a killed one, and re-entrant in-process', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-mutex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const holder = child({ kind: 'hold', root, issue: 'EXAMPLE-1' });
  t.after(() => holder.kill('SIGKILL'));
  assert.equal(await line(holder), 'held');
  assert.throws(() => withTaskMutex(root, 'EXAMPLE-1', () => 'never', { busyMs: 50 }), error => error.code === 'QA_MUTEX_BUSY');
  assert.equal(withTaskMutex(root, 'EXAMPLE-2', () => 'other task'), 'other task', 'another task folder is not held');
  const exited = new Promise(resolve => holder.once('exit', resolve)); holder.kill('SIGKILL'); await exited;
  assert.equal(withTaskMutex(root, 'EXAMPLE-1', () => withTaskMutex(root, 'EXAMPLE-1', () => 'nested', { busyMs: 0 })), 'nested');
  assert.deepEqual(fs.readdirSync(path.join(root, 'qa', 'EXAMPLE-1')), ['host-mutex.db'], 'nothing but the mutex database is left');
});
test('MONO-529 finding 8: two hosts adding remarks to one ledger at once lose none of them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const head = 'a'.repeat(40), proof = path.join(root, 'shot.png'); fs.writeFileSync(proof, 'screenshot');
  const writer = name => child({ kind: 'add-remarks', root, issue: 'EXAMPLE-1', head, name, count: 25, proof });
  const done = await Promise.all(['A', 'B', 'C'].map(name => line(writer(name))));
  assert.deepEqual(done, ['done', 'done', 'done']);
  assert.equal(readRemarks(root, 'EXAMPLE-1').length, 75);
});

// Greptile P1 on MONO-521: settle validates the certificate like the gate before it writes anything.
test('MONO-521 settle refuses an invalid certificate before moving remarks or closing the pass', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.cert.pass = 1; f.cert.recipeSource = 'file'; f.save();
  const refused = settlePass({ ...f.base, config: f.config, now: at(5) });
  assert.match(refused.reason, /not a valid certificate: .*mode\/recipe source mismatch/);
  assert.equal(f.progress().closedAt, null, 'the pass stays open');
  assert.deepEqual(readRemarks(f.root, f.issue), [], 'no remark from an invalid certificate');
  const { shipCertificate, ...noShip } = f.base;
  f.cert.recipeSource = 'config'; f.save();
  const serialConfig = { ...f.config, qa: { ...f.config.qa, earlyStart: false } };
  assert.match(settlePass({ ...noShip, config: serialConfig, now: at(6) }).reason, /not a valid certificate: .*ship/i, 'earlyStart:false requires ship certificate at settle');
  // MONO-1103: qa.earlyStart defaults to true so QA can settle in parallel with review before Ship; merge gate still requires Ship.
  assert.equal(settlePass({ ...noShip, config: f.config, now: at(7) }).action, 'closed');
  assert.equal(qaDeliveryState({ ...f.input, shipCertificate: undefined }).state, 'failed');
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

// MONO-522 (U8): the polish task. A main-final certificate pair on one main SHA closes it without changes.
function mainFinal(saved) {
  Object.assign(saved.cert, { mode: 'main-final' }); delete saved.cert.shipCertificate;
  if (saved.expected.scope === 'task') {
    // The polish pass sees every artboard: a look item, a task criterion there.
    const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
    saved.expected.expectedItems.push(look); saved.expected.taskCriteria.push('L1');
    saved.cert.items.push({ id: 'L1', source: 'design', expectation: look.expectation, outcome: 'passed', evidence: saved.cert.items[0].evidence });
  }
  saved.flush(); return saved;
}
test('MONO-522 polish without a project closes on main with its task pass; nothing else opens main-final', t => {
  const f = fixture(t), main = 'd'.repeat(40);
  f.state.tasks[f.issue] = { head: main, project: null }; f.saveState();
  const saved = mainFinal(f.save('task', f.issue, main));
  const input = { root: f.root, config: f.config, issue: f.issue, head: main };
  // Without the host's polish flag main-final opens nothing.
  assert.match(qaDeliveryState({ ...input, mode: 'main-final' }).reason, /main-final checks only the polish task/);
  assert.equal(closePolish(input).state, 'blocked');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).tasks[f.issue].closedWithoutChanges, undefined);
  f.state.tasks[f.issue].polish = true; f.saveState();
  // A failed check: no closure, gate.json keeps the refusal and its lists.
  Object.assign(saved.cert, { verdict: 'failed' }); saved.cert.items[0] = { ...saved.cert.items[0], outcome: 'failed', reason: 'broken' }; saved.flush();
  assert.equal(closePolish(input).state, 'blocked');
  const refused = JSON.parse(fs.readFileSync(path.join(saved.dir, 'gate.json')));
  assert.deepEqual([refused.state, refused.closedWithoutChanges, refused.lists.holding.map(row => row.item)], ['failed', false, ['C1']]);
  Object.assign(saved.cert, { verdict: 'passed' }); saved.cert.items[0] = { ...saved.cert.items[0], outcome: 'passed' }; delete saved.cert.items[0].reason; saved.flush();
  const closed = closePolish({ ...input, at: '2026-12-05T00:00:00.000Z' });
  assert.deepEqual([closed.state, closed.closing], ['closed', undefined]);
  const gate = JSON.parse(fs.readFileSync(path.join(saved.dir, 'gate.json')));
  assert.deepEqual([gate.state, gate.mode, gate.closedWithoutChanges, gate.polish], ['passed', 'main-final', true, 'issue']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).tasks[f.issue].closedWithoutChanges, true);
  // The same main-final report never opens the ordinary merge gate.
  assert.equal(qaDeliveryState({ ...input, shipCertificate: 'x' }).state, 'failed');
});

function polishProject(f) {
  const main = 'd'.repeat(40), polish = 'EXAMPLE-3';
  f.state.tasks[polish] = { head: main, project: 'project' };
  f.state.tasks[f.issue] = { head: f.head, project: 'project' };
  f.state.projects.project = { heldIssues: [], issues: [
    { issue: 'EXAMPLE-0', statusType: 'completed', mergedAt: null, labels: ['Этап'] },
    { issue: f.issue, head: f.head, statusType: 'completed', mergedAt: '2026-12-01T00:00:00Z', labels: [] },
    { issue: 'EXAMPLE-2', head: 'c'.repeat(40), statusType: 'completed', mergedAt: '2026-12-02T00:00:00Z', labels: [] },
    { issue: polish, head: main, statusType: 'started', mergedAt: null, labels: ['Доводка'] }] };
  f.saveState();
  const build = [{ issue: f.issue, head: f.head }, { issue: 'EXAMPLE-2', head: 'c'.repeat(40) }, { issue: polish, head: main }];
  return { main, polish, build, input: { root: f.root, config: f.config, issue: polish, head: main } };
}
test('MONO-522 project polish closes without changes only when the task and project passes on one main SHA passed', t => {
  const f = fixture(t), p = polishProject(f);
  mainFinal(f.save('task', p.polish, p.main));
  // The project pass is required in a project: without it there is no closure.
  assert.equal(closePolish(p.input).state, 'waiting');
  const project = mainFinal(f.save('project', p.polish, p.main, p.build));
  Object.assign(project.cert, { verdict: 'failed' }); project.cert.items[0] = { ...project.cert.items[0], outcome: 'failed', reason: 'R2 broken' }; project.flush();
  assert.equal(closePolish(p.input).state, 'blocked');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).projects.project.issues[3].mergedAt, null);
  Object.assign(project.cert, { verdict: 'passed' }); project.cert.items[0] = { ...project.cert.items[0], outcome: 'passed' }; delete project.cert.items[0].reason; project.flush();
  const closed = closePolish({ ...p.input, at: '2026-12-05T00:00:00.000Z' });
  assert.deepEqual([closed.state, closed.closing], ['closed', 'мобильный выпуск решает владелец']);
  const row = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).projects.project.issues[3];
  assert.deepEqual([row.mergedAt, row.closedWithoutChanges], ['2026-12-05T00:00:00.000Z', true]);
  // The gates count it merged at that SHA: the latest landing is the closed polish task, read from its gate.json.
  const later = qaDeliveryState({ root: f.root, config: f.config, issue: p.polish, head: p.main, shipCertificate: 'unused' });
  assert.equal(later.state, 'passed'); assert.ok(later.lists.passed.length > 0);
  // A rolled-back pack keeps a closed polish task closed by its own gate.json, and a tampered gate.json fails.
  const gateJson = path.join(f.root, 'qa', p.polish, p.main, 'gate.json'), gate = JSON.parse(fs.readFileSync(gateJson));
  fs.writeFileSync(gateJson, JSON.stringify({ ...gate, closedWithoutChanges: false }));
  assert.match(qaDeliveryState({ root: f.root, config: f.config, issue: p.polish, head: p.main }).reason, /closed without changes needs its passed main-final gate.json/);
});

test('MONO-522 a closed row must be a polish task with head and mergedAt; a polish PR holds on look', t => {
  const f = fixture(t), p = polishProject(f);
  f.state.projects.project.issues[2].closedWithoutChanges = true; f.saveState();
  assert.match(qaDeliveryState({ ...p.input, shipCertificate: 'x' }).reason, /EXAMPLE-2: only a polish task/);
  delete f.state.projects.project.issues[2].closedWithoutChanges;
  // The polish task with changes goes through its PR: the label makes look a task criterion.
  const pr = 'e'.repeat(40);
  f.state.tasks[p.polish].head = pr; f.state.projects.project.issues[3].head = pr; f.saveState();
  const look = { id: 'C1', source: 'design', expectation: 'Observable behavior', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const saved = f.save('task', p.polish, pr);
  Object.assign(saved.expected, { expectedItems: [look], taskCriteria: [] });
  Object.assign(saved.cert.items[0], { source: 'design' }); saved.flush();
  const shipped = { ...p.input, head: pr, shipCertificate: saved.expected.shipCertificate };
  assert.match(qaDeliveryState(shipped).reason, /look item C1 must be in taskCriteria/);
  saved.expected.taskCriteria = ['C1']; saved.flush();
  assert.match(qaDeliveryState(shipped).reason, /project-expected.json|ENOENT|waiting/);
  // The same expectations on a task without the label refuse look in taskCriteria.
  f.state.projects.project.issues[3].labels = []; f.saveState();
  assert.match(qaDeliveryState(shipped).reason, /look item C1 cannot be in taskCriteria/);
});

test('MONO-522 polish input: open remarks of every source task and its gate rows, once each, with stand gaps marked', t => {
  const f = fixture(t), a = 'EXAMPLE-1', b = 'EXAMPLE-2', ha = 'a'.repeat(40), hb = 'c'.repeat(40);
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const evidence = path.join(f.root, 'proof.png'); fs.writeFileSync(evidence, 'png');
  write(path.join(f.root, 'qa', a, 'remarks.json'), { issue: a, remarks: [
    { id: 'S-1', item: 'L01', artboard: 'artboard-01', mode: 'light', kind: 'look', head: ha, evidence: [evidence], outcome: 'open' },
    { id: 'S-2', item: 'L02', head: ha, evidence: [], outcome: 'closed' }] });
  write(path.join(f.root, 'qa', a, ha, 'gate.json'), { issue: a, head: ha, state: 'passed', lists: { polish: [
    { item: 'L01', remark: 'S-1', head: ha }, { item: 'L03', bug: 'R1', head: ha, artboard: 'artboard-03' }],
    standGap: [{ item: 'L09', head: ha, artboard: 'artboard-09' }] } });
  // The same bug id in another task is another finding.
  write(path.join(f.root, 'qa', b, hb, 'gate.json'), { issue: b, head: hb, state: 'passed', lists: { polish: [{ item: 'L03', bug: 'R1', head: hb }] } });
  const input = polishRemarks(f.root, [{ issue: a, head: ha }, { issue: b, head: hb }]);
  assert.deepEqual(input.map(remark => [remark.id, remark.standGap === true]),
    [['EXAMPLE-1:S-1', false], [`EXAMPLE-1:task:${ha}:R1`, false], ['EXAMPLE-1:stand:task:L09', true], [`EXAMPLE-2:task:${hb}:R1`, false]]);
  write(path.join(f.root, 'qa', b, ha, 'gate.json'), { issue: a, head: ha });
  assert.throws(() => polishRemarks(f.root, [{ issue: b, head: ha }]), /gate.json of another task or build/);
});

test('MONO-522 a fix of the project pass merges first; the polish then closes on the new main SHA', t => {
  const f = fixture(t), p = polishProject(f);
  // The project pass on main-final found a defect: a fix task from main with an ordinary PR, still open.
  f.state.projects.project.issues.push({ issue: 'EXAMPLE-4', head: 'f'.repeat(40), statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks['EXAMPLE-4'] = { head: 'f'.repeat(40), project: 'project' }; f.saveState();
  mainFinal(f.save('task', p.polish, p.main));
  mainFinal(f.save('project', p.polish, p.main, [...p.build, { issue: 'EXAMPLE-4', head: 'f'.repeat(40) }]));
  const waiting = closePolish(p.input);
  assert.equal(waiting.state, 'waiting'); assert.match(waiting.reason, /main-final waits for EXAMPLE-4 to merge/);
  // After the fix merges, main moves: the polish closes only with both passes on the new SHA.
  const next = '9'.repeat(40);
  f.state.projects.project.issues[4].mergedAt = '2026-12-04T00:00:00Z';
  f.state.projects.project.issues[3].head = next; f.state.tasks[p.polish].head = next; f.saveState();
  const input = { ...p.input, head: next };
  assert.equal(closePolish(input).state, 'waiting');
  const build = [...p.build.slice(0, 2), { issue: p.polish, head: next }, { issue: 'EXAMPLE-4', head: 'f'.repeat(40) }];
  mainFinal(f.save('task', p.polish, next)); mainFinal(f.save('project', p.polish, next, build));
  assert.equal(closePolish(input).state, 'closed');
});

test('MONO-522 AE3 task without a project: the stand gap merges with a mark, the polish on main still cannot reach it and closes with it', t => {
  const f = fixture(t), source = 'EXAMPLE-5', sourceHead = 'c'.repeat(40), main = 'd'.repeat(40);
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  write(path.join(f.root, 'qa', source, sourceHead, 'gate.json'), { issue: source, head: sourceHead, state: 'passed',
    lists: { passed: [], holding: [], polish: [], separate: [], standGap: [{ item: 'L-EMPTY', artboard: 'artboard-02', head: sourceHead }] } });
  const remarks = polishRemarks(f.root, [{ issue: source, head: sourceHead }]);
  assert.deepEqual(remarks.map(remark => [remark.id, remark.standGap]), [['EXAMPLE-5:stand:task:L-EMPTY', true]]);
  f.state.tasks[f.issue] = { head: main, project: null, polish: true }; f.saveState();
  const saved = mainFinal(f.save('task', f.issue, main));
  saved.expected.remarks = remarks;
  saved.cert.remarks = [{ id: remarks[0].id, outcome: 'not-rechecked', reason: 'the recipe still has no way to an empty feed' }];
  saved.flush();
  const closed = closePolish({ root: f.root, config: f.config, issue: f.issue, head: main });
  assert.equal(closed.state, 'closed');
  assert.deepEqual(closed.lists.standGap.map(row => [row.remark, row.reason]), [[remarks[0].id, 'the recipe still has no way to an empty feed']]);
});

test('MONO-522 review: closure retries answer from the closure, a symlinked build folder is refused, beforeMerge:false still closes', t => {
  const f = fixture(t), main = 'd'.repeat(40);
  const config = { ...f.config, qa: { ...f.config.qa, beforeMerge: false } };
  f.state.tasks[f.issue] = { head: main, project: null, polish: true }; f.saveState();
  const saved = mainFinal(f.save('task', f.issue, main));
  const input = { root: f.root, config, issue: f.issue, head: main };
  assert.equal(closePolish({ ...input, at: '2026-12-05T00:00:00.000Z' }).state, 'closed');
  const gate = path.join(saved.dir, 'gate.json'), closed = fs.readFileSync(gate);
  // The report disappears later: a retry still answers closed and keeps the passed gate.json.
  fs.rmSync(path.join(saved.dir, 'task-report.json'));
  assert.deepEqual([closePolish(input).state, closePolish(input).at], ['closed', '2026-12-05T00:00:00.000Z']);
  assert.deepEqual(fs.readFileSync(gate), closed);
  // A build folder that is a symlink never receives gate.json and never closes.
  const g = fixture(t), other = 'e'.repeat(40);
  g.state.tasks[g.issue] = { head: other, project: null, polish: true }; g.saveState();
  const real = mainFinal(g.save('task', g.issue, other)).dir, moved = path.join(g.root, 'elsewhere');
  fs.renameSync(real, moved); fs.symlinkSync(moved, real);
  assert.equal(closePolish({ root: g.root, config: g.config, issue: g.issue, head: other }).state, 'blocked');
  assert.equal(fs.existsSync(path.join(moved, 'gate.json')), false);
});

test('MONO-522 review: a held fix after a polish PR is checked as an ordinary task, the polish PR as polish', t => {
  // MONO-529 (finding 4): the fix's own task stays ordinary; its project pass carries the polish duty (look holds),
  // which a report without look items meets as before.
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  f.state.projects.project.issues[3].head = pr; f.state.tasks[p.polish].head = pr;
  f.state.projects.project.heldIssues = [p.polish, fix];
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  const build = [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }];
  const look = { id: 'L1', source: 'design', expectation: 'Observable behavior', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const polishTask = f.save('task', p.polish, pr);
  polishTask.expected.expectedItems = [look]; polishTask.expected.taskCriteria = ['L1']; Object.assign(polishTask.cert.items[0], { id: 'L1', source: 'design' }); polishTask.flush();
  f.save('task', fix, fixHead); f.save('project', fix, fixHead, build);
  const held = qaDeliveryState({ ...p.input, head: pr, shipCertificate: polishTask.expected.shipCertificate });
  assert.equal(held.state, 'passed', held.reason);
  assert.equal(qaDeliveryState({ root: f.root, config: f.config, issue: fix, head: fixHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fix}\nHead SHA: ${fixHead}\nPR: #1` }).state, 'passed');
});

test('MONO-522 review: two ledger remarks on one item stay two inputs of the polish pass', t => {
  const f = fixture(t), a = 'EXAMPLE-1', ha = 'a'.repeat(40);
  fs.mkdirSync(path.join(f.root, 'qa', a), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', a, 'remarks.json'), JSON.stringify({ issue: a, remarks: [
    { id: 'S-1', item: 'L01', head: ha, evidence: [], outcome: 'open' }, { id: 'S-2', item: 'L01', head: ha, evidence: [], outcome: 'open' }] }));
  fs.mkdirSync(path.join(f.root, 'qa', a, ha), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'passed', lists: {} }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: a, head: ha }]).map(remark => remark.id), ['EXAMPLE-1:S-1', 'EXAMPLE-1:S-2']);
});

test('MONO-522 review 2: a Доводка label on expectations without kind keeps the old rules; main-final needs kind', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40);
  f.state.projects.project.issues[3].head = pr; f.state.tasks[p.polish].head = pr; f.saveState();
  const saved = f.save('task', p.polish, pr);
  f.save('project', p.polish, pr, [...p.build.slice(0, 2), { issue: p.polish, head: pr }]);
  const state = qaDeliveryState({ ...p.input, head: pr, shipCertificate: saved.expected.shipCertificate });
  assert.equal(state.state, 'passed', state.reason);
  assert.equal(state.polish, undefined);
  assert.equal(state.closesProject, undefined);
  // The same old expectations on main never close it without changes.
  f.state.projects.project.issues[3].head = p.main; f.state.tasks[p.polish].head = p.main; f.saveState();
  const old = f.save('task', p.polish, p.main); Object.assign(old.cert, { mode: 'main-final' }); old.flush();
  assert.match(closePolish(p.input).reason, /main-final needs the polish pass with kind items|certificate cannot open gates/);
  assert.notEqual(closePolish(p.input).state, 'closed');
});

test('MONO-522 advisor: a held fix merged last closes the project only after a polish pass on the new rules', t => {
  const f = fixture(t), p = polishProject(f), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40), pr = 'e'.repeat(40);
  Object.assign(f.state.projects.project.issues[3], { head: pr, mergedAt: '2026-12-04T00:00:00Z' }); f.state.tasks[p.polish].head = pr;
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  f.save('task', fix, fixHead); f.save('project', fix, fixHead, [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }]);
  const input = { root: f.root, config: f.config, issue: fix, head: fixHead, shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fix}\nHead SHA: ${fixHead}\nPR: #1` };
  // The label alone (no polish pass recorded at its merge) closes nothing.
  assert.equal(qaDeliveryState(input).closesProject, undefined);
  fs.mkdirSync(path.join(f.root, 'qa', p.polish, pr), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', p.polish, pr, 'gate.json'), JSON.stringify({ issue: p.polish, head: pr, state: 'passed', polish: 'project', lists: {} }));
  assert.equal(qaDeliveryState(input).closesProject, true);
});

test('MONO-522 Greptile: bug ids repeated in task and project reports stay two inputs; a label without kind keeps old project rules', t => {
  const f = fixture(t), a = 'EXAMPLE-1', ha = 'a'.repeat(40);
  fs.mkdirSync(path.join(f.root, 'qa', a, ha), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'passed', lists: { polish: [
    { item: 'L03', bug: 'R1', head: ha, scope: 'task' }, { bug: 'R1', head: ha, scope: 'project' }] } }));
  assert.equal(polishRemarks(f.root, [{ issue: a, head: ha }]).length, 2);
  const g = fixture(t), p = polishProject(g), pr = 'e'.repeat(40);
  g.state.projects.project.issues[3].head = pr; g.state.tasks[p.polish].head = pr; g.saveState();
  const task = g.save('task', p.polish, pr);
  const project = g.save('project', p.polish, pr, [...p.build.slice(0, 2), { issue: p.polish, head: pr }]);
  project.expected.remarks = [{ id: 'OLD-1' }]; project.cert.remarks = [{ id: 'OLD-1', outcome: 'not-rechecked' }]; project.flush();
  const state = qaDeliveryState({ ...p.input, head: pr, shipCertificate: task.expected.shipCertificate });
  assert.equal(state.state, 'passed', state.reason);
});

test('MONO-529 Greptile: the gate reads the state snapshot it is handed, not a file written after it', t => {
  const f = fixture(t); f.save(); f.saveState();
  const snapshot = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'), 'utf8'));
  f.state.tasks[f.issue].head = 'c'.repeat(40); f.saveState();
  assert.equal(qaDeliveryState(f.input).state, 'failed');
  assert.equal(qaDeliveryState({ ...f.input, state: snapshot }).state, 'passed');
  assert.throws(() => writeHostState(f.root, { tasks: [] }), /tasks and projects objects/);
  writeHostState(f.root, snapshot, { expect: 0 });
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

// MONO-529 review 3 (P1 1): a refresh assembled before another one landed never replaces it. Host 1 read revision 1
// with A and F unmerged; A merged and host 2 wrote F as the only unmerged task (the gate waits for the project pass);
// host 1's delayed write is refused, so the gate never returns to «passed» on the older composition.
test('MONO-529 review 3: a delayed state-write with a stale revision is refused; the host refreshes and repeats', t => {
  const f = fixture(t), a = 'EXAMPLE-2', fix = f.issue, ha = 'c'.repeat(40);
  const rows = merged => [{ issue: a, head: ha, statusType: 'started', mergedAt: merged, labels: [] },
    { issue: fix, head: f.head, statusType: 'started', mergedAt: null, labels: [] }];
  const at = merged => ({ tasks: { [a]: { head: ha, project: 'p' }, [fix]: { head: f.head, project: 'p' } }, projects: { p: { issues: rows(merged) } } });
  f.save();
  assert.throws(() => writeHostState(f.root, at(null)), /expected revision/);
  assert.equal(writeHostState(f.root, at(null), { expect: 0 }).revision, 1);
  const delayed = at(null); // host 1 assembled this at revision 1
  assert.equal(writeHostState(f.root, at('2026-12-02T00:00:00Z'), { expect: 1 }).revision, 2);
  assert.equal(qaDeliveryState(f.input).state, 'waiting', 'F is the last unmerged task: its project pass is needed');
  assert.throws(() => writeHostState(f.root, delayed, { expect: 1 }), error => error.code === 'QA_STATE_STALE' && error.revision === 2);
  assert.equal(qaDeliveryState(f.input).state, 'waiting', 'the stale write changed nothing');
  // The CLI refuses without --expect and answers a stale write with exit 2 and the current revision.
  const file = path.join(f.root, 'delayed.json'); fs.writeFileSync(file, JSON.stringify(delayed));
  const run = (...extra) => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'state-write', '--root', f.root, '--file', file, ...extra], { encoding: 'utf8' });
  assert.equal(run().status, 1);
  const stale = run('--expect', '1');
  assert.deepEqual([stale.status, JSON.parse(stale.stdout)], [2, { state: 'stale', revision: 2 }]);
  assert.equal(run('--expect', '2').status, 0, 'a write at the current revision lands');
});

// MONO-529 review 3 (P1 3): the project never closes with a visual finding left in lists.polish. On main-final an
// item-less visual successor is refused; on a held chain [P, F] a visual successor of F's own task pass keeps it open.
test('MONO-529 review 3: no project close with a visual finding in lists.polish; a stand gap keeps its outcome', t => {
  const f = fixture(t), p = polishProject(f);
  const task = mainFinal(f.save('task', p.polish, p.main)); mainFinal(f.save('project', p.polish, p.main, p.build));
  task.cert.bugs = [{ id: 'R9', class: 'successor', why: 'visual', summary: 'a margin differs somewhere' }]; task.flush();
  const refused = closePolish(p.input);
  assert.equal(refused.state, 'blocked'); assert.match(refused.reason, /why visual must be a successor on a look item outside the polish task/);
  delete task.cert.bugs; task.flush();
  assert.equal(closePolish(p.input).state, 'closed');

  const g = fixture(t), q = polishProject(g), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  Object.assign(g.state.projects.project.issues[3], { head: pr, mergedAt: '2026-12-04T00:00:00Z' }); g.state.tasks[q.polish].head = pr;
  g.state.projects.project.heldIssues = [q.polish, fix];
  g.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  g.state.tasks[fix] = { head: fixHead, project: 'project' }; g.saveState();
  fs.mkdirSync(path.join(g.root, 'qa', q.polish, pr), { recursive: true });
  fs.writeFileSync(path.join(g.root, 'qa', q.polish, pr, 'gate.json'), JSON.stringify({ issue: q.polish, head: pr, state: 'passed', polish: 'project', lists: {} }));
  const look = { id: 'L2', source: 'design', expectation: 'Artboard 02 1 to 1', kind: 'look', artboard: 'artboard-02', mode: 'light' };
  const own = g.save('task', fix, fixHead);
  own.expected.expectedItems.push(look);
  own.cert.items.push({ id: 'L2', source: 'design', expectation: look.expectation, outcome: 'failed', reason: 'glyph differs', evidence: own.cert.items[0].evidence });
  own.cert.bugs = [{ id: 'B2', class: 'successor', why: 'visual', item: 'L2', summary: 'glyph differs' }]; own.flush();
  const project = g.save('project', fix, fixHead, [...q.build.slice(0, 2), { issue: q.polish, head: pr }, { issue: fix, head: fixHead }]);
  project.expected.polish = true; project.flush();
  const input = { root: g.root, config: g.config, issue: fix, head: fixHead, shipCertificate: own.expected.shipCertificate };
  const open = qaDeliveryState(input);
  assert.deepEqual([open.state, open.closesProject, open.projectOpen, items(open.lists.polish)], ['passed', undefined, 'visual findings remain in lists.polish', ['L2']]);
  // The same pass with a stand gap instead keeps its outcome and closes the project.
  own.cert.bugs = []; own.cert.items[1] = { ...own.cert.items[1], outcome: 'unverified', standGap: true, reason: 'no way to an empty feed' };
  own.expected.expectedItems[1] = { ...look, kind: 'state' }; own.expected.taskCriteria.push('L2'); own.flush();
  const closes = qaDeliveryState(input);
  assert.deepEqual([closes.state, closes.closesProject, items(closes.lists.standGap)], ['passed', true, ['L2']]);
});

// MONO-529 review 3 (P1 4): a retry answers «closed» for the task but decides the project closing on the current rows;
// the main tip is read under the lock and a moved main closes nothing.
test('MONO-529 review 3: close-polish retry recomputes the project close; a moved main tip closes nothing', t => {
  const f = fixture(t), p = polishProject(f);
  mainFinal(f.save('task', p.polish, p.main)); mainFinal(f.save('project', p.polish, p.main, p.build));
  const moved = closePolish({ ...p.input, mainTip: () => '9'.repeat(40) });
  assert.equal(moved.state, 'waiting'); assert.match(moved.reason, /main is at 9{40}/);
  assert.equal(fs.existsSync(path.join(f.root, 'qa', p.polish, p.main, 'gate.json')), false, 'nothing written');
  const closed = closePolish({ ...p.input, mainTip: () => p.main, at: '2026-12-05T00:00:00.000Z' });
  assert.deepEqual([closed.state, closed.closing], ['closed', 'мобильный выпуск решает владелец']);
  // The host stopped before closing the project in Linear; a repair F joined the project and is unmerged.
  const state = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json')));
  state.projects.project.issues.push({ issue: 'EXAMPLE-8', head: '8'.repeat(40), statusType: 'started', mergedAt: null, labels: [] });
  state.tasks['EXAMPLE-8'] = { head: '8'.repeat(40), project: 'project' };
  writeHostState(f.root, state, { expect: state.revision });
  const retry = closePolish(p.input);
  assert.deepEqual([retry.state, retry.closing], ['closed', undefined], 'the task stays closed; the project does not close');
  state.projects.project.issues.at(-1).mergedAt = '2026-12-06T00:00:00Z';
  writeHostState(f.root, state, { expect: state.revision + 1 });
  // F merged after the closure without its gate.json, then with a visual finding in it: the project stays open.
  assert.equal(closePolish(p.input).closing, undefined, 'no readable gate.json of the later task: open');
  const fGate = path.join(f.root, 'qa', 'EXAMPLE-8', '8'.repeat(40), 'gate.json'); fs.mkdirSync(path.dirname(fGate), { recursive: true });
  fs.writeFileSync(fGate, JSON.stringify({ issue: 'EXAMPLE-8', head: '8'.repeat(40), state: 'passed', lists: { polish: [{ item: 'L2', bug: 'B2' }] } }));
  assert.equal(closePolish(p.input).closing, undefined, 'a visual finding of a task merged after the polish task: open');
  fs.writeFileSync(fGate, JSON.stringify({ issue: 'EXAMPLE-8', head: '8'.repeat(40), state: 'passed', lists: { polish: [] } }));
  assert.equal(closePolish(p.input).closing, 'мобильный выпуск решает владелец');
});

// MONO-529 review 3 round 1 (Codex): in a held chain [P, F, G] F merged with a visual finding in its gate.json; G's green
// last build never reads it, so the gate keeps the project open.
test('MONO-529 review 3: a visual finding of an intermediate merged repair keeps the project open', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40), g = 'EXAMPLE-7', gHead = '6'.repeat(40);
  Object.assign(f.state.projects.project.issues[3], { head: pr, mergedAt: '2026-12-04T00:00:00Z' }); f.state.tasks[p.polish].head = pr;
  f.state.projects.project.heldIssues = [p.polish, fix, g];
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'completed', mergedAt: '2026-12-05T00:00:00Z', labels: [] },
    { issue: g, head: gHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.state.tasks[g] = { head: gHead, project: 'project' }; f.saveState();
  const write = (key, head, value) => { const file = path.join(f.root, 'qa', key, head, 'gate.json'); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ issue: key, head, state: 'passed', ...value })); };
  write(p.polish, pr, { polish: 'project', lists: {} });
  write(fix, fixHead, { lists: { polish: [{ item: 'L2', bug: 'B2', head: fixHead }] } });
  const own = f.save('task', g, gHead);
  const project = f.save('project', g, gHead, [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }, { issue: g, head: gHead }]);
  project.expected.polish = true; project.flush();
  const input = { root: f.root, config: f.config, issue: g, head: gHead, shipCertificate: own.expected.shipCertificate };
  const open = qaDeliveryState(input);
  assert.deepEqual([open.state, open.closesProject], ['passed', undefined]); assert.match(open.projectOpen, /also of EXAMPLE-6/);
  // An unfinished ungated record of F is not clear either.
  write(fix, fixHead, { state: 'not-connected', lists: { polish: [] }, tester: { state: 'waiting', finished: false } });
  assert.match(qaDeliveryState(input).projectOpen, /also of EXAMPLE-6/);
  // G's project pass is handed F's row (its polish-remarks id) and closes it with evidence: the project closes.
  write(fix, fixHead, { lists: { polish: [{ item: 'L2', bug: 'B2', head: fixHead }] } });
  const rowId = `${fix}:task:${fixHead}:B2`;
  const closeWith = id => { project.expected.remarks = [{ id, item: 'L2' }];
    project.cert.remarks = [{ id, outcome: 'closed', evidence: project.cert.items[0].evidence }]; project.flush(); return qaDeliveryState(input); };
  const closes = closeWith(rowId);
  assert.deepEqual([closes.state, closes.closesProject, closes.closedRemarks], ['passed', true, [rowId]], closes.reason);
  // Greptile P1 on #404: F's pass was settled, so its finding is the ledger remark V-<head12>-p1-B2 and polish-remarks
  // hands out that id (the gate row is the same finding). Closing that id closes the project; the gate-row id does not.
  write(fix, fixHead, { lists: { polish: [{ item: 'L2', bug: 'B2', head: fixHead, pass: 1, scope: 'task' }] } });
  const ledgerId = `V-${fixHead.slice(0, 12)}-p1-B2`;
  fs.writeFileSync(path.join(f.root, 'qa', fix, 'remarks.json'), JSON.stringify({ issue: fix, remarks: [{ id: ledgerId, source: 'qa', item: 'L2',
    head: fixHead, bug: 'B2', scope: 'task', pass: 1, evidence: [], outcome: 'open' }] }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: fix, head: fixHead }]).map(entry => entry.id), [`${fix}:${ledgerId}`]);
  assert.equal(closeWith(rowId).closesProject, undefined, 'the gate-row id is not the finding polish-remarks handed out');
  const settled = closeWith(`${fix}:${ledgerId}`);
  assert.deepEqual([settled.state, settled.closesProject], ['passed', true], settled.reason);
});

// MONO-529 review 3 round 2 (Codex): the polish PR merged ungated, then repair F merged with a visual row; the first
// close-polish on main sees F after the polish task and stays open (the polish row keeps its merge time).
test('MONO-529 review 3: close-polish after an ungated polish PR stays open for a later repair with a visual row', t => {
  const f = fixture(t), p = polishProject(f), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  f.state.projects.project.issues[3].mergedAt = '2026-12-03T00:00:00Z';
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'completed', mergedAt: '2026-12-04T00:00:00Z', labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  const gate = path.join(f.root, 'qa', fix, fixHead, 'gate.json'); fs.mkdirSync(path.dirname(gate), { recursive: true });
  fs.writeFileSync(gate, JSON.stringify({ issue: fix, head: fixHead, state: 'passed', lists: { polish: [{ item: 'L2', bug: 'B2', head: fixHead }] } }));
  mainFinal(f.save('task', p.polish, p.main)); mainFinal(f.save('project', p.polish, p.main, [...p.build, { issue: fix, head: fixHead }]));
  const refused = closePolish({ ...p.input, at: '2026-12-05T00:00:00.000Z' });
  assert.equal(refused.state, 'blocked'); assert.match(refused.reason, /also of EXAMPLE-6/);
  fs.writeFileSync(gate, JSON.stringify({ issue: fix, head: fixHead, state: 'passed', lists: { polish: [] } }));
  const closed = closePolish({ ...p.input, at: '2026-12-05T00:00:00.000Z' });
  assert.deepEqual([closed.state, closed.closing], ['closed', 'мобильный выпуск решает владелец']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).projects.project.issues[3].mergedAt, '2026-12-03T00:00:00Z');
  // A state without the project's composition never closes the project on a retry.
  const state = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json')));
  delete state.projects.project; writeHostState(f.root, state, { expect: state.revision });
  assert.deepEqual([closePolish(p.input).state, closePolish(p.input).closing], ['closed', undefined]);
});

// MONO-529 review 3 round 2 (Codex): Deploy's merge marks the merged row and advances the revision, also on a root with
// no state yet, so neither a refresh published just before the merge nor one read before it names the PR unmerged.
test('MONO-529 review 3: a merge marks its row merged and advances the revision, also without a state', t => {
  const f = fixture(t), a = 'EXAMPLE-2', ha = 'c'.repeat(40);
  assert.equal(advanceHostState(f.root, { issue: a, head: ha, at: '2026-12-05T00:00:00Z' }), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))), { tasks: {}, projects: {}, revision: 1 });
  assert.throws(() => writeHostState(f.root, { tasks: {} }, { expect: 0 }), /changed since revision 0/);
  writeHostState(f.root, { tasks: {}, projects: { p: { issues: [{ issue: a, head: ha, statusType: 'started', mergedAt: null, labels: [] }] } } }, { expect: 1 });
  assert.equal(advanceHostState(f.root, { issue: a, head: ha, at: '2026-12-05T00:00:00Z' }), 3);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).projects.p.issues[0].mergedAt, '2026-12-05T00:00:00Z');
});

// MONO-529 review 3 (P1 5): pass 1 is superseded by pass 2 after an expectation changed under the same item id; the
// first tester's delayed step names pass 1 and is refused, so pass 2 still has every item pending.
test('MONO-529 review 3: a late step or pause of a superseded pass is refused', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.expected.expectedItems[0].expectation = 'Save stores the entry and shows it.'; f.save();
  assert.equal(startPass({ ...f.base, config: f.config, now: at(5) }).pass, 2);
  for (const late of [() => recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(6) }),
    () => pausePass({ ...f.base, reason: 'limit', now: at(6), journal: null })])
    assert.throws(late, /pass 1 is not the open pass 2/);
  assert.throws(() => recordStep({ ...f.base, pass: undefined, item: 'A1', result: 'passed' }), /names its pass/);
  assert.deepEqual(startPass({ ...f.base, config: f.config, now: at(7) }).pending, ['A1', 'L1', 'V2']);
  recordStep({ ...f.base, pass: 2, item: 'A1', result: 'passed', now: at(8) });
  const cli = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'progress', 'step', '--root', f.root, '--issue', f.issue,
    '--head', f.head, '--pass', '1', '--item', 'L1', '--result', 'passed'], { encoding: 'utf8' });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /pass 1 is not the open pass 2/);
  assert.deepEqual(startPass({ ...f.base, config: f.config, now: at(9) }).pending, ['L1', 'V2']);
});

// MONO-529 review 3 (P1 6): screen remark SC-L (a margin) was closed; a later screen check of the task finds a wrong
// glyph on item L. It is a new open finding with its own evidence, not a sighting of the closed one.
test('MONO-529 review 3: a new screen finding on an item whose remark was closed opens its own remark', t => {
  const f = fixture(t), h1 = 'a'.repeat(40), h2 = 'c'.repeat(40), h3 = '9'.repeat(40);
  const proof = name => { const file = path.join(f.root, name); fs.writeFileSync(file, name); return file; };
  const sighting = (actual, file) => ({ id: 'SC-L', source: 'screen-check', item: 'L', artboard: 'artboard-01', mode: 'light', kind: 'look', actual, evidence: [proof(file)] });
  assert.deepEqual(addRemarks(f.root, f.issue, h1, [sighting('margin 8 instead of 16', 'margin.png')]), ['SC-L']);
  applyRemarkOutcomes(f.root, f.issue, h2, [{ id: 'SC-L', outcome: 'closed', evidence: [proof('fixed.png')] }]);
  assert.deepEqual(addRemarks(f.root, f.issue, h2, [sighting('wrong glyph', 'glyph.png')]), [`SC-L@${h2.slice(0, 12)}`]);
  assert.deepEqual(addRemarks(f.root, f.issue, h2, [sighting('wrong glyph', 'glyph.png')]), [], 'a repeat of the same check adds nothing');
  assert.deepEqual(addRemarks(f.root, f.issue, h3, [sighting('wrong glyph', 'glyph.png')]), [], 'a later sighting joins the open finding');
  const ledger = readRemarks(f.root, f.issue);
  assert.deepEqual(ledger.map(remark => [remark.id, remark.outcome, remark.actual, remark.seenOn ?? []]),
    [['SC-L', 'closed', 'margin 8 instead of 16', []], [`SC-L@${h2.slice(0, 12)}`, 'open', 'wrong glyph', [h3]]]);
  fs.mkdirSync(path.join(f.root, 'qa', f.issue, h3), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', f.issue, h3, 'gate.json'), JSON.stringify({ issue: f.issue, head: h3, state: 'passed', lists: {} }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: f.issue, head: h3 }]).map(remark => [remark.id, remark.actual]),
    [[`${f.issue}:SC-L@${h2.slice(0, 12)}`, 'wrong glyph']]);
  // Closed on h3, then the mockup is refreshed on h3 and the check finds a new defect there: another open remark.
  applyRemarkOutcomes(f.root, f.issue, h3, [{ id: `SC-L@${h2.slice(0, 12)}`, outcome: 'closed', evidence: [proof('fixed2.png')] }]);
  assert.deepEqual(addRemarks(f.root, f.issue, h3, [sighting('icon misaligned', 'icon.png')]), [`SC-L@${h3.slice(0, 12)}`]);
  // Found, closed and found again on the very same build (a refreshed mockup): a new open remark, not the closed one.
  const g = fixture(t), only = 'e'.repeat(40);
  const on = (actual, file) => ({ ...sighting(actual, file), evidence: [proof(file)] });
  assert.deepEqual(addRemarks(g.root, g.issue, only, [on('margin', 'm1.png')]), ['SC-L']);
  applyRemarkOutcomes(g.root, g.issue, only, [{ id: 'SC-L', outcome: 'closed', evidence: [proof('m2.png')] }]);
  assert.deepEqual(addRemarks(g.root, g.issue, only, [on('glyph', 'g1.png')]), [`SC-L@${only.slice(0, 12)}`]);
  assert.deepEqual(readRemarks(g.root, g.issue).map(remark => [remark.id, remark.outcome]), [['SC-L', 'closed'], [`SC-L@${only.slice(0, 12)}`, 'open']]);
});

// MONO-529 review 3 (P1 7): a wait says what it waits for, so an ungated merge of the last task (task pass green, no
// project expectations saved) is a finished outcome while a pass whose report is not published yet is not.
test('MONO-529 review 3: waiting names expectations, an open pass or anything else', t => {
  const f = fixture(t), a = 'EXAMPLE-2', ha = 'c'.repeat(40);
  f.state.tasks[f.issue].project = 'p'; f.state.tasks[a] = { head: ha, project: 'p' };
  f.state.projects.p = { issues: [{ issue: a, head: ha, statusType: 'completed', mergedAt: '2026-12-01T00:00:00Z', labels: [] },
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] }] };
  f.saveState(); f.save();
  const noProject = qaDeliveryState(f.input);
  assert.deepEqual([noProject.state, noProject.waitingOn, items(noProject.lists.passed)], ['waiting', 'expectations', ['C1']]);
  const project = f.save('project', f.issue, f.head, [{ issue: a, head: ha }, { issue: f.issue, head: f.head }]);
  fs.rmSync(path.join(project.dir, 'project-report.json'));
  assert.equal(qaDeliveryState(f.input).waitingOn, 'other', 'a saved pass without its report is in flight');
});

// MONO-529 review 3 (P2): a kind-less certificate with `standGap: false` or `pass: 0` passes as in 0.58; with kind
// the fields keep their 0.59 meaning.
test('MONO-529 review 3: kind-less certificates with standGap false and pass 0 pass as in 0.58', t => {
  const f = fixture(t), saved = f.save(); f.saveState();
  saved.cert.pass = 0; saved.cert.items[0].standGap = false; saved.flush();
  assert.equal(qaDeliveryState(f.input).state, 'passed', qaDeliveryState(f.input).reason);
  saved.cert.pass = null; saved.cert.items[0].standGap = null; saved.flush();
  assert.equal(qaDeliveryState(f.input).state, 'passed', qaDeliveryState(f.input).reason);
  saved.cert.items[0].standGap = true; saved.flush();
  assert.deepEqual([qaDeliveryState(f.input).state, qaDeliveryState(f.input).lists.standGap], ['passed', []], 'an extension field, as in 0.58');
  const k = passGate(t);
  k.cert.pass = 0; k.save();
  assert.match(qaDeliveryState(k.input).reason, /pass must be a positive integer/);
});

// MONO-529 review 3 (P1 2): a whole-pass (kind-less) report is published under the task mutex Deploy holds through the
// merge: while another host step holds it, the red replacement waits instead of landing between check and merge.
test('MONO-529 review 3: publish writes a kind-less report under the task mutex and refuses a malformed one', async t => {
  const f = fixture(t), saved = f.save(); f.saveState();
  const red = structuredClone(saved.cert); red.verdict = 'failed'; red.items[0] = { ...red.items[0], outcome: 'failed', reason: 'broken' };
  const file = path.join(f.root, 'red.json'); fs.writeFileSync(file, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(red) }));
  const holder = child({ kind: 'hold', root: f.root, issue: f.issue });
  t.after(() => holder.kill('SIGKILL'));
  assert.equal(await line(holder), 'held');
  const publishing = spawn(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'publish', '--root', f.root, '--issue', f.issue,
    '--head', f.head, '--part', 'report', '--file', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  const done = new Promise(resolve => publishing.once('exit', resolve));
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(qaDeliveryState(f.input).state, 'passed', 'the replacement waits while the mutex is held');
  holder.kill('SIGKILL');
  assert.equal(await done, 0);
  assert.equal(qaDeliveryState(f.input).state, 'failed', 'published once the mutex is free');
  assert.throws(() => publishPassFile({ root: f.root, issue: f.issue, head: f.head, scope: 'task', part: 'report', value: { verdict: 'passed' } }), /certificate string/);
  assert.throws(() => publishPassFile({ root: f.root, issue: f.issue, head: f.head, scope: 'task', part: 'notes', value: {} }), /part expected\|report/);
});

// MONO-529 finding 1: expectations without kind keep 0.58 (v0.58.0 returns `passed`, «task QA passed» for this green
// report whatever lies beside it): an open progress file left by a host never holds the gate.
test('MONO-529 finding 1: on a kind-less build an open progress file beside a green report keeps it passed as in 0.58', t => {
  const f = fixture(t); f.save(); f.saveState();
  const base = { root: f.root, issue: f.issue, head: f.head, scope: 'task' };
  assert.equal(startPass({ ...base, config: f.config }).action, 'start');
  fs.writeFileSync(progressFile(f.root, f.issue, f.head, 'task'), JSON.stringify({ issue: f.issue, head: f.head, scope: 'task', pass: 2,
    results: {}, steps: [{ at: '2026-12-01T00:00:00.000Z', stand: 'failed' }], pauses: [{ at: '2026-12-01T00:01:00.000Z', reason: 'stand' }], closedAt: null }));
  assert.deepEqual(core(qaDeliveryState(f.input)), { state: 'passed', reason: 'task QA passed' });
  // A closed file bound to other bytes holds only on the new rules, too.
  fs.writeFileSync(progressFile(f.root, f.issue, f.head, 'task'), JSON.stringify({ pass: 1, closedAt: '2026-12-01T00:02:00.000Z', closedBy: 'certificate', certificate: '0'.repeat(64) }));
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  // A project pass reads the rules from the task expectations of its build; unreadable ones fail closed (undefined:
  // the gate honours a progress file there and no pass starts).
  const dir = path.join(f.root, 'qa', f.issue, f.head), project = { expectedItems: [{ id: 'R1' }] };
  assert.equal(newRulesBuild(dir, 'project', project), false);
  fs.writeFileSync(path.join(dir, 'task-expected.json'), '{');
  assert.equal(newRulesBuild(dir, 'project', project), undefined);
  for (const shape of [{}, { expectedItems: {} }, { expectedItems: [] }]) {
    fs.writeFileSync(path.join(dir, 'task-expected.json'), JSON.stringify(shape));
    assert.equal(newRulesBuild(dir, 'project', project), undefined, JSON.stringify(shape));
  }
  fs.rmSync(path.join(dir, 'task-expected.json'));
  assert.equal(newRulesBuild(dir, 'project', project), undefined);
  assert.equal(newRulesBuild(dir, 'task', project), false);
  // A project pass is on the new rules when the task expectations of its build carry kind.
  const k = passGate(t);
  startPass({ ...k.base, config: k.config, now: at(0) });
  assert.equal(qaDeliveryState(k.input).state, 'waiting');
});

// MONO-529 finding 4: chain [P, F] (a project defect found on the polish PR). The project pass moves to F, a task
// without the label and without mockup items; the polish duty moves with it: a failed look on F's build holds, whether
// P or F is being merged, and the project never closes on it.
test('MONO-529 finding 4: the project pass of the chain after a polish task holds on look', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  f.state.projects.project.issues[3].head = pr; f.state.tasks[p.polish].head = pr;
  f.state.projects.project.heldIssues = [p.polish, fix];
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  const build = [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }];
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const polishTask = f.save('task', p.polish, pr);
  polishTask.expected.expectedItems = [look]; polishTask.expected.taskCriteria = ['L1'];
  Object.assign(polishTask.cert.items[0], { id: 'L1', source: 'design', expectation: look.expectation }); polishTask.flush();
  f.save('task', fix, fixHead);
  // F's project pass rechecks the touched look; it still differs and the tester files it as a visual successor.
  const project = f.save('project', fix, fixHead, build);
  project.expected.expectedItems.push(look);
  project.cert.items.push({ id: 'L1', source: 'design', expectation: look.expectation, outcome: 'failed', reason: 'glyph differs', evidence: project.cert.items[0].evidence });
  project.cert.bugs = [{ id: 'B1', class: 'successor', why: 'visual', item: 'L1', summary: 'glyph differs' }]; project.flush();
  const shipOf = (key, sha) => `mono-ship green certificate\nShip: green\nIssue(s): ${key}\nHead SHA: ${sha}\nPR: #1`;
  const mergeP = () => qaDeliveryState({ ...p.input, head: pr, shipCertificate: polishTask.expected.shipCertificate });
  const mergeF = () => qaDeliveryState({ root: f.root, config: f.config, issue: fix, head: fixHead, shipCertificate: shipOf(fix, fixHead) });
  // The pass carries the duty: its look must be a task criterion.
  assert.match(mergeP().reason, /look item L1 must be in taskCriteria/);
  project.expected.taskCriteria = ['C1', 'L1']; project.flush();
  for (const merge of [mergeP, mergeF]) {
    const state = merge();
    assert.equal(state.state, 'failed'); assert.match(state.reason, /why visual must be a successor on a look item outside the polish task/);
    assert.equal(state.closesProject, undefined);
  }
  // Reported as a holding look (a task criterion of this pass), it holds too.
  project.cert.bugs = []; project.cert.verdict = 'failed'; project.flush();
  assert.deepEqual([mergeP().state, items(mergeP().lists.holding)], ['failed', ['L1']]);
  // P merged after a polish pass (its gate.json says so), F last: F's project pass still holds the look; the project
  // closes only when it passes.
  Object.assign(f.state.projects.project.issues[3], { mergedAt: '2026-12-04T00:00:00Z' }); f.saveState();
  fs.writeFileSync(path.join(polishTask.dir, 'gate.json'), JSON.stringify({ issue: p.polish, head: pr, state: 'passed', polish: 'project', lists: {} }));
  assert.deepEqual([mergeF().state, mergeF().closesProject], ['failed', undefined]);
  project.cert.items[1] = { ...project.cert.items[1], outcome: 'passed' }; delete project.cert.items[1].reason; project.cert.verdict = 'passed'; project.flush();
  assert.deepEqual([mergeF().state, mergeF().closesProject], ['passed', true]);
  // Without a polish task on the new rules (a label on kind-less expectations), the same look stays a visual remark.
  polishTask.expected.expectedItems = [{ id: 'L1', source: 'design', expectation: look.expectation }]; polishTask.flush();
  fs.rmSync(path.join(polishTask.dir, 'gate.json'));
  project.expected.taskCriteria = ['C1']; project.cert.items[1] = { ...project.cert.items[1], outcome: 'failed', reason: 'glyph differs' };
  project.cert.bugs = [{ id: 'B1', class: 'successor', why: 'visual', item: 'L1', summary: 'glyph differs' }]; project.flush();
  f.state.projects.project.issues[3].mergedAt = null; f.saveState();
  assert.deepEqual([mergeF().state, items(mergeF().lists.polish)], ['passed', ['L1']]);
});

// MONO-529 finding 5: the ledger keeps the finding of a certificate remark (bug, scope, pass); the polish input drops a
// gate row only for the same finding, never for a screen check remark on the same item and build.
test('MONO-529 finding 5: ledger and polish input match remarks by finding, not by item', t => {
  const f = kindGate(t, 'pass5-kind');
  f.cert.pass = 2; f.save();
  transferCertificateRemarks(f.root, f.issue, f.cert, f.expected);
  const [ledger] = readRemarks(f.root, f.issue);
  assert.deepEqual([ledger.bug, ledger.scope, ledger.pass, ledger.item], ['R1', 'task', 2, 'L04']);
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const evidence = path.join(f.root, 'margin.png'); fs.writeFileSync(evidence, 'png');
  const remarks = JSON.parse(fs.readFileSync(path.join(f.root, 'qa', f.issue, 'remarks.json')));
  remarks.remarks.push({ id: 'SC-L04', source: 'screen-check', item: 'L04', head: f.head, evidence: [evidence], outcome: 'open' });
  write(path.join(f.root, 'qa', f.issue, 'remarks.json'), remarks);
  // The gate rows of the merged build: the same R1 (pass 2) is the ledger entry; an R1 of the project pass is another.
  write(path.join(f.root, 'qa', f.issue, f.head, 'gate.json'), { issue: f.issue, head: f.head, state: 'passed', lists: { polish: [
    { item: 'L04', bug: 'R1', head: f.head, scope: 'task', pass: 2 }, { item: 'L04', bug: 'R1', head: f.head, scope: 'project' }] } });
  const input = polishRemarks(f.root, [{ issue: f.issue, head: f.head }]);
  assert.deepEqual(input.map(remark => [remark.id, remark.bug ?? null]),
    [[`${f.issue}:${ledger.id}`, 'R1'], [`${f.issue}:SC-L04`, null], [`${f.issue}:project:${f.head}:R1`, 'R1']]);
  // Without the ledger's certificate remark, the gate row of R1 is kept beside the screen check remark on its item.
  remarks.remarks.shift(); write(path.join(f.root, 'qa', f.issue, 'remarks.json'), remarks);
  assert.deepEqual(polishRemarks(f.root, [{ issue: f.issue, head: f.head }]).map(remark => remark.id),
    [`${f.issue}:SC-L04`, `${f.issue}:task:${f.head}:R1`, `${f.issue}:project:${f.head}:R1`]);
});

// MONO-529 finding 7: with `qa.beforeMerge: false` the polish PR merges without the tester (like every task of that
// product); its explicit closure is close-polish on the main SHA that holds it, with both main-final passes. The
// project never closes on the merge alone: the gate gives no closesProject and no polish proof without a tester.
test('MONO-529 finding 7: beforeMerge:false merges the polish PR ungated and closes it on main by its main-final passes', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40);
  const config = { ...f.config, qa: { ...f.config.qa, beforeMerge: false } };
  f.state.projects.project.issues[3].head = pr; f.state.tasks[p.polish].head = pr; f.saveState();
  const merge = qaDeliveryState({ root: f.root, config, issue: p.polish, head: pr, shipCertificate: 'unused' });
  assert.deepEqual(merge, { state: 'not-connected', reason: 'тестировщик по запросу' });
  // The PR merged; the host points the polish row at the main SHA that holds it and runs both passes there.
  Object.assign(f.state.projects.project.issues[3], { head: p.main, mergedAt: '2026-12-05T00:00:00Z' }); f.state.tasks[p.polish].head = p.main; f.saveState();
  const input = { root: f.root, config, issue: p.polish, head: p.main };
  assert.equal(closePolish(input).state, 'waiting');
  mainFinal(f.save('task', p.polish, p.main));
  assert.equal(closePolish(input).state, 'waiting');
  mainFinal(f.save('project', p.polish, p.main, p.build));
  const closed = closePolish({ ...input, at: '2026-12-06T00:00:00.000Z' });
  assert.deepEqual([closed.state, closed.closing], ['closed', 'мобильный выпуск решает владелец']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json'))).projects.project.issues[3].closedWithoutChanges, true);
});

// MONO-529 finding 10: the polish input refuses an empty source list and a source build without gate.json instead of
// reading them as an empty backlog; an ungated merge records its gate.json (state not-connected) and gives nothing.
test('MONO-529 finding 10: polish-remarks needs sources and the gate.json of every source build', t => {
  const f = fixture(t), a = 'EXAMPLE-1', ha = 'a'.repeat(40);
  assert.throws(() => polishRemarks(f.root, []), /at least one source task/);
  assert.throws(() => polishRemarks(f.root, [{ issue: a, head: ha }]), /no gate.json of EXAMPLE-1 on a{40}: run deploy.mjs merge/);
  // A stand gap recorded only in that source's report is the case: once gate.json is there, it reaches the input.
  fs.mkdirSync(path.join(f.root, 'qa', a, ha), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'passed',
    lists: { standGap: [{ item: 'L-EMPTY', head: ha, scope: 'task' }] } }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: a, head: ha }]).map(remark => remark.id), ['EXAMPLE-1:stand:task:L-EMPTY']);
  // MONO-529 review 3: an ungated merge counts only with a finished tester outcome; none saved is finished and empty.
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'not-connected', lists: null }));
  assert.throws(() => polishRemarks(f.root, [{ issue: a, head: ha }]), /ungated merge without a finished tester outcome \(none recorded\)/);
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'not-connected', lists: { polish: [] },
    tester: { state: 'waiting', finished: false } }));
  assert.throws(() => polishRemarks(f.root, [{ issue: a, head: ha }]), /without a finished tester outcome \(waiting\)/);
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'not-connected', lists: null,
    tester: { state: 'none', finished: true } }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: a, head: ha }]), []);
  // The CLI exits 1 on the missing source.
  const sources = path.join(f.root, 'sources.json'); fs.writeFileSync(sources, JSON.stringify([{ issue: 'EXAMPLE-2', head: ha }]));
  const cli = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'polish-remarks', '--root', f.root, '--sources', sources], { encoding: 'utf8' });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /no gate.json of EXAMPLE-2/);
});

// MONO-529 finding 11: the standalone sleep check without a power journal reads the steps of the named pass, as
// `progress pause` does; without a journal and without a pass it refuses instead of answering «no sleep».
test('MONO-529 finding 11: sleep-check without a journal uses the steps of the pass', t => {
  const f = passGate(t);
  startPass({ ...f.base, config: f.config, now: at(0) });
  recordStep({ ...f.base, item: 'A1', result: 'passed', now: at(1) });
  recordStep({ ...f.base, stand: 'failed', now: at(30) });
  const pass = { root: f.root, issue: f.issue, head: f.head, journal: null };
  assert.deepEqual(sleepCheck({ ...pass, from: at(0), to: at(31) }), { sleep: true, source: 'gap', from: at(1), to: at(30), gapMs: 29 * 60000, steps: 2 });
  // Only steps inside the window count; fewer than two cannot tell (never «no sleep»).
  assert.deepEqual(sleepCheck({ ...pass, from: at(5), to: at(31) }), { sleep: null, source: 'gap', steps: 1, reason: 'fewer than two steps of the pass in the window' });
  recordStep({ ...f.base, item: 'V2', result: 'passed', now: at(32) });
  assert.deepEqual(sleepCheck({ ...pass, from: at(31), to: at(40) }).sleep, null);
  assert.deepEqual(sleepCheck({ ...pass, from: at(25), to: at(40) }), { sleep: false, source: 'gap', steps: 2 });
  assert.throws(() => sleepCheck({ from: at(0), to: at(31), journal: null }), /no power journal here; name the pass/);
  // A journal still wins.
  assert.equal(sleepCheck({ ...pass, from: at(0), to: at(31), journal: pmsetLines.join('\n') }).source, 'pmset');
});

// MONO-529 review round 1 (Codex): the polish duty survives a missing gate.json of the merged polish task; a merged
// earlier task read again never closes the project; a polish PR merged ungated closes on main after a later fix.
test('MONO-529 review: polish duty without the polish gate.json; no project close from a merged task; ungated polish after a fix', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  Object.assign(f.state.projects.project.issues[3], { head: pr, mergedAt: '2026-12-04T00:00:00Z' }); f.state.tasks[p.polish].head = pr;
  f.state.projects.project.heldIssues = [p.polish, fix];
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  const polishTask = f.save('task', p.polish, pr);
  polishTask.expected.expectedItems = [look]; polishTask.expected.taskCriteria = ['L1'];
  Object.assign(polishTask.cert.items[0], { id: 'L1', source: 'design', expectation: look.expectation }); polishTask.flush();
  f.save('task', fix, fixHead);
  const project = f.save('project', fix, fixHead, [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }]);
  project.expected.expectedItems.push(look); project.expected.taskCriteria = ['C1', 'L1'];
  project.cert.items.push({ id: 'L1', source: 'design', expectation: look.expectation, outcome: 'failed', reason: 'glyph differs', evidence: project.cert.items[0].evidence });
  project.cert.verdict = 'failed'; project.flush();
  // P merged outside Deploy: no gate.json of its head, yet its kind-bearing expectations keep the duty on F.
  const mergeF = () => qaDeliveryState({ root: f.root, config: f.config, issue: fix, head: fixHead,
    shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fix}\nHead SHA: ${fixHead}\nPR: #1` });
  assert.deepEqual([mergeF().state, items(mergeF().lists.holding)], ['failed', ['L1']]);
  // Everything merged and F's project pass red: an earlier task read again (a backfilled gate.json) closes nothing.
  f.state.projects.project.issues[4].mergedAt = '2026-12-05T00:00:00Z'; f.saveState();
  fs.writeFileSync(path.join(polishTask.dir, 'gate.json'), JSON.stringify({ issue: p.polish, head: pr, state: 'passed', polish: 'project', lists: {} }));
  f.save();
  const earlier = qaDeliveryState({ ...f.input, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([earlier.state, earlier.closesProject], ['passed', undefined]);
  // Ungated polish PR P merged, then fix F merged later: the polish still closes on the main SHA holding both.
  const config = { ...f.config, qa: { ...f.config.qa, beforeMerge: false } }, main = '6'.repeat(40);
  f.state.projects.project.heldIssues = [];
  Object.assign(f.state.projects.project.issues[3], { head: main }); f.state.tasks[p.polish].head = main; f.saveState();
  mainFinal(f.save('task', p.polish, main));
  mainFinal(f.save('project', p.polish, main, [...p.build.slice(0, 2), { issue: p.polish, head: main }, { issue: fix, head: fixHead }]));
  // F merged after the polish PR: its gate.json (Deploy writes it at merge) must be finished and without visual rows.
  assert.match(closePolish({ root: f.root, config, issue: p.polish, head: main }).reason, /also of EXAMPLE-6/);
  fs.writeFileSync(path.join(f.root, 'qa', fix, fixHead, 'gate.json'), JSON.stringify({ issue: fix, head: fixHead, state: 'passed', lists: { polish: [] } }));
  assert.equal(closePolish({ root: f.root, config, issue: p.polish, head: main }).state, 'closed');
});

test('MONO-529 review: polish-remarks refuses an unfinished gate.json of a source', t => {
  const f = fixture(t), a = 'EXAMPLE-1', ha = 'a'.repeat(40);
  fs.mkdirSync(path.join(f.root, 'qa', a, ha), { recursive: true });
  for (const state of ['waiting', 'failed']) {
    fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state, lists: null }));
    assert.throws(() => polishRemarks(f.root, [{ issue: a, head: ha }]), new RegExp(`gate.json of EXAMPLE-1 on a{40} is ${state}`));
  }
});

// MONO-529 review round 2 (Codex): close-polish holds the task mutex of the polish task, so no pass starts or settles
// while the closure reads its reports; the saved project duty survives unreadable polish expectations; the final PR
// backfilled after everything merged still closes the project.
test('MONO-529 review 2: close-polish waits for the task mutex of the polish task', async t => {
  const f = fixture(t), main = 'd'.repeat(40);
  f.state.tasks[f.issue] = { head: main, project: null, polish: true }; f.saveState();
  mainFinal(f.save('task', f.issue, main));
  const configFile = path.join(f.root, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(f.config));
  const holder = child({ kind: 'hold', root: f.root, issue: f.issue });
  t.after(() => holder.kill('SIGKILL'));
  assert.equal(await line(holder), 'held');
  const started = Date.now();
  pinLegacyQaFixtureReports(f.root);
  const closing = spawn(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'close-polish', '--root', f.root, '--config', configFile,
    '--issue', f.issue, '--head', main, '--repo', 'example/product'], { stdio: ['ignore', 'pipe', 'pipe'], env: fakeGh(f.root, main) });
  let out = ''; closing.stdout.on('data', data => { out += data; });
  const done = new Promise(resolve => closing.once('exit', resolve));
  setTimeout(() => holder.kill('SIGKILL'), 1000);
  assert.equal(await done, 0);
  assert.ok(Date.now() - started >= 1000, 'the closure waited for the host step');
  assert.equal(JSON.parse(out).state, 'closed');
});

test('MONO-529 review 2: a saved project duty holds without the polish expectations; the final PR backfilled closes the project', t => {
  const f = fixture(t), p = polishProject(f), pr = 'e'.repeat(40), fix = 'EXAMPLE-6', fixHead = '7'.repeat(40);
  Object.assign(f.state.projects.project.issues[3], { head: pr, mergedAt: '2026-12-04T00:00:00Z' }); f.state.tasks[p.polish].head = pr;
  f.state.projects.project.issues.push({ issue: fix, head: fixHead, statusType: 'started', mergedAt: null, labels: [] });
  f.state.tasks[fix] = { head: fixHead, project: 'project' }; f.saveState();
  const look = { id: 'L1', source: 'design', expectation: 'Artboard 01 1 to 1', kind: 'look', artboard: 'artboard-01', mode: 'light' };
  f.save('task', fix, fixHead);
  const project = f.save('project', fix, fixHead, [...p.build.slice(0, 2), { issue: p.polish, head: pr }, { issue: fix, head: fixHead }]);
  project.expected.expectedItems.push(look); project.expected.taskCriteria = ['C1', 'L1']; project.expected.polish = true;
  project.cert.items.push({ id: 'L1', source: 'design', expectation: look.expectation, outcome: 'failed', reason: 'glyph differs', evidence: project.cert.items[0].evidence });
  project.cert.bugs = [{ id: 'B1', class: 'successor', why: 'visual', item: 'L1', summary: 'glyph differs' }]; project.flush();
  // No gate.json and no task-expected.json of the merged polish task: the duty the host saved still holds.
  const input = { root: f.root, config: f.config, issue: fix, head: fixHead, shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): ${fix}\nHead SHA: ${fixHead}\nPR: #1` };
  assert.match(qaDeliveryState(input).reason, /why visual must be a successor on a look item outside the polish task/);
  // F green and merged last; its gate.json is backfilled later: the latest landing still closes the project.
  project.cert.bugs = []; project.cert.items[1] = { ...project.cert.items[1], outcome: 'passed' }; delete project.cert.items[1].reason; project.flush();
  fs.mkdirSync(path.join(f.root, 'qa', p.polish, pr), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'qa', p.polish, pr, 'gate.json'), JSON.stringify({ issue: p.polish, head: pr, state: 'passed', polish: 'project', lists: {} }));
  f.state.projects.project.issues[4].mergedAt = '2026-12-05T00:00:00Z'; f.saveState();
  assert.deepEqual([qaDeliveryState(input).state, qaDeliveryState(input).closesProject], ['passed', true]);
});

// MONO-529 review round 2: ledger entries written before `bug` existed are matched by their certificate remark id; a
// ledger finding on another item never suppresses a gate row.
test('MONO-529 review 2: finding identity from the remark id; another item is another finding', t => {
  const f = fixture(t), a = 'EXAMPLE-1', ha = 'a'.repeat(40);
  fs.mkdirSync(path.join(f.root, 'qa', a, ha), { recursive: true });
  const id = `V-${ha.slice(0, 12)}-p2-B1`;
  fs.writeFileSync(path.join(f.root, 'qa', a, 'remarks.json'), JSON.stringify({ issue: a, remarks: [
    { id, source: 'qa', item: 'L2', head: ha, evidence: [], outcome: 'open' }] }));
  fs.writeFileSync(path.join(f.root, 'qa', a, ha, 'gate.json'), JSON.stringify({ issue: a, head: ha, state: 'passed', lists: { polish: [
    { item: 'L1', bug: 'B1', head: ha, scope: 'task' }, { item: 'L2', bug: 'B1', head: ha, scope: 'task', pass: 2 }] } }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: a, head: ha }]).map(remark => [remark.id, remark.item]),
    [[`${a}:${id}`, 'L2'], [`${a}:task:${ha}:B1`, 'L1']]);
});

// MONO-529 review 3 (P1 7, old path): Deploy's read of an ungated merge (`scopes: true`) reads the task and project
// passes each on its own. A project pass not yet reported keeps the finished task rows; a task without expectations
// still lets the settled project pass bring its rows; a settled red verdict is a finished observation. The aggregate
// answer is the one a read without the option gives.
test('MONO-529 review 3: per-scope tester outcome keeps the finished rows of each scope', t => {
  const f = fixture(t); f.state.tasks[f.issue].project = 'project';
  const project = f.state.projects.project = { issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-2', head: 'c'.repeat(40), statusType: 'completed', mergedAt: '2026-10-01T00:00:00Z', labels: [] }] };
  f.saveState();
  const successor = (saved, id) => { saved.cert.bugs = [{ id, class: 'successor', why: 'copy', summary: `${id} label typo` }]; saved.flush(); return saved; };
  const task = successor(f.save('task'), 'S1');
  const proj = successor(f.save('project', f.issue, f.head, project.issues.map(({ issue, head }) => ({ issue, head }))), 'S2');
  const read = () => qaDeliveryState({ ...f.input, scopes: true });
  const bugs = result => result.lists.separate.map(row => `${row.scope}:${row.bug}`);
  assert.deepEqual([read().state, read().scopes, bugs(read())],
    ['passed', { task: { state: 'passed', finished: true }, project: { state: 'passed', finished: true } }, ['task:S1', 'project:S2']]);
  // The project pass has no report yet: the task rows stay, the project is waiting; the aggregate is unchanged.
  fs.rmSync(path.join(proj.dir, 'project-report.json'));
  const waiting = read();
  assert.deepEqual([waiting.state, waiting.waitingOn, waiting.scopes.task, waiting.scopes.project, bugs(waiting)],
    ['waiting', 'other', { state: 'passed', finished: true }, { state: 'waiting', finished: false }, ['task:S1']]);
  const { scopes: _scopes, ...same } = waiting;
  assert.deepEqual(qaDeliveryState(f.input), same, 'the aggregate answer is the one without the option');
  proj.flush();
  // No task expectations saved: none for the task, and the settled project pass still brings its successor.
  fs.rmSync(path.join(task.dir, 'task-expected.json'));
  const none = read();
  assert.deepEqual([none.state, none.waitingOn, none.scopes.task, none.scopes.project.state, bugs(none)],
    ['waiting', 'expectations', { state: 'none', finished: true }, 'passed', ['project:S2']]);
  assert.equal(Object.hasOwn(qaDeliveryState(f.input), 'scopes'), false, 'without the option nothing changes');
  task.flush();
  // A settled red task verdict is finished; the project pass is read on its own.
  task.cert.verdict = 'failed'; task.cert.items[0].outcome = 'failed'; task.cert.items[0].reason = 'wrong total'; task.flush();
  const red = read();
  assert.deepEqual([red.state, red.scopes.task, red.scopes.project.state, bugs(red)],
    ['failed', { state: 'failed', finished: true }, 'passed', ['task:S1', 'project:S2']]);
});

// MONO-529 review 3 round 1 (Codex): per scope, a project waiting for the PR of a held task still lets the task pass
// bring its rows; a settled verdict keeps its own name (unverified is not reported as failed).
test('MONO-529 review 3: per scope a held chain waiting for a PR keeps the task rows; verdicts keep their name', t => {
  const f = fixture(t); f.state.tasks[f.issue].project = 'project';
  const project = f.state.projects.project = { heldIssues: [f.issue, 'EXAMPLE-3'], issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-3', head: null, statusType: 'unstarted', mergedAt: null, labels: [] }] };
  f.saveState();
  const task = f.save('task'); task.cert.bugs = [{ id: 'S1', class: 'successor', why: 'copy', summary: 'label typo' }]; task.flush();
  const plain = qaDeliveryState(f.input), each = qaDeliveryState({ ...f.input, scopes: true });
  assert.deepEqual(plain, { state: 'waiting', reason: 'QA: waiting for PR of EXAMPLE-3', connected: true,
    lists: { passed: [], holding: [], polish: [], standGap: [], separate: [] } }, 'without the option nothing changes');
  assert.deepEqual([each.state, each.reason, each.scopes, each.lists.separate.map(row => row.bug)],
    ['waiting', 'QA: waiting for PR of EXAMPLE-3', { project: { state: 'waiting', finished: false }, task: { state: 'passed', finished: true } }, ['S1']]);
  // The project's last build, no task expectations, a settled unverified project pass.
  project.heldIssues = []; project.issues.pop(); f.saveState();
  fs.rmSync(path.join(task.dir, 'task-expected.json'));
  const proj = f.save('project', f.issue, f.head, [{ issue: f.issue, head: f.head }]);
  proj.cert.verdict = 'unverified'; proj.cert.items[0].outcome = 'unverified'; proj.cert.items[0].reason = 'stand down'; proj.flush();
  const unverified = qaDeliveryState({ ...f.input, scopes: true });
  assert.deepEqual([unverified.state, unverified.scopes], ['waiting', { task: { state: 'none', finished: true }, project: { state: 'unverified', finished: true } }]);
});

// MONO-529 review 3 round 2 (Codex): the state still names an earlier head of the merged task; the advance marks the
// row merged at the merged head, so the next task is never read as the last unmerged one without its project pass.
test('MONO-529 review 3: a merge advance marks a row that still names an earlier head of the task', t => {
  const f = fixture(t), old = 'd'.repeat(40), next = 'e'.repeat(40);
  f.state.tasks[f.issue] = { head: old, project: 'project' }; f.state.tasks['EXAMPLE-2'] = { head: next, project: 'project' };
  f.state.projects.project = { issues: [
    { issue: f.issue, head: old, statusType: 'started', mergedAt: null, labels: [] },
    { issue: 'EXAMPLE-2', head: next, statusType: 'started', mergedAt: null, labels: [] }] };
  f.saveState();
  advanceHostState(f.root, { issue: f.issue, head: f.head, at: '2026-12-05T00:00:00Z' });
  const saved = JSON.parse(fs.readFileSync(path.join(f.root, 'qa/state.json')));
  assert.deepEqual([saved.tasks[f.issue].head, saved.projects.project.issues[0].head, saved.projects.project.issues[0].mergedAt, saved.projects.project.issues[1].mergedAt],
    [f.head, f.head, '2026-12-05T00:00:00Z', null]);
  // The next task is now the last unmerged one: its gate needs the project pass.
  f.save('task', 'EXAMPLE-2', next);
  assert.equal(qaDeliveryState({ ...f.input, issue: 'EXAMPLE-2', head: next, shipCertificate: `mono-ship green certificate\nShip: green\nIssue(s): EXAMPLE-2\nHead SHA: ${next}\nPR: #1` }).state, 'waiting');
});

// MONO-529 review 4 (P1 1): a legacy project infers no polish duty from a missing file or the label alone. An earlier
// merged task labelled Доводка without saved expectations or gate.json leaves the final build on the 0.58 rules: its
// project pass with a kind-less `why: visual` successor passes and the successor is its own task.
test('MONO-529 review 4: a merged polish label without expectations keeps a legacy project on 0.58 rules', t => {
  const f = fixture(t), polishHead = 'd'.repeat(40), polish = 'EXAMPLE-3';
  f.state.tasks[f.issue] = { head: f.head, project: 'project' };
  f.state.tasks[polish] = { head: polishHead, project: 'project' };
  f.state.projects.project = { issues: [
    { issue: polish, head: polishHead, statusType: 'completed', mergedAt: '2026-11-01T00:00:00Z', labels: ['Доводка'] },
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] }] };
  f.saveState();
  f.save('task');
  const project = f.save('project', f.issue, f.head, [{ issue: polish, head: polishHead }, { issue: f.issue, head: f.head }]);
  project.cert.bugs = [{ id: 'B1', class: 'successor', why: 'visual', summary: 'spacing differs' }]; project.flush();
  const result = qaDeliveryState(f.input);
  assert.equal(result.state, 'passed', result.reason);
  assert.deepEqual([result.lists.polish, result.lists.separate.map(row => `${row.scope}:${row.bug}`)], [[], ['project:B1']]);
});

// MONO-529 review 4 (P2): a kind-less certificate keeps the 0.58 free field `remarks`, whatever its value.
test('MONO-529 review 4: a kind-less certificate with a legacy remarks string passes as in 0.58', t => {
  const f = fixture(t); f.saveState();
  const task = f.save('task'); task.cert.remarks = 'ticket ABC'; task.flush();
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  task.cert.remarks = ['ticket ABC']; task.flush();
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

// MONO-529 review 4 (P1 5): rollback-check lists the `lists.separate` rows of every merge whose closeout never ran;
// closed and superseded runs are not listed, and the rows never change the exit code.
test('MONO-529 review 4: rollback-check lists the separate rows of merges without a closeout', t => {
  const f = fixture(t), runs = path.join(f.root, 'landing/deploy'); fs.mkdirSync(runs, { recursive: true });
  const other = 'c'.repeat(40), third = 'e'.repeat(40), OLDER = '1'.repeat(40);
  const gate = (issue, head, separate) => { const dir = path.join(f.root, 'qa', issue, head); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'gate.json'), JSON.stringify({ issue, head, state: 'not-connected', lists: { passed: [], holding: [], polish: [], standGap: [], separate } })); };
  gate(f.issue, f.head, [{ scope: 'task', item: 'B1', bug: 'B1', summary: 'label typo', head: OLDER, pass: 2, evidence: ['shot.png'] },
    { scope: 'task', item: 'X1', head: f.head, link: 'https://linear.app/example/issue/EX-9' }]);
  gate('EXAMPLE-2', other, [{ scope: 'project', item: 'B2', bug: 'B2', head: other }]);
  gate('EXAMPLE-3', third, [{ scope: 'task', item: 'B3', bug: 'B3', head: third }]);
  fs.writeFileSync(path.join(runs, `${f.head}.json`), JSON.stringify({ issue: f.issue, head: f.head, merge: 'f'.repeat(40) }));
  fs.writeFileSync(path.join(runs, `${other}.json`), JSON.stringify({ issue: 'EXAMPLE-2', head: other, merge: '9'.repeat(40), closedAt: 1 }));
  fs.writeFileSync(path.join(runs, `${third}.json`), JSON.stringify({ issue: 'EXAMPLE-3', head: third }));
  const out = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'rollback-check', '--root', f.root], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout).separate;
  assert.deepEqual(rows.map(row => [row.issue, row.scope, row.bug ?? null, row.link ?? null, row.deployHead]),
    [[f.issue, 'task', 'B1', null, f.head], [f.issue, 'task', null, 'https://linear.app/example/issue/EX-9', f.head]]);
  // The row keeps the build where the successor was found, its pass and its evidence (Greptile on #407).
  assert.deepEqual([rows[0].head, rows[0].pass, rows[0].evidence], [OLDER, 2, ['shot.png']]);
});

// MONO-529 review 4 (Codex on part 5): what a merged head's record already gave the closeout is never taken back by a
// later read: a finished tester outcome stays finished, an ungated decision stays ungated, a visual finding keeps the
// project open.
test('MONO-529 review 4: a confirmed gate record keeps its decision, finished outcome and open project', () => {
  const head = 'a'.repeat(40), issue = 'EXAMPLE-1';
  const lists = rows => ({ passed: [], holding: [], polish: [], standGap: [], separate: [], ...rows });
  const ungated = { issue, head, state: 'not-connected', lists: lists({ separate: [{ scope: 'project', bug: 'B2', head }] }),
    tester: { state: 'passed', finished: true, scopes: { task: { state: 'passed', finished: true }, project: { state: 'passed', finished: true } } } };
  // Another project pass opens: the saved outcome stays finished.
  const reopened = keepConfirmedGate(ungated, { issue, head, state: 'not-connected', lists: lists({}),
    tester: { state: 'waiting', finished: false, scopes: { task: { state: 'passed', finished: true }, project: { state: 'waiting', finished: false } } } });
  assert.deepEqual([reopened.tester.state, reopened.tester.finished, reopened.tester.scopes.project.state, reopened.lists.separate.length], ['passed', true, 'passed', 1]);
  // The gate is switched on later: the ungated decision and its tester outcome stay.
  const gatedNow = keepConfirmedGate(ungated, { issue, head, state: 'passed', lists: lists({ separate: [{ scope: 'task', bug: 'S1', head }] }) });
  assert.deepEqual([gatedNow.state, gatedNow.tester.state, gatedNow.lists.separate.map(row => row.bug)], ['not-connected', 'passed', ['B2', 'S1']]);
  // A visual finding of the earlier record keeps the project open whatever a later pass says.
  const open = { issue, head, state: 'passed', projectOpen: 'visual findings remain in lists.polish', lists: lists({ polish: [{ scope: 'project', bug: 'V1', head }] }) };
  const later = keepConfirmedGate(open, { issue, head, state: 'passed', closesProject: true, lists: lists({}) });
  assert.deepEqual([later.closesProject, later.projectOpen, later.lists.polish.length], [undefined, 'visual findings remain in lists.polish', 1]);
  // An unfinished earlier record is replaced as before.
  const waiting = { issue, head, state: 'waiting', lists: lists({ separate: [{ bug: 'X' }] }) };
  const fresh = { issue, head, state: 'passed', lists: lists({}) };
  assert.equal(keepConfirmedGate(waiting, fresh), fresh);
});

test('MONO-529 review 4: rollback-check fails on a gate.json it cannot read', t => {
  const f = fixture(t), runs = path.join(f.root, 'landing/deploy'), dir = path.join(f.root, 'qa', f.issue, f.head);
  fs.mkdirSync(runs, { recursive: true }); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(runs, `${f.head}.json`), JSON.stringify({ issue: f.issue, head: f.head, merge: 'f'.repeat(40) }));
  fs.writeFileSync(path.join(dir, 'gate.json'), '{"issue":');
  const out = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'rollback-check', '--root', f.root], { encoding: 'utf8' });
  assert.equal(out.status, 1);
});

// Greptile on #407: an unfinished record keeps the host state of the merge as the basis of later reads.
test('MONO-529 review 4: an unfinished confirmed record keeps its merge basis', () => {
  const head = 'a'.repeat(40), issue = 'EXAMPLE-1', basis = { tasks: { [issue]: { head, project: 'p' } }, projects: { p: { issues: [] } } };
  const prev = { issue, head, state: 'not-connected', lists: null, tester: { state: 'waiting', finished: false, basis } };
  const next = { issue, head, state: 'not-connected', lists: null, tester: { state: 'waiting', finished: false, basis: { tasks: {}, projects: {} } } };
  assert.equal(keepConfirmedGate(prev, next).tester.basis, basis);
});

test('MONO-1132 canonical Ship binding without manual certificate passes QA gates and rejects foreign repo/PR', t => {
  const f = passGate(t);
  const prShip = { issue: f.issue, head: f.head, pr: 42, repo: 'acme/app' };
  // Save expectations bound to PR #42 in acme/app (without legacy shipCertificate).
  delete f.expected.shipCertificate;
  f.expected.ship = prShip;
  f.save();
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.cert.pass = 1; f.cert.gateEligible = true; f.save();
  const serialConfig = { ...f.config, qa: { ...f.config.qa, earlyStart: false } };
  const { shipCertificate: _omitted, ...noShip } = f.base;
  assert.equal(settlePass({ ...noShip, ship: prShip, config: serialConfig, now: at(5) }).action, 'closed');
  const { shipCertificate: _inOmitted, ...noCertInput } = f.input;
  assert.equal(qaDeliveryState({ ...noCertInput, ship: prShip }).state, 'passed');
  // Foreign PR or foreign repo must be rejected, never overwriting saved expectations.
  const foreignPr = qaDeliveryState({ ...noCertInput, ship: { ...prShip, pr: 99 } });
  assert.equal(foreignPr.state, 'failed'); assert.match(foreignPr.reason, /PR number mismatch/);
  const foreignRepo = qaDeliveryState({ ...noCertInput, ship: { ...prShip, repo: 'other/repo' } });
  assert.equal(foreignRepo.state, 'failed'); assert.match(foreignRepo.reason, /repository mismatch/);
  const badPrReport = qaDeliveryState({ ...noCertInput, ship: { ...prShip, prReport: { pr: 99, repo: 'acme/app', head: f.head, issue: f.issue } } });
  assert.equal(badPrReport.state, 'failed'); assert.match(badPrReport.reason, /PR number mismatch/);
  const configFile = path.join(f.root, 'config.json'); fs.writeFileSync(configFile, JSON.stringify(f.config));
  const shipFile = path.join(f.root, 'pr-ship.json'); fs.writeFileSync(shipFile, JSON.stringify(prShip));
  const prepare = spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), 'prepare',
    '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', f.head, '--ship-report', shipFile], { encoding: 'utf8' });
  assert.equal(prepare.status, 0, prepare.stdout + prepare.stderr);
  assert.equal(JSON.parse(prepare.stdout).state, 'passed');
  const status = spawnSync(process.execPath, [path.resolve('scripts/delivery-state.mjs'), 'qa-status',
    '--root', f.root, '--config', configFile, '--report', shipFile], { encoding: 'utf8' });
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.equal(JSON.parse(status.stdout).state, 'passed');
});

test('MONO-1135 only risky non-release tasks wait before merge; ordinary, release, missing-risk and beforeMerge:false do not; ungatedTester and main-final keep working', t => {
  const f = fixture(t);
  const workersFile = path.join(f.root, 'workers.json');
  const pinsFile = path.join(f.root, 'dispatch', `${f.issue}-a1`, 'pins.json');
  const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const mode = (config = f.config) => testerMode(config, { root: f.root, issue: f.issue, head: f.head });
  const gate = (extra = {}) => qaDeliveryState({ ...f.input, ...extra });

  // Same head with recipe: risky waits; tiny, standard, deep merge without QA.
  f.setRisk(f.issue, 'risky');
  assert.equal(mode(), 'gate');
  assert.equal(gate().state, 'waiting');
  for (const risk of ['tiny', 'standard', 'deep']) {
    f.setRisk(f.issue, risk);
    assert.equal(mode(), 'release', risk);
    assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES.release }, risk);
  }
  // Pack release (pins.release === true) never waits, even with risk: risky and critical.
  writeJson(pinsFile, { risk: 'risky', critical: 'pack', release: true });
  f.setRisk(f.issue, 'risky', { pins: { file: pinsFile } });
  assert.equal(mode(), 'release');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES.release });

  // Risky with unreadable or missing pins file still waits.
  fs.writeFileSync(pinsFile, '{ broken');
  assert.equal(mode(), 'gate');
  assert.equal(gate().state, 'waiting');
  fs.rmSync(pinsFile);
  assert.equal(mode(), 'gate');
  assert.equal(gate().state, 'waiting');

  // qa.beforeMerge: false with a risky task does not wait.
  const offConfig = { ...f.config, qa: { ...f.config.qa, beforeMerge: false } };
  assert.equal(mode(offConfig), 'on-request');
  assert.deepEqual(gate({ config: offConfig }), { state: 'not-connected', reason: TESTER_LINES['on-request'] });

  // No risk class, no registry entry, unreadable registry: do not wait, open Russian line.
  f.setRisk(f.issue, null);
  assert.equal(mode(), 'no-risk');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });
  writeJson(workersFile, {});
  assert.equal(mode(), 'no-risk');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });
  fs.rmSync(workersFile);
  assert.equal(mode(), 'no-risk');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });
  fs.writeFileSync(workersFile, '{ corrupt');
  assert.equal(mode(), 'no-risk');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });

  // Retire removed the registry entry before the merge: the latest launch pins still say risky.
  fs.rmSync(workersFile);
  writeJson(pinsFile, { risk: 'standard', release: false });
  const later = path.join(f.root, 'dispatch', `${f.issue}-a10`, 'pins.json');
  writeJson(later, { risk: 'risky', release: false });
  // A newer dispatch that failed while being prepared has no pins and hides nothing.
  fs.mkdirSync(path.join(f.root, 'dispatch', `${f.issue}-a11`));
  assert.equal(mode(), 'gate');
  assert.equal(gate().state, 'waiting');
  fs.rmSync(path.join(f.root, 'dispatch'), { recursive: true });

  // ungatedTester still returns lists for an ordinary task; main-final keeps working for any risk.
  f.setRisk(f.issue, 'standard');
  f.save();
  f.saveState();
  pinLegacyQaFixtureReports(f.root);
  const seen = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.equal(seen.tester.state, 'passed');
  assert.equal(seen.tester.finished, true);
  assert.deepEqual(seen.lists.passed.map(row => row.item), ['C1']);

  const main = 'd'.repeat(40);
  f.state.tasks[f.issue] = { head: main, project: null, polish: true };
  f.saveState();
  mainFinal(f.save('task', f.issue, main)).flush();
  const closed = closePolish({ root: f.root, config: f.config, issue: f.issue, head: main });
  assert.equal(closed.state, 'closed', JSON.stringify(closed));
});

test('MONO-1392 ungatedTester reports none with finished:false when task/head is missing from qa/state.json, keeping qa-remarks and gate decisions unchanged', t => {
  const f = fixture(t);
  const stateFile = path.join(f.root, 'qa/state.json');
  const gatePath = path.join(f.root, 'qa', f.issue, f.head, 'gate.json');

  // 0. No qa/state.json at all -> unchanged waiting/finished:false.
  const noFile = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([noFile.tester.state, noFile.tester.finished], ['waiting', false]);

  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });

  // 1. Task missing from qa/state.json -> ungatedTester reports state:none with finished:false; gated readGate still fails; polishRemarks still stops.
  fs.writeFileSync(stateFile, JSON.stringify({ tasks: {}, projects: {}, revision: 1 }));
  const missing = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([missing.tester.state, missing.tester.finished], ['none', false]);
  assert.deepEqual(missing.tester.scopes, {});
  assert.equal(JSON.stringify(missing).includes('failed'), false);
  assert.equal(readGate(f.input).state, 'failed');
  fs.writeFileSync(gatePath, JSON.stringify({ issue: f.issue, head: f.head, state: 'not-connected', ...missing }));
  assert.throws(() => polishRemarks(f.root, [{ issue: f.issue, head: f.head }]), /without a finished tester outcome \(none\)/);

  // 2. Entry in qa/state.json points to another head -> state:none, finished:false; gated readGate still fails.
  fs.writeFileSync(stateFile, JSON.stringify({ tasks: { [f.issue]: { head: 'c'.repeat(40), project: null } }, projects: {}, revision: 2 }));
  const otherHead = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([otherHead.tester.state, otherHead.tester.finished], ['none', false]);
  assert.equal(readGate(f.input).state, 'failed');

  // 3. Corrupt qa/state.json -> stays failed.
  for (const raw of ['{ bad', '[]', '{"tasks":null}']) {
    fs.writeFileSync(stateFile, raw);
    const corrupt = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
    assert.deepEqual([corrupt.tester.state, corrupt.tester.finished], ['failed', false], raw);
  }

  // 4. Existing none (task/head in qa/state.json without expectations) keeps finished:true and passes polishRemarks.
  const validState = { tasks: { [f.issue]: { head: f.head, project: null } }, projects: {} };
  fs.writeFileSync(stateFile, JSON.stringify(validState));
  const noExpectations = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([noExpectations.tester.state, noExpectations.tester.finished], ['none', true]);
  fs.writeFileSync(gatePath, JSON.stringify({ issue: f.issue, head: f.head, state: 'not-connected', ...noExpectations }));
  assert.deepEqual(polishRemarks(f.root, [{ issue: f.issue, head: f.head }]), []);

  // 5. Real failed pass -> still reports failed.
  const taskPass = f.save('task');
  taskPass.cert.verdict = 'failed';
  taskPass.cert.items[0].outcome = 'failed';
  taskPass.cert.items[0].reason = 'wrong total';
  taskPass.flush();
  pinLegacyQaFixtureReports(f.root);
  const failed = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([failed.tester.state, failed.tester.finished, failed.tester.scopes.task.state], ['failed', false, 'failed']);

  // 6. Real passed pass -> still reports passed.
  taskPass.cert.verdict = 'passed';
  taskPass.cert.items[0].outcome = 'passed';
  delete taskPass.cert.items[0].reason;
  taskPass.flush();
  pinLegacyQaFixtureReports(f.root);
  const passed = ungatedTester({ root: f.root, config: f.config, issue: f.issue, head: f.head, shipCertificate: f.input.shipCertificate });
  assert.deepEqual([passed.tester.state, passed.tester.finished], ['passed', true]);
});

test('MONO-1425 progressKey, expectedDigest and screenDesigns ignore list order while rejecting real changes', t => {
  const f = fixture(t), base = 'b'.repeat(40), dir = path.join(f.root, 'qa', f.issue, f.head);
  const ctx = { root: f.root, config: f.config, issue: f.issue, head: f.head, scope: 'task' };
  const itemA = { id: 'C1', source: 'task', expectation: 'Открывает список проектов Маяк', kind: 'action', artboard: 'List', mode: 'light' };
  const itemB = { id: 'C2', source: 'design', expectation: 'Показывает пустой экран Парус', kind: 'look', artboard: 'Empty', mode: 'light' };
  const rem1 = { id: 'R1', item: 'C2', head: base, evidence: ['/tmp/e1.png', '/tmp/e2.png'] }, rem2 = { id: 'R2', item: 'C2', head: base, evidence: ['/tmp/e3.png'] };
  const sd1 = { manifest: '/tmp/a/design.json', images: '1'.repeat(64), files: ['02.png', '01.png'] }, sd2 = { manifest: '/tmp/b/design.json', images: '2'.repeat(64), files: ['03.png'] };
  const sa1 = { screen: 'List', point: 'light/title', description: 'ok', status: 'принято' }, sa2 = { screen: 'Empty', point: 'light/body', description: 'ok', status: 'принято' };
  const baseExp = { scope: 'task', issue: f.issue, head: f.head, base, kind: 'behavior', mode: 'ship', recipeSource: 'config', evidenceRoot: dir,
    expectedItems: [itemB, itemA], taskCriteria: ['C2', 'C1'], remarks: [rem2, rem1], screenDesigns: [sd2, sd1], screenAccepted: [sa2, sa1], shipCertificate: f.input.shipCertificate };
  const permuted = { ...baseExp, expectedItems: [itemA, itemB], taskCriteria: ['C1', 'C2'], remarks: [rem1, rem2],
    screenDesigns: [{ ...sd1, files: ['01.png', '02.png'] }, sd2], screenAccepted: [sa1, sa2] };
  const keyOf = expected => progressKey({ ...ctx, expected });
  assert.deepEqual(keyOf(baseExp), keyOf(permuted));
  // Duplicate ids stay distinct; text/kind/count edits change the key.
  for (const changed of [
    { expectedItems: [itemA, { ...itemA, expectation: 'Другой' }] }, { expectedItems: [itemA, itemA] }, { taskCriteria: ['C1', 'C1'] },
    { expectedItems: [{ ...itemA, expectation: 'Другой' }, itemB] }, { expectedItems: [{ ...itemA, kind: 'value' }, itemB] },
    { expectedItems: [itemA] }, { expectedItems: [itemA, itemB, { id: 'C3', source: 'task', expectation: 'Третий' }] },
  ]) assert.notEqual(keyOf({ ...baseExp, ...changed }).expectations, keyOf(changed.taskCriteria ? { ...baseExp, taskCriteria: ['C1'] } : changed.expectedItems.length === 2 && changed.expectedItems[1].id === 'C1' ? { ...baseExp, expectedItems: [itemA] } : baseExp).expectations);

  fs.mkdirSync(dir, { recursive: true });
  const proof = path.join(dir, 'c1.mp4'), proof2 = path.join(dir, 'c2.mp4');
  fs.writeFileSync(proof, 'video'); fs.writeFileSync(proof2, 'video2');
  const pub = (part, value) => publishPassFile({ ...ctx, part, value });
  const live = { scope: 'task', issue: f.issue, head: f.head, base, kind: 'behavior', mode: 'ship', recipeSource: 'config',
    evidenceRoot: dir, expectedItems: [itemA, itemB], taskCriteria: ['C1'], shipCertificate: f.input.shipCertificate };
  pub('expected', live);
  assert.equal(startPass({ ...ctx, now: '2026-12-30T00:00:00.000Z' }).pass, 1);
  recordStep({ ...ctx, pass: 1, item: 'C1', result: 'passed', evidence: [proof], now: '2026-12-30T00:01:00.000Z' });
  // Reorder expectedItems -> resumes pass 1 keeping C1.
  pub('expected', { ...live, expectedItems: [itemB, itemA] });
  const resumed = startPass({ ...ctx, now: '2026-12-30T00:02:00.000Z' });
  assert.deepEqual([resumed.action, resumed.pass, resumed.pending], ['resume', 1, ['C2']]);

  // Legacy 0.104.0 unsorted key resumes via startPass and settles directly via settlePass.
  const progPath = progressFile(f.root, f.issue, f.head, 'task');
  pub('expected', live);
  const legacyKey = { pass: 'task:ship', head: f.head, project: null, build: [{ issue: f.issue, head: f.head }], recipe: qaRecipeDigest(f.config),
    expectations: runtimeDigest({ expectedItems: live.expectedItems, taskCriteria: live.taskCriteria, remarks: [], base, kind: live.kind, purpose: null }) };
  assert.notEqual(legacyKey.expectations, keyOf(live).expectations);
  const setKey = key => fs.writeFileSync(progPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(progPath, 'utf8')), key }, null, 2));
  setKey(legacyKey);
  assert.equal(startPass({ ...ctx, now: '2026-12-30T00:03:00.000Z' }).action, 'resume');
  setKey(legacyKey);
  const cert = { scope: 'task', issue: f.issue, head: f.head, base, verdict: 'passed', mode: 'ship', recipeSource: 'config', gateEligible: true, kind: 'behavior', pass: 1,
    items: [{ id: 'C1', source: itemA.source, expectation: itemA.expectation, outcome: 'passed', evidence: [proof] },
      { id: 'C2', source: itemB.source, expectation: itemB.expectation, outcome: 'passed', evidence: [proof2] }] };
  pub('report', { certificate: `mono-qa certificate\n${JSON.stringify(cert)}` });
  assert.equal(settlePass({ ...ctx, shipCertificate: f.input.shipCertificate, now: '2026-12-30T00:03:30.000Z' }).action, 'closed');

  // Changing item text starts pass 2; settlePass expectedDigest accepts normalized/0.104.0 digests and rejects edits.
  pub('expected', { ...live, expectedItems: [itemA, { ...itemB, expectation: 'Изменённый текст' }] });
  assert.equal(startPass({ ...ctx, now: '2026-12-30T00:04:00.000Z' }).pass, 2);
  pub('expected', live);
  const p3 = startPass({ ...ctx, now: '2026-12-30T00:05:00.000Z' }).pass;
  pub('report', { certificate: `mono-qa certificate\n${JSON.stringify({ ...cert, pass: p3 })}` });
  const settleWith = expectedDigest => settlePass({ ...ctx, shipCertificate: f.input.shipCertificate, expectedDigest, now: '2026-12-30T00:05:20.000Z' }).action;
  assert.equal(settleWith(runtimeDigest({ ...live, expectedItems: [itemB, { ...itemA, expectation: 'Другой' }] })), 'waiting');
  assert.equal(settleWith(runtimeDigest({ ...live, expectedItems: [itemB, itemA] })), 'closed');
  const p4 = startPass({ ...ctx, now: '2026-12-30T00:05:35.000Z' }).pass;
  pub('report', { certificate: `mono-qa certificate\n${JSON.stringify({ ...cert, pass: p4 })}` });
  assert.equal(settleWith(runtimeDigest(live)), 'closed');

  // qa-gate approved screenDesigns check passes end-to-end when files[] order differs, and rejects missing files.
  fs.rmSync(progPath, { force: true });
  const snap = path.join(f.root, 'approved'), design = screenDesignFixture(snap, f.issue, { legacy: true });
  const img1 = '01-settings-default.png', img2 = '02-settings-empty.png';
  fs.writeFileSync(path.join(snap, 'design', img2), 'second approved screenshot');
  const dFiles = [img1, img2], dImages = designArtifactFingerprint(path.join(snap, 'design'), dFiles);
  fs.writeFileSync(design.manifest, JSON.stringify({ issue: f.issue, recordId: 'design-record', images: dImages, directory: 'design', tool: 'wonder', files: dFiles }));
  const sSaved = f.save('task');
  const shot2 = path.join(sSaved.dir, 'build2.png'); fs.writeFileSync(shot2, 'build screenshot 2');
  const cap1 = design.capture(f.root, f.head);
  cap1.images = dImages;
  cap1.screens.push({ ...cap1.screens[0], image: img2, state: 'empty', screenshot: shot2 });
  f.state.tasks[f.issue].screenDesigns = [{ manifest: design.manifest, images: dImages, files: [img1, img2] }];
  f.saveState();
  sSaved.expected.screenDesigns = [{ manifest: design.manifest, images: dImages, files: [img2, img1] }];
  sSaved.cert.screenComparison = [cap1];
  pub('expected', sSaved.expected);
  pub('report', { certificate: `mono-qa certificate\n${JSON.stringify(sSaved.cert)}` });
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  pub('expected', { ...sSaved.expected, screenDesigns: [{ manifest: design.manifest, images: dImages, files: [img1] }] });
  assert.match(qaDeliveryState(f.input).reason, /QA expectations must include the approved screen designs/);
});

test('MONO-1425 gate and publicationPending ignore forged gateEligible and always use computed value', t => {
  const f = fixture(t), root = fs.realpathSync(f.root), dir = path.join(root, 'qa', f.issue, f.head), mainVideo = path.join(dir, 'task-video.mp4');
  f.saveState();
  const saved = f.save('task');
  delete saved.cert.gateEligible;
  saved.flush();
  const warns = [], orig = console.warn; console.warn = (...a) => warns.push(a.join(' '));
  try { assert.equal(qaDeliveryState(f.input).state, 'passed'); assert.match(warns.join('\n'), /gateEligible/); }
  finally { console.warn = orig; }

  const runPass = (expected, certPatch, extra = {}) => {
    publishPassFile({ root, issue: f.issue, head: f.head, scope: 'task', part: 'expected', value: expected, replace: true });
    const opened = openQaPass({ root, config: f.config, issue: f.issue, head: f.head, scope: 'task', family: 'claude', model: 'fixture', effort: 'high', mainVideo, replace: true });
    writeFixtureVideo(opened.launch.mainVideo);
    const cert = { ...saved.cert, pass: opened.progress.pass, ...certPatch };
    if (certPatch.gateEligible === undefined && 'gateEligible' in certPatch) delete cert.gateEligible;
    publishPassFile({ root, issue: f.issue, head: f.head, scope: 'task', part: 'report',
      value: { launchId: opened.launch.id, family: 'claude', mainVideo: opened.launch.mainVideo, report: 'ok', certificate: `mono-qa certificate\n${JSON.stringify(cert)}` } });
    assert.equal(settlePass({ root, config: f.config, issue: f.issue, head: f.head, scope: 'task', ...extra }).action, 'closed');
  };
  runPass(saved.expected, { gateEligible: undefined }, { shipCertificate: f.input.shipCertificate });
  assert.equal(qaPublicationPending({ root, issue: f.issue, head: f.head, state: f.state }).length, 1);
  const noShip = mode => { const e = { ...saved.expected, mode }; delete e.shipCertificate; return e; };
  runPass(noShip('given-version'), { mode: 'given-version', gateEligible: true });
  assert.equal(qaPublicationPending({ root, issue: f.issue, head: f.head, state: f.state }).length, 0);
  runPass(noShip('main-final'), { mode: 'main-final', gateEligible: true });
  assert.equal(qaPublicationPending({ root, issue: f.issue, head: f.head, mode: 'main-final', state: f.state }).length, 0);
  fs.rmSync(path.join(dir, 'task-launch.json')); fs.rmSync(path.join(dir, 'task-progress.json'));
  saved.cert.mode = saved.expected.mode = 'main-final'; saved.cert.gateEligible = true; saved.flush();
  assert.equal(qaDeliveryState({ ...f.input, mode: 'main-final' }).state, 'failed');
});

test('MONO-1480: risk from orchestrator request gates risky tasks without worker registry, prefers stricter over legacy record, and keeps missing-risk open', t => {
  const f = fixture(t);
  const workersFile = path.join(f.root, 'workers.json');
  fs.rmSync(workersFile, { force: true });
  const mode = (extra = {}) => testerMode(f.config, { root: f.root, issue: f.issue, ...extra });
  const gate = (extra = {}) => qaDeliveryState({ ...f.input, ...extra });

  // No workers.json, no dispatch/: risky waits until QA passes.
  assert.equal(mode({ risk: 'risky' }), 'gate');
  assert.equal(gate({ risk: 'risky' }).state, 'waiting');
  f.save('task');
  f.saveState();
  // Remove auto-created workers.json if any so registry stays absent.
  fs.rmSync(workersFile, { force: true });
  assert.equal(gate({ risk: 'risky' }).state, 'passed');

  // Ordinary risk without registry -> release (no wait).
  for (const risk of ['tiny', 'standard', 'deep']) {
    assert.equal(mode({ risk }), 'release', risk);
    assert.deepEqual(gate({ risk }), { state: 'not-connected', reason: TESTER_LINES.release }, risk);
  }

  // Risky release task without pins -> release (no wait).
  assert.equal(mode({ risk: 'risky', release: true }), 'release');
  assert.deepEqual(gate({ risk: 'risky', release: true }), { state: 'not-connected', reason: TESTER_LINES.release });

  // Missing risk and no legacy record -> explicit no-risk line, no new stop.
  assert.equal(mode(), 'no-risk');
  assert.deepEqual(gate(), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });

  // Conflict between request and legacy workers.json -> stricter wins.
  f.setRisk(f.issue, 'standard');
  assert.equal(mode({ risk: 'risky' }), 'gate');
  f.setRisk(f.issue, 'risky');
  assert.equal(mode({ risk: 'standard' }), 'gate');
  f.setRisk(f.issue, 'tiny');
  assert.equal(mode({ risk: 'deep' }), 'release');

  // Invalid risk is refused cleanly.
  assert.throws(() => mode({ risk: 'medium' }), /invalid risk/i);
  assert.equal(gate({ risk: 'medium' }).state, 'failed');

  // CLI qa.mjs prepare without workers.json using --pr and --risk.
  fs.rmSync(workersFile, { force: true });
  const configFile = path.join(f.root, 'mono.config.json');
  fs.writeFileSync(configFile, JSON.stringify(f.config));
  const runQa = (...args) => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, MONO_HOST: 'cli' },
  });
  const otherHead = 'c'.repeat(40);
  const passed = runQa('prepare', '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', f.head, '--pr', '1', '--risk', 'risky');
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(JSON.parse(passed.stdout).state, 'passed');
  fs.rmSync(path.join(f.root, 'qa/state.json'), { force: true });
  const blocked = runQa('prepare', '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', otherHead, '--pr', '1', '--risk', 'risky');
  assert.notEqual(blocked.status, 0);
  assert.equal(JSON.parse(blocked.stdout).state, 'waiting');
  const std = runQa('prepare', '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', otherHead, '--pr', '1', '--risk', 'standard');
  assert.equal(std.status, 0, std.stderr);
  assert.deepEqual(JSON.parse(std.stdout), { state: 'not-connected', reason: TESTER_LINES.release });
  const rel = runQa('prepare', '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', otherHead, '--pr', '1', '--risk', 'risky', '--release');
  assert.equal(rel.status, 0, rel.stderr);
  assert.deepEqual(JSON.parse(rel.stdout), { state: 'not-connected', reason: TESTER_LINES.release });
  const missing = runQa('prepare', '--root', f.root, '--config', configFile, '--issue', f.issue, '--head', otherHead, '--pr', '1');
  assert.equal(missing.status, 0, missing.stderr);
  assert.deepEqual(JSON.parse(missing.stdout), { state: 'not-connected', reason: TESTER_LINES['no-risk'] });
});

test('MONO-1480: qa.mjs live-run, screen-items and screen-check work without --pins via --root and --issue', t => {
  const f = fixture(t);
  const root = fs.realpathSync(f.root);
  const runQa = (...args) => spawnSync(process.execPath, [path.resolve('scripts/orchestrator/qa.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, MONO_HOST: 'cli' },
  });
  const reportUrl = `https://linear.app/darkdepot/issue/${f.issue}/slug#comment-live-1`;

  // Direct live-run without pins.
  const lr = runQa('live-run', '--root', root, '--issue', f.issue, '--head', f.head, '--outcome', 'passed', '--report', reportUrl);
  assert.equal(lr.status, 0, lr.stderr);
  const lrOut = JSON.parse(lr.stdout);
  assert.equal(lrOut.file, path.join(root, 'qa', f.issue, 'live-run', `${f.head}.json`));
  assert.equal(JSON.parse(fs.readFileSync(lrOut.file, 'utf8')).outcome, 'passed');

  // Repeat without --replace fails; with --replace and --reason keeps history.
  assert.notEqual(runQa('live-run', '--root', root, '--issue', f.issue, '--head', f.head, '--outcome', 'failed', '--report', reportUrl, '--reason', 'recheck').status, 0);
  const lr2 = runQa('live-run', '--root', root, '--issue', f.issue, '--head', f.head, '--outcome', 'failed', '--report', reportUrl, '--reason', 'broken flow', '--replace');
  assert.equal(lr2.status, 0, lr2.stderr);
  const savedLr = JSON.parse(fs.readFileSync(lrOut.file, 'utf8'));
  assert.equal(savedLr.outcome, 'failed');
  assert.equal(savedLr.history.length, 1);

  // Direct screen-items + screen-check without pins.
  const proof = path.join(root, 'proof.png');
  fs.writeFileSync(proof, 'png');
  const itemsFile = path.join(root, 'items.json');
  fs.writeFileSync(itemsFile, JSON.stringify({ items: [
    { id: 'S1', source: 'design', kind: 'action', artboard: 'Home', mode: 'light', expectation: 'Opens menu' },
  ] }));
  const si = runQa('screen-items', '--root', root, '--issue', f.issue, '--head', f.head, '--items', itemsFile);
  assert.equal(si.status, 0, si.stderr);
  const findingsFile = path.join(root, 'findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({ items: [
    { id: 'S1', outcome: 'passed', evidence: [proof] },
  ] }));
  const sc = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', f.head, '--findings', findingsFile, '--report', reportUrl);
  assert.equal(sc.status, 0, sc.stderr);
  const scOut = JSON.parse(sc.stdout);
  assert.equal(scOut.outcome, 'passed');
  assert.equal(scOut.file, path.join(root, 'qa', f.issue, 'screen-check', `${f.head}.json`));

  // Direct screen-check with --outcome on another head (without items).
  const head2 = 'e'.repeat(40);
  const sc2 = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', head2, '--outcome', 'passed', '--report', reportUrl);
  assert.equal(sc2.status, 0, sc2.stderr);
  assert.equal(JSON.parse(sc2.stdout).file, path.join(root, 'qa', f.issue, 'screen-check', `${head2}.json`));

  // Direct screen-items + screen-check with approved --design manifest (no pins).
  const head3 = 'f'.repeat(40);
  const design = screenDesignFixture(path.join(root, 'approved'), f.issue, { legacy: true });
  const img1 = '01-settings-default.png';
  const designItemsFile = path.join(root, 'design-items.json');
  fs.writeFileSync(designItemsFile, JSON.stringify({
    files: [img1],
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'light', expectation: 'Matches mockup', image: img1 }],
  }));
  const dsi = runQa('screen-items', '--root', root, '--issue', f.issue, '--head', head3, '--items', designItemsFile, '--design', design.manifest);
  assert.equal(dsi.status, 0, dsi.stderr);
  const cap = design.capture(root, head3);
  const designFindingsFile = path.join(root, 'design-findings.json');
  fs.writeFileSync(designFindingsFile, JSON.stringify({
    items: [{ id: 'D1', outcome: 'passed', evidence: [proof] }],
    comparison: cap,
  }));
  const dsc = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', head3, '--findings', designFindingsFile, '--report', reportUrl, '--design', design.manifest);
  assert.equal(dsc.status, 0, dsc.stderr);
  const dscOut = JSON.parse(dsc.stdout);
  assert.equal(dscOut.outcome, 'passed');
  assert.ok(dscOut.screenComparison);

  // releaseScope accepts risks map from orchestrator without workers.json and merges stricter over legacy records.
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-rs-1480-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.test' } }).trim();
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '0\n'); git('add', '.'); git('commit', '-m', 'base');
  const fromSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n'); git('add', '.'); git('commit', '-m', 'APP-10: direct risky');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n'); git('add', '.'); git('commit', '-m', 'APP-11: direct standard');
  fs.writeFileSync(path.join(repo, 'a.txt'), '3\n'); git('add', '.'); git('commit', '-m', 'APP-12: legacy risky');
  const toSha = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'workers.json'), JSON.stringify({ 'APP-12': { risk: 'risky' } }));
  const scoped = releaseScope({ root, repo, from: fromSha, to: toSha, risks: { 'APP-10': 'risky', 'APP-11': 'standard', 'APP-12': 'tiny' } });
  assert.deepEqual(scoped.changes.map(c => [c.issue, c.risk]), [['APP-10', 'risky'], ['APP-12', 'risky'], ['APP-11', 'standard']]);
});

test('MONO-1480 R1-1: strictest valid risk wins across request, workers.json and pins.json, skipping invalid disk values', t => {
  const f = fixture(t);
  const pinsFile = path.join(f.root, 'dispatch', `${f.issue}-a1`, 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  const mode = (extra = {}) => testerMode(f.config, { root: f.root, issue: f.issue, ...extra });

  // workers.json has standard, pins.json has risky -> risky wins.
  fs.writeFileSync(pinsFile, JSON.stringify({ risk: 'risky', release: false }));
  f.setRisk(f.issue, 'standard', { pins: { file: pinsFile } });
  assert.equal(mode(), 'gate');

  // workers.json has invalid value, pins.json has risky -> invalid skipped, risky wins.
  f.setRisk(f.issue, 'bogus', { pins: { file: pinsFile } });
  assert.equal(mode(), 'gate');

  // workers.json has invalid value, no pins, no request -> behaves like no risk anywhere.
  fs.rmSync(pinsFile);
  assert.equal(mode(), 'no-risk');
});

test('MONO-1480 R1-4 & R1-5: direct screen-check binds saved design, serializes 6 concurrent writers, and protects --outcome with --replace', async t => {
  const f = fixture(t);
  const root = fs.realpathSync(f.root);
  const env = { ...process.env, MONO_HOST: 'cli' };
  const qaScript = path.resolve('scripts/orchestrator/qa.mjs');
  const runQa = (...args) => spawnSync(process.execPath, [qaScript, ...args], { encoding: 'utf8', env });
  const reportUrl = `https://linear.app/darkdepot/issue/${f.issue}/slug#comment-r1`;
  const proof = path.join(root, 'proof.png');
  fs.writeFileSync(proof, 'png');

  // R1-4: screen-items saved with --design must still enforce design comparison when screen-check omits --design.
  const headDesign = '1'.repeat(40);
  const design = screenDesignFixture(path.join(root, 'approved-r1'), f.issue, { legacy: true });
  const img1 = '01-settings-default.png';
  const dItemsFile = path.join(root, 'd-items.json');
  fs.writeFileSync(dItemsFile, JSON.stringify({
    files: [img1],
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'light', expectation: 'Matches mockup', image: img1 }],
  }));
  assert.equal(runQa('screen-items', '--root', root, '--issue', f.issue, '--head', headDesign, '--items', dItemsFile, '--design', design.manifest).status, 0);

  // Without --design and without comparison -> must stay continue, never passed.
  const noCompFile = path.join(root, 'no-comp.json');
  fs.writeFileSync(noCompFile, JSON.stringify({ items: [{ id: 'D1', outcome: 'passed', evidence: [proof] }] }));
  const withoutComp = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', headDesign, '--findings', noCompFile, '--report', reportUrl);
  assert.equal(withoutComp.status, 0, withoutComp.stderr);
  assert.equal(JSON.parse(withoutComp.stdout).outcome, 'continue');

  // Next call without --design but with comparison uses the saved design binding and passes.
  const withCompFile = path.join(root, 'with-comp.json');
  fs.writeFileSync(withCompFile, JSON.stringify({ items: [], comparison: design.capture(root, headDesign) }));
  const withComp = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', headDesign, '--findings', withCompFile, '--report', reportUrl);
  assert.equal(withComp.status, 0, withComp.stderr);
  assert.equal(JSON.parse(withComp.stdout).outcome, 'passed');

  // R1-5a: 6 concurrent screen-check writes on the same head keep all 6 results.
  const headConc = '2'.repeat(40);
  const sixItems = Array.from({ length: 6 }, (_, i) => ({
    id: `C${i + 1}`, source: 'design', kind: 'action', artboard: 'Home', mode: 'light', expectation: `Action ${i + 1}`,
  }));
  const sixItemsFile = path.join(root, 'six-items.json');
  fs.writeFileSync(sixItemsFile, JSON.stringify({ items: sixItems }));
  assert.equal(runQa('screen-items', '--root', root, '--issue', f.issue, '--head', headConc, '--items', sixItemsFile).status, 0);

  const procs = sixItems.map((item, i) => {
    const fFile = path.join(root, `finding-${i + 1}.json`);
    fs.writeFileSync(fFile, JSON.stringify({ items: [{ id: item.id, outcome: 'passed', evidence: [proof] }] }));
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [qaScript, 'screen-check', '--root', root, '--issue', f.issue, '--head', headConc, '--findings', fFile, '--report', reportUrl], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', d => { err += d; });
      p.on('error', reject);
      p.on('exit', code => resolve({ code, err }));
    });
  });
  const outcomes = await Promise.all(procs);
  for (const res of outcomes) assert.equal(res.code, 0, res.err);
  const savedConc = JSON.parse(fs.readFileSync(path.join(root, 'qa', f.issue, 'screen-check', `${headConc}.json`), 'utf8'));
  assert.equal(savedConc.results.length, 6);
  assert.equal(savedConc.outcome, 'passed');

  // R1-5b: second --outcome on same head refuses without --replace, succeeds with --replace + --reason and records history.
  const headOut = '3'.repeat(40);
  assert.equal(runQa('screen-check', '--root', root, '--issue', f.issue, '--head', headOut, '--outcome', 'passed', '--report', reportUrl).status, 0);
  assert.notEqual(runQa('screen-check', '--root', root, '--issue', f.issue, '--head', headOut, '--outcome', 'mismatches', '--report', reportUrl).status, 0);
  const replaced = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', headOut, '--outcome', 'mismatches', '--report', reportUrl, '--replace', '--reason', 'rechecked after layout fix');
  assert.equal(replaced.status, 0, replaced.stderr);
  const savedOut = JSON.parse(fs.readFileSync(path.join(root, 'qa', f.issue, 'screen-check', `${headOut}.json`), 'utf8'));
  assert.equal(savedOut.outcome, 'mismatches');
  assert.equal(savedOut.history.length, 1);
  assert.equal(savedOut.history[0].outcome, 'passed');
});

test('MONO-1480 R1-7: settlePass closes with earlyStart:false when expected already carries a PR number without --ship-report', t => {
  const f = passGate(t);
  delete f.expected.shipCertificate;
  f.expected.pr = 42;
  f.save();
  startPass({ ...f.base, config: f.config, now: at(0) });
  f.cert.pass = 1; f.cert.gateEligible = true; f.save();
  const serialConfig = { ...f.config, qa: { ...f.config.qa, earlyStart: false } };
  const { shipCertificate: _omitted, ...noShip } = f.base;
  const settled = settlePass({ ...noShip, config: serialConfig, now: at(5) });
  assert.equal(settled.action, 'closed', JSON.stringify(settled));
});

test('MONO-1480 R2-1: re-saving screen-items without --design keeps existing design binding on the same SHA', t => {
  const f = fixture(t);
  const root = fs.realpathSync(f.root);
  const env = { ...process.env, MONO_HOST: 'cli' };
  const qaScript = path.resolve('scripts/orchestrator/qa.mjs');
  const runQa = (...args) => spawnSync(process.execPath, [qaScript, ...args], { encoding: 'utf8', env });
  const reportUrl = `https://linear.app/darkdepot/issue/${f.issue}/slug#comment-r2-1`;
  const proof = path.join(root, 'proof-r2.png');
  fs.writeFileSync(proof, 'png');
  const head = '4'.repeat(40);
  const design = screenDesignFixture(path.join(root, 'approved-r2'), f.issue, { legacy: true });
  const img1 = '01-settings-default.png';

  const firstItems = path.join(root, 'r2-items-1.json');
  fs.writeFileSync(firstItems, JSON.stringify({
    files: [img1],
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'light', expectation: 'Matches mockup', image: img1 }],
  }));
  assert.equal(runQa('screen-items', '--root', root, '--issue', f.issue, '--head', head, '--items', firstItems, '--design', design.manifest).status, 0);

  // Re-save screen-items on the same SHA without --design.
  const secondItems = path.join(root, 'r2-items-2.json');
  fs.writeFileSync(secondItems, JSON.stringify({
    items: [{ id: 'D1', source: 'design', kind: 'look', artboard: 'Settings', mode: 'light', expectation: 'Updated wording', image: img1 }],
  }));
  const resaved = runQa('screen-items', '--root', root, '--issue', f.issue, '--head', head, '--items', secondItems);
  assert.equal(resaved.status, 0, resaved.stderr);

  const findingsFile = path.join(root, 'r2-findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({ items: [{ id: 'D1', outcome: 'passed', evidence: [proof] }] }));
  const checked = runQa('screen-check', '--root', root, '--issue', f.issue, '--head', head, '--findings', findingsFile, '--report', reportUrl);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).outcome, 'continue');
});

test('MONO-1480 R2-3: started QA pass stays bound to its original PR when expected is republished for another PR', t => {
  const f = passGate(t);
  delete f.expected.shipCertificate;
  f.expected.pr = 99;
  f.save();
  const started = startPass({ ...f.base, config: f.config, now: at(0) });
  assert.equal(started.pass, 1);

  // Republish expected with a different PR number on the same head.
  f.expected.pr = 1;
  f.save();
  f.cert.pass = 1; f.cert.gateEligible = true; f.save();
  const serialConfig = { ...f.config, qa: { ...f.config.qa, earlyStart: false } };
  const { shipCertificate: _omitted, ...noShip } = f.base;
  const settled = settlePass({ ...noShip, config: serialConfig, now: at(5) });
  assert.equal(settled.action, 'waiting', JSON.stringify(settled));
  assert.match(settled.reason, /pass key changed/i);

  // Starting a pass for PR #1 starts a fresh pass rather than continuing pass 1 of PR #99.
  const next = startPass({ ...f.base, config: f.config, now: at(6) });
  assert.equal(next.pass, 2);
});

test('MONO-1480 R2-4: incomplete workers.json entry with empty or missing pins.file still reads attempt pins.json', t => {
  const f = fixture(t);
  const pinsFile = path.join(f.root, 'dispatch', `${f.issue}-a1`, 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ risk: 'risky', release: false }));
  const mode = () => testerMode(f.config, { root: f.root, issue: f.issue });

  // Empty pins.file string in workers.json.
  f.setRisk(f.issue, null, { attempt: 1, pins: { file: '' } });
  assert.equal(mode(), 'gate');

  // Whitespace-only pins.file without attempt number.
  f.setRisk(f.issue, null, { pins: { file: '   ' } });
  assert.equal(mode(), 'gate');

  // Missing pins.file with attempt number pointing to a1.
  f.setRisk(f.issue, null, { attempt: 1, pins: {} });
  assert.equal(mode(), 'gate');
});

test('MONO-1480 R3-1: 0.110.0 sorted progress key without pr resumes with completed A1 and settles, while PR swap still refuses', t => {
  const f = passGate(t);
  delete f.expected.shipCertificate;
  f.expected.pr = 42;
  const itemV2 = { id: 'V2', source: 'task', expectation: 'Value check', kind: 'value', artboard: '02', mode: 'light' };
  const itemA1 = { id: 'A1', source: 'task', expectation: 'Action check', kind: 'action', artboard: '01', mode: 'light' };
  const itemL1 = { id: 'L1', source: 'design', expectation: 'Look check', kind: 'look', artboard: '01', mode: 'light' };
  f.expected.expectedItems = [itemV2, itemA1, itemL1];
  f.expected.taskCriteria = ['V2', 'A1'];
  f.cert.pass = 1;
  f.cert.gateEligible = true;
  f.cert.items = [
    { id: 'V2', source: 'task', expectation: 'Value check', outcome: 'passed', evidence: [f.proof] },
    { id: 'A1', source: 'task', expectation: 'Action check', outcome: 'passed', evidence: [f.proof] },
    { id: 'L1', source: 'design', expectation: 'Look check', outcome: 'passed', evidence: [f.proof] },
  ];
  f.save();

  const { pr: _omittedPr, ...key0110 } = progressKey({ ...f.base, config: f.config, expected: f.expected });
  const progPath = progressFile(f.root, f.issue, f.head, 'task');
  const write0110Progress = () => fs.writeFileSync(progPath, JSON.stringify({
    issue: f.issue, head: f.head, scope: 'task', pass: 1, key: key0110,
    startedAt: at(0), results: { A1: { result: 'passed', evidence: [f.proof], at: at(1) } },
    steps: [{ at: at(1), item: 'A1', result: 'passed', stand: 'ok' }], pauses: [], resumes: [], closedAt: null,
  }, null, 2));

  // 1. Resume of 0.110.0 pass keeps pass 1 and already-passed A1.
  write0110Progress();
  const resumed = startPass({ ...f.base, config: f.config, now: at(2) });
  assert.equal(resumed.action, 'resume');
  assert.equal(resumed.pass, 1);
  assert.deepEqual(resumed.pending, ['V2', 'L1']);

  // 2. Direct settle of 0.110.0 pass closes pass 1 cleanly.
  write0110Progress();
  const serialConfig = { ...f.config, qa: { ...f.config.qa, earlyStart: false } };
  const { shipCertificate: _omittedCert, ...noShip } = f.base;
  const settled = settlePass({ ...noShip, config: serialConfig, now: at(3) });
  assert.equal(settled.action, 'closed', JSON.stringify(settled));
  assert.equal(settled.pass, 1);

  // 3. New pass bound to PR #99 still refuses settle when expected is swapped to PR #1.
  fs.rmSync(progPath);
  f.expected.pr = 99;
  f.save();
  assert.equal(startPass({ ...f.base, config: f.config, now: at(4) }).pass, 1);
  f.expected.pr = 1;
  f.save();
  const swapped = settlePass({ ...noShip, config: serialConfig, now: at(5) });
  assert.equal(swapped.action, 'waiting', JSON.stringify(swapped));
});

test('MONO-1485: QA gate closes MONO-1480 findings (false release, missing pins, closed PR swap, hints)', t => {
  // 1. False release: true cannot strip recorded risk: 'risky'.
  const f1 = fixture(t);
  f1.setRisk(f1.issue, 'risky');
  assert.equal(testerMode(f1.config, { root: f1.root, issue: f1.issue, release: true }), 'gate');
  const gatePath = path.join(f1.root, 'qa', f1.issue, f1.head, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  fs.writeFileSync(gatePath, JSON.stringify({ issue: f1.issue, head: f1.head, risk: 'risky', release: true }));
  assert.equal(testerMode(f1.config, { root: f1.root, issue: f1.issue, head: f1.head, release: true }), 'gate');

  // 2. Missing or tampered pinned pins.json (with 64-hex digest) fails closed instead of silently losing risk.
  const f2 = fixture(t);
  const pinsFile = path.join(f2.root, 'dispatch', `${f2.issue}-a1`, 'pins.json');
  fs.mkdirSync(path.dirname(pinsFile), { recursive: true });
  fs.writeFileSync(pinsFile, JSON.stringify({ risk: 'risky', release: false }));
  const badDigest = '0'.repeat(64);
  f2.setRisk(f2.issue, null, { attempt: 1, pins: { file: pinsFile, digest: badDigest } });
  assert.throws(() => testerMode(f2.config, { root: f2.root, issue: f2.issue }), /pins\.json/i);
  fs.rmSync(pinsFile);
  assert.throws(() => testerMode(f2.config, { root: f2.root, issue: f2.issue }), /pins\.json/i);

  // 3. Closed pass for PR #99 refuses merge of PR #1 on the same head SHA.
  const f3 = passGate(t);
  const serialConfig = { ...f3.config, qa: { ...f3.config.qa, earlyStart: false } };
  delete f3.expected.shipCertificate;
  f3.expected.pr = 99;
  f3.save();
  f3.cert.pass = 1;
  f3.cert.gateEligible = true;
  f3.save();
  assert.equal(startPass({ ...f3.base, config: serialConfig, now: at(1) }).pass, 1);
  const { shipCertificate: _omitted, ...noShip3 } = f3.base;
  assert.equal(settlePass({ ...noShip3, config: serialConfig, now: at(2) }).action, 'closed');
  f3.expected.pr = 1;
  f3.save();
  const state3 = qaDeliveryState({ ...noShip3, config: serialConfig, ship: { pr: 1, head: f3.head } });
  assert.equal(state3.state, 'failed');
  assert.match(state3.reason, /PR number mismatch.*#99.*#1/);

  // 4a. Open pass without task-report.json returns clean message without raw ENOENT.
  const f4 = passGate(t);
  assert.equal(startPass({ ...f4.base, config: f4.config, now: at(1) }).pass, 1);
  fs.rmSync(path.join(f4.root, 'qa', f4.issue, f4.head, 'task-report.json'));
  const openState = qaDeliveryState({ ...f4.base, config: f4.config });
  assert.equal(openState.state, 'waiting');
  assert.doesNotMatch(openState.reason, /ENOENT/);

  // 4b. Closed pass without qa/state.json names qa.mjs state-write.
  const f5 = passGate(t);
  f5.cert.pass = 1;
  f5.cert.gateEligible = true;
  f5.save();
  assert.equal(startPass({ ...f5.base, config: f5.config, now: at(1) }).pass, 1);
  assert.equal(settlePass({ ...f5.base, config: f5.config, now: at(2) }).action, 'closed');
  fs.rmSync(path.join(f5.root, 'qa', 'state.json'));
  const missingState = qaDeliveryState({ ...f5.base, config: f5.config });
  assert.equal(missingState.state, 'waiting');
  assert.match(missingState.reason, /qa\.mjs state-write/);
});

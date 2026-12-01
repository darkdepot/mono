import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { qaDeliveryState, qaRecipeDigest, qaRecipeSource, requireQaPassed } from './qa-gate.mjs';

// The gate result without the four lists (MONO-520), for shape assertions written before them.
const core = ({ lists, ...rest }) => rest;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const issue = 'EXAMPLE-1', head = 'a'.repeat(40), base = 'b'.repeat(40);
  const config = { projectName: 'Example', qa: { mode: 'terminal', install: [], start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'copy SHA' },
    data: { source: 'local-fixtures', description: 'scratch' }, forbiddenActions: ['external writes'] } };
  const ship = (key, sha) => `mono-ship green certificate\nShip: green\nIssue(s): ${key}\nHead SHA: ${sha}\nPR: #1`;
  const input = { root, config, issue, head, shipCertificate: ship(issue, head) };
  const state = { tasks: { [issue]: { head, project: null } }, projects: {} };
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value)); };
  const saveState = () => write(path.join(root, 'qa/state.json'), state);
  const save = (scope = 'task', key = issue, sha = head, build) => {
    const dir = path.join(root, 'qa', key, sha); fs.mkdirSync(dir, { recursive: true });
    const evidence = path.join(dir, 'session.cast'); fs.writeFileSync(evidence, 'scratch recording');
    const expected = { scope, issue: key, project: 'project', head: sha, base, kind: 'behavior', mode: 'ship',
      recipeSource: 'config', evidenceRoot: path.join(root, 'qa'), expectedItems: [{ id: 'C1', source: 'task', expectation: 'Observable behavior' }], taskCriteria: ['C1'], build,
      shipCertificate: ship(key, sha) };
    const cert = { ...expected, gateEligible: true, verdict: 'passed',
      items: [{ id: 'C1', source: 'task', expectation: 'Observable behavior', outcome: 'passed', evidence: [evidence] }] };
    const report = { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) };
    write(path.join(dir, scope + '-expected.json'), expected); write(path.join(dir, scope + '-report.json'), report);
    return { expected, cert, report, dir, flush: () => {
      write(path.join(dir, scope + '-expected.json'), expected);
      write(path.join(dir, scope + '-report.json'), { certificate: 'mono-qa certificate\n' + JSON.stringify(cert) });
    } };
  };
  return { root, state, input, save, saveState, issue, head, config };
}

test('only config or an explicit product registry record enables QA', () => {
  assert.equal(qaRecipeSource({ projectName: 'Mono Agent Workflow' }), 'registry');
  for (const config of [{}, { projectName: 'Example Ledger' }, { workflows: { qa: 'mono:qa' }, qaAuth: 'owner-session' }]) {
    assert.equal(qaRecipeSource(config), null);
    assert.equal(qaDeliveryState({ config }).state, 'not-connected');
  }
  assert.throws(() => qaRecipeSource({ qa: null }), /qa/);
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
  check('waiting', /state.json/);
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
  f.save(); f.save('task', next, nextHead);
  f.state.tasks[f.issue].project = 'project'; f.state.tasks[next] = { project: 'project', head: nextHead };
  const project = f.state.projects.project = { finalIssue: next, heldIssues: [f.issue, next], issues: [
    { issue: f.issue, head: f.head, statusType: 'started', mergedAt: null, labels: [] },
    { issue: next, head: nextHead, statusType: 'started', mergedAt: null, labels: [] }
  ] };
  f.saveState(); assert.equal(qaDeliveryState(f.input).state, 'waiting');
  const build = project.issues.map(({ issue, head }) => ({ issue, head }));
  f.save('project', next, nextHead, build);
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

// MONO-484: a scoped recheck after a ship-fix opens the gate only with its prior pass intact.
function recheckGate(t) {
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
  const expected = { ...common, head: f.head, evidenceRoot: dir(f.head), recheck: { previousHead: prevHead,
    previousReport: path.join(dir(prevHead), 'task-report.json'), previousExpected: path.join(dir(prevHead), 'task-expected.json'), live: [], smoke: ['C2'] } };
  const cert = { ...common, head: f.head, verdict: 'passed', gateEligible: true, items: [
    { ...prevCert.items[0], carriedFrom: prevHead },
    { ...items[1], outcome: 'passed', evidence: [proof(f.head, 'c2.cast')] }] };
  delete cert.expectedItems; delete cert.taskCriteria; delete cert.purpose; delete cert.recipeDigest;
  write(f.head, expected, cert); f.saveState();
  return { ...f, prevHead, dir, ship, prevCert };
}

test('MONO-484 gate opens on a valid scoped recheck and fails clearly when the prior pass is gone', t => {
  const f = recheckGate(t);
  assert.deepEqual(core(qaDeliveryState(f.input)), { state: 'passed', reason: 'task QA passed' });
  fs.rmSync(f.prevCert.items[0].evidence[0]);
  let result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /previous QA report invalid|carried evidence/);
  fs.rmSync(path.join(f.dir(f.prevHead), 'task-report.json'));
  result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /previous QA report missing/);
  assert.throws(() => requireQaPassed(f.input), /QA: failed: .*previous QA report missing/);
});

test('MONO-484 deploy preparation needs the green ship of the rechecked head itself', async t => {
  const f = recheckGate(t);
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
  const f = recheckGate(t);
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
  const f = recheckGate(t);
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

test('MONO-484 review: switching the product recipe refuses carried items', t => {
  const f = recheckGate(t);
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  const mobile = { ...f.config, qa: { ...f.config.qa, mode: 'mobile', start: 'run --port $QA_PORT' } };
  const result = qaDeliveryState({ ...f.input, config: mobile });
  assert.equal(result.state, 'failed'); assert.match(result.reason, /recipe changed/);
  assert.notEqual(qaRecipeDigest(mobile), qaRecipeDigest(f.config));
  assert.equal(qaRecipeDigest({ ...f.config, qa: { ...f.config.qa, earlyStart: true, beforeMerge: true } }), qaRecipeDigest(f.config));
  assert.match(qaRecipeDigest({ projectName: 'Mono Agent Workflow' }), /^[a-f0-9]{64}$/);
});

test('MONO-484 review 2: the saved current fingerprint must match the live recipe, not be replaced by it', t => {
  const f = recheckGate(t);
  const r1 = qaRecipeDigest(f.config), r2 = '0'.repeat(64);
  const file = path.join(f.dir(f.head), 'task-expected.json'), saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Prior R1, current saved R2, live config R1: refused at the gate as at the certificate check.
  fs.writeFileSync(file, JSON.stringify({ ...saved, recipeDigest: r2 }));
  let result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /recipe changed/);
  // Missing current fingerprint on a recheck is refused too.
  const { recipeDigest, ...missing } = saved; fs.writeFileSync(file, JSON.stringify(missing));
  result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /recipe changed/);
  fs.writeFileSync(file, JSON.stringify({ ...saved, recipeDigest: r1 }));
  assert.equal(qaDeliveryState(f.input).state, 'passed');
});

test('MONO-484 review: an early pass on a head that never got green Ship carries but never opens the gate', t => {
  const f = recheckGate(t);
  // Head A was tested early, failed, and was replaced by B before its Ship went green: B carries from it.
  assert.equal(qaDeliveryState(f.input).state, 'passed');
  // A alone never opens merge: without A's own green ship certificate the gate refuses.
  f.state.tasks[f.issue].head = f.prevHead; f.saveState();
  for (const shipCertificate of [undefined, f.ship(f.head)]) {
    const result = qaDeliveryState({ ...f.input, head: f.prevHead, shipCertificate });
    assert.equal(result.state, 'failed'); assert.match(result.reason, /ship certificate|Head SHA|head/i);
  }
  // Even with A's ship certificate, A's own verdict is failed.
  // MONO-503: with B on disk, A also reads as a pass without a recheck block, refused before its verdict.
  assert.match(qaDeliveryState({ ...f.input, head: f.prevHead, shipCertificate: f.ship(f.prevHead) }).reason, /second pass/);
});

test('MONO-503 the gate opens with successor bugs, lists them, and refuses a second pass without recheck', t => {
  const f = recheckGate(t);
  const file = path.join(f.dir(f.head), 'task-report.json');
  const cert = JSON.parse(JSON.parse(fs.readFileSync(file, 'utf8')).certificate.replace(/^mono-qa certificate\n/, ''));
  cert.items[1] = { ...cert.items[1], outcome: 'failed', reason: 'Hint offset' };
  cert.bugs = [{ id: 'B1', class: 'successor', item: 'C2', summary: 'Hint offset against the mockup' }];
  fs.writeFileSync(file, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  assert.deepEqual(core({ ...qaDeliveryState(f.input), successors: qaDeliveryState(f.input).successors.map(({ found, ...bug }) => bug) }), { state: 'passed', reason: 'task QA passed',
    successors: [{ ...cert.bugs[0], head: f.head, scope: 'task' }] });
  const expectedFile = path.join(f.dir(f.head), 'task-expected.json');
  const { recheck, ...plain } = JSON.parse(fs.readFileSync(expectedFile, 'utf8'));
  fs.writeFileSync(expectedFile, JSON.stringify(plain));
  // A full pass: C1 is checked live on this head too.
  const live = path.join(f.dir(f.head), 'c1.cast'); fs.writeFileSync(live, 'scratch recording');
  const { carriedFrom, ...c1 } = cert.items[0]; cert.items[0] = { ...c1, evidence: [live] };
  fs.writeFileSync(file, JSON.stringify({ certificate: 'mono-qa certificate\n' + JSON.stringify(cert) }));
  const result = qaDeliveryState(f.input);
  assert.equal(result.state, 'failed'); assert.match(result.reason, /second pass/);
});

// MONO-520: the gate reads the four lists before the verdict and hands them out in every connected state.
function kindGate(t, name) {
  const f = fixture(t);
  const data = JSON.parse(fs.readFileSync(new URL(`./fixtures/qa-kinds/${name}.json`, import.meta.url)));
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

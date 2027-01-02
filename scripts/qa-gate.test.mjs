import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import {
  TESTER_LINES,
  RISK_LEVELS,
  parseRisk,
  stricterRisk,
  recordIssueRisk,
  recordedRisk,
  testerMode,
  qaRecipeDigest,
  validateQaClaim,
  qaDeliveryState,
  requireQaPassed,
} from './qa-gate.mjs';
import {
  acceptScreenRemark,
  addRemarks,
  applyRemarkOutcomes,
  polishRemarks,
  readRemarks,
} from './qa-remarks.mjs';
import { releaseScope, recordDirectLiveRun, sleepCheck } from './orchestrator/qa.mjs';
import { resolveNativeBin } from './mono-parity.mjs';

const QA_CLI = path.resolve('scripts/orchestrator/qa.mjs');
const NATIVE = resolveNativeBin({ label: 'qa-gate' });
const ISSUE = 'EXAMPLE-1';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const REPORT_URL = `https://linear.app/example/issue/${ISSUE}/thin-qa#comment-abc123`;

const RECIPE_CONFIG = {
  projectName: 'Example App',
  qa: {
    mode: 'terminal',
    install: [],
    start: 'node --version',
    ready: { command: 'git rev-parse HEAD', identity: 'exact SHA' },
    data: { source: 'local-fixtures', description: 'local scratch fixtures' },
    forbiddenActions: ['No production writes'],
  },
};

function scratchRoot(t, prefix = 'mono-qa-gate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runQa(...args) {
  return spawnSync(process.execPath, [QA_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, MONO_HOST: 'cli' },
  });
}

function runMonoQa(args, extraEnv = {}) {
  return spawnSync(NATIVE.bin, ['qa', ...args], {
    encoding: 'utf8',
    env: { ...process.env, MONO_HOST: 'cli', ...extraEnv },
  });
}

function writeGhStub(root, sha, name = 'bin') {
  const binDir = path.join(root, name);
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gh'), `#!/bin/sh\necho '{"sha":"${sha}"}'\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  return { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
}

function runClosePolishCli({ root, config, issue, head, qa, remarks, mainSha, binName = 'bin' }) {
  const cfgPath = path.join(root, `cfg-${binName}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(config));
  const args = ['close-polish', '--root', root, '--config', cfgPath, '--repo', 'example/app', '--issue', issue, '--head', head];
  if (qa !== undefined) args.push('--qa', typeof qa === 'string' ? qa : JSON.stringify(qa));
  if (remarks !== undefined) args.push('--remarks', typeof remarks === 'string' ? remarks : JSON.stringify(remarks));
  return runMonoQa(args, writeGhStub(root, mainSha, binName));
}

test('risk helpers validate levels, pick strictest risk, and persist risk.json across heads', t => {
  const root = scratchRoot(t);
  assert.deepEqual(RISK_LEVELS, ['tiny', 'standard', 'deep', 'risky']);
  assert.equal(parseRisk(null), null);
  assert.equal(parseRisk('risky'), 'risky');
  assert.throws(() => parseRisk('unknown'), /invalid risk/);
  assert.equal(stricterRisk('tiny', 'deep', 'standard'), 'deep');
  assert.equal(stricterRisk('standard', 'risky'), 'risky');

  recordIssueRisk({ root, issue: ISSUE, risk: 'standard', pr: 42 });
  assert.equal(recordedRisk(root, ISSUE).risk, 'standard');
  recordIssueRisk({ root, issue: ISSUE, risk: 'risky', pr: 42 });
  assert.equal(recordedRisk(root, ISSUE).risk, 'risky');
  assert.equal(recordedRisk(root, ISSUE).nonReleaseRisky, true);
  // Downgrading requested risk does not clear previously recorded non-release risky.
  recordIssueRisk({ root, issue: ISSUE, risk: 'tiny', pr: 42 });
  assert.equal(recordedRisk(root, ISSUE).risk, 'risky');
});

test('testerMode routes risky tasks to gate, ordinary/release to release, beforeMerge:false to on-request, enabled:false to off', t => {
  const root = scratchRoot(t);
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE, risk: 'risky' }), 'gate');
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE, risk: 'standard' }), 'release');
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE, risk: 'tiny' }), 'release');
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE, risk: 'deep' }), 'release');
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE, risk: 'risky', release: true }), 'release');
  assert.equal(testerMode(RECIPE_CONFIG, { root, issue: ISSUE }), 'no-risk');
  assert.equal(testerMode({ ...RECIPE_CONFIG, qa: { ...RECIPE_CONFIG.qa, beforeMerge: false } }, { root, issue: ISSUE, risk: 'risky' }), 'on-request');
  assert.equal(testerMode({ ...RECIPE_CONFIG, qa: { ...RECIPE_CONFIG.qa, enabled: false } }, { root, issue: ISSUE, risk: 'risky' }), 'off');
  assert.equal(testerMode({ projectName: 'No Recipe' }, { root, issue: ISSUE, risk: 'risky' }), 'ask');
  assert.equal(testerMode({ projectName: 'No Recipe', qa: { enabled: true } }, { root, issue: ISSUE, risk: 'risky' }), 'setup');
  assert.equal(TESTER_LINES['on-request'], 'тестировщик по запросу');
});

test('validateQaClaim and qaDeliveryState accept valid passed QA claim and reject missing/wrong verdict/head/report', t => {
  const root = scratchRoot(t);
  const validQa = { verdict: 'passed', head: HEAD, report: REPORT_URL };

  assert.equal(validateQaClaim(validQa, { issue: ISSUE, head: HEAD }).ok, true);
  assert.equal(validateQaClaim({ verdict: 'passed', head: HEAD, report: `https://linear.app/example/issue/${ISSUE}/slug#comment-42` }, { issue: ISSUE, head: HEAD }).ok, true);

  // Saved gate.json without qa claim or legacy certificate must NEVER unlock QA.
  const spoofedGate = path.join(root, 'qa', ISSUE, HEAD, 'gate.json');
  fs.mkdirSync(path.dirname(spoofedGate), { recursive: true });
  fs.writeFileSync(spoofedGate, JSON.stringify({ issue: ISSUE, head: HEAD, state: 'passed', report: REPORT_URL }));
  assert.equal(qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' }).state, 'waiting');
  fs.rmSync(spoofedGate);

  const passed = requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: validQa });
  assert.equal(passed.state, 'passed');
  assert.equal(passed.report, REPORT_URL);
  assert.equal(passed.head, HEAD);

  // Missing qa field -> waiting refusal with clear message.
  const missing = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' });
  assert.equal(missing.state, 'waiting');
  assert.match(missing.reason, /передайте поле qa/);
  assert.throws(() => requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' }), /waiting/);

  // Non-passed verdicts -> failed.
  for (const verdict of ['failed', 'unverified', 'unknown', '']) {
    const res = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: { verdict, head: HEAD, report: REPORT_URL } });
    assert.equal(res.state, 'failed', verdict);
    assert.match(res.reason, /не пройдена/);
  }

  // Foreign HEAD -> failed.
  const wrongHead = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: { verdict: 'passed', head: OTHER_HEAD, report: REPORT_URL } });
  assert.equal(wrongHead.state, 'failed');
  assert.match(wrongHead.reason, /другому коммиту/);

  // Foreign issue URL, extra path segments, missing workspace, non-default port, path traversal, hash-smuggling, missing #comment- anchor, or non-Linear URL -> failed.
  for (const badReport of [
    `https://linear.app/example/issue/${ISSUE}`,
    `https://linear.app/example/issue/${ISSUE}#other`,
    `https://linear.app/example/issue/${ISSUE}/..#comment-1`,
    `https://linear.app/example#other/issue/${ISSUE}#comment-1`,
    `https://linear.app/team/project/other/issue/${ISSUE}#comment-1`,
    `https://linear.app/issue/${ISSUE}#comment-1`,
    `https://linear.app:444/team/issue/${ISSUE}#comment-1`,
    'https://linear.app/example/issue/OTHER-9#comment-1',
    'https://example.com/report#comment-1',
    'http://linear.app/example/issue/DEMO-1#comment-1',
  ]) {
    const res = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: { verdict: 'passed', head: HEAD, report: badReport } });
    assert.equal(res.state, 'failed', `must reject report URL: ${badReport}`);
    assert.match(res.reason, /ссылка на комментарий отчёта QA в Linear/);
  }

  // Non-risky task passes as not-connected without qa field.
  const ordinary = requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'standard' });
  assert.equal(ordinary.state, 'not-connected');
  assert.equal(ordinary.reason, TESTER_LINES.release);
});

test('legacy mono-qa certificate reports on disk do not unlock unmerged PRs, but remain readable with allowLegacy: true', t => {
  const root = scratchRoot(t);
  const dir = path.join(root, 'qa', ISSUE, HEAD);
  fs.mkdirSync(dir, { recursive: true });
  const writeLegacy = (scope, cert) => fs.writeFileSync(
    path.join(dir, `${scope}-report.json`),
    JSON.stringify({ certificate: `mono-qa certificate\n${JSON.stringify(cert)}` }),
  );

  // Without allowLegacy, even a passed legacy task certificate does NOT unlock an unmerged risky PR.
  writeLegacy('task', { scope: 'task', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' });
  const unmerged = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' });
  assert.equal(unmerged.state, 'waiting');
  assert.match(unmerged.reason, /передайте поле qa/);

  // With allowLegacy: true (already-merged closeout / pack-install / legacy-workers), legacy certificate is read.
  const ok = requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', allowLegacy: true });
  assert.equal(ok.state, 'passed');
  assert.equal(ok.legacy, true);

  // Failed legacy project report holds even if task report passed.
  writeLegacy('project', { scope: 'project', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'failed' });
  const projFailed = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', allowLegacy: true });
  assert.equal(projFailed.state, 'failed');
  fs.unlinkSync(path.join(dir, 'project-report.json'));

  // Non-gate-eligible or failed or foreign-head legacy certificate is rejected.
  for (const cert of [
    { scope: 'task', issue: ISSUE, head: OTHER_HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' },
    { scope: 'task', issue: 'OTHER-2', head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' },
    { scope: 'task', issue: ISSUE, head: HEAD, mode: 'given-version', recipeSource: 'config', gateEligible: false, verdict: 'passed' },
    { scope: 'task', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'file', gateEligible: false, verdict: 'passed' },
    { scope: 'task', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'failed' },
  ]) {
    writeLegacy('task', cert);
    assert.equal(qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', allowLegacy: true }).state, 'failed');
  }
});

test('mono qa close-polish closes polish task on current main SHA with qa claim and rejects stale main', t => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const root = scratchRoot(t);
  const qa = { verdict: 'passed', head: HEAD, report: REPORT_URL };

  // Stale main returns waiting (exit 2) with a Russian reason.
  const staleRes = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, qa, mainSha: OTHER_HEAD, binName: 'bin-stale' });
  assert.equal(staleRes.status, 2, staleRes.stderr);
  const stale = JSON.parse(staleRes.stdout);
  assert.equal(stale.state, 'waiting');
  assert.match(stale.reason, /ветка main уже на/);

  // Missing QA returns waiting (exit 2).
  const noQaRes = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, mainSha: HEAD, binName: 'bin-noqa' });
  assert.equal(noQaRes.status, 2, noQaRes.stderr);
  assert.equal(JSON.parse(noQaRes.stdout).state, 'waiting');

  // Missing recipe returns blocked (exit 1) with a Russian reason.
  const noRecipeRes = runClosePolishCli({ root, config: { projectName: 'No Recipe' }, issue: ISSUE, head: HEAD, qa, mainSha: HEAD, binName: 'bin-norecipe' });
  assert.equal(noRecipeRes.status, 1, noRecipeRes.stderr);
  const noRecipe = JSON.parse(noRecipeRes.stdout);
  assert.equal(noRecipe.state, 'blocked');
  assert.match(noRecipe.reason, /требует подключённого тестировщика/);

  // Valid QA closes cleanly (exit 0) and writes gate.json; retry is idempotent even without qa or on stale main.
  const closedRes = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, qa, mainSha: HEAD, binName: 'bin-ok' });
  assert.equal(closedRes.status, 0, closedRes.stderr);
  const closed = JSON.parse(closedRes.stdout);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.report, REPORT_URL);
  const retryRes = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, mainSha: OTHER_HEAD, binName: 'bin-retry' });
  assert.equal(retryRes.status, 0, retryRes.stderr);
  const retry = JSON.parse(retryRes.stdout);
  assert.equal(retry.state, 'closed');
  assert.equal(retry.head, HEAD);
});

test('screen-items -> screen-check -> mono qa polish-remarks -> mono qa close-polish -> mono qa polish-remarks closes only named fixed remarks', t => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const root = scratchRoot(t);
  const srcIssue = 'SRC-10', polishIssue = 'POL-20';
  const ev = path.join(root, 'qa', srcIssue, HEAD, 'shot.png');
  fs.mkdirSync(path.dirname(ev), { recursive: true });
  fs.writeFileSync(ev, 'png-bytes');
  const itemsFile = path.join(root, 'items.json');
  fs.writeFileSync(itemsFile, JSON.stringify({
    items: [
      { id: 'L1', source: 'design', kind: 'look', artboard: 'Home', mode: 'light', expectation: '16px gap' },
      { id: 'L2', source: 'design', kind: 'look', artboard: 'Home', mode: 'light', expectation: 'bold title' },
    ],
  }));
  const findingsFile = path.join(root, 'findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({
    items: [
      { id: 'L1', outcome: 'remark', actual: '24px gap', evidence: [ev] },
      { id: 'L2', outcome: 'remark', actual: 'regular title', evidence: [ev] },
    ],
  }));
  const rItems = runMonoQa(['screen-items', '--root', root, '--issue', srcIssue, '--head', HEAD, '--items', itemsFile]);
  assert.equal(rItems.status, 0, rItems.stderr);
  const rCheck = runMonoQa(['screen-check', '--root', root, '--issue', srcIssue, '--head', HEAD, '--findings', findingsFile, '--report', `https://linear.app/example/issue/${srcIssue}#comment-1`]);
  assert.equal(rCheck.status, 0, rCheck.stderr);

  const sourcesFile = path.join(root, 'sources.json');
  fs.writeFileSync(sourcesFile, JSON.stringify([{ issue: srcIssue, head: HEAD }]));
  const beforeRes = runMonoQa(['polish-remarks', '--root', root, '--sources', sourcesFile]);
  assert.equal(beforeRes.status, 0, beforeRes.stderr);
  const beforeRemarks = JSON.parse(beforeRes.stdout).remarks;
  assert.deepEqual(beforeRemarks.map(r => r.id).sort(), [`${srcIssue}:SC-L1`, `${srcIssue}:SC-L2`]);

  // Run real CLI `mono qa close-polish --remarks <file>` with stubbed `gh` returning current main SHA.
  const remarksFile = path.join(root, 'remarks-outcomes.json');
  fs.writeFileSync(remarksFile, JSON.stringify([
    { id: `${srcIssue}:SC-L1`, outcome: 'closed', evidence: [ev] },
    { id: `${srcIssue}:SC-L2`, outcome: 'open' },
  ]));
  const polishQa = { verdict: 'passed', head: HEAD, report: `https://linear.app/example/issue/${polishIssue}#comment-2` };
  const closeRes = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: polishIssue, head: HEAD, qa: polishQa, remarks: remarksFile, mainSha: HEAD });
  assert.equal(closeRes.status, 0, closeRes.stderr);
  const closed = JSON.parse(closeRes.stdout);
  assert.equal(closed.state, 'closed');
  assert.deepEqual(closed.closedRemarks, [`${srcIssue}:SC-L1`]);

  const afterRes = runMonoQa(['polish-remarks', '--root', root, '--sources', sourcesFile]);
  assert.equal(afterRes.status, 0, afterRes.stderr);
  const afterRemarks = JSON.parse(afterRes.stdout).remarks;
  assert.deepEqual(afterRemarks.map(r => r.id), [`${srcIssue}:SC-L2`]);

  // R2 #2: repeating an already-closed close-polish returns the saved result and changes NOTHING (even if new --remarks are passed).
  const retryClosedRes = runClosePolishCli({
    root,
    config: RECIPE_CONFIG,
    issue: polishIssue,
    head: HEAD,
    remarks: [{ id: `${srcIssue}:SC-L2`, outcome: 'closed', evidence: [ev] }],
    mainSha: OTHER_HEAD,
    binName: 'bin-retry',
  });
  assert.equal(retryClosedRes.status, 0, retryClosedRes.stderr);
  const retryClosed = JSON.parse(retryClosedRes.stdout);
  assert.equal(retryClosed.state, 'closed');
  assert.deepEqual(retryClosed.closedRemarks, [`${srcIssue}:SC-L1`]);
  assert.deepEqual(polishRemarks(root, [{ issue: srcIssue, head: HEAD }]).map(r => r.id), [`${srcIssue}:SC-L2`], 'retry did not close SC-L2');
});

test('MONO-1507 R2 #3 & #4: close-polish validates entire --remarks before any write; polishRemarks hides closed remarks and deduplicates legacy findings', t => {
  if (!NATIVE.bin) return t.skip(NATIVE.skipReason);
  const root = scratchRoot(t);
  const srcA = 'SRC-1', srcB = 'SRC-2', polish = 'POL-30';
  const ev = path.join(root, 'qa', srcA, HEAD, 'shot.png');
  fs.mkdirSync(path.dirname(ev), { recursive: true });
  fs.writeFileSync(ev, 'png-bytes');
  addRemarks(root, srcA, HEAD, [
    { id: 'SC-L1', source: 'screen-check', item: 'L1', kind: 'look', expected: 'a', actual: 'b', evidence: [ev] },
    { id: `V-${HEAD.slice(0, 12)}-B1`, source: 'qa', bug: 'B1', scope: 'task', item: 'I1', expected: 'a', actual: 'b', evidence: [ev] },
    { id: 'SC-N1', source: 'screen-check', item: 'N1', kind: 'font-1px', expected: '16px', actual: '15px', evidence: [ev] },
  ]);
  addRemarks(root, srcB, HEAD, [
    { id: 'SC-L9', source: 'screen-check', item: 'L9', kind: 'look', expected: 'x', actual: 'y', evidence: [ev] },
  ]);

  const polishQa = { verdict: 'passed', head: HEAD, report: `https://linear.app/example/issue/${polish}#comment-1` };
  const polishGateFile = path.join(root, 'qa', polish, HEAD, 'gate.json');

  // R2 #3: prefix/issue mismatch, unknown remark, and missing evidence file ALL reject BEFORE any write (SRC-1 stays open and gate.json is not written).
  for (const [label, badRemarks, pattern] of [
    ['prefix vs issue conflict', [
      { id: `${srcA}:SC-L1`, outcome: 'closed', evidence: [ev] },
      { id: `${srcB}:SC-L9`, issue: srcA, outcome: 'closed', evidence: [ev] },
    ], /conflicts with id prefix/],
    ['unknown remark id', [
      { id: `${srcA}:SC-L1`, outcome: 'closed', evidence: [ev] },
      { id: `${srcB}:NO-SUCH`, outcome: 'closed', evidence: [ev] },
    ], /unknown remark SRC-2:NO-SUCH/],
    ['missing evidence file', [
      { id: `${srcA}:SC-L1`, outcome: 'closed', evidence: [ev] },
      { id: `${srcB}:SC-L9`, outcome: 'closed', evidence: [path.join(root, 'missing.png')] },
    ], /evidence file not found/],
  ]) {
    const res = runClosePolishCli({ root, config: RECIPE_CONFIG, issue: polish, head: HEAD, qa: polishQa, remarks: badRemarks, mainSha: HEAD });
    assert.equal(res.status, 1, `${label}: expected exit 1`);
    assert.match(res.stderr, pattern, label);
    assert.equal(fs.existsSync(polishGateFile), false, `${label}: gate.json must not be written`);
    assert.equal(readRemarks(root, srcA).find(r => r.id === 'SC-L1').outcome, 'open', `${label}: SRC-1:SC-L1 must stay open`);
  }

  // Close SC-L1 beforehand so we also verify closedRemarks only lists newly applied closures.
  assert.deepEqual(applyRemarkOutcomes(root, srcA, HEAD, [{ id: 'SC-L1', outcome: 'closed', evidence: [ev] }]), ['SC-L1']);
  const closedRes = runClosePolishCli({
    root,
    config: RECIPE_CONFIG,
    issue: polish,
    head: HEAD,
    qa: polishQa,
    remarks: [
      { id: `${srcA}:SC-L1`, outcome: 'closed', evidence: [ev] },
      { id: `${srcA}:SC-N1`, outcome: 'closed', evidence: [ev] },
      { id: `${srcB}:SC-L9`, outcome: 'closed', evidence: [ev] },
    ],
    mainSha: HEAD,
  });
  assert.equal(closedRes.status, 0, closedRes.stderr);
  const closed = JSON.parse(closedRes.stdout);
  assert.equal(closed.state, 'closed');
  assert.deepEqual(closed.closedRemarks, [`${srcA}:SC-N1`, `${srcB}:SC-L9`], 'already-closed SC-L1 is not reported as newly applied');

  // R2 #4: legacy gate.lists on srcA contains:
  // - SC-L1 (already closed in ledger, referenced by row.remark) -> MUST NOT return
  // - B1 (open in ledger under V-...-B1, listed without row.remark by bug/head/scope/item) -> MUST appear ONCE
  // - B2 (only in legacy gate.lists) -> appears once
  // - N1 in screenNotes (already closed in ledger as SC-N1 with item N1) -> MUST NOT return under noiseOnly
  const srcAGate = path.join(root, 'qa', srcA, HEAD, 'gate.json');
  fs.writeFileSync(srcAGate, JSON.stringify({
    issue: srcA, head: HEAD, state: 'passed',
    lists: {
      passed: [], holding: [], standGap: [], separate: [],
      polish: [
        { remark: 'SC-L1', item: 'L1', head: HEAD, expected: 'a', actual: 'b' },
        { bug: 'B1', scope: 'task', item: 'I1', head: HEAD, expected: 'a', actual: 'b' },
        { bug: 'B2', scope: 'task', item: 'I2', head: HEAD, expected: 'c', actual: 'd' },
      ],
      screenNotes: [
        { item: 'N1', screen: 'Home', point: 'title/font', kind: 'font-1px' },
        { item: 'N2', screen: 'Home', point: 'sub/font', kind: 'font-1px' },
      ],
    },
  }));
  const list = polishRemarks(root, [{ issue: srcA, head: HEAD }]);
  assert.deepEqual(list.map(r => r.id), [`${srcA}:V-${HEAD.slice(0, 12)}-B1`, `${srcA}:task:${HEAD}:B2`]);
  const noiseList = polishRemarks(root, [{ issue: srcA, head: HEAD }], { noiseOnly: true });
  assert.deepEqual(noiseList.map(r => r.id), [`${srcA}:N2`]);

  // Once V-...-B1 is closed in the ledger, the legacy polish row for B1 (without row.remark) MUST NOT resurrect it.
  assert.deepEqual(applyRemarkOutcomes(root, srcA, HEAD, [{ id: `V-${HEAD.slice(0, 12)}-B1`, outcome: 'closed', evidence: [ev] }]), [`V-${HEAD.slice(0, 12)}-B1`]);
  assert.deepEqual(polishRemarks(root, [{ issue: srcA, head: HEAD }]).map(r => r.id), [`${srcA}:task:${HEAD}:B2`]);
});

test('qa-remarks works with and without gate.json and allows /tmp symlinked roots', t => {
  const root = scratchRoot(t);
  const evidence = path.join(root, 'shot.png');
  fs.writeFileSync(evidence, 'fake-png-bytes');

  const added = addRemarks(root, ISSUE, HEAD, [{
    id: 'SC-L1', source: 'screen-check', item: 'L1', artboard: 'Home', mode: 'light', kind: 'look',
    expected: '16px padding', actual: '24px padding', evidence: [evidence],
  }]);
  assert.deepEqual(added, ['SC-L1']);
  assert.equal(readRemarks(root, ISSUE).length, 1);

  // polishRemarks reads open remarks from remarks.json and filters noise under --noise-only true.
  const open = polishRemarks(root, [{ issue: ISSUE, head: HEAD }]);
  assert.equal(open.length, 1);
  assert.equal(open[0].id, `${ISSUE}:SC-L1`);

  addRemarks(root, ISSUE, HEAD, [{
    id: 'SC-N1', source: 'screen-check', item: 'N1', artboard: 'Home', mode: 'light', kind: 'font-1px',
    expected: '16px', actual: '15px', evidence: [evidence],
  }]);
  const noise = polishRemarks(root, [{ issue: ISSUE, head: HEAD }], { noiseOnly: true });
  assert.equal(noise.length, 1);
  assert.equal(noise[0].kind, 'font-1px');

  // Closing the remarks clears them from polishRemarks.
  applyRemarkOutcomes(root, ISSUE, HEAD, [
    { id: 'SC-L1', outcome: 'closed', evidence: [evidence] },
    { id: 'SC-N1', outcome: 'closed', evidence: [evidence] },
  ]);
  assert.deepEqual(polishRemarks(root, [{ issue: ISSUE, head: HEAD }]), []);

  // acceptScreenRemark persists accepted exception.
  const accepted = acceptScreenRemark(root, ISSUE, {
    screen: 'Home', point: 'default/card', description: 'Minor blur', decision: 'accept', reason: 'Subpixel',
  });
  assert.equal(accepted.status, 'принято');
});

test('orchestrator/qa.mjs surviving CLI utilities work on symlinked /tmp roots without open/launch-id', t => {
  const root = scratchRoot(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const res = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n'); git('add', '.'); git('commit', '-m', 'init');
  const from = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v2\n'); git('add', '.'); git('commit', '-m', 'Fix flow (EXAMPLE-2)');
  const to = git('rev-parse', 'HEAD');

  // release-scope orders risky tasks first.
  const scope = releaseScope({ root, repo, from, to, risks: { 'EXAMPLE-2': 'risky' } });
  assert.equal(scope.changes.length, 1);
  assert.equal(scope.changes[0].issue, 'EXAMPLE-2');
  assert.equal(scope.changes[0].risk, 'risky');

  // CLI release-scope
  const scopeCli = runQa('release-scope', '--root', root, '--repo', repo, '--from', from, '--to', to, '--risks', '{"EXAMPLE-2":"risky"}');
  assert.equal(scopeCli.status, 0, scopeCli.stderr);
  assert.equal(JSON.parse(scopeCli.stdout).changes[0].issue, 'EXAMPLE-2');

  // live-run on /tmp path works without symlink refusal.
  const liveFile = recordDirectLiveRun({ root, issue: ISSUE, head: HEAD, outcome: 'passed', report: REPORT_URL });
  assert.equal(fs.existsSync(liveFile), true);

  // screen-items + screen-check work via native bin/mono qa.
  if (NATIVE.bin) {
    const itemsFile = path.join(root, 'items.json');
    const shot = path.join(root, 'ev.png');
    fs.writeFileSync(shot, 'png');
    fs.writeFileSync(itemsFile, JSON.stringify([{ id: 'A1', source: 'task', artboard: 'Home', mode: 'default', expectation: 'Button visible' }]));
    const itemsOut = runMonoQa(['screen-items', '--root', root, '--issue', ISSUE, '--head', HEAD, '--items', itemsFile]);
    assert.equal(itemsOut.status, 0, itemsOut.stderr);
    assert.ok(fs.existsSync(JSON.parse(itemsOut.stdout).file));
    const findingsFile = path.join(root, 'findings.json');
    fs.writeFileSync(findingsFile, JSON.stringify({ items: [{ id: 'A1', outcome: 'passed', evidence: [shot] }] }));
    const checkOut = runMonoQa(['screen-check', '--root', root, '--issue', ISSUE, '--head', HEAD, '--findings', findingsFile, '--report', REPORT_URL]);
    assert.equal(checkOut.status, 0, checkOut.stderr);
    assert.equal(JSON.parse(checkOut.stdout).outcome, 'passed');
  }

  // sleep-check handles journal text and null journal cleanly.
  assert.equal(sleepCheck({ from: '2026-01-01T00:00:00Z', to: '2026-01-01T01:00:00Z', journal: null }).sleep, null);

  // digest reads Mono registry recipe from references/qa-recipes.md.
  assert.match(qaRecipeDigest({ projectName: 'Mono' }), /^[a-f0-9]{64}$/);
  assert.match(qaRecipeDigest(RECIPE_CONFIG), /^[a-f0-9]{64}$/);

  // Removed ceremony and migrated commands return usage error.
  for (const removed of ['open', 'publish', 'progress', 'publication-body', 'confirm-publication', 'state-write', 'rollback-check', 'polish-remarks', 'close-polish', 'design-snapshot', 'screen-compare', 'screen-items', 'screen-check', 'screen-accept']) {
    const res = runQa(removed, '--root', root);
    assert.notEqual(res.status, 0, `${removed} must be removed`);
  }
});

test('MONO-1508: qa-remarks bounds long copied evidence filenames to prevent ENAMETOOLONG and accepts string evidence', t => {
  const root = scratchRoot(t);
  const longIdA = `SC-LONG-${'a'.repeat(110)}-first`;
  const longIdB = `SC-LONG-${'a'.repeat(110)}-second`;
  // 90 Cyrillic chars = 180 UTF-8 bytes + ".png" -> naive concatenation with id + uuid.tmp would exceed 255-byte NAME_MAX.
  const longEvidence = path.join(root, `${'скриншот'.repeat(11)}.png`);
  fs.writeFileSync(longEvidence, 'fake-png-evidence-bytes');

  addRemarks(root, ISSUE, HEAD, [
    { id: longIdA, source: 'screen-check', item: 'L1', kind: 'look', evidence: [longEvidence] },
    { id: longIdB, source: 'screen-check', item: 'L2', kind: 'look', evidence: [longEvidence] },
  ]);
  const stored = readRemarks(root, ISSUE);
  assert.equal(stored.length, 2);
  for (const row of stored) {
    assert.ok(fs.existsSync(row.evidence[0]), 'copied evidence must exist');
    assert.ok(Buffer.byteLength(path.basename(row.evidence[0]), 'utf8') <= 160, `copied filename too long: ${path.basename(row.evidence[0])}`);
    assert.ok(row.evidence[0].endsWith('.png'), 'extension preserved');
  }
  assert.notEqual(stored[0].evidence[0], stored[1].evidence[0], 'distinct long ids must not collide');

  // Single-string evidence ("evidence": "<file>") closes both remarks cleanly without partial ENAMETOOLONG failure.
  if (!NATIVE.bin) return;
  const closedRes = runClosePolishCli({
    root,
    config: RECIPE_CONFIG,
    issue: ISSUE,
    head: HEAD,
    qa: { verdict: 'passed', head: HEAD, report: REPORT_URL },
    remarks: [
      { id: longIdA, outcome: 'closed', evidence: longEvidence },
      { id: longIdB, outcome: 'closed', evidence: [longEvidence] },
    ],
    mainSha: HEAD,
  });
  assert.equal(closedRes.status, 0, closedRes.stderr);
  const closed = JSON.parse(closedRes.stdout);
  assert.equal(closed.state, 'closed');
  assert.deepEqual(closed.closedRemarks, [`${ISSUE}:${longIdA}`, `${ISSUE}:${longIdB}`]);
  assert.ok(readRemarks(root, ISSUE).every(r => r.outcome === 'closed'));
});

test('MONO-1508: passed qa claim is validated even when product has no QA recipe', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-norecipe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const noRecipe = { projectName: 'No Recipe', qa: { enabled: true } };

  // Without qa claim, product without QA recipe stays not-connected.
  assert.equal(qaDeliveryState({ root, config: noRecipe, issue: ISSUE, head: HEAD, risk: 'risky' }).state, 'not-connected');

  // With invalid qa claim (wrong HEAD, foreign issue report, failed verdict), fails even without recipe.
  for (const badQa of [
    { verdict: 'passed', head: OTHER_HEAD, report: REPORT_URL },
    { verdict: 'passed', head: HEAD, report: 'https://linear.app/darkdepot/issue/OTHER-9#comment-1' },
    { verdict: 'failed', head: HEAD, report: REPORT_URL },
  ]) {
    const res = qaDeliveryState({ root, config: noRecipe, issue: ISSUE, head: HEAD, risk: 'risky', qa: badQa });
    assert.equal(res.state, 'failed');
    assert.throws(() => requireQaPassed({ root, config: noRecipe, issue: ISSUE, head: HEAD, risk: 'risky', qa: badQa }), /QA: failed:/);
  }
});

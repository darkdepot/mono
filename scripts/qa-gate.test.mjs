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
  closePolish,
} from './qa-gate.mjs';
import {
  acceptScreenRemark,
  addRemarks,
  applyRemarkOutcomes,
  polishRemarks,
  readRemarks,
} from './qa-remarks.mjs';
import { releaseScope, recordDirectLiveRun, recordDirectScreenItems, recordDirectScreenCheck, sleepCheck } from './orchestrator/qa.mjs';

const QA_CLI = path.resolve('scripts/orchestrator/qa.mjs');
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
  assert.equal(validateQaClaim({ verdict: 'passed', head: HEAD, report: `https://linear.app/example/issue/${ISSUE}` }, { issue: ISSUE, head: HEAD }).ok, true);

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

  // Foreign issue URL or non-Linear URL -> failed.
  const wrongIssue = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: { verdict: 'passed', head: HEAD, report: 'https://linear.app/example/issue/OTHER-9#comment-1' } });
  assert.equal(wrongIssue.state, 'failed');
  assert.match(wrongIssue.reason, /ссылка на отчёт QA в Linear/);

  const badUrl = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky', qa: { verdict: 'passed', head: HEAD, report: 'https://example.com/report' } });
  assert.equal(badUrl.state, 'failed');

  // Non-risky task passes as not-connected without qa field.
  const ordinary = requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'standard' });
  assert.equal(ordinary.state, 'not-connected');
  assert.equal(ordinary.reason, TESTER_LINES.release);
});

test('legacy mono-qa certificate reports on disk remain readable and do not break closeout', t => {
  const root = scratchRoot(t);
  const dir = path.join(root, 'qa', ISSUE, HEAD);
  fs.mkdirSync(dir, { recursive: true });
  const writeLegacy = (scope, cert) => fs.writeFileSync(
    path.join(dir, `${scope}-report.json`),
    JSON.stringify({ certificate: `mono-qa certificate\n${JSON.stringify(cert)}` }),
  );

  // Passed legacy task certificate passes without request.qa.
  writeLegacy('task', { scope: 'task', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'passed' });
  const ok = requireQaPassed({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' });
  assert.equal(ok.state, 'passed');
  assert.equal(ok.legacy, true);

  // Failed legacy project report holds even if task report passed.
  writeLegacy('project', { scope: 'project', issue: ISSUE, head: HEAD, mode: 'ship', recipeSource: 'config', gateEligible: true, verdict: 'failed' });
  const projFailed = qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' });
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
    assert.equal(qaDeliveryState({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, risk: 'risky' }).state, 'failed');
  }
});

test('closePolish closes polish task on current main SHA with qa claim or legacy report and rejects stale main', t => {
  const root = scratchRoot(t);
  const qa = { verdict: 'passed', head: HEAD, report: REPORT_URL };

  // Stale main returns waiting.
  const stale = closePolish({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, qa, mainTip: () => OTHER_HEAD });
  assert.equal(stale.state, 'waiting');
  assert.match(stale.reason, /main is at/);

  // Missing QA returns waiting.
  const noQa = closePolish({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, mainTip: () => HEAD });
  assert.equal(noQa.state, 'waiting');

  // Missing recipe returns blocked.
  const noRecipe = closePolish({ root, config: { projectName: 'No Recipe' }, issue: ISSUE, head: HEAD, qa, mainTip: () => HEAD });
  assert.equal(noRecipe.state, 'blocked');

  // Valid QA closes cleanly and writes gate.json; retry is idempotent even without qa.
  const closed = closePolish({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, qa, mainTip: () => HEAD });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.report, REPORT_URL);
  const retry = closePolish({ root, config: RECIPE_CONFIG, issue: ISSUE, head: HEAD, mainTip: () => OTHER_HEAD });
  assert.equal(retry.state, 'closed');
  assert.equal(retry.head, HEAD);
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

  // polishRemarks works without gate.json (reads open remarks from remarks.json).
  const open = polishRemarks(root, [{ issue: ISSUE, head: HEAD }]);
  assert.equal(open.length, 1);
  assert.equal(open[0].id, `${ISSUE}:SC-L1`);

  // Legacy gate.json noise rows are read under --noise-only true.
  const gatePath = path.join(root, 'qa', ISSUE, HEAD, 'gate.json');
  fs.mkdirSync(path.dirname(gatePath), { recursive: true });
  fs.writeFileSync(gatePath, JSON.stringify({
    issue: ISSUE, head: HEAD, state: 'passed',
    lists: { screenNotes: [{ item: 'N1', screen: 'Home', point: 'title/font', kind: 'font-1px' }] },
  }));
  const noise = polishRemarks(root, [{ issue: ISSUE, head: HEAD }], { noiseOnly: true });
  assert.equal(noise.length, 1);
  assert.equal(noise[0].kind, 'font-1px');

  // Closing the remark clears it from polishRemarks.
  applyRemarkOutcomes(root, ISSUE, HEAD, [{ id: 'SC-L1', outcome: 'closed', evidence: [evidence] }]);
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

  // screen-items + screen-check work directly.
  const itemsFile = path.join(root, 'items.json');
  const shot = path.join(root, 'ev.png');
  fs.writeFileSync(shot, 'png');
  fs.writeFileSync(itemsFile, JSON.stringify([{ id: 'A1', source: 'task', artboard: 'Home', mode: 'default', expectation: 'Button visible' }]));
  assert.ok(fs.existsSync(recordDirectScreenItems({ root, issue: ISSUE, head: HEAD, items: itemsFile })));
  const findingsFile = path.join(root, 'findings.json');
  fs.writeFileSync(findingsFile, JSON.stringify({ items: [{ id: 'A1', outcome: 'passed', evidence: [shot] }] }));
  const checked = recordDirectScreenCheck({ root, issue: ISSUE, head: HEAD, findings: findingsFile, report: REPORT_URL });
  assert.equal(checked.outcome, 'passed');

  // sleep-check handles journal text and null journal cleanly.
  assert.equal(sleepCheck({ from: '2026-01-01T00:00:00Z', to: '2026-01-01T01:00:00Z', journal: null }).sleep, null);

  // digest reads Mono registry recipe from references/qa-recipes.md.
  assert.match(qaRecipeDigest({ projectName: 'Mono' }), /^[a-f0-9]{64}$/);
  assert.match(qaRecipeDigest(RECIPE_CONFIG), /^[a-f0-9]{64}$/);

  // Removed ceremony commands return usage error.
  for (const removed of ['open', 'publish', 'progress', 'publication-body', 'confirm-publication', 'state-write', 'rollback-check']) {
    const res = runQa(removed, '--root', root);
    assert.notEqual(res.status, 0, `${removed} must be removed`);
  }
});

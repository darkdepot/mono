import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { checkPolishPackage, kindEnabled, packageRules, validatePolishGate, polishSince, instant } from './polish-gate.mjs';
import { POLISH_RULES_DEFAULT_SINCE } from './idea-gate.mjs';

const RELEASE = '2026-12-03T10:00:00Z';
const PROJECT = '11111111-2222-4333-8444-555555555555';
const record = ({ id, createdAt, version = 1, previous = 'none', design = '<ссылка>, версия 1', tasks }) => ({ id, createdAt, body: [
  '```text', `mono-package: recorded project=${PROJECT} version=${version} previous=${previous} class=${version === 1 ? 'new' : '3'} sha256=${'a'.repeat(64)}`, '```', '',
  '`````mono-package', '## Кратко', 'Синтетика.', '', '## Входы', `- Дизайн: ${design}`, '- Риск: risky', '', '## Задачи', ...tasks, '`````', ''].join('\n') });
const T1 = '- T1. Экран A; причина: одна; зависит от: нет; покрывает: R1';
const T2 = '- T2. Экран B; причина: too-big; зависит от: T1; покрывает: R2';
const POLISH = '- T3. Доводка; причина: доводка; зависит от: T1, T2; покрывает: R6';
const start = (recordId, createdAt) => ({ id: `start-${recordId}`, createdAt, body: ['```text',
  `mono-package: start project=${PROJECT} record=${recordId} sha256=${'b'.repeat(64)} issues=T1:P-1 by=owner`, '```'].join('\n') });
const issues = (blocked = ['P-1', 'P-2']) => [
  { identifier: 'P-1', labels: [], statusType: 'unstarted', blockedBy: [] },
  { identifier: 'P-2', labels: [], statusType: 'unstarted', blockedBy: ['P-1'] },
  { identifier: 'P-3', labels: ['Доводка'], statusType: 'unstarted', blockedBy: blocked },
  { identifier: 'P-0', labels: ['Этап'], statusType: 'completed', blockedBy: [] }];

// MONO-529 (finding 13): the release writes an exact UTC instant into POLISH_RULES_DEFAULT_SINCE. These tests cover
// both states (null before the release, a set instant after) through the fallback, never the constant's value.
test('polish placeholder keeps every package on the old rules until the release sets the moment', () => {
  assert.ok(POLISH_RULES_DEFAULT_SINCE === null || Number.isFinite(instant(POLISH_RULES_DEFAULT_SINCE)), 'null or an exact UTC instant');
  assert.equal(polishSince({}), POLISH_RULES_DEFAULT_SINCE);
  assert.equal(polishSince({}, null), null);
  const comments = [record({ id: 'r1', createdAt: '2027-01-01T00:00:00.000Z', tasks: [T1, T2] })];
  assert.deepEqual(checkPolishPackage({ comments, since: polishSince({}, null) }).code, 'not-released');
  // Even a package with a polish task and its start stays on the old rules until the release sets the moment.
  const polished = [record({ id: 'r1', createdAt: '2027-01-01T00:00:00.000Z', tasks: [T1, T2, POLISH] }), start('r1', '2027-01-01T01:00:00.000Z')];
  assert.deepEqual([packageRules({ comments: polished, since: null }).rules, kindEnabled({ projectId: PROJECT, comments: polished, since: null }).kind], ['old', false]);
  assert.equal(polishSince({ polishGate: { since: RELEASE } }), RELEASE);
  assert.equal(polishSince({ polishGate: { since: RELEASE } }, null), RELEASE);
});

test('MONO-529 finding 13: with the moment set by the release a package recorded after it is on the new rules', () => {
  // The pack's moment is passed as the fallback, exactly as a release that set the constant would supply it.
  const since = polishSince({}, RELEASE);
  assert.equal(since, RELEASE);
  const after = [record({ id: 'r1', createdAt: '2026-12-03T10:00:00.000Z', tasks: [T1, T2] })];
  assert.deepEqual([packageRules({ comments: after, since }).rules, checkPolishPackage({ comments: after, since, issues: issues() }).code], ['new', 'polish-missing']);
  const before = [record({ id: 'r1', createdAt: '2026-12-03T09:59:59.999Z', tasks: [T1, T2] })];
  assert.equal(checkPolishPackage({ comments: before, since }).code, 'recorded-before-release');
  // A product override still wins over the pack's moment.
  assert.equal(polishSince({ polishGate: { since: '2027-01-01T00:00:00Z' } }, RELEASE), '2027-01-01T00:00:00Z');
});

test('polish gate config accepts only an exact UTC instant', () => {
  for (const since of ['2026-12-03', '2026-12-03T10:00:00+08:00', '2026-13-03T10:00:00Z', 'soon'])
    assert.throws(() => validatePolishGate({ since }), /exact UTC instant/);
  assert.throws(() => validatePolishGate({ since: RELEASE, other: 1 }), /only since/);
  validatePolishGate({ since: RELEASE });
  validatePolishGate({ since: '2026-12-03T10:00:00.250Z' });
  assert.ok(Number.isNaN(instant('2026-02-30T00:00:00Z')));
});

test('package with mockup recorded at or after the release needs the polish task last, blocked by every task', () => {
  const after = [record({ id: 'r1', createdAt: '2026-12-03T10:00:00.000Z', tasks: [T1, T2] })];
  assert.deepEqual(checkPolishPackage({ comments: after, since: RELEASE }), { ok: false, code: 'polish-missing', rules: 'new', record: 'r1', implementation: 2, polish: null });
  const good = [record({ id: 'r1', createdAt: '2026-12-03T11:00:00.000Z', tasks: [T1, T2, POLISH] })];
  const passed = checkPolishPackage({ comments: good, since: RELEASE, issues: issues() });
  assert.equal(passed.ok, true); assert.equal(passed.code, 'pass');
  // Not counted in the limit of three: three implementation tasks plus the polish task.
  const four = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2,
    '- T3. Экран C; причина: too-big; зависит от: T2; покрывает: R3', '- T4. Доводка; причина: доводка; зависит от: T1, T2, T3; покрывает: R6'] })];
  assert.equal(checkPolishPackage({ comments: four, since: RELEASE }).implementation, 3);
  const fourIssues = [...issues().slice(0, 2), { identifier: 'P-4', labels: [], statusType: 'unstarted', blockedBy: [] },
    { identifier: 'P-3', labels: ['Доводка'], statusType: 'unstarted', blockedBy: ['P-1', 'P-2', 'P-4'] }];
  assert.equal(checkPolishPackage({ comments: four, since: RELEASE, issues: fourIssues }).ok, true);
  // On the new rules the Linear read of the issues is required.
  assert.equal(checkPolishPackage({ comments: four, since: RELEASE }).code, 'issues-missing');
  const notLast = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, POLISH, T2] })];
  assert.equal(checkPolishPackage({ comments: notLast, since: RELEASE }).code, 'polish-not-last');
  const loose = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, '- T3. Доводка; причина: доводка; зависит от: T2; покрывает: R6'] })];
  assert.equal(checkPolishPackage({ comments: loose, since: RELEASE }).code, 'polish-not-blocked');
  assert.equal(checkPolishPackage({ comments: good, since: RELEASE, issues: issues(['P-2']) }).code, 'polish-not-blocked');
  assert.equal(checkPolishPackage({ comments: good, since: RELEASE, issues: issues().map(row => ({ ...row, labels: row.labels.filter(label => label !== 'Доводка') })) }).code, 'polish-label-missing');
});

test('package recorded the same day before the release keeps the old rules; exactly at the release it is new', () => {
  const before = [record({ id: 'r1', createdAt: '2026-12-03T09:59:59.999Z', tasks: [T1, T2] })];
  const result = checkPolishPackage({ comments: before, since: RELEASE });
  assert.deepEqual([result.ok, result.code, result.rules], [true, 'recorded-before-release', 'old']);
  const exact = [record({ id: 'r1', createdAt: '2026-12-03T10:00:00.000Z', tasks: [T1, T2] })];
  assert.equal(packageRules({ comments: exact, since: RELEASE }).rules, 'new');
});

test('old package: a small repair after the release keeps the old rules; a repair adding the polish task switches to new', () => {
  const v1 = record({ id: 'r1', createdAt: '2026-11-20T00:00:00.000Z', tasks: [T1, T2] });
  const small = record({ id: 'r2', createdAt: '2026-12-10T00:00:00.000Z', version: 2, previous: 'r1', tasks: [T1, T2] });
  assert.deepEqual([checkPolishPackage({ comments: [v1, small], since: RELEASE }).ok, packageRules({ comments: [v1, small], since: RELEASE }).rules], [true, 'old']);
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [v1, small, start('r2', '2026-12-10T01:00:00.000Z')], since: RELEASE }).kind, false);
  const polished = record({ id: 'r3', createdAt: '2026-12-11T00:00:00.000Z', version: 3, previous: 'r2', tasks: [T1, T2, POLISH] });
  const comments = [v1, small, polished, start('r2', '2026-12-10T01:00:00.000Z')];
  assert.equal(packageRules({ comments, since: RELEASE }).rules, 'new');
  assert.equal(checkPolishPackage({ comments, since: RELEASE, issues: issues() }).ok, true);
  // New rules for its tasks only after the start of that version: the polish task alone switches nothing.
  assert.deepEqual(kindEnabled({ projectId: PROJECT, comments, since: RELEASE }), { kind: false, code: 'start-superseded', record: 'r2' });
  const started = [...comments, start('r3', '2026-12-11T01:00:00.000Z')];
  assert.equal(kindEnabled({ projectId: PROJECT, comments: started, since: RELEASE }).kind, true);
  // A class 3 repair after that start supersedes it until the new version is started.
  const repaired = [...started, record({ id: 'r4', createdAt: '2026-12-12T00:00:00.000Z', version: 4, previous: 'r3', tasks: [T1, T2, POLISH] })];
  assert.equal(kindEnabled({ projectId: PROJECT, comments: repaired, since: RELEASE }).code, 'start-superseded');
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [...repaired, start('r4', '2026-12-12T01:00:00.000Z')], since: RELEASE }).kind, true);
  // A polish record from before the release never switches rules on, even once the moment is set.
  const early = [record({ id: 'r1', createdAt: '2026-12-01T00:00:00.000Z', tasks: [T1, T2, POLISH] }), start('r1', '2026-12-01T01:00:00.000Z')];
  assert.deepEqual([packageRules({ comments: early, since: RELEASE }).rules, kindEnabled({ projectId: PROJECT, comments: early, since: RELEASE }).kind], ['old', false]);
  // A repair with a polish task on a package without a mockup changes nothing.
  const plain = [record({ id: 'r1', createdAt: '2026-12-10T00:00:00.000Z', design: 'нет', tasks: [T1, T2] })];
  assert.deepEqual([checkPolishPackage({ comments: plain, since: RELEASE }).code, packageRules({ comments: plain, since: RELEASE }).rules], ['no-mockup', 'old']);
});

test('legacy package without a record goes the old way; a broken version chain is a bad record', () => {
  assert.deepEqual(checkPolishPackage({ comments: [{ id: 'c', createdAt: '2026-10-01T00:00:00.000Z', body: 'approval_status=approved' }], since: RELEASE }),
    { ok: true, code: 'legacy-package', rules: 'old', record: null });
  const orphan = record({ id: 'r2', createdAt: '2026-12-10T00:00:00.000Z', version: 2, previous: 'missing', tasks: [T1] });
  assert.throws(() => checkPolishPackage({ comments: [orphan], since: RELEASE }), /bad-record/);
});

test('host writes kind only for a fresh project read with a polish start, or a task without a project started after release', () => {
  const comments = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] }), start('r1', '2026-12-04T01:00:00.000Z')];
  assert.equal(kindEnabled({ projectId: PROJECT, comments, since: RELEASE }).kind, true);
  // Tester state says no project, Linear says a project without a polish task: no kind.
  const plain = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2] }), start('r1', '2026-12-04T01:00:00.000Z')];
  assert.equal(kindEnabled({ projectId: PROJECT, comments: plain, since: RELEASE }).kind, false);
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [comments[0]], since: RELEASE }).code, 'no-start');
  assert.equal(kindEnabled({ projectId: null, startedAt: '2026-12-03T10:00:00.000Z', since: RELEASE }).kind, true);
  assert.equal(kindEnabled({ projectId: null, startedAt: '2026-12-03T09:00:00.000Z', since: RELEASE }).kind, false);
  assert.equal(kindEnabled({ projectId: null, startedAt: '2026-12-03T10:00:00.000Z', since: null }).kind, false);
});

test('polish-gate CLI checks a project dump with its issues', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const comments = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2] })].map(comment => ({ ...comment, updatedAt: comment.createdAt }));
  fs.writeFileSync(path.join(dir, 'comments-1.json'), JSON.stringify({ comments, hasNextPage: false }));
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}');
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify({ issues: issues() }));
  const config = path.join(dir, 'config.json');
  const run = (since, command = 'check') => {
    fs.writeFileSync(config, JSON.stringify(since ? { polishGate: { since } } : {}));
    return spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), command, '--dump', dir, '--config', config], { encoding: 'utf8' });
  };
  const missing = run(RELEASE);
  assert.equal(missing.status, 1); assert.equal(JSON.parse(missing.stdout).code, 'polish-missing');
  // Without an override the CLI applies the pack's moment, whatever the release set it to.
  const old = run(null), packCode = checkPolishPackage({ comments, since: POLISH_RULES_DEFAULT_SINCE, issues: issues() });
  assert.equal(old.status, packCode.ok ? 0 : 1); assert.equal(JSON.parse(old.stdout).code, packCode.code);
  if (POLISH_RULES_DEFAULT_SINCE === null) assert.equal(packCode.code, 'not-released');
  const noDump = spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'check', '--config', config], { encoding: 'utf8' });
  assert.equal(noDump.status, 1);
  assert.equal(JSON.parse(run(RELEASE, 'kind').stdout).code, 'no-start');
});

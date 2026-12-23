import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from './test-fixtures/shard.mjs';
import { checkPolishPackage, issueRows, kindEnabled, packageRules, packageRecords, validatePolishGate, polishSince, instant } from './polish-gate.mjs';
import { linearScope } from './workbench-linear.mjs';
import { POLISH_RULES_DEFAULT_SINCE } from './idea-gate.mjs';

const RELEASE = '2026-12-03T10:00:00Z';
const PROJECT = '11111111-2222-4333-8444-555555555555';
// The header carries the record's own sha256, as record.md writes it (MONO-529 review 3 binds a start to both).
const record = ({ id, createdAt, version = 1, previous = 'none', design = '<ссылка>, версия 1', tasks, headerSha }) => {
  const body = sha => ['```text', `mono-package: recorded project=${PROJECT} version=${version} previous=${previous} class=${version === 1 ? 'new' : '3'} sha256=${sha}`, '```', '',
    '`````mono-package', '## Кратко', 'Синтетика.', '', '## Входы', `- Дизайн: ${design}`, '- Риск: risky', '', '## Задачи', ...tasks, '`````', ''].join('\n');
  const hash = packageRecords([{ id, createdAt, body: body('a'.repeat(64)) }]).get(id).hash;
  return { id, createdAt, body: body(headerSha ?? hash) };
};
const T1 = '- T1. Экран A; причина: одна; зависит от: нет; покрывает: R1';
const T2 = '- T2. Экран B; причина: too-big; зависит от: T1; покрывает: R2';
const POLISH = '- T3. Доводка; причина: доводка; зависит от: T1, T2; покрывает: R6';
// A complete start (MONO-529, finding 14): the record's sha256, an issue for every task, one approval line.
const start = (rec, createdAt, { approval = 'approval_status=approved', issues: map } = {}) => {
  const parsed = packageRecords([rec]).get(rec.id);
  const pairs = map ?? parsed.tasks.map((task, index) => `${task.id}:P-${index + 1}`).join(',');
  return { id: `start-${rec.id}`, createdAt, body: ['```text',
    `mono-package: start project=${PROJECT} record=${rec.id} sha256=${parsed.hash} issues=${pairs} research=${PROJECT} by=owner`, ...(approval ? [approval] : []), '```'].join('\n') };
};
// MONO-558: the two-zone form puts a human sentence first and the leading text fence into the trailing fold.
const folded = row => {
  const end = row.body.indexOf('\n```', 4) + 4;
  return { ...row, body: 'Запись пакета для человека. От владельца ничего не нужно.' + row.body.slice(end).replace(/\n*$/, '') +
    '\n\n>>> **Для агента**\n' + row.body.slice(0, end) + '\n>>>' };
};
// A connected tester: the product config has a qa recipe.
const QA = { mode: 'terminal', install: [], start: 'node --version', ready: { command: 'git rev-parse HEAD', identity: 'copy SHA' },
  data: { source: 'local-fixtures', description: 'scratch' }, forbiddenActions: ['external writes'] };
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
  const r1 = record({ id: 'r1', createdAt: '2027-01-01T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const polished = [r1, start(r1, '2027-01-01T01:00:00.000Z')];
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
  // Multiple implementation tasks plus the polish task.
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
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [v1, small, start(small, '2026-12-10T01:00:00.000Z')], since: RELEASE }).kind, false);
  const polished = record({ id: 'r3', createdAt: '2026-12-11T00:00:00.000Z', version: 3, previous: 'r2', tasks: [T1, T2, POLISH] });
  const comments = [v1, small, polished, start(small, '2026-12-10T01:00:00.000Z')];
  assert.equal(packageRules({ comments, since: RELEASE }).rules, 'new');
  assert.equal(checkPolishPackage({ comments, since: RELEASE, issues: issues() }).ok, true);
  // New rules for its tasks only after the start of that version: the polish task alone switches nothing.
  assert.deepEqual(kindEnabled({ projectId: PROJECT, comments, since: RELEASE }), { kind: false, code: 'start-superseded', record: 'r2' });
  const started = [...comments, start(polished, '2026-12-11T01:00:00.000Z')];
  assert.equal(kindEnabled({ projectId: PROJECT, comments: started, since: RELEASE }).kind, true);
  // A class 3 repair after that start supersedes it until the new version is started.
  const r4 = record({ id: 'r4', createdAt: '2026-12-12T00:00:00.000Z', version: 4, previous: 'r3', tasks: [T1, T2, POLISH] });
  const repaired = [...started, r4];
  assert.equal(kindEnabled({ projectId: PROJECT, comments: repaired, since: RELEASE }).code, 'start-superseded');
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [...repaired, start(r4, '2026-12-12T01:00:00.000Z')], since: RELEASE }).kind, true);
  // A polish record from before the release never switches rules on, even once the moment is set.
  const e1 = record({ id: 'r1', createdAt: '2026-12-01T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const early = [e1, start(e1, '2026-12-01T01:00:00.000Z')];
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
  const r1 = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const comments = [r1, start(r1, '2026-12-04T01:00:00.000Z')];
  assert.equal(kindEnabled({ projectId: PROJECT, comments, since: RELEASE }).kind, true);
  // Tester state says no project, Linear says a project without a polish task: no kind.
  const p1 = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2] });
  const plain = [p1, start(p1, '2026-12-04T01:00:00.000Z')];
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
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}'); fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ uuid: PROJECT }));
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify({ issues: issues() }));
  const config = path.join(dir, 'config.json');
  const run = (since, command = 'check') => {
    fs.writeFileSync(config, JSON.stringify({ qa: QA, ...(since ? { polishGate: { since } } : {}) }));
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

// MONO-529 finding 7: a product without a connected tester never gets the polish task (nothing could close it) and its
// host writes no kind; with a recipe the rule stands.
test('MONO-529 finding 7: the polish task is required only with a connected tester', t => {
  const after = [record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2] })];
  assert.deepEqual([checkPolishPackage({ comments: after, since: RELEASE, tester: false }).code, packageRules({ comments: after, since: RELEASE, tester: false }).rules],
    ['no-tester', 'old']);
  assert.equal(checkPolishPackage({ comments: after, since: RELEASE, tester: false }).ok, true);
  assert.equal(checkPolishPackage({ comments: after, since: RELEASE }).code, 'polish-missing');
  const r1 = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  assert.deepEqual(kindEnabled({ projectId: PROJECT, comments: [r1, start(r1, '2026-12-04T01:00:00.000Z')], since: RELEASE, tester: false }), { kind: false, code: 'no-tester' });
  // The CLI reads the connection from the product config.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'comments-1.json'), JSON.stringify({ comments: after.map(comment => ({ ...comment, updatedAt: comment.createdAt })), hasNextPage: false }));
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}'); fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ uuid: PROJECT }));
  const configFile = path.join(os.tmpdir(), `polish-gate-config7-${process.pid}.json`); t.after(() => fs.rmSync(configFile, { force: true }));
  const run = config => { fs.writeFileSync(configFile, JSON.stringify(config));
    return spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'check', '--dump', dir, '--config', configFile], { encoding: 'utf8' }); };
  const none = run({ polishGate: { since: RELEASE } });
  assert.deepEqual([none.status, JSON.parse(none.stdout).code], [0, 'no-tester']);
  const connected = run({ qa: QA, polishGate: { since: RELEASE } });
  assert.deepEqual([connected.status, JSON.parse(connected.stdout).code], [1, 'polish-missing']);
});

// MONO-529 finding 14: an incomplete start never switches kind on, and the package check needs every task in the read.
test('MONO-529 finding 14: kind needs a complete start; the polish check needs every task of the package', t => {
  const r1 = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const at = '2026-12-04T01:00:00.000Z', kind = startComment => kindEnabled({ projectId: PROJECT, comments: [r1, startComment], since: RELEASE });
  assert.equal(kind(start(r1, at)).kind, true);
  // The bare header the review used, and each missing or wrong part.
  const bare = { id: 'start-bare', createdAt: at, body: ['```text', 'mono-package: start record=r1', '```'].join('\n') };
  assert.deepEqual(kind(bare), { kind: false, code: 'start-incomplete', record: 'r1' });
  assert.equal(kind(start(r1, at, { approval: null })).code, 'start-incomplete');
  assert.equal(kind(start(r1, at, { approval: 'approval_status=rejected' })).code, 'start-incomplete');
  assert.equal(kind(start(r1, at, { issues: 'T1:P-1,T2:P-2' })).code, 'start-names-polish');
  assert.equal(kind(start(r1, at, { issues: 'T1:P-1,T9:P-9' })).code, 'start-incomplete');
  const noIssues = start(r1, at); noIssues.body = noIssues.body.replace(/ issues=\S+/, '');
  assert.equal(kind(noIssues).code, 'start-incomplete');
  assert.equal(kind(start(r1, at, { issues: 'T1:P-1,T2:P-1,T3:P-3' })).code, 'start-incomplete');
  const wrongHash = start(r1, at); wrongHash.body = wrongHash.body.replace(/sha256=[0-9a-f]{64}/, `sha256=${'b'.repeat(64)}`);
  assert.equal(kind(wrongHash).code, 'start-incomplete');
  // The CLI refuses it with exit 1.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'comments-1.json'), JSON.stringify({ comments: [bare, r1].map(comment => ({ ...comment, updatedAt: comment.createdAt })), hasNextPage: false }));
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}'); fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ uuid: PROJECT }));
  const config = path.join(os.tmpdir(), `polish-gate-config-${process.pid}.json`); t.after(() => fs.rmSync(config, { force: true }));
  fs.writeFileSync(config, JSON.stringify({ qa: QA, polishGate: { since: RELEASE } }));
  const cli = spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'kind', '--dump', dir, '--config', config], { encoding: 'utf8' });
  assert.deepEqual([cli.status, JSON.parse(cli.stdout || 'null')?.code, cli.stderr], [1, 'start-incomplete', '']);
  // T1 and T2 plus polish recorded; the read holds only the polish issue: the check fails, it never passes on a gap.
  const onlyPolish = [{ identifier: 'P-3', labels: ['Доводка'], statusType: 'unstarted', blockedBy: [] }];
  assert.deepEqual(checkPolishPackage({ comments: [r1], since: RELEASE, issues: onlyPolish }), { ok: false, code: 'tasks-missing', rules: 'new',
    record: 'r1', implementation: 2, polish: 'T3', read: 0 });
  assert.equal(checkPolishPackage({ comments: [r1], since: RELEASE, issues: issues().filter(row => row.identifier !== 'P-1') }).code, 'tasks-missing');
  assert.equal(checkPolishPackage({ comments: [r1], since: RELEASE, issues: issues() }).ok, true);
});

// MONO-529 review round 1 (Codex): research and the project bind the start; the start's issue map binds the check.
test('MONO-529 review: a start without research or of another project is incomplete; the start names every task in the read', () => {
  const r1 = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const at = '2026-12-04T01:00:00.000Z', kind = comment => kindEnabled({ projectId: PROJECT, comments: [r1, comment], since: RELEASE });
  const noResearch = start(r1, at); noResearch.body = noResearch.body.replace(/ research=\S+/, '');
  assert.equal(kind(noResearch).code, 'start-incomplete');
  const other = start(r1, at); other.body = other.body.replace(`project=${PROJECT}`, 'project=99999999-2222-4333-8444-555555555555');
  assert.equal(kind(other).code, 'start-incomplete');
  // An unrelated issue cannot stand in for P-2, and a duplicated row is refused.
  const comments = [r1, start(r1, at)];
  const swapped = [issues()[0], { identifier: 'P-9', labels: [], statusType: 'unstarted', blockedBy: [] },
    { ...issues()[2], blockedBy: ['P-1', 'P-9'] }];
  assert.deepEqual(checkPolishPackage({ comments, since: RELEASE, issues: swapped }).missing, ['T2']);
  assert.equal(checkPolishPackage({ comments, since: RELEASE, issues: [...issues(), issues()[0]] }).code, 'issues-duplicate');
  assert.equal(checkPolishPackage({ comments, since: RELEASE, issues: issues() }).ok, true);
});

// MONO-529 review 3 (P2): record times with an offset read like the dump reader; a start bound to the body hash but not
// to the header's sha256 is incomplete; a start naming a record missing from the dump exits 1.
test('MONO-529 review 3: offset record times, the header sha256 and a start without its record', t => {
  const r1 = record({ id: 'r1', createdAt: '2026-12-03T10:00:00+00:00', tasks: [T1, T2, POLISH] });
  assert.deepEqual([packageRules({ comments: [r1], since: RELEASE }).rules, packageRules({ comments: [r1], since: RELEASE }).code], ['new', 'polish-in-package']);
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [r1, start(r1, '2026-12-03T11:00:00+00:00')], since: RELEASE }).kind, true);
  const forged = record({ id: 'r1', createdAt: '2026-12-03T10:00:00Z', tasks: [T1, T2, POLISH], headerSha: 'b'.repeat(64) });
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [forged, start(forged, '2026-12-03T11:00:00Z')], since: RELEASE }).code, 'start-incomplete');
  const bare = { ...r1, body: r1.body.replace(/ sha256=[0-9a-f]{64}/, '') };
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [bare, start(bare, '2026-12-03T11:00:00Z')], since: RELEASE }).code, 'start-incomplete', 'a header without sha256');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orphan = { ...start(r1, '2026-12-03T11:00:00Z'), updatedAt: '2026-12-03T11:00:00Z' };
  fs.writeFileSync(path.join(dir, 'comments-1.json'), JSON.stringify({ comments: [orphan], hasNextPage: false }));
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}'); fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ uuid: PROJECT }));
  const config = path.join(dir, 'config.json'); fs.writeFileSync(config, JSON.stringify({ qa: QA, polishGate: { since: RELEASE } }));
  const cli = spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'kind', '--dump', dir, '--config', config], { encoding: 'utf8' });
  assert.deepEqual([cli.status, JSON.parse(cli.stdout).code], [1, 'start-without-record']);
});

test('MONO-558: a folded package record and start read the same as the older order', () => {
  const plain = record({ id: 'r1', createdAt: '2026-12-04T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  const fold = folded(plain);
  assert.ok(fold.body.startsWith('Запись пакета') && fold.body.endsWith('```\n>>>'));
  assert.deepEqual(packageRecords([fold]).get('r1'), packageRecords([plain]).get('r1'));
  for (const comments of [[fold, folded(start(plain, '2026-12-04T01:00:00.000Z'))], [fold, start(plain, '2026-12-04T01:00:00.000Z')]]) {
    assert.equal(kindEnabled({ projectId: PROJECT, comments, since: RELEASE }).kind, true);
    assert.equal(checkPolishPackage({ comments, since: RELEASE, issues: issues() }).code, 'pass');
  }
});

test('MONO-976: polish parser handles goal-based size/indivisible fields, unsized polish, and legacy reasons', () => {
  const goalTasks = [
    '- T1. Цель один; причина: цель; зависит от: нет; размер: S; покрывает: R1',
    '- T2. Цель два; причина: цель; зависит от: T1; размер: M; покрывает: R2',
    '- T3. Цель три; причина: цель; зависит от: нет; размер: L; покрывает: R3',
    '- T4. Цель четыре; причина: цель; зависит от: T2, T3; размер: XL; неделимая: перенос контракта целиком; покрывает: R4',
    '- T5. Доводка; причина: доводка; зависит от: T1, T2, T3, T4; покрывает: R5',
  ];
  const goalRec = record({ id: 'r-goals', createdAt: '2026-12-21T00:00:00.000Z', tasks: goalTasks });
  const parsed = packageRecords([goalRec]).get('r-goals');
  assert.deepEqual(parsed.tasks, [
    { id: 'T1', title: 'Цель один', reason: 'цель', deps: [] },
    { id: 'T2', title: 'Цель два', reason: 'цель', deps: ['T1'] },
    { id: 'T3', title: 'Цель три', reason: 'цель', deps: [] },
    { id: 'T4', title: 'Цель четыре', reason: 'цель', deps: ['T2', 'T3'] },
    { id: 'T5', title: 'Доводка', reason: 'доводка', deps: ['T1', 'T2', 'T3', 'T4'] },
  ]);
  const goalIssues = [
    { identifier: 'P-1', labels: [], statusType: 'unstarted', blockedBy: [] },
    { identifier: 'P-2', labels: [], statusType: 'unstarted', blockedBy: ['P-1'] },
    { identifier: 'P-3', labels: [], statusType: 'unstarted', blockedBy: [] },
    { identifier: 'P-4', labels: [], statusType: 'unstarted', blockedBy: ['P-2', 'P-3'] },
    { identifier: 'P-5', labels: ['Доводка'], statusType: 'unstarted', blockedBy: ['P-1', 'P-2', 'P-3', 'P-4'] },
  ];
  const checked = checkPolishPackage({ comments: [goalRec], since: RELEASE, issues: goalIssues });
  assert.deepEqual({ ok: checked.ok, code: checked.code, implementation: checked.implementation, polish: checked.polish },
    { ok: true, code: 'pass', implementation: 4, polish: 'T5' });
  assert.equal(kindEnabled({ projectId: PROJECT, comments: [goalRec, start(goalRec, '2026-12-21T01:00:00.000Z')], since: RELEASE }).kind, true);

  // Legacy records with reasons `одна` / `too-big` and without size fields stay valid alongside new rules.
  const legacyRec = record({ id: 'r-legacy', createdAt: '2026-12-21T00:00:00.000Z', tasks: [T1, T2, POLISH] });
  assert.deepEqual(packageRecords([legacyRec]).get('r-legacy').tasks.map(t => t.reason), ['одна', 'too-big', 'доводка']);
  assert.equal(checkPolishPackage({ comments: [legacyRec], since: RELEASE, issues: issues() }).ok, true);
});

test('regression(astra-r7 #1): live-shaped RetrieveEntities T1/T2/T3 issue envelopes and relations pass Workbench scope and checkPolishPackage', t => {
  const TEAM = '22222222-2222-4222-8222-222222222222';
  const WS = 'darkdepot';
  const PROJ_KEY = 'P-P-1';
  const DOCUMENTED_SELECT = {
    Issue: { identifier: true, project: true, team: true, labels: true, statusType: true, relations: true, url: true },
  };
  const makeLiveIssue = (uuid, identifier, { labels = [], statusType = 'unstarted', relations = [] } = {}) => ({
    id: uuid,
    type: 'Issue',
    entityName: 'Issue',
    identifier,
    url: `https://linear.app/${WS}/issue/${identifier}/task`,
    statusType,
    team: { id: TEAM, name: 'Prod', key: 'P' },
    project: { id: PROJECT, name: 'Demo', identifier: PROJ_KEY },
    labels: labels.map((name, i) => ({ id: `00000000-0000-4000-8000-00000000010${i}`, name })),
    relations,
  });
  const i0 = makeLiveIssue('33333333-3333-4333-8333-333333333330', 'P-0', { labels: ['Этап'], statusType: 'completed' });
  const i1 = makeLiveIssue('33333333-3333-4333-8333-333333333331', 'P-1', {
    relations: [{ relationType: 'blocks', direction: 'outbound', issue: { id: '33333333-3333-4333-8333-333333333333', identifier: 'P-3', title: 'Доводка' } }],
  });
  const i2 = makeLiveIssue('33333333-3333-4333-8333-333333333332', 'P-2', {
    relations: [
      { relationType: 'blockedBy', direction: 'inbound', issue: { id: i1.id, identifier: 'P-1', title: 'Экран A' } },
      { relationType: 'blocks', direction: 'outbound', issue: { id: '33333333-3333-4333-8333-333333333333', identifier: 'P-3', title: 'Доводка' } },
    ],
  });
  const i3 = makeLiveIssue('33333333-3333-4333-8333-333333333333', 'P-3', {
    labels: ['Доводка'],
    relations: [
      { relationType: 'related', direction: 'outbound', issue: { id: i0.id, identifier: 'P-0', title: 'Этап' } },
      { relationType: 'blockedBy', direction: 'inbound', issue: { id: i1.id, identifier: 'P-1', title: 'Экран A' } },
      { relationType: 'blockedBy', direction: 'inbound', issue: { id: i2.id, identifier: 'P-2', title: 'Экран B' } },
    ],
  });

  // 1. Verify documented selectByType passes Workbench Handoff scope for Project + every Issue read.
  const scope = linearScope({ teamId: TEAM, teamKey: 'P', workspace: WS }, { project: PROJ_KEY, projectId: PROJECT }, 'handoff');
  const projReq = { entities: [{ type: 'Project', id: PROJ_KEY }], selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } } };
  const projRes = { entities: [{ id: PROJECT, type: 'Project', entityName: 'Project', identifier: PROJ_KEY, url: `https://linear.app/${WS}/project/demo`, teams: [{ id: TEAM, key: 'P' }] }] };
  scope.check('RetrieveEntities', projReq);
  scope.result('RetrieveEntities', projReq, projRes);
  const envelopes = [i0, i1, i2, i3].map(ent => {
    const req = { entities: [{ type: 'Issue', id: ent.identifier }], selectByType: DOCUMENTED_SELECT };
    const res = { entities: [ent] };
    scope.check('RetrieveEntities', req);
    scope.result('RetrieveEntities', req, res);
    return res;
  });
  assert.equal(scope.ready(), true);

  // 2. Run polish-gate.mjs check and kind end-to-end on the saved envelopes and new-set dump.
  const r1 = record({ id: 'r1', createdAt: '2026-12-03T11:00:00Z', tasks: [T1, T2, POLISH] });
  const st1 = start(r1, '2026-12-03T12:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-gate-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(projRes));
  fs.writeFileSync(path.join(dir, 'comments-1.request.json'), '{}');
  fs.writeFileSync(path.join(dir, 'comments-1.json'), JSON.stringify({
    entities: [{
      id: PROJECT, entityName: 'Project', trashed: false,
      comments: { page: { offset: 0, count: 2, totalCount: 2, hasMore: false }, items: [r1, st1] },
    }],
  }));
  fs.writeFileSync(path.join(dir, 'issues.json'), JSON.stringify(envelopes));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ qa: QA, polishGate: { since: RELEASE } }));

  const chk = spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'check', '--dump', dir, '--config', config], { encoding: 'utf8' });
  assert.equal(chk.status, 0, chk.stdout + chk.stderr);
  assert.deepEqual(JSON.parse(chk.stdout), { ok: true, code: 'pass', rules: 'new', record: 'r1', implementation: 2, polish: 'T3', issue: 'P-3' });

  const knd = spawnSync(process.execPath, [path.resolve('scripts/polish-gate.mjs'), 'kind', '--dump', dir, '--config', config], { encoding: 'utf8' });
  assert.equal(knd.status, 0, knd.stdout + knd.stderr);
  assert.deepEqual(JSON.parse(knd.stdout), { kind: true, code: 'start-names-polish', record: 'r1' });

  // 3. Outbound blocks/related on P-3 must NOT satisfy blockedBy; duplicate envelopes must still report issues-duplicate.
  const onlyOutbound = makeLiveIssue(i3.id, 'P-3', {
    labels: ['Доводка'],
    relations: [
      { relationType: 'blocks', direction: 'outbound', issue: { id: i1.id, identifier: 'P-1', title: 'Экран A' } },
      { relationType: 'related', direction: 'outbound', issue: { id: i2.id, identifier: 'P-2', title: 'Экран B' } },
    ],
  });
  assert.equal(checkPolishPackage({ comments: [r1], since: RELEASE, issues: issueRows([{ entities: [i0] }, { entities: [i1] }, { entities: [i2] }, { entities: [onlyOutbound] }]) }).code, 'polish-not-blocked');
  assert.equal(checkPolishPackage({ comments: [r1], since: RELEASE, issues: issueRows([...envelopes, { entities: [i1] }]) }).code, 'issues-duplicate');
});

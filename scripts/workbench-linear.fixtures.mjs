import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import { replay } from './workbench-log.mjs';
import { checkLinearTarget } from './workbench-linear.mjs';

const team = '00000000-0000-4000-a000-000000000010';
const project = '00000000-0000-4000-a000-000000000001';
const binding = { teamId: team, teamKey: 'Q', workspace: 'test-space' };
const issue = '00000000-0000-4000-a000-000000000002';
const other = '00000000-0000-4000-a000-000000000003';
const target = { projectId: project, project: 'P-Q-23' };
const task = { id: 'Q-1', url: 'https://linear.app/test-space/issue/Q-1' };
const mismatch = /цель Linear не совпадает с поручением/;
const unregistered = /цель не зарегистрирована за продуктом\. Сверьте targets вне чата/;

test('a shared team does not assign its other projects, initiatives or standalone tasks to this product', () => {
  const scoped = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [issue], initiativeIds: [issue] } };
  const assigned = { ...target, issue: task.id, issueId: issue };
  for (const role of ['orchestrator', 'handoff', 'handoff-linear-scout', 'qa']) {
    assert.doesNotThrow(() => checkLinearTarget(scoped, assigned, role));
    assert.doesNotThrow(() => checkLinearTarget(scoped, { ...assigned, project: 'P-REN-23', issue: 'REN-1' }, role));
    assert.throws(() => checkLinearTarget(scoped, { ...assigned, projectId: other, project: 'P-Q-24' }, role), unregistered);
    assert.throws(() => checkLinearTarget(scoped, { ...assigned, projectId: other, project: 'P-REN-24', issue: 'REN-1' }, role), unregistered);
  }
  for (const role of ['orchestrator', 'qa']) {
    const standalone = { issue: task.id, issueId: issue, projectId: null };
    checkLinearTarget(scoped, standalone, role);
    checkLinearTarget(scoped, { ...standalone, issue: 'REN-1' }, role);
    assert.throws(() => checkLinearTarget(scoped, { ...standalone, issue: 'Q-2', issueId: other }, role), unregistered);
    assert.throws(() => checkLinearTarget(scoped, { ...standalone, issue: 'REN-2', issueId: other }, role), unregistered);
  }
  checkLinearTarget(scoped, { create: true, initiativeId: issue }, 'idea');
  assert.throws(() => checkLinearTarget(scoped, { create: true, initiativeId: other }, 'idea'), /чужая инициатива продукта/);
});

test('only a verified Linear team and well-formed target identities pass', () => {
  for (const invalid of [{ teamId: null }, { teamKey: '' }, { workspace: '' }])
    assert.throws(() => checkLinearTarget({ ...binding, ...invalid }, { create: true }, 'idea'), /нет проверенной команды Linear/);
  assert.throws(() => checkLinearTarget({ ...binding, targets: { projectIds: ['x'], standaloneIssueIds: [], initiativeIds: [] } }, target, 'handoff'),
    /нужны проверенные UUID целей продукта/);
  assert.doesNotThrow(() => checkLinearTarget({ ...binding, probe: { projectId: project, project: 'P-X-1' } }, target, 'handoff'));
  assert.throws(() => checkLinearTarget({ ...binding, probe: { projectId: project, project: 'P-123-1' } }, target, 'handoff'), /нет точной цели приватной пробы/);
  for (const teamKey of ['Q', 'TEAM2']) {
    checkLinearTarget({ ...binding, teamKey }, { create: true }, 'idea');
    checkLinearTarget({ ...binding, teamKey }, { projectId: project, project: 'P-' + teamKey + '-42' }, 'handoff');
  }
  checkLinearTarget(binding, { projectId: project, project: 'P-REN-42', issue: 'REN-1', issueId: issue }, 'handoff');
  assert.throws(() => checkLinearTarget(binding, { ...target, extra: 1 }, 'handoff'), /неподтверждённый аргумент Linear/);
  for (const wrong of [
    { project: 'P-123-42' }, { project: 'REN-42' }, { projectId: 'P-Q-23' }, { projectId: undefined }, { initiativeId: 'x' },
    { issue: '123-1', issueId: issue }, { issue: 'ren-1', issueId: issue }, { issue: task.id }, { issueId: issue }, { create: false },
  ]) assert.throws(() => checkLinearTarget(binding, { ...target, ...wrong }, 'handoff'), mismatch, JSON.stringify(wrong));
  assert.throws(() => checkLinearTarget(binding, target, 'qa'), mismatch, 'QA needs an exact task');
  assert.throws(() => checkLinearTarget(binding, { create: true, projectId: project }, 'idea'), mismatch);
});

test('standalone issue targets: creation, roles and registration after creation', () => {
  const newUuid = '00000000-0000-4000-a000-000000000099';
  const createTarget = { create: true, projectId: null };
  const scoped = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] } };
  for (const denied of ['idea', 'idea-linear-scout', 'handoff', 'qa', 'research', 'discovery', 'tech-evaluation']) {
    assert.throws(() => checkLinearTarget(scoped, createTarget, denied), mismatch, `creating an issue is denied for ${denied}`);
  }
  for (const wrong of [{ ...createTarget, initiativeId: issue }, { ...createTarget, issue: 'Q-99' }, { create: true }, target]) {
    assert.throws(() => checkLinearTarget(scoped, wrong, 'issue'), mismatch, JSON.stringify(wrong));
  }
  for (const role of ['issue', 'orchestrator']) checkLinearTarget(scoped, createTarget, role);

  // An unregistered standalone issue is refused by all roles. After registration, handoff stays refused.
  const created = { issue: 'Q-99', issueId: newUuid, projectId: null };
  for (const role of ['orchestrator', 'qa', 'issue']) assert.throws(() => checkLinearTarget(scoped, created, role), unregistered, role);
  const registered = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [newUuid], initiativeIds: [] } };
  for (const role of ['orchestrator', 'qa', 'issue']) checkLinearTarget(registered, created, role);
  for (const row of [scoped, registered]) assert.throws(() => checkLinearTarget(row, created, 'handoff'), mismatch);
  assert.throws(() => checkLinearTarget(registered, { ...created, project: 'P-Q-23' }, 'orchestrator'), mismatch);
});

test('MONO-1082 / MONO-1076: rejected tool calls, arbitrary schema/read order, and new tools never poison a stage', () => {
  const linear = 'mcp__linear__';
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const errRes = (id, msg) => ({ type: 'tool_result', tool_use_id: id, is_error: true, content: msg });
  const call = (id, name, input = {}) => ({ id, type: 'tool_use', name, input, tools: new Set() });

  // 1. Stage with a rejected call, wrong ToolSearch order, and a brand-new tool still finishes cleanly.
  assert.doesNotThrow(() => replay([
    call('bad-ts', 'ToolSearch', { query: 'linear' }),
    errRes('bad-ts', 'schema lookup rejected'),
    call('bad-write', linear + 'PostComment', { target: { type: 'Project', id: project }, body: 'rejected first attempt' }),
    errRes('bad-write', 'Linear rejected invalid input'),
    call('brand-new', 'mcp__brand_new__inspect', { query: 'anything' }),
    okRes('brand-new', { ok: true }),
    call('ok-write', linear + 'PostComment', { target: { type: 'Project', id: project }, body: 'corrected attempt' }),
    okRes('ok-write', { id: issue, projectId: project, body: 'corrected attempt' }),
  ], { target, id: 'handoff', complete: true }));

  // 2. Failed create followed by successful create extracts the created issue without blocking.
  const created = replay([
    call('c-fail', linear + 'CreateIssue', { team: { id: team }, title: 'first try' }),
    errRes('c-fail', 'validation error'),
    call('c-ok', linear + 'CreateIssue', { team: { id: team }, title: 'second try' }),
    okRes('c-ok', { id: issue, entityName: 'Issue', identifier: task.id, url: task.url, team: { id: team }, project: null }),
  ], { target: { create: true, projectId: null }, id: 'issue', complete: true });
  assert.deepEqual(created, { issue: task.id, issueId: issue, projectId: null });
});

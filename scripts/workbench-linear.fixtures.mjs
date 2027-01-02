import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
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
  for (const denied of ['issue', 'idea-linear-scout', 'handoff', 'qa', 'research', 'discovery', 'tech-evaluation']) {
    assert.throws(() => checkLinearTarget(scoped, createTarget, denied), mismatch, `creating an issue is denied for ${denied}`);
  }
  for (const wrong of [{ ...createTarget, initiativeId: issue }, { ...createTarget, issue: 'Q-99' }]) {
    assert.throws(() => checkLinearTarget(scoped, wrong, 'idea'), mismatch, JSON.stringify(wrong));
  }
  for (const role of ['idea', 'orchestrator']) checkLinearTarget(scoped, createTarget, role);

  // An unregistered standalone issue is refused by all roles. After registration, handoff stays refused.
  const created = { issue: 'Q-99', issueId: newUuid, projectId: null };
  for (const role of ['orchestrator', 'qa', 'idea']) assert.throws(() => checkLinearTarget(scoped, created, role), unregistered, role);
  const registered = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [newUuid], initiativeIds: [] } };
  for (const role of ['orchestrator', 'qa', 'idea']) checkLinearTarget(registered, created, role);
  for (const row of [scoped, registered]) assert.throws(() => checkLinearTarget(row, created, 'handoff'), mismatch);
  assert.throws(() => checkLinearTarget(registered, { ...created, project: 'P-Q-23' }, 'orchestrator'), mismatch);
});

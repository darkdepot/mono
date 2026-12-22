import assert from 'node:assert/strict';
import { test } from './test-fixtures/shard.mjs';
import { diagnostic } from './workbench-host.mjs';
import { replay, verifyReadback } from './workbench-log.mjs';
import { linearScope, PERSISTED_COMMENTS_REASON } from './workbench-linear.mjs';

const team = '00000000-0000-4000-a000-000000000010';
const project = '00000000-0000-4000-a000-000000000001';
const binding = { teamId: team, teamKey: 'Q', workspace: 'test-space' };
const issue = '00000000-0000-4000-a000-000000000002';
const record = { id: 'P-Q-23', uuid: project, url: 'https://linear.app/test-space/project/test', teams: [{ id: team }] };
const target = { projectId: project, project: record.id };
const task = { id: 'Q-1', uuid: issue, url: 'https://linear.app/test-space/issue/Q-1', projectId: project, teamId: team };
const projEnt = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], leadTeam: { id: team }, trashed: false };
const taskEnt = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
const teamEnt = { id: team, type: 'Team', entityName: 'Team', key: 'Q', name: 'Q Team' };
const reTeam = (id = 'Q') => ({ entities: [{ type: 'Team', id }], selectByType: { Team: { key: true, name: true, url: true } } });
const reProj = (id = record.id, extra = {}) => ({ entities: [{ type: 'Project', id }], selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true, ...extra } } });
const reIssue = (id = task.id, extra = {}) => ({ entities: [{ type: 'Issue', id }], selectByType: { Issue: { identifier: true, url: true, project: true, team: true, ...extra } } });
const reDoc = (id, extra = {}) => ({ entities: [{ type: 'Document', id }], selectByType: { Document: { url: true, parent: true, ...extra } } });

function readProject(scope) {
  const args = reProj(record.id);
  scope.check('RetrieveEntities', args);
  scope.result('RetrieveEntities', args, { entities: [projEnt] });
}

test('a shared team does not assign its other projects, initiatives or standalone tasks to this product', () => {
  const scoped = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [issue], initiativeIds: [] } };
  const assigned = { ...target, issue: task.id, issueId: issue };
  const other = '00000000-0000-4000-a000-000000000003';
  for (const role of ['orchestrator', 'handoff', 'handoff-linear-scout', 'qa']) {
    const scope = linearScope(scoped, assigned, role);
    if (role !== 'qa') readProject(scope);
    scope.result('RetrieveEntities', reIssue(task.id), { entities: [taskEnt] });
    assert.ok(scope.assignedIssue());
    assert.throws(() => linearScope(scoped, { ...assigned, projectId: other, project: 'P-Q-24' }, role), /targets/);
  }
  for (const role of ['orchestrator', 'qa']) {
    const standalone = { issue: task.id, issueId: issue, projectId: null };
    const scope = linearScope(scoped, standalone, role);
    scope.result('RetrieveEntities', reIssue(task.id), { entities: [{ ...taskEnt, project: null }] });
    assert.ok(scope.assignedIssue());
    assert.throws(() => linearScope(scoped, { ...standalone, issue: 'Q-2', issueId: other }, role), /targets/);
  }
  assert.throws(() => linearScope(scoped, { create: true, initiativeId: other }, 'idea'), /инициатива/);
});

test('isolated Linear creation returns a short id and uuid without teams. Only the follow-up read proves the team', () => {
  const scope = linearScope(binding, { create: true }, 'idea');
  const args = { teams: [{ id: team }], name: 'test' };
  assert.throws(() => scope.check('CreateProject', args));
  scope.result('RetrieveEntities', reTeam('Q'), { entities: [teamEnt] });
  scope.check('CreateProject', args);
  scope.result('CreateProject', args, { id: project, identifier: record.id, url: record.url, entityName: 'Project' });
  assert.throws(() => scope.check('CreateDocument', { parent: { type: 'Project', id: project }, title: 'PRD' }));
  assert.throws(() => scope.check('RetrieveEntities', reProj(record.id)));
  scope.check('RetrieveEntities', reProj(project));
  scope.result('RetrieveEntities', reProj(project), { entities: [projEnt] });
  scope.check('CreateDocument', { parent: { type: 'Project', id: project }, title: 'PRD' });
  assert.throws(() => scope.check('CreateProject', args));
});

test('stage writes require successful reads of each actual parent and reject additional destinations', () => {
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  const comment = '00000000-0000-4000-a000-000000000003';
  const doc = '00000000-0000-4000-a000-000000000004';
  const other = '00000000-0000-4000-a000-000000000005';
  const docEnt = { id: doc, type: 'Document', entityName: 'Document', parent: { type: 'Project', id: project }, url: 'https://linear.app/test-space/document/doc', trashed: false };
  const accept = [
    ['UpdateProject', { project: { id: project } }],
    ['CreateIssue', { team: { id: team }, project: { id: project }, title: 'T' }],
    ['CreateIssueLabel', { team: { id: team }, name: 'L' }],
    ['CreateDocument', { parent: { type: 'Project', id: project }, title: 'D' }],
    ['PostComment', { target: { type: 'Project', id: project }, body: 'B' }],
  ];
  const reads = [
    ['RetrieveEntities', reIssue(task.id, { comments: true }), { entities: [{ ...taskEnt, comments: [{ id: comment, body: 'c' }] }] }],
    ['RetrieveEntities', reDoc(doc), { entities: [docEnt] }],
  ];
  const dependent = [
    ['UpdateIssue', { issue: { id: issue }, parent: { id: issue } }],
    ['UpdateDocument', { document: { id: doc }, title: 'D2' }],
    ['CreateDocument', { parent: { type: 'Issue', id: issue }, title: 'D3' }],
    ['PostComment', { target: { type: 'Issue', id: issue }, body: 'B' }],
    ['PostComment', { target: { type: 'Document', id: doc }, body: 'B' }],
    ['EditComment', { comment: { id: comment }, body: 'B2' }],
  ];
  for (const args of dependent) assert.throws(() => s.check(...args));
  for (const args of reads) { s.check(...args); s.result(...args); }
  for (const args of [...accept, ...dependent]) s.check(...args);
  for (const [op, a] of [
    ['UpdateProject', { project: { id: other } }],
    ['CreateIssue', { team: { id: other }, project: { id: project }, title: 'T' }],
    ['CreateIssue', { team: { id: team }, project: { id: other }, title: 'T' }],
    ['CreateIssueLabel', { team: { id: other }, name: 'L' }],
    ['CreateDocument', { parent: { type: 'Project', id: other }, title: 'D' }],
    ['PostComment', { target: { type: 'Project', id: other }, body: 'B' }],
    ['UpdateIssue', { issue: { id: other }, parent: { id: issue } }],
    ['UpdateIssue', { issue: { id: issue }, parent: { id: other } }],
    ['UpdateDocument', { document: { id: other }, title: 'D2' }],
    ['CreateDocument', { parent: { type: 'Issue', id: other }, title: 'D3' }],
    ['PostComment', { target: { type: 'Issue', id: other }, body: 'B' }],
    ['PostComment', { target: { type: 'Document', id: other }, body: 'B' }],
    ['EditComment', { comment: { id: other }, body: 'B2' }],
    ['UpdateIssue', { issue: { id: issue }, issueRelations: [{ isBlockedBy: other }] }],
    ['UpdateProject', { project: { id: project }, teams: [{ id: other }] }],
    ['UpdateIssue', { issue: { id: issue }, project: null }],
    ['CreateDocument', { parent: { type: 'Initiative', id: other }, title: 'D' }],
    ['PostComment', { target: { type: 'Comment', id: other }, body: 'B' }],
    ['UpdateDocument', { document: { id: doc }, parentDocument: { id: other } }],
    ['CreateIssueLabel', { team: { id: team }, parent: { id: other }, name: 'L' }],
  ]) assert.throws(() => s.check(op, a), op);
});

test('reference reads and real label envelopes confer no rights to other parents', () => {
  const s = linearScope(binding, target, 'research');
  readProject(s);
  assert.equal(s.reference('RetrieveEntities', reProj(issue)), true);
  assert.equal(s.reference('RetrieveEntities', reProj(issue, { comments: true })), true);
  s.result('RetrieveEntities', reDoc(issue), { entities: [{ id: issue, type: 'Document', entityName: 'Document', parent: { type: 'Project', id: issue }, url: 'https://linear.app/test-space/document/other' }] });
  assert.throws(() => s.check('UpdateDocument', { document: { id: issue }, title: 'x' }));
  assert.throws(() => s.check('UpdateProject', { project: { id: issue }, name: 'x' }));
  const labelId = '00000000-0000-4000-a000-000000000077';
  s.result('ListIssueLabels', { view: { type: 'Team', team: { id: team } } }, { labels: [{ id: labelId, name: 'Feature' }] });
  assert.doesNotThrow(() => s.check('CreateIssueLabel', { team: { id: team }, parent: { id: labelId }, name: 'Sub' }));
  assert.throws(() => s.check('CreateIssueLabel', { team: { id: team }, parent: { id: issue }, name: 'Sub' }));
});

test('write results must identify the actual saved object and never contradict scope', () => {
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  for (const [op, args, response] of [
    ['UpdateProject', { project: { id: project } }, { ...projEnt, id: issue }],
    ['UpdateIssue', { issue: { id: issue } }, { ...taskEnt, project: { id: team } }],
    ['PostComment', { target: { type: 'Issue', id: issue }, body: 'x' }, { id: team, issueId: project }],
    ['UpdateDocument', { document: { id: issue } }, { id: team, url: 'https://linear.app/test-space/document/doc' }],
    ['CreateAttachmentFromUpload', { issue: { id: issue } }, { id: team, issueId: project }],
    ['PostComment', { target: { type: 'Issue', id: issue }, body: 'x' }, { success: true }],
  ]) assert.throws(() => s.result(op, args, response), op);
});

test('issue-only assignment permits only the verified team issue including its null project', () => {
  const t = { issue: task.id, issueId: issue, projectId: null };
  for (const role of ['orchestrator', 'qa']) {
    const s = linearScope(binding, t, role);
    assert.equal(s.initial(), 'read_issue');
    assert.throws(() => s.check('PostComment', { target: { type: 'Issue', id: issue }, body: 'x' }));
    assert.throws(() => s.result('RetrieveEntities', reIssue(task.id), { entities: [taskEnt] }));
    for (const id of [task.id, issue]) {
      const req = reIssue(id, { attachments: true, comments: true });
      s.check('RetrieveEntities', req);
      s.result('RetrieveEntities', req, { entities: [{ ...taskEnt, project: null, attachments: [], comments: [] }] });
    }
    s.check('PostComment', { target: { type: 'Issue', id: issue }, body: 'x' });
    assert.throws(() => s.check('PostComment', { target: { type: 'Project', id: null }, body: 'x' }));
    assert.throws(() => s.check('UpdateProject', { project: { id: null } }));
    assert.throws(() => s.check('UpdateIssue', { issue: { id: project } }));
  }
});

test('Idea reads before creation and links only an assigned initiative', () => {
  for (const creating of [true, false]) {
    const s = linearScope(binding, { ...(creating ? { create: true } : target), initiativeId: issue }, 'idea');
    if (creating) s.result('RetrieveEntities', reTeam('Q'), { entities: [teamEnt] });
    else readProject(s);
    if (creating) {
      for (const [op, a] of [
        ['ListProjects', { query: 'search' }],
        ['RetrieveEntities', reProj('search')],
        ['RetrieveEntities', { entities: [{ type: 'Initiative', id: 'search' }] }],
        ['ListDocuments', { query: 'search' }],
      ]) {
        assert.equal(s.reference(op, a), true);
      }
      assert.throws(() => s.check('CreateProject', { name: 'test', teams: [{ id: team }], initiative: { id: project } }));
      s.check('CreateProject', { name: 'test', teams: [{ id: team }], initiative: { id: issue } });
    } else {
      assert.throws(() => s.check('UpdateProject', { project: { id: project }, initiative: [{ type: 'add', ids: [project] }] }));
      s.check('UpdateProject', { project: { id: project }, initiative: [{ type: 'add', ids: [issue] }] });
    }
  }
});

test('moved parents revoke comment edits, issue links, task and document changes', () => {
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  const doc = '00000000-0000-4000-a000-000000000004';
  const docEnt = { id: doc, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/doc', parent: { type: 'Project', id: project }, trashed: false };
  s.result('RetrieveEntities', reIssue(issue, { comments: true }), { entities: [{ ...taskEnt, comments: [{ id: issue, body: 'c' }] }] });
  assert.throws(() => s.result('UpdateIssue', { issue: { id: issue } }, { ...taskEnt, identifier: 'Q-2' }));
  s.result('RetrieveEntities', reDoc(doc, { comments: true }), { entities: [{ ...docEnt, comments: [{ id: doc, body: 'd' }] }] });
  s.result('RetrieveEntities', reIssue(issue), { entities: [{ ...taskEnt, project: { id: team } }] });
  s.result('RetrieveEntities', reDoc(doc), { entities: [{ ...docEnt, parent: { type: 'Project', id: team } }] });
  // A delayed response from the previous project must not restore access.
  s.result('RetrieveEntities', reDoc(doc), { entities: [docEnt] });
  for (const [op, args] of [
    ['UpdateIssue', { issue: { id: issue } }],
    ['CreateIssue', { project: { id: project }, team: { id: team }, parent: { id: issue }, title: 'T' }],
    ['UpdateDocument', { document: { id: doc } }],
    ['PostComment', { target: { type: 'Issue', id: issue }, body: 'x' }],
    ['PostComment', { target: { type: 'Document', id: doc }, body: 'x' }],
    ['EditComment', { comment: { id: issue }, body: 'x' }],
    ['EditComment', { comment: { id: doc }, body: 'x' }],
  ]) assert.throws(() => s.check(op, args));
  assert.throws(() => s.result('CreateAttachmentFromUpload', { issue: { id: issue }, assetUrl: 'file' }, { id: doc, url: 'other' }));
});

test('MONO-828 parent UpdateDocument and UpdateProject revoke conflicting targets without granting permissions', () => {
  const doc = '00000000-0000-4000-a000-000000000004';
  const otherDoc = '00000000-0000-4000-a000-000000000005';
  const unreadDoc = '00000000-0000-4000-a000-000000000006';
  const otherProject = '00000000-0000-4000-a000-000000000007';
  const other = '00000000-0000-4000-a000-000000000008';
  const docRecord = { id: doc, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/doc', parent: { type: 'Project', id: project }, trashed: false };
  const unreadRecord = { id: unreadDoc, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/unread', parent: { type: 'Project', id: project }, trashed: false };
  const otherDocRecord = { id: otherDoc, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/other', parent: { type: 'Project', id: otherProject }, trashed: false };
  const otherProjRecord = { id: otherProject, type: 'Project', entityName: 'Project', identifier: 'P-OTHER-1', url: 'https://linear.app/test-space/project/other', teams: [{ id: other }], trashed: false };

  // Parent UpdateProject / UpdateDocument never grants confirmed or document edit rights on their own.
  const fresh = linearScope(binding, target, 'handoff');
  fresh.outside('UpdateProject', { project: { id: project }, summary: 'ok' }, { id: project, identifier: record.id, url: record.url, entityName: 'Project' });
  assert.equal(fresh.ready(), false);
  readProject(fresh);
  fresh.outside('UpdateDocument', { document: { id: unreadDoc }, title: 't' }, unreadRecord);
  assert.throws(() => fresh.check('UpdateDocument', { document: { id: unreadDoc } }));

  // Consistent parent writes and writes to unrelated objects keep existing grants intact.
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  s.result('RetrieveEntities', reDoc(doc, { comments: true }), { entities: [{ ...docRecord, comments: [{ id: doc, body: 'c' }] }] });
  s.verifyParent('UpdateProject', { project: { id: project }, summary: 'ok' }, { id: project, identifier: record.id, url: record.url, entityName: 'Project' });
  s.verifyParent('UpdateProject', { project: { id: project }, summary: 'ok' }, projEnt);
  s.verifyParent('UpdateProject', { project: { id: otherProject }, teams: [{ id: other }] }, otherProjRecord);
  s.verifyParent('UpdateDocument', { document: { id: doc }, title: 'ok' }, docRecord);
  s.verifyParent('CreateDocument', { parent: { type: 'Project', id: otherProject }, title: 'other' }, otherDocRecord);
  s.verifyParent('UpdateDocument', { document: { id: otherDoc }, title: 'other' }, otherDocRecord);
  s.check('UpdateDocument', { document: { id: doc } });
  s.check('PostComment', { target: { type: 'Document', id: doc }, body: 'ok' });
  s.check('EditComment', { comment: { id: doc }, body: 'ok' });

  // Conflicting UpdateProject team changes fail outside and verifyParent.
  for (const [args, data] of [
    [{ project: { id: project }, summary: 'moved' }, { ...projEnt, teams: [] }],
    [{ project: { id: project }, summary: 'moved' }, { ...projEnt, teams: [{ id: other }] }],
    [{ project: { id: project }, teams: [{ id: other }] }, { id: project, identifier: record.id, url: record.url, entityName: 'Project' }],
    [{ project: { id: project }, teams: [{ type: 'remove', ids: [team] }] }, { id: project, identifier: record.id, url: record.url, entityName: 'Project' }],
    [{ project: { id: project } }, { ...projEnt, url: 'https://linear.app/other/project/demo' }],
  ]) {
    assert.throws(() => s.outside('UpdateProject', args, data));
    assert.throws(() => s.verifyParent('UpdateProject', args, data));
  }

  // Conflicting UpdateDocument project move revokes document + comments and fails verifyParent.
  assert.throws(() => s.verifyParent('UpdateDocument', { document: { id: doc }, parent: { type: 'Project', id: otherProject } },
    { ...docRecord, parent: { type: 'Project', id: otherProject } }));
  assert.throws(() => s.check('UpdateDocument', { document: { id: doc } }));
  assert.throws(() => s.check('PostComment', { target: { type: 'Document', id: doc }, body: 'x' }));
  assert.throws(() => s.check('EditComment', { comment: { id: doc }, body: 'x' }));
  // Delayed read from the old project cannot restore the revoked document.
  s.result('RetrieveEntities', reDoc(doc), { entities: [docRecord] });
  assert.throws(() => s.check('UpdateDocument', { document: { id: doc } }));

  // Moving a document created by the helper (even without RetrieveEntities) also fails verifyParent.
  const creator = linearScope(binding, target, 'handoff');
  readProject(creator);
  creator.check('CreateDocument', { parent: { type: 'Project', id: project }, title: 'created' });
  creator.result('CreateDocument', { parent: { type: 'Project', id: project }, title: 'created' }, unreadRecord);
  assert.throws(() => creator.verifyParent('UpdateDocument', { document: { id: unreadDoc }, parent: { type: 'Project', id: otherProject } },
    { ...unreadRecord, parent: { type: 'Project', id: otherProject } }));
});

test('QA scans comments from the first page through each returned window offset before publishing', () => {
  const launch = { id: 'run-1' };
  const s = linearScope(binding, { ...target, issue: task.id, issueId: issue }, 'qa', launch);
  for (const id of [task.id, issue]) s.result('RetrieveEntities', reIssue(id, { attachments: true }), { entities: [{ ...taskEnt, attachments: [] }] });
  const page = (offset, comments) => s.result('RetrieveEntities',
    reIssue(issue, { attachments: true, comments: offset ? { offset } : true }),
    { entities: [{ ...taskEnt, attachments: [], comments }] });
  const empty = { page: { offset: 1, hasMore: false, totalCount: 1 }, items: [] };
  const first = { page: { offset: 0, hasMore: true, totalCount: 2 }, items: [{ id: project, body: 'unrelated' }] };
  const save = () => s.check('PostComment', { target: { type: 'Issue', id: issue }, body: launch.id });
  assert.throws(() => page(1, empty));
  assert.throws(() => page(0, { page: { offset: 1, hasMore: true, totalCount: 2 }, items: [{ id: project, body: 'unrelated' }] }));
  assert.throws(save);
  assert.doesNotThrow(() => page(0, first));
  assert.throws(save);
  assert.throws(() => page(2, { page: { offset: 2, hasMore: false, totalCount: 2 }, items: [] }));
  page(1, { page: { offset: 1, hasMore: false, totalCount: 2 }, items: [{ id: team, body: 'second' }] });
  save();
  assert.doesNotThrow(() => page(0, first));
  assert.throws(save);
  page(1, { page: { offset: 1, hasMore: false, totalCount: 2 }, items: [{ id: issue, body: 'changed ' + launch.id }] });
  assert.throws(save);
});

test('top-level comment receipts may explicitly return null without relaxing reply or issue binding', () => {
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  const top = { target: { type: 'Project', id: project }, body: 'test' };
  const saved = { id: issue, body: top.body, parentId: null, attachments: [], createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T00:00:00Z', resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
  s.check('PostComment', top);
  assert.doesNotThrow(() => s.result('PostComment', top, saved));
  assert.throws(() => s.result('PostComment', top, { ...saved, parentId: team }));
  assert.throws(() => s.result('PostComment', top, { ...saved, issueId: issue }));
  s.result('RetrieveEntities', reProj(project, { comments: true }), { entities: [{ ...projEnt, comments: [saved] }] });
  const edit = { comment: { id: issue }, body: 'updated' };
  s.check('EditComment', edit);
  s.result('EditComment', edit, { ...saved, body: edit.body });
  assert.throws(() => s.result('EditComment', edit, { ...saved, body: edit.body, parentId: team }));
  const reply = { target: { type: 'Comment', id: issue }, body: 'test' };
  s.check('PostComment', reply);
  assert.doesNotThrow(() => s.result('PostComment', reply, { ...saved, id: project, parentId: issue }));
  for (const parentId of [null, team]) assert.throws(() => s.result('PostComment', reply, { ...saved, id: project, parentId }));
});

test('editing a threaded comment must preserve the parent from RetrieveEntities', () => {
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  const thread = { id: issue, parentId: team, body: 'orig' };
  s.result('RetrieveEntities', reProj(project, { comments: true }), { entities: [{ ...projEnt, comments: [thread] }] });
  const edit = { comment: { id: issue }, body: 'updated' };
  s.check('EditComment', edit);
  assert.doesNotThrow(() => s.result('EditComment', edit, thread));
  assert.throws(() => s.result('EditComment', edit, { ...thread, parentId: null }));
  assert.throws(() => s.result('EditComment', edit, { ...thread, parentId: project }));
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

  // 3. verifyReadback no longer enforces mandatory dual-snapshot readback ordering.
  assert.doesNotThrow(() => verifyReadback([], { commentId: issue, body: 'report' }, { id: 'run-1', mainVideo: null }, [], { issueId: issue, issue: task.id }));
});

test('same issue key in two workspaces never grants QA or parent access to the neighboring task', () => {
  const neighbor = { teamKey: 'Q', workspace: 'another', teamId: '00000000-0000-4000-a000-000000000099' };
  for (const owner of [binding, neighbor]) {
    const own = { ...taskEnt, team: { id: owner.teamId }, project: null, attachments: [], comments: [],
      url: 'https://linear.app/' + owner.workspace + '/issue/' + task.id };
    const target = { issue: task.id, issueId: issue, projectId: null };
    for (const role of ['orchestrator', 'qa']) {
      const scope = linearScope(owner, target, role);
      assert.throws(() => scope.check('RetrieveEntities', reTeam(owner.teamKey)));
      for (const wrong of [{ team: { id: project } }, { url: own.url.replace(owner.workspace, 'elsewhere') },
        { identifier: 'Q-2' }, { id: project }, { project: { id: project } }, { project: undefined }])
        assert.throws(() => scope.result('RetrieveEntities', reIssue(task.id, { attachments: true, comments: true }), { entities: [{ ...own, ...wrong }] }));
      for (const id of [task.id, issue]) {
        const req = reIssue(id, { attachments: true, comments: true });
        scope.check('RetrieveEntities', req);
        scope.result('RetrieveEntities', req, { entities: [own] });
      }
      scope.check('PostComment', { target: { type: 'Issue', id: issue }, body: 'ok' });
      assert.throws(() => scope.check('PostComment', { target: { type: 'Issue', id: project }, body: 'bad' }));
    }
  }
});

test('only registered Linear identities can authorize creation or a project handoff', () => {
  for (const invalid of [{ teamId: null }, { teamKey: '' }, { workspace: '' }])
    assert.throws(() => linearScope({ ...binding, ...invalid }, { create: true }, 'idea'));
  for (const teamKey of ['Q', 'TEAM2']) {
    const assigned = { ...binding, teamKey };
    const scope = linearScope(assigned, { create: true }, 'idea');
    assert.throws(() => scope.result('RetrieveEntities', reTeam(teamKey), { entities: [{ ...teamEnt, key: 'WRONG' }] }));
    assert.throws(() => scope.result('RetrieveEntities', reTeam(teamKey), { entities: [{ ...teamEnt, id: issue, key: teamKey }] }));
    assert.throws(() => scope.check('CreateProject', { name: 'new', teams: [{ id: team }] }));
    scope.result('RetrieveEntities', reTeam(teamKey), { entities: [{ ...teamEnt, key: teamKey }] });
    scope.check('CreateProject', { name: 'new', teams: [{ id: team }] });
    const projectRecord = { ...projEnt, identifier: 'P-' + teamKey + '-42' };
    scope.result('CreateProject', { name: 'new', teams: [{ id: team }] }, { id: project, identifier: projectRecord.identifier, url: record.url, entityName: 'Project' });
    assert.throws(() => scope.check('PostComment', { target: { type: 'Project', id: project }, body: 'early' }));
    scope.result('RetrieveEntities', reProj(project), { entities: [projectRecord] });
    scope.check('PostComment', { target: { type: 'Project', id: project }, body: 'ok' });
    const stage = linearScope(assigned, { projectId: project, project: projectRecord.identifier }, 'handoff');
    for (const wrong of [{ url: 'https://linear.app/elsewhere/project/demo' }, { teams: [{ id: issue }] },
      { identifier: 'P-WRONG-42' }, { id: team }])
      assert.throws(() => stage.result('RetrieveEntities', reProj(project), { entities: [{ ...projectRecord, ...wrong }] }));
    stage.result('RetrieveEntities', reProj(project), { entities: [projectRecord] });
    stage.check('CreateIssue', { project: { id: project }, team: { id: team }, title: 'T' });
  }
});

test('MONO-826: contradictory parent RetrieveEntities comments stops QA video upload preparation, PUT and attach while allowing missing video on valid report', () => {
  const launch = { id: 'launch-826', mainVideo: '/tmp/pass/recording.cast' };
  const body = 'report ' + launch.id;
  const c1 = '00000000-0000-4000-a000-000000000821';
  const c2 = '00000000-0000-4000-a000-000000000822';
  const assetUrl = 'https://uploads.linear.app/sample/recording.cast';
  const uploadRequest = { method: 'PUT', url: 'https://storage.googleapis.com/uploads.linear.app/sample/recording.cast?sig=1', headers: { 'Content-Type': 'application/x-asciicast' } };
  const prepared = { issueId: issue, assetUrl, uploadRequest, finalize: { tool: 'CreateAttachmentFromUpload', input: { issue: { id: issue }, assetUrl, title: 'recording.cast' } } };
  const qaTarget = { ...target, issue: task.id, issueId: issue };
  const prepArgs = { issue: { id: issue }, filename: 'recording.cast', contentType: 'application/x-asciicast', size: 12 };
  const attachArgs = { issue: { id: issue }, assetUrl, title: 'recording.cast' };

  function makeScope(testerComments = []) {
    const s = linearScope(binding, qaTarget, 'qa', launch, () => body);
    s.result('RetrieveEntities', reIssue(task.id, { attachments: true }), { entities: [{ ...taskEnt, attachments: [] }] });
    s.result('RetrieveEntities', reIssue(issue, { attachments: true, comments: true }), { entities: [{ ...taskEnt, attachments: [], comments: testerComments }] });
    return s;
  }

  // Contradictory parent observations block prepare, PUT (checkUpload), and CreateAttachmentFromUpload.
  for (const [label, parentPages, testerComments] of [
    ['duplicate in one page', [[{ id: c1, body }, { id: c2, body }]], []],
    ['duplicate across two pages', [[{ id: c1, body }], [{ id: c2, body }]], []],
    ['modified report text', [[{ id: c1, body: 'edited ' + launch.id }]], []],
    ['modified report text stripping launch.id', [[{ id: c1, body }], [{ id: c1, body: 'rewritten without launch id' }]], []],
    ['deleted report on complete parent page', [[{ id: c1, body }], []], []],
    ['threaded report comment', [[{ id: c1, body, parentId: team }]], []],
    ['different comment id from tester snapshot', [[{ id: c2, body }]], [{ id: c1, body }]],
    ['tester snapshot edited without launch.id in parent read', [[{ id: c1, body: 'rewritten without launch id' }]], [{ id: c1, body }]],
  ]) {
    // 1. Conflict observed before PrepareFileUpload.
    const s1 = makeScope(testerComments);
    for (const comments of parentPages) s1.outside('RetrieveEntities', reIssue(issue, { comments: true }), { entities: [{ ...taskEnt, comments }] });
    assert.throws(() => s1.check('PrepareFileUpload', prepArgs), /неоднозначный или изменённый отчёт QA/, label + ' (prepare)');

    // 2. Conflict observed between prepare and Bash PUT / CreateAttachmentFromUpload.
    const s2 = makeScope(testerComments);
    s2.check('PrepareFileUpload', prepArgs);
    s2.result('PrepareFileUpload', prepArgs, prepared);
    for (const comments of parentPages) s2.outside('RetrieveEntities', reIssue(task.id, { comments: true }), { entities: [{ ...taskEnt, comments }] });
    assert.throws(() => s2.checkUpload('recording.cast'), /неоднозначный или изменённый отчёт QA/, label + ' (put)');
    assert.throws(() => s2.check('CreateAttachmentFromUpload', attachArgs), /неоднозначный или изменённый отчёт QA/, label + ' (attach)');
  }

  // Control: parent sees the exact single valid report while video is still missing -> upload succeeds, duplicate comment still blocked.
  for (const testerComments of [[], [{ id: c1, body }]]) {
    const s = makeScope(testerComments);
    s.outside('RetrieveEntities', reIssue(issue, { comments: true }), { entities: [{ ...taskEnt, comments: [{ id: c1, body, parentId: null }] }] });
    assert.throws(() => s.check('PostComment', { target: { type: 'Issue', id: issue }, body }), /уже опубликован/);
    assert.doesNotThrow(() => s.check('PrepareFileUpload', prepArgs));
    s.result('PrepareFileUpload', prepArgs, prepared);
    assert.doesNotThrow(() => s.checkUpload('recording.cast'));
    assert.doesNotThrow(() => s.check('CreateAttachmentFromUpload', attachArgs));
  }
});

// --- Mirrored new Linear MCP tool set (PascalCase) + mixed-set fixtures ---

test('new Linear MCP tool set: RetrieveEntities (identifier, URL, live shape), Create*/Update*/PostComment/EditComment, revocations, and creating mode', () => {
  const other = '00000000-0000-4000-a000-000000000003';
  const docId = '00000000-0000-4000-a000-000000000050';
  const otherDocId = '00000000-0000-4000-a000-000000000051';
  const commentId = '00000000-0000-4000-a000-000000000060';
  const replyId = '00000000-0000-4000-a000-000000000061';
  const newProj = {
    id: project,
    type: 'Project',
    entityName: 'Project',
    identifier: record.id,
    name: 'Demo',
    url: record.url,
    status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
    teams: [{ id: team, name: 'Q Team', key: 'Q' }],
    leadTeam: { id: team, name: 'Q Team', key: 'Q' },
    trashed: false,
  };
  const newDoc = {
    id: docId,
    type: 'Document',
    entityName: 'Document',
    title: 'PRD',
    body: '# PRD',
    url: 'https://linear.app/test-space/document/prd',
    parent: { type: 'Project', id: project },
    trashed: false,
  };
  const newIssue = {
    id: issue,
    type: 'Issue',
    entityName: 'Issue',
    identifier: task.id,
    title: 'Task 1',
    url: task.url,
    project: { id: project },
    team: { id: team },
    trashed: false,
  };

  // 1. Project read via RetrieveEntities using identifier AND URL matches returned UUID, local url, and leadTeam.
  for (const inputId of [record.id, 'https://linear.app/test-space/project/demo']) {
    const s = linearScope(binding, target, 'handoff');
    const args = { entities: [{ type: 'Project', id: inputId }] };
    assert.doesNotThrow(() => s.check('RetrieveEntities', args));
    s.result('RetrieveEntities', args, { entities: [newProj] });
    // PostComment to verified project succeeds; foreign project target fails.
    s.check('PostComment', { body: 'ok', target: { type: 'Project', id: project } });
    s.result('PostComment', { body: 'ok', target: { type: 'Project', id: project } }, { id: commentId, body: 'ok' });
    assert.throws(() => s.check('PostComment', { body: 'bad', target: { type: 'Project', id: other } }), /цель Linear/);
    // CreateDocument & UpdateDocument on verified project (must read back via RetrieveEntities before UpdateDocument).
    s.check('CreateDocument', { title: 'PRD', content: '# PRD', parent: { type: 'Project', id: project } });
    s.result('CreateDocument', { title: 'PRD', content: '# PRD', parent: { type: 'Project', id: project } }, newDoc);
    assert.throws(() => s.check('UpdateDocument', { document: { id: docId }, content: [{ type: 'replace', value: '# Too early' }] }), /цель Linear/);
    s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
    s.check('UpdateDocument', { document: { id: docId }, content: [{ type: 'replace', value: '# PRD v2' }] });
    s.result('UpdateDocument', { document: { id: docId }, content: [{ type: 'replace', value: '# PRD v2' }] }, newDoc);
    assert.throws(() => s.check('CreateDocument', { title: 'Foreign', content: 'x', parent: { type: 'Project', id: other } }), /цель Linear/);
    assert.throws(() => s.check('UpdateDocument', { document: { id: otherDocId }, title: 'x' }), /цель Linear/);
    // UpdateProject on verified project; changing teams away fails.
    s.check('UpdateProject', { project: { id: project }, content: [{ type: 'replace', value: '# Updated' }] });
    s.result('UpdateProject', { project: { id: project }, content: [{ type: 'replace', value: '# Updated' }] }, newProj);
    assert.throws(() => s.check('UpdateProject', { project: { id: other }, name: 'x' }), /цель Linear/);
    assert.throws(() => s.check('UpdateProject', { project: { id: project }, teams: [{ id: other }] }), /цель Linear|неподтверждённый аргумент/);
    // CreateIssue & UpdateIssue on verified project; foreign team/project rejected.
    s.check('CreateIssue', { title: 'Task 1', team: { id: team }, project: { id: project } });
    s.result('CreateIssue', { title: 'Task 1', team: { id: team }, project: { id: project } }, newIssue);
    // Newly created issue must be confirmed via RetrieveEntities before further writes.
    assert.throws(() => s.check('UpdateIssue', { issue: { id: issue }, title: 'Too early' }), /Перечитайте созданную задачу/);
    s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
    s.check('UpdateIssue', { issue: { id: issue }, title: 'Task 1 edited' });
    s.result('UpdateIssue', { issue: { id: issue }, title: 'Task 1 edited' }, newIssue);
    assert.throws(() => s.check('CreateIssue', { title: 'Wrong team', team: { id: other }, project: { id: project } }), /цель Linear/);
    // EditComment requires prior comment read proving ownership; threaded comment edit works only after parent comment read.
    s.result('RetrieveEntities', {
      entities: [{ type: 'Project', id: project }],
      selectByType: { Project: { comments: true } },
    }, {
      entities: [{ ...newProj, comments: [{ id: commentId, body: 'ok' }, { id: replyId, body: 'r', parentId: commentId }] }],
    });
    s.check('EditComment', { comment: { id: commentId }, body: 'edited' });
    s.result('EditComment', { comment: { id: commentId }, body: 'edited' }, { id: commentId, body: 'edited' });
    s.check('PostComment', { body: 'reply', target: { type: 'Comment', id: commentId } });
    s.result('PostComment', { body: 'reply', target: { type: 'Comment', id: commentId } }, { id: replyId, body: 'reply' });
    // CreateIssueLabel scoped to team.
    s.check('CreateIssueLabel', { name: 'Bug', team: { id: team } });
    assert.throws(() => s.check('CreateIssueLabel', { name: 'Bug', team: { id: other } }), /цель Linear/);
  }

  // 2. Foreign teams, missing teams, trashed project, and wrong id are rejected.
  for (const badEntity of [
    { ...newProj, teams: [{ id: other, key: 'X' }] },
    { ...newProj, trashed: true },
    { ...newProj, id: other },
  ]) {
    const s = linearScope(binding, target, 'handoff');
    assert.throws(() => s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [badEntity] }));
  }

  // 3. Parent UpdateDocument moving doc to another project revokes document + comments (mirrors MONO-828).
  const s828 = linearScope(binding, target, 'handoff');
  s828.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s828.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
  s828.check('UpdateDocument', { document: { id: docId }, title: 'ok' });
  assert.throws(() => s828.verifyParent('UpdateDocument', { document: { id: docId }, parent: { type: 'Project', id: other } },
    { ...newDoc, parent: { type: 'Project', id: other } }));
  assert.throws(() => s828.check('UpdateDocument', { document: { id: docId }, title: 'after revoke' }));
  assert.throws(() => s828.check('PostComment', { body: 'after revoke', target: { type: 'Document', id: docId } }));

  // 4. Creating mode (Idea) with ListTeams / RetrieveEntities(Team) + CreateProject + RetrieveEntities read-back.
  for (const readTeam of [
    s => s.result('ListTeams', { query: 'Q' }, { teams: [{ id: team, key: 'Q', name: 'Q Team' }, { id: other, key: 'X', name: 'Other' }] }),
    s => s.result('RetrieveEntities', { entities: [{ type: 'Team', id: 'Q' }] }, { entities: [{ id: team, key: 'Q', name: 'Q Team', entityName: 'Team' }] }),
  ]) {
    const idea = linearScope(binding, { create: true }, 'idea');
    assert.throws(() => idea.check('CreateProject', { name: 'New', teams: [{ id: team }] }));
    readTeam(idea);
    idea.check('CreateProject', { name: 'New', teams: [{ id: team }] });
    // CreateProject returns UUID without teams -> follow-up RetrieveEntities proves leadTeam before writes.
    idea.result('CreateProject', { name: 'New', teams: [{ id: team }] }, { id: project, identifier: record.id, entityName: 'Project' });
    assert.throws(() => idea.check('CreateProject', { name: 'Second', teams: [{ id: team }] }));
    assert.throws(() => idea.check('PostComment', { body: 'too early', target: { type: 'Project', id: project } }));
    idea.result('RetrieveEntities', { entities: [{ type: 'Project', id: project }] }, { entities: [newProj] });
    idea.check('PostComment', { body: 'idea approved', target: { type: 'Project', id: project } });
  }

  // 5. Issue-only mode with RetrieveEntities(Issue) including null project.
  const io = linearScope(binding, { issue: task.id, issueId: issue, projectId: null }, 'orchestrator');
  io.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [{ ...newIssue, project: null }] });
  io.check('UpdateIssue', { issue: { id: issue }, title: 'Standalone update' });
  io.check('PostComment', { body: 'Standalone comment', target: { type: 'Issue', id: issue } });
  assert.throws(() => io.check('CreateIssue', { title: 'Nope', team: { id: team } }));
});

test('new Linear MCP tool set: QA windowed comments, PrepareFileUpload/CreateAttachmentFromUpload, verifyReadback, and MONO-826 conflicts', () => {
  const linear = 'mcp__linear__';
  const launch = { id: 'launch-new-qa', mainVideo: '/tmp/pass/recording.cast' };
  const body = 'QA report ' + launch.id;
  const c1 = '00000000-0000-4000-a000-000000000901';
  const c2 = '00000000-0000-4000-a000-000000000902';
  const attId = '00000000-0000-4000-a000-000000000903';
  const assetUrl = 'https://uploads.linear.app/sample/recording.cast';
  const uploadRequest = { method: 'PUT', url: 'https://storage.googleapis.com/uploads.linear.app/sample/recording.cast?sig=1', headers: { 'Content-Type': 'application/x-asciicast' } };
  const newIssue = {
    id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url,
    project: { id: project }, team: { id: team }, trashed: false,
  };
  const qaTarget = { ...target, issue: task.id, issueId: issue };
  const s = linearScope(binding, qaTarget, 'qa', launch, () => body);

  // Truncated comments (grep selection) fails closed immediately at result, and hasMore: true cannot satisfy QA comment scan.
  assert.throws(() => s.result('RetrieveEntities', {
    entities: [{ type: 'Issue', id: task.id }],
    selectByType: { Issue: { attachments: true, comments: { grep: 'report' } } },
  }, { entities: [{ ...newIssue, attachments: [], comments: { page: { offset: 0, hasMore: false, totalCount: 0 }, items: [] } }] }), /неполная страница комментариев/);
  assert.throws(() => s.check('PostComment', { body, target: { type: 'Issue', id: issue } }));

  s.result('RetrieveEntities', {
    entities: [{ type: 'Issue', id: task.id }],
    selectByType: { Issue: { attachments: true } },
  }, { entities: [{ ...newIssue, attachments: [] }] });
  s.result('RetrieveEntities', {
    entities: [{ type: 'Issue', id: issue }],
    selectByType: { Issue: { attachments: true, comments: true } },
  }, { entities: [{ ...newIssue, attachments: [], comments: { page: { offset: 0, hasMore: true, totalCount: 2 }, items: [{ id: c1, body: 'unrelated' }] } }] });
  assert.throws(() => s.check('PostComment', { body, target: { type: 'Issue', id: issue } }));

  // Complete windowed comments (offset 0 -> offset 1, hasMore: false) unlocks PostComment + PrepareFileUpload + CreateAttachmentFromUpload.
  s.result('RetrieveEntities', {
    entities: [{ type: 'Issue', id: issue }],
    selectByType: { Issue: { attachments: true, comments: { offset: 1 } } },
  }, { entities: [{ ...newIssue, attachments: [], comments: { page: { offset: 1, hasMore: false, totalCount: 2 }, items: [{ id: c2, body: 'unrelated 2' }] } }] });
  const c3 = '00000000-0000-4000-a000-000000000904';
  s.check('PostComment', { body, target: { type: 'Issue', id: issue } });
  s.result('PostComment', { body, target: { type: 'Issue', id: issue } }, { id: c3, body });
  // Duplicate PostComment is refused.
  assert.throws(() => s.check('PostComment', { body, target: { type: 'Issue', id: issue } }), /уже опубликован/);

  const prepArgs = { issue: { id: issue }, filename: 'recording.cast', contentType: 'application/x-asciicast', size: 12 };
  const attachArgs = { issue: { id: issue }, assetUrl, title: 'recording.cast' };
  s.check('PrepareFileUpload', prepArgs);
  s.result('PrepareFileUpload', prepArgs, { assetUrl, uploadRequest });
  assert.doesNotThrow(() => s.checkUpload('recording.cast'));
  s.check('CreateAttachmentFromUpload', attachArgs);
  s.result('CreateAttachmentFromUpload', attachArgs, { id: attId, url: assetUrl });

  // verifyReadback confirms RetrieveEntities read-back in both tester and parent logs.
  const tools = new Set([linear + 'RetrieveEntities', linear + 'CreateAttachmentFromUpload']);
  const call = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const readInput = { entities: [{ type: 'Issue', id: issue }], selectByType: { Issue: { attachments: true, comments: true } } };
  const readEntity = {
    entities: [{
      ...newIssue,
      attachments: [{ id: attId, title: 'recording.cast', url: assetUrl + '?sig=2' }],
      comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: c3, body }] },
    }],
  };
  const testerEvents = [
    { type: 'instruction' },
    call('up', 'CreateAttachmentFromUpload', attachArgs), okRes('up', { id: attId, url: assetUrl }),
    call('re', 'RetrieveEntities', readInput), okRes('re', readEntity),
  ];
  const parentEvents = [call('p-re', 'RetrieveEntities', readInput), okRes('p-re', readEntity)];
  assert.doesNotThrow(() => verifyReadback(testerEvents, { commentId: c3, attachmentId: attId, body }, launch, parentEvents, qaTarget));

  // Contradictory parent RetrieveEntities comments (duplicate report) blocks PrepareFileUpload (mirrors MONO-826).
  const sConflict = linearScope(binding, qaTarget, 'qa', launch, () => body);
  sConflict.result('RetrieveEntities', readInput, { entities: [{ ...newIssue, attachments: [], comments: [] }] });
  sConflict.outside('RetrieveEntities', readInput, {
    entities: [{ ...newIssue, attachments: [], comments: [{ id: c1, body }, { id: c2, body }] }],
  });
  assert.throws(() => sConflict.check('PrepareFileUpload', prepArgs), /неоднозначный или изменённый отчёт QA/);
});

test('regression(astra-r1 #5): write-result checks reject wrong envelope ({document:...} on UpdateIssue), foreign Document parent.id, and trashed UpdateProject', () => {
  const otherProject = '00000000-0000-4000-a000-000000000099';
  const docId = '00000000-0000-4000-a000-000000000075';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/r1-5', parent: { type: 'Project', id: project }, trashed: false };

  // 1. UpdateIssue returning `{ document: ... }` envelope MUST be rejected!
  const s1 = linearScope(binding, target, 'handoff');
  s1.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s1.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  assert.throws(() => s1.result('UpdateIssue', { issue: { id: issue }, title: 'x' }, { document: newDoc }));

  // 2. UpdateDocument with omitted `a.parent` returning a foreign `parent.id` MUST be rejected!
  const s2 = linearScope(binding, target, 'handoff');
  s2.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s2.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
  assert.throws(() => s2.result('UpdateDocument', { document: { id: docId }, title: 'Moved' }, {
    id: docId, entityName: 'Document', parent: { type: 'Project', id: otherProject }, trashed: false,
  }));

  // 3. UpdateProject returning `trashed: true` MUST be rejected!
  const s3 = linearScope(binding, target, 'handoff');
  s3.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.throws(() => s3.result('UpdateProject', { project: { id: project }, description: 'x' }, { ...newProj, trashed: true }));
});

test('regression(astra-r1 #7): QA comment completeness rejects nested comments.select.body grep/limit/offset and replies truncation on both tester and parent reads', () => {
  const linear = 'mcp__linear__';
  const launch = { id: 'launch-r1-7', mainVideo: '/tmp/pass/recording.cast' };
  const body = 'QA report ' + launch.id;
  const c1 = '00000000-0000-4000-a000-000000000971';
  const attId = '00000000-0000-4000-a000-000000000972';
  const assetUrl = 'https://uploads.linear.app/sample/recording.cast';
  const qaTarget = { ...target, issue: task.id, issueId: issue };
  const newIssue = {
    id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url,
    project: { id: project }, team: { id: team }, trashed: false,
  };
  const badCommentSelectors = [
    { select: { body: { grep: 'report' } } },
    { select: { body: { limit: 1 } } },
    { select: { body: { offset: 5 } } },
    { select: { id: true } },
    { select: { body: true, replies: { limit: 1 } } },
    { select: { body: true, replies: { select: { body: { grep: 'x' } } } } },
  ];
  for (const badComments of badCommentSelectors) {
    const s = linearScope(binding, qaTarget, 'qa', launch, () => body);
    assert.throws(() => s.result('RetrieveEntities', {
      entities: [{ type: 'Issue', id: issue }],
      selectByType: { Issue: { attachments: true, comments: badComments } },
    }, {
      entities: [{ ...newIssue, attachments: [], comments: { page: { offset: 0, hasMore: false, totalCount: 0 }, items: [] } }],
    }), /неполная страница комментариев/, JSON.stringify(badComments));
  }
});

test('regression(astra-r2 #5): title-only UpdateDocument rejects parent:null and silent Issue reparenting, allows explicit move, and UpdateIssue rejects ambiguous {issue,document} wrapper', () => {
  const docId = '00000000-0000-4000-a000-000000000575';
  const docUrl = 'https://linear.app/test-space/document/r2-5';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };

  const s = linearScope(binding, target, 'handoff');
  s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });

  // 1. Title-only UpdateDocument returning parent: null MUST throw.
  assert.throws(() => s.result('UpdateDocument', { document: { id: docId }, title: 'Detached' }, {
    id: docId, entityName: 'Document', url: docUrl, parent: null, trashed: false,
  }));

  // 2. Title-only UpdateDocument silently reparented to a same-project Issue MUST throw.
  assert.throws(() => s.result('UpdateDocument', { document: { id: docId }, title: 'Silent move' }, {
    id: docId, entityName: 'Document', url: docUrl, parent: { type: 'Issue', id: issue }, trashed: false,
  }));

  // 3. Title-only UpdateDocument keeping its original Project parent passes.
  assert.doesNotThrow(() => s.result('UpdateDocument', { document: { id: docId }, title: 'Same parent' }, {
    id: docId, entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false,
  }));

  // 4. Explicit move UpdateDocument({ document, parent: { type: 'Issue', id: issue } }) updates tracked parent.
  assert.doesNotThrow(() => s.check('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }));
  assert.doesNotThrow(() => s.result('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }, {
    id: docId, entityName: 'Document', url: docUrl, parent: { type: 'Issue', id: issue }, trashed: false,
  }));
  // After explicit move to Issue, a follow-up title-only edit keeps Issue parent and rejects silent move back to Project.
  assert.doesNotThrow(() => s.result('UpdateDocument', { document: { id: docId }, title: 'Still on issue' }, {
    id: docId, entityName: 'Document', url: docUrl, parent: { type: 'Issue', id: issue }, trashed: false,
  }));
  assert.throws(() => s.result('UpdateDocument', { document: { id: docId }, title: 'Silent revert' }, {
    id: docId, entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false,
  }));

  // 5. UpdateIssue returning ambiguous `{ issue, document }` wrapper MUST throw.
  assert.throws(() => s.result('UpdateIssue', { issue: { id: issue }, title: 'Ambiguous' }, {
    issue: newIssue,
    document: newDoc,
  }));
});

test('regression(astra-r3 #5): UpdateDocument rejects parentDocument:null and CreateDocument validates container parent and parentDocument independently', () => {
  const docId = '00000000-0000-4000-a000-000000000351';
  const unknownDocId = '00000000-0000-4000-a000-000000000352';
  const docUrl = 'https://linear.app/test-space/document/r3-5';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };

  const s = linearScope(binding, target, 'handoff');
  s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });

  // 1. UpdateDocument({ document: { id: D }, parentDocument: null }) MUST be rejected.
  assert.throws(() => s.check('UpdateDocument', { document: { id: docId }, parentDocument: null }));

  // 2. CreateDocument with only parentDocument (no container parent) MUST be rejected.
  assert.throws(() => s.check('CreateDocument', { parentDocument: { id: docId }, title: 'X' }));

  // 3. Control: CreateDocument with BOTH container parent AND known parentDocument MUST pass.
  assert.doesNotThrow(() => s.check('CreateDocument', { parent: { type: 'Project', id: project }, parentDocument: { id: docId }, title: 'X' }));

  // 4. CreateDocument with valid container parent + unknown parentDocument MUST be rejected.
  assert.throws(() => s.check('CreateDocument', { parent: { type: 'Project', id: project }, parentDocument: { id: unknownDocId }, title: 'X' }));
});

test('regression(astra-r3 Removal 7): issueOnly UpdateIssue rejects parent:null', () => {
  const newIssue = {
    id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url,
    project: null, team: { id: team }, trashed: false,
  };
  const io = linearScope(binding, { issue: task.id, issueId: issue, projectId: null }, 'orchestrator');
  io.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });

  // UpdateIssue({ issue: { id: I }, parent: null }) MUST be rejected.
  assert.throws(() => io.check('UpdateIssue', { issue: { id: issue }, parent: null }));

  // Control: known issue UUID as parent still passes.
  assert.doesNotThrow(() => io.check('UpdateIssue', { issue: { id: issue }, parent: { id: issue } }));
});

test('regression(astra-r3 Extra P1): URL/workspace and project-membership proofs remain mandatory on reads and minimal write results require full read-back', () => {
  const linear = 'mcp__linear__';
  const docId = '00000000-0000-4000-a000-000000000391';
  const otherProj = '00000000-0000-4000-a000-000000000399';
  const docUrl = 'https://linear.app/test-space/document/r3-p1';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  // 1. Project RetrieveEntities without URL MUST be rejected.
  const sProj = linearScope(binding, target, 'handoff');
  assert.throws(() => sProj.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, {
    entities: [{ id: project, type: 'Project', entityName: 'Project', identifier: record.id, teams: [{ id: team }], trashed: false }],
  }));

  // 2. Issue RetrieveEntities without URL MUST be rejected.
  const sIss = linearScope(binding, target, 'handoff');
  sIss.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.throws(() => sIss.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, {
    entities: [{ id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, project: { id: project }, team: { id: team }, trashed: false }],
  }));

  // 3. UpdateIssue returning result without `project` (or only type+UUID): call itself is NOT refused,
  //    but scope stays unready and refuses next write / completion until a full RetrieveEntities confirms project+team+url.
  for (const minimalIssueResult of [
    { type: 'Issue', id: issue, identifier: task.id, team: { id: team }, url: task.url },
    { type: 'Issue', id: issue },
  ]) {
    const s = linearScope(binding, target, 'handoff');
    s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
    s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
    assert.doesNotThrow(() => s.result('UpdateIssue', { issue: { id: issue }, title: 'Renamed' }, minimalIssueResult));
    assert.equal(s.ready(), false, 'UpdateIssue without full proof leaves scope unready');
    assert.throws(() => s.check('PostComment', { body: 'before confirm', target: { type: 'Project', id: project } }), /Перечитайте созданную задачу/);
    // Full RetrieveEntities read-back confirms membership and unlocks scope without repeating the write.
    assert.doesNotThrow(() => s.result('RetrieveEntities', {
      entities: [{ type: 'Issue', id: issue }],
      selectByType: { Issue: { project: true, team: true, url: true } },
    }, { entities: [newIssue] }));
    assert.equal(s.ready(), true);
    assert.doesNotThrow(() => s.check('PostComment', { body: 'after confirm', target: { type: 'Project', id: project } }));
  }

  // If the follow-up read-back for a pending UpdateIssue reveals a foreign project, it MUST throw!
  const sForeign = linearScope(binding, target, 'handoff');
  sForeign.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  sForeign.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  sForeign.result('UpdateIssue', { issue: { id: issue }, title: 'Moved' }, { type: 'Issue', id: issue });
  assert.throws(() => sForeign.result('RetrieveEntities', { entities: [{ type: 'Issue', id: issue }] }, {
    entities: [{ ...newIssue, project: { id: otherProj } }],
  }));

  // 4. Control: full UpdateIssue and UpdateDocument results with url + membership pass immediately without needing an extra read.
  const sFull = linearScope(binding, target, 'handoff');
  sFull.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  sFull.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  sFull.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
  sFull.result('UpdateIssue', { issue: { id: issue }, title: 'Full' }, newIssue);
  assert.equal(sFull.ready(), true);
  sFull.result('UpdateDocument', { document: { id: docId }, title: 'Full' }, newDoc);
  assert.equal(sFull.ready(), true);
});

test('regression(astra-r4 P1.3): create-mode ListTeams requires query equal to T or Q (rejects unfiltered ListTeams)', () => {
  const other = '00000000-0000-4000-a000-000000000431';
  const teamsResp = { teams: [{ id: team, key: 'Q', type: 'Team' }, { id: other, key: 'X', type: 'Team' }] };

  for (const roleId of ['idea-linear-scout', 'idea']) {
    const s = linearScope(binding, { create: true }, roleId);
    // Unfiltered ListTeams({}) and ListTeams({ select: { private: true } }) MUST be rejected.
    assert.throws(() => s.check('ListTeams', {}), `${roleId} ListTeams({})`);
    assert.throws(() => s.check('ListTeams', { select: { private: true } }), `${roleId} ListTeams({select})`);
    assert.throws(() => s.check('ListTeams', { query: 'OTHER' }), `${roleId} ListTeams(OTHER)`);
    assert.throws(() => s.result('ListTeams', {}, teamsResp), `${roleId} ListTeams({}) result`);

    // Control: ListTeams with query equal to Q or T passes and confirms the team.
    assert.doesNotThrow(() => s.check('ListTeams', { query: 'Q' }), `${roleId} ListTeams(Q)`);
    assert.doesNotThrow(() => s.check('ListTeams', { query: team }), `${roleId} ListTeams(T)`);
    assert.doesNotThrow(() => s.result('ListTeams', { query: 'Q' }, teamsResp), `${roleId} ListTeams(Q) result`);
    assert.equal(s.ready(), true);
  }
});

test('regression(astra-r4 P1.4): write results carrying all required proofs do not enter pending', () => {
  const linear = 'mcp__linear__';
  const docId = '00000000-0000-4000-a000-000000000441';
  const newDocId = '00000000-0000-4000-a000-000000000442';
  const foreignTeam = '00000000-0000-4000-a000-000000000449';
  const docUrl = 'https://linear.app/test-space/document/r4-p14';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  // 1. UpdateIssue -> { type: 'Issue', id: I, identifier: 'Q-1', project: { id: P }, url: U } (no team) -> NO pending!
  const sIss = linearScope(binding, target, 'handoff');
  sIss.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  sIss.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  assert.doesNotThrow(() => sIss.result('UpdateIssue', { issue: { id: issue }, title: 'X' }, {
    type: 'Issue', id: issue, identifier: task.id, project: { id: project }, url: task.url,
  }));
  assert.equal(sIss.ready(), true, 'UpdateIssue with id+identifier+project+url (no team) must NOT enter pending');
  assert.doesNotThrow(() => sIss.check('PostComment', { body: 'next', target: { type: 'Project', id: project } }));
  // Foreign team when present STILL throws immediately!
  assert.throws(() => sIss.result('UpdateIssue', { issue: { id: issue }, title: 'Bad team' }, {
    type: 'Issue', id: issue, identifier: task.id, project: { id: project }, team: { id: foreignTeam }, url: task.url,
  }));

  // 2. CreateDocument and UpdateDocument -> { id: D, type: 'Document', url: U } (no parent) -> NO pending!
  const roleDef = {
    tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'CreateDocument', linear + 'UpdateDocument', linear + 'PostComment'],
    optionalTools: [],
  };
  const rTools = new Set(roleDef.tools);
  const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
  assert.doesNotThrow(() => replay([
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('gd', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }),
    okRes('gd', { entities: [newDoc] }),
    rUse('cd', 'CreateDocument', { title: 'Created', content: '# C', parent: { type: 'Project', id: project } }),
    okRes('cd', { id: newDocId, type: 'Document', url: docUrl }),
    rUse('ud', 'UpdateDocument', { document: { id: docId }, title: 'Updated' }),
    okRes('ud', { id: docId, type: 'Document', url: docUrl }),
    rUse('pc', 'PostComment', { body: 'done', target: { type: 'Project', id: project } }),
    okRes('pc', { id: '00000000-0000-4000-a000-000000000443', body: 'done' }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));
});

test('regression(astra-r4 P1.5): multi-team Project with teams:[T,F] and leadTeam:F passes read and UpdateProject', () => {
  const otherTeam = '00000000-0000-4000-a000-000000000459';
  const multiTeamProj = {
    id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url,
    teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam }, trashed: false,
  };

  // RetrieveEntities + UpdateProject with teams:[T,F] and leadTeam:F MUST pass!
  const sNew = linearScope(binding, target, 'handoff');
  assert.doesNotThrow(() => sNew.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [multiTeamProj] }));
  assert.doesNotThrow(() => sNew.result('UpdateProject', { project: { id: project }, name: 'Renamed' }, multiTeamProj));
  assert.equal(sNew.ready(), true);
  // Outside parent observation with multi-team project + foreign leadTeam also passes.
  assert.doesNotThrow(() => sNew.outside('UpdateProject', { project: { id: project }, name: 'Renamed' }, multiTeamProj));

  // Negative controls: explicit teams:[F] (missing T) on UpdateProject and initial read with only leadTeam:F STILL fail!
  assert.throws(() => sNew.result('UpdateProject', { project: { id: project }, name: 'Bad' }, {
    ...multiTeamProj, teams: [{ id: otherTeam }],
  }));
  const sBadRead = linearScope(binding, target, 'handoff');
  assert.throws(() => sBadRead.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, {
    entities: [{
      id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url,
      leadTeam: { id: otherTeam }, trashed: false,
    }],
  }));
});

test('regression(astra-r4 P1.6): RetrieveEntities Document showing Project parent cannot clear pending Issue-parent move', () => {
  const docId = '00000000-0000-4000-a000-000000000461';
  const docUrl = 'https://linear.app/test-space/document/r4-p16';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };

  const s = linearScope(binding, target, 'handoff');
  s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
  s.result('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }, { type: 'Document', id: docId });
  assert.equal(s.ready(), false);
  assert.throws(() => s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] }));
  assert.equal(s.ready(), false, 'RetrieveEntities with Project parent must NOT clear pending Issue move');
});

test('regression(astra-r5 P1.5): confirmed multi-team project rename returning leadTeam:F without teams passes in both result and outside', () => {
  const otherTeam = '00000000-0000-4000-a000-000000000559';
  const multiTeamProj = {
    id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url,
    teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam }, trashed: false,
  };

  // UpdateProject rename returning { type: 'Project', id: P, identifier, url, leadTeam: { id: F } }
  // without teams MUST pass in both result() and outside()!
  const sNew = linearScope(binding, target, 'handoff');
  sNew.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [multiTeamProj] });
  const renameResp = { type: 'Project', id: project, identifier: record.id, url: record.url, leadTeam: { id: otherTeam } };
  assert.doesNotThrow(() => sNew.result('UpdateProject', { project: { id: project }, name: 'Renamed' }, renameResp));
  assert.equal(sNew.ready(), true);
  assert.doesNotThrow(() => sNew.outside('UpdateProject', { project: { id: project }, name: 'Renamed' }, renameResp));

  // Negative control: explicit teams: [{ id: F }] (missing T) still fails in both result() and outside().
  assert.throws(() => sNew.result('UpdateProject', { project: { id: project }, name: 'Bad' }, { ...renameResp, teams: [{ id: otherTeam }] }));
  assert.throws(() => sNew.outside('UpdateProject', { project: { id: project }, name: 'Bad' }, { ...renameResp, teams: [{ id: otherTeam }] }));
});

test('regression(astra-r5 P1.6): RetrieveEntities Document rejects trashed and wrong-type responses before clearing pendingDocuments', () => {
  const docId = '00000000-0000-4000-a000-000000000561';
  const docUrl = 'https://linear.app/test-space/document/r5-p16';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };

  for (const [label, badDoc] of [
    ['trashed', { id: docId, type: 'Document', entityName: 'Document', parent: { type: 'Issue', id: issue }, url: docUrl, trashed: true }],
    ['wrong-type', { id: docId, type: 'Issue', entityName: 'Issue', parent: { type: 'Issue', id: issue }, url: docUrl, trashed: false }],
  ]) {
    const s = linearScope(binding, target, 'handoff');
    s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
    s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
    s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
    s.result('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }, { type: 'Document', id: docId });
    assert.throws(() => s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [badDoc] }), `linearScope ${label}`);
    assert.equal(s.ready(), false, `pending must stay active after ${label}`);
  }
});

test('live default RetrieveEntities shape gives actionable selectByType refusal, and selected shape passes', () => {
  // Real live default RetrieveEntities sample from ~/.mono-agent-workflow/research/linear-new-mcp-tools-20261222.md:
  // contains id, identifier, leadTeam, status, description, trashed — NO url and NO teams.
  const liveTeam = '801d9954-5226-41a1-af36-0f0969eef1dd';
  const liveProject = '7fe3fef2-1c63-45d6-a8b5-8c954172eba0';
  const liveBinding = { teamId: liveTeam, teamKey: 'MDEV', workspace: 'darkdepot' };
  const liveTarget = { project: 'P-MDEV-428', projectId: liveProject };
  const liveDefaultSample = {
    id: liveProject,
    type: 'Project',
    createdAt: '2026-12-21T15:56:09.617Z',
    name: 'E2E-1 Запись к мастеру: таблица прогонов (Node CLI)',
    identifier: 'P-MDEV-428',
    description: '…',
    color: '#26b5ce',
    status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
    priority: 'No priority',
    initiatives: [],
    labels: [],
    lead: { id: 'c7fe3bbe-0000-4000-a000-000000000001', name: 'Owner' },
    leadTeam: { id: liveTeam, name: 'Mono Dev', key: 'MDEV' },
    trashed: false,
    progressRatio: 0,
    entityName: 'Project',
  };

  // 1. Live default Project response without selectByType -> actionable refusal naming selectByType.Project.url/teams!
  const sDefault = linearScope(liveBinding, liveTarget, 'handoff');
  assert.throws(
    () => sDefault.result('RetrieveEntities', { entities: [{ type: 'Project', id: 'P-MDEV-428' }] }, { entities: [liveDefaultSample] }),
    /selectByType\.Project\.url\/teams/,
  );

  // 2. Selected Project response with url + teams -> passes and unlocks writes!
  const liveSelected = {
    ...liveDefaultSample,
    url: 'https://linear.app/darkdepot/project/e2e-1-p-mdev-428',
    teams: [{ id: liveTeam, name: 'Mono Dev', key: 'MDEV' }],
  };
  const sSelected = linearScope(liveBinding, liveTarget, 'handoff');
  assert.doesNotThrow(() => sSelected.result('RetrieveEntities', {
    entities: [{ type: 'Project', id: 'P-MDEV-428' }],
    selectByType: { Project: { identifier: true, url: true, teams: true, leadTeam: true } },
  }, { entities: [liveSelected] }));
  assert.equal(sSelected.ready(), true);
  assert.doesNotThrow(() => sSelected.check('PostComment', { body: 'ok', target: { type: 'Project', id: liveProject } }));

  // 3. Default Issue response (missing url) -> actionable refusal naming selectByType.Issue.url.
  assert.throws(
    () => sSelected.result('RetrieveEntities', { entities: [{ type: 'Issue', id: 'MDEV-12' }] }, {
      entities: [{ id: issue, type: 'Issue', entityName: 'Issue', identifier: 'MDEV-12', project: { id: liveProject }, team: { id: liveTeam }, trashed: false }],
    }),
    /selectByType\.Issue\.url/,
  );

  // 4. Default Document response (missing url) -> actionable refusal naming selectByType.Document.url.
  const docId = '00000000-0000-4000-a000-000000000601';
  assert.throws(
    () => sSelected.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, {
      entities: [{ id: docId, type: 'Document', entityName: 'Document', title: 'PRD', parent: { type: 'Project', id: liveProject }, trashed: false }],
    }),
    /selectByType\.Document\.url/,
  );
});

test('standalone issue creating mode (mono:issue): RetrieveEntities/ListTeams -> CreateIssue, pending read-back, and targets registration gate', () => {
  const other = '00000000-0000-4000-a000-000000000003';
  const newUuid = '00000000-0000-4000-a000-000000000099';
  const commentId = '00000000-0000-4000-a000-000000000098';
  const replyId = '00000000-0000-4000-a000-000000000097';
  const createTarget = { create: true, projectId: null };
  const scoped = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [], initiativeIds: [] } };

  // 1. Role & target admission matrix.
  for (const denied of ['idea', 'idea-linear-scout', 'handoff', 'qa', 'research', 'discovery', 'tech-evaluation']) {
    assert.throws(() => linearScope(scoped, createTarget, denied), /цель Linear/, `creatingIssue denied for ${denied}`);
  }
  assert.throws(() => linearScope(scoped, { create: true, projectId: null, initiativeId: issue }, 'issue'));
  assert.throws(() => linearScope(scoped, { create: true, projectId: null, issue: 'Q-99' }, 'issue'));
  assert.throws(() => linearScope(scoped, { create: true }, 'issue'));
  assert.throws(() => linearScope(scoped, target, 'issue'));
  assert.throws(() => linearScope(scoped, { issue: 'Q-99', issueId: newUuid, projectId: null }, 'issue'), /цель не зарегистрирована за продуктом/);
  assert.doesNotThrow(() => linearScope(scoped, createTarget, 'issue'));
  assert.doesNotThrow(() => linearScope(scoped, createTarget, 'orchestrator'));

  // 2. RetrieveEntities(Team) & ListTeams -> CreateIssue (including minimal result -> pending) -> RetrieveEntities(Issue UUID) -> PostComment / EditComment / UpdateIssue.
  const newStandalone = {
    id: newUuid, type: 'Issue', entityName: 'Issue', identifier: 'Q-99',
    url: 'https://linear.app/test-space/issue/Q-99',
    title: 'Standalone fix', project: null, team: { id: team }, trashed: false,
  };
  for (const [readTeam, minimalCreateRes] of [
    [s => {
      s.check('RetrieveEntities', { entities: [{ type: 'Team', id: 'Q' }], selectByType: { Team: { key: true, name: true, url: true, retired: true } } });
      s.result('RetrieveEntities', { entities: [{ type: 'Team', id: 'Q' }], selectByType: { Team: { key: true, name: true, url: true, retired: true } } },
        { entities: [{ id: team, key: 'Q', name: 'Q Team', entityName: 'Team' }] });
    }, true],
    [s => {
      assert.throws(() => s.check('ListTeams', {}));
      s.check('ListTeams', { query: 'Q' });
      s.result('ListTeams', { query: 'Q' }, { teams: [{ id: team, key: 'Q', name: 'Q Team' }] });
    }, false],
  ]) {
    const s = linearScope(scoped, createTarget, 'issue');
    assert.throws(() => s.check('CreateIssue', { title: 'Too early', team: { id: team } }), /создание не подтверждено/);
    readTeam(s);

    // Allowed reference reads & status-catalog read work before creation without granting write access.
    assert.doesNotThrow(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: team }],
      selectByType: { Team: { issueStates: true, key: true, name: true } },
    }));
    assert.equal(s.reference('SearchEntities', { entityType: 'Issue', queries: ['fix'] }), true);
    assert.equal(s.reference('RetrieveEntities', { entities: [{ type: 'User', id: 'me' }] }), true);
    assert.equal(s.reference('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }), true);
    s.outside('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] },
      { entities: [{ id: issue, identifier: task.id, url: task.url, entityName: 'Issue', project: null, team: { id: team }, trashed: false }] });

    // CreateIssue rejects foreign team, key-only team, project, and foreign parent/relationships.
    for (const badArgs of [
      { title: 'Wrong team', team: { id: other } },
      { title: 'Key team', team: { key: 'Q' } },
      { title: 'With project', team: { id: team }, project: { id: project } },
      { title: 'With string project', team: { id: team }, project },
      { title: 'With parent', team: { id: team }, parent: { id: issue } },
      { title: 'With relations', team: { id: team }, relationships: [{ isRelatedTo: issue }] },
    ]) {
      assert.throws(() => s.check('CreateIssue', badArgs), /цель Linear|неподтверждённый аргумент/);
    }
    assert.throws(() => s.check('CreateProject', { name: 'Not allowed', teams: [{ id: team }] }), /цель Linear|неподтверждённый аргумент|создание|операция Linear/);

    const createArgs = { title: 'Standalone fix', description: '# Fix', team: { id: team }, delegate: { id: other } };
    s.check('CreateIssue', createArgs);
    assert.throws(() => s.check('CreateIssue', { title: 'Second', team: { id: team } }), /создание не подтверждено или уже начато/);

    // #714 shared unwrapSingleEntity + normalizeIssueEntity reject wrong/ambiguous envelopes, trashed, project, wrong team, observed existing UUID.
    for (const badRes of [
      { document: { id: newUuid, identifier: 'Q-99', entityName: 'Document', team: { id: team } } },
      { issue: { id: newUuid, identifier: 'Q-99', entityName: 'Issue' }, document: { id: other, entityName: 'Document' } },
      { id: newUuid, identifier: 'Q-99', entityName: 'Document', team: { id: team } },
      { id: newUuid, identifier: 'Q-99', entityName: 'Issue', trashed: true, team: { id: team } },
      { id: newUuid, identifier: 'Q-99', entityName: 'Issue', project: { id: project }, team: { id: team } },
      { id: newUuid, identifier: 'Q-99', entityName: 'Issue', team: { id: other } },
      { id: issue, identifier: task.id, entityName: 'Issue', team: { id: team } },
    ]) {
      assert.throws(() => s.result('CreateIssue', createArgs, badRes));
    }
    // A minimal CreateIssue response omitting identifier/url/project/team is ACCEPTED and marked pending until UUID read-back.
    const createResponse = minimalCreateRes
      ? { id: newUuid }
      : { issue: { id: newUuid, identifier: 'Q-99', entityName: 'Issue', team: { id: team } } };
    s.result('CreateIssue', createArgs, createResponse);
    assert.equal(s.ready(), false);

    // Early writes & key-only read-back refused.
    assert.throws(() => s.check('PostComment', { body: 'early', target: { type: 'Issue', id: newUuid } }), /Перечитайте созданную задачу/);
    assert.throws(() => s.check('UpdateIssue', { issue: { id: newUuid }, title: 'early' }), /Перечитайте созданную задачу/);
    assert.throws(() => s.check('RetrieveEntities', { entities: [{ type: 'Issue', id: 'Q-99' }] }));
    assert.throws(() => s.check('RetrieveEntities', { entities: [{ type: 'Issue', id: issue }] }));

    // UUID read-back validates explicit null project, url, team, not trashed, and identifier, with actionable selectByType refusals.
    const readArgs = {
      entities: [{ type: 'Issue', id: newUuid }],
      selectByType: { Issue: { identifier: true, title: true, project: true, team: true, url: true, description: true } },
    };
    s.check('RetrieveEntities', readArgs);
    assert.throws(() => s.result('RetrieveEntities', readArgs, {
      entities: [{ id: newUuid, type: 'Issue', entityName: 'Issue', identifier: 'Q-99', team: { id: team }, trashed: false }],
    }), /selectByType\.Issue\.url\/project/);
    for (const badEntity of [
      { ...newStandalone, project: { id: project } },
      { ...newStandalone, team: { id: other } },
      { ...newStandalone, trashed: true },
      ...(minimalCreateRes ? [] : [{ ...newStandalone, identifier: 'Q-100' }]),
    ]) {
      assert.throws(() => s.result('RetrieveEntities', readArgs, { entities: [badEntity] }));
    }
    s.result('RetrieveEntities', readArgs, { entities: [newStandalone] });
    assert.equal(s.ready(), true);
    assert.deepEqual(s.target(), { issue: 'Q-99', issueId: newUuid, projectId: null });

    // Team issueStates catalog read works after confirm.
    assert.doesNotThrow(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: team }],
      selectByType: { Team: { issueStates: true, key: true, name: true } },
    }));

    // Post read-back: PostComment, EditComment (after reading comments), and UpdateIssue (including minimal result -> pending -> read-back).
    const postArgs = { body: 'Owner approval', target: { type: 'Issue', id: newUuid } };
    s.check('PostComment', postArgs);
    for (const badCommentRes of [
      { document: { id: commentId, body: 'wrong wrapper' } },
      { id: commentId, body: 'ok', parentId: other },
      { id: commentId, body: 'ok', projectId: project },
      { id: commentId, body: 'ok', issueId: other },
      { id: commentId, body: 'ok', trashed: true },
    ]) {
      assert.throws(() => s.result('PostComment', postArgs, badCommentRes));
    }
    s.result('PostComment', postArgs, { comment: { id: commentId, issueId: newUuid, parentId: null, body: 'Owner approval' } });
    // EditComment & reply require reading the comment first.
    assert.throws(() => s.check('EditComment', { comment: { id: commentId }, body: 'before read' }));
    assert.throws(() => s.check('PostComment', { body: 'reply before read', target: { type: 'Comment', id: commentId } }));
    const commentReadArgs = {
      entities: [{ type: 'Issue', id: newUuid }],
      selectByType: { Issue: { identifier: true, project: true, team: true, url: true, comments: true } },
    };
    s.check('RetrieveEntities', commentReadArgs);
    s.result('RetrieveEntities', commentReadArgs, { entities: [{ ...newStandalone, comments: [{ id: commentId, body: 'Owner approval', parentId: null }] }] });
    s.check('EditComment', { comment: { id: commentId }, body: 'Owner approval updated' });
    s.result('EditComment', { comment: { id: commentId }, body: 'Owner approval updated' }, { id: commentId, body: 'Owner approval updated' });
    s.check('PostComment', { body: 'Reply ok', target: { type: 'Comment', id: commentId } });
    s.result('PostComment', { body: 'Reply ok', target: { type: 'Comment', id: commentId } }, { id: replyId, parentId: commentId, body: 'Reply ok' });

    // Minimal UpdateIssue response (missing url/project) enters pending until UUID read-back rather than rejecting the call.
    const updateArgs = { issue: { id: newUuid }, labels: [{ type: 'add', labels: [{ name: 'issue-only' }] }] };
    s.check('UpdateIssue', updateArgs);
    s.result('UpdateIssue', updateArgs, { id: newUuid });
    assert.equal(s.ready(), false);
    assert.throws(() => s.check('PostComment', { body: 'while pending', target: { type: 'Issue', id: newUuid } }), /Перечитайте созданную задачу/);
    s.check('RetrieveEntities', readArgs);
    s.result('RetrieveEntities', readArgs, { entities: [newStandalone] });
    assert.equal(s.ready(), true);

    for (const [op, args] of [
      ['CreateIssue', { title: 'Second', team: { id: team } }],
      ['PostComment', { body: 'foreign', target: { type: 'Issue', id: issue } }],
      ['PostComment', { body: 'project', target: { type: 'Project', id: project } }],
      ['UpdateIssue', { issue: { id: newUuid }, project: { id: project } }],
      ['UpdateIssue', { issue: { id: newUuid }, parent: { id: issue } }],
      ['UpdateIssue', { issue: { id: newUuid }, team: { id: other } }],
      ['UpdateIssue', { issue: { id: issue }, title: 'foreign' }],
    ]) {
      assert.throws(() => s.check(op, args), /цель Linear|неподтверждённый аргумент|создание|операция Linear/, `new post-confirm ${op}`);
    }
  }

  // 4. Post-create registration gate: unregistered standalone issue is refused by all roles; after registration, orchestrator/qa/issue are allowed, handoff stays refused.
  const createdTarget = { issue: 'Q-99', issueId: newUuid, projectId: null };
  for (const role of ['orchestrator', 'qa', 'issue', 'handoff']) {
    assert.throws(() => linearScope(scoped, createdTarget, role), /цель не зарегистрирована за продуктом|цель Linear/, `pre-registration ${role}`);
  }
  const registered = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [newUuid], initiativeIds: [] } };
  for (const role of ['orchestrator', 'qa', 'issue']) {
    const s = linearScope(registered, createdTarget, role);
    s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: 'Q-99' }] }, { entities: [newStandalone] });
    assert.equal(s.assignedIssue(), true);
  }
  assert.throws(() => linearScope(registered, createdTarget, 'handoff'), /цель Linear/);
});

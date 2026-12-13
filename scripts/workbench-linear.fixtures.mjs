import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { verifyReadback } from './workbench-log.mjs';
import { linearScope } from './workbench-linear.mjs';

const team = '5042d156-099a-4bcd-8880-447b1dea2ebe';
const project = '00000000-0000-4000-a000-000000000001';
const issue = '00000000-0000-4000-a000-000000000002';
const record = { id: 'P-MONO-414', uuid: project, url: 'https://linear.app/darkdepot/project/test', teams: [{ id: team }] };
const target = { projectId: project, project: record.id };
const task = { id: 'MONO-1', uuid: issue, url: 'https://linear.app/darkdepot/issue/MONO-1', projectId: project, teamId: team };

function readProject(scope) {
  scope.check('get_project', { query: record.id });
  scope.result('get_project', { query: record.id }, record);
}

test('isolated Linear creation returns a short id and uuid without teams. Only the follow-up read proves the team', () => {
  const trace = fs.readFileSync(new URL('./test-fixtures/skills-records-live/idea-approve/trace.jsonl', import.meta.url), 'utf8');
  const create = trace.trim().split('\n').map(line => JSON.parse(line).payload?.item).find(i => i?.tool === 'save_project');
  const response = JSON.parse(create.result.content[0].text);
  assert.match(response.id, /^P-/);
  assert.match(response.uuid, /^[\da-f-]{36}$/);
  const scope = linearScope({ create: true }, 'idea');
  const args = { addTeams: [team], name: 'test' };
  assert.throws(() => scope.check('save_project', args));
  scope.result('get_team', { query: 'MONO' }, { id: team, key: 'MONO' });
  scope.check('save_project', args);
  scope.result('save_project', args, { id: record.id, uuid: project, url: record.url });
  assert.throws(() => scope.check('save_document', { project }));
  assert.throws(() => scope.check('get_project', { query: record.id }));
  scope.check('get_project', { query: project });
  scope.result('get_project', { query: project }, record);
  scope.check('save_document', { project });
  assert.throws(() => scope.check('save_project', args));
});

test('stage writes require successful reads of each actual parent and reject additional destinations', () => {
  const s = linearScope(target, 'handoff');
  readProject(s);
  const comment = '00000000-0000-4000-a000-000000000003';
  const doc = '00000000-0000-4000-a000-000000000004';
  const other = '00000000-0000-4000-a000-000000000005';
  const accept = [
    ['save_project', { id: project }], ['save_issue', { team, project }], ['create_issue_label', { teamId: team }],
    ['save_document', { project }], ['save_comment', { projectId: project }],
  ];
  const reads = [
    ['get_issue', { id: task.id }, task],
    ['get_document', { id: doc }, { id: doc, project: { id: project }, url: 'https://linear.app/darkdepot/document/doc' }],
    ['list_comments', { issueId: issue }, { comments: [{ id: comment }] }],
  ];
  const dependent = [
    ['save_issue', { id: issue, parentId: issue }], ['save_document', { id: doc }], ['save_document', { issue }],
    ['save_comment', { issueId: issue }], ['save_comment', { documentId: doc }], ['save_comment', { id: comment }],
  ];
  for (const args of dependent) assert.throws(() => s.check(...args));
  for (const args of reads) { s.check(...args); s.result(...args); }
  for (const args of [...accept, ...dependent]) s.check(...args);
  for (const [op, a] of [...accept, ...dependent]) {
    for (const field of Object.keys(a)) assert.throws(() => s.check(op, { ...a, [field]: other }), field);
  }
  for (const [op, a] of [
    ['save_issue', { id: issue, blockedBy: [other] }], ['save_comment', { issueId: issue, projectId: project }],
    ['save_project', { id: project, setTeams: [other] }], ['save_issue', { id: issue, project: null }],
    ['save_comment', { projectId: project, id: comment }], ['save_document', { project, initiative: other }],
    ['save_comment', { issueId: issue, parentId: other }], ['save_document', { id: doc, parentDocument: other }],
    ['create_issue_label', { teamId: team, parent: other }], ['delete_issue', { id: issue }],
  ]) assert.throws(() => s.check(op, a), op);
});

test('reference reads and real label envelopes confer no rights to other parents', () => {
  const s = linearScope(target, 'research');
  readProject(s);
  assert.equal(s.reference('get_project', { query: issue }), true);
  assert.equal(s.reference('list_comments', { projectId: issue }), true);
  s.result('get_document', { id: issue }, { id: issue, project: { id: issue } });
  assert.throws(() => s.check('save_document', { id: issue }));
  assert.throws(() => s.check('save_project', { id: issue }));
  const trace = fs.readFileSync(new URL('./test-fixtures/skills-records-live2/discovery-approve/trace.jsonl', import.meta.url), 'utf8');
  const labels = trace.trim().split('\n').map(l => JSON.parse(l).payload?.item).find(i => i?.tool === 'list_issue_labels');
  const data = JSON.parse(labels.result.content[0].text);
  s.result('list_issue_labels', { team }, data);
  assert.doesNotThrow(() => s.check('create_issue_label', { teamId: team, parent: data.labels[0].id }));
  assert.throws(() => s.check('create_issue_label', { teamId: team, parent: issue }));
});

test('write results must identify the actual saved object and never contradict scope', () => {
  const s = linearScope(target, 'handoff');
  readProject(s);
  for (const [op, args, response] of [
    ['save_project', { id: project }, { ...record, uuid: issue }],
    ['save_issue', { id: issue }, { ...task, projectId: team }],
    ['save_comment', { issueId: issue }, { id: team, issueId: project }],
    ['save_document', { id: issue }, { id: team, url: 'https://linear.app/darkdepot/document/doc' }],
    ['create_attachment_from_upload', { issue }, { id: team, issueId: project }],
    ['save_comment', { issueId: issue }, { success: true }],
  ]) assert.throws(() => s.result(op, args, response), op);
});

test('issue-only assignment permits only the verified team issue including its null project', () => {
  const t = { issue: task.id, issueId: issue, projectId: null };
  for (const role of ['orchestrator', 'qa']) {
    const s = linearScope(t, role);
    assert.equal(s.initial(), 'get_issue');
    assert.throws(() => s.check('save_comment', { issueId: issue }));
    assert.throws(() => s.result('get_issue', { id: task.id }, task));
    for (const id of [task.id, issue]) {
      s.check('get_issue', { id });
      s.result('get_issue', { id }, { ...task, projectId: null, attachments: [] });
    }
    s.result('list_comments', { issueId: issue }, { comments: [], hasNextPage: false });
    s.check('save_comment', { issueId: issue });
    assert.throws(() => s.check('save_comment', { projectId: null }));
    assert.throws(() => s.check('save_project', { id: null }));
    assert.throws(() => s.check('save_issue', { id: project }));
  }
});

test('Idea reads before creation and links only an assigned initiative', () => {
  for (const creating of [true, false]) {
    const s = linearScope({ ...(creating ? { create: true } : target), initiativeId: issue }, 'idea');
    if (creating) s.result('get_team', { query: 'MONO' }, { id: team, key: 'MONO' });
    else readProject(s);
    if (creating) for (const op of ['list_projects', 'get_project', 'get_initiative', 'list_documents']) {
      assert.equal(s.reference(op, { query: 'search' }), true);
    }
    const args = creating ? { name: 'test', addTeams: [team] } : { id: project };
    assert.throws(() => s.check('save_project', { ...args, addInitiatives: [project] }));
    s.check('save_project', { ...args, addInitiatives: [issue] });
  }
});

test('moved parents revoke comment edits, issue links, task and document changes', () => {
  const s = linearScope(target, 'handoff');
  readProject(s);
  const doc = '00000000-0000-4000-a000-000000000004';
  s.result('get_issue', { id: issue }, task);
  assert.throws(() => s.result('save_issue', { id: issue }, { ...task, id: 'MONO-2' }));
  const record = { id: doc, url: 'https://linear.app/darkdepot/document/doc', project: { id: project } };
  s.result('get_document', { id: doc }, record);
  s.result('list_comments', { issueId: issue }, { comments: [{ id: issue }] });
  s.result('list_comments', { documentId: doc }, { comments: [{ id: doc }] });
  s.result('get_issue', { id: issue }, { ...task, projectId: team });
  s.result('get_document', { id: doc }, { ...record, project: { id: team } });
  // A delayed response from the previous project must not restore access.
  s.result('get_document', { id: doc }, record);
  for (const [op, args] of [
    ['save_issue', { id: issue }], ['save_issue', { project, team, parentId: issue }], ['save_document', { id: doc }],
    ['save_comment', { issueId: issue }], ['save_comment', { documentId: doc }],
    ['save_comment', { id: issue }], ['save_comment', { id: doc }],
  ]) assert.throws(() => s.check(op, args));
  assert.throws(() => s.result('create_attachment_from_upload', { issue, assetUrl: 'file' }, { id: doc, url: 'other' }));
});

test('QA scans comments from the first page through each returned cursor before publishing', () => {
  const launch = { id: 'run-1' };
  const s = linearScope({ ...target, issue: task.id, issueId: issue }, 'qa', launch);
  for (const id of [task.id, issue]) s.result('get_issue', { id }, { ...task, attachments: [] });
  const page = (cursor, data) => s.result('list_comments', { issueId: issue, ...(cursor && { cursor }) }, data);
  const empty = { comments: [], hasNextPage: false };
  const first = { comments: [{ id: project, body: 'unrelated' }], hasNextPage: true, cursor: project };
  const save = () => s.check('save_comment', { issueId: issue, body: launch.id });
  assert.throws(() => page(project, empty));
  assert.throws(() => page(null, { ...first, cursor: issue }));
  assert.throws(save);
  assert.doesNotThrow(() => page(null, first));
  assert.throws(save);
  assert.throws(() => page(team, empty));
  page(project, empty);
  save();
  assert.doesNotThrow(() => page(null, first));
  assert.throws(save);
  page(project, { comments: [{ id: issue, body: 'changed ' + launch.id }], hasNextPage: false });
  assert.throws(save);
});

test('top-level comment receipts may explicitly return null without relaxing reply or issue binding', () => {
  const s = linearScope(target, 'handoff');
  readProject(s);
  const top = { projectId: project, body: 'test' };
  const saved = { id: issue, body: top.body, parentId: null, attachments: [], createdAt: '2026-12-13T00:00:00Z',
    updatedAt: '2026-12-13T00:00:00Z', resolvedAt: null, quotedText: null, author: { id: team }, onBehalfOf: null };
  s.check('save_comment', top);
  assert.doesNotThrow(() => s.result('save_comment', top, saved));
  assert.throws(() => s.result('save_comment', top, { ...saved, parentId: team }));
  assert.throws(() => s.result('save_comment', top, { ...saved, issueId: issue }));
  s.result('list_comments', { projectId: project }, { comments: [saved] });
  const edit = { id: issue, body: 'updated' };
  s.check('save_comment', edit);
  s.result('save_comment', edit, { ...saved, body: edit.body });
  assert.throws(() => s.result('save_comment', edit, { ...saved, body: edit.body, parentId: team }));
  const reply = { ...top, parentId: issue };
  s.check('save_comment', reply);
  assert.doesNotThrow(() => s.result('save_comment', reply, { ...saved, id: project, parentId: issue }));
  for (const parentId of [null, team]) assert.throws(() => s.result('save_comment', reply, { ...saved, id: project, parentId }));
});

test('editing a threaded comment must preserve the parent from list_comments', () => {
  const s = linearScope(target, 'handoff');
  readProject(s);
  const thread = { id: issue, parentId: team };
  s.result('list_comments', { projectId: project }, { comments: [thread] });
  const edit = { id: issue, body: 'updated' };
  s.check('save_comment', edit);
  assert.doesNotThrow(() => s.result('save_comment', edit, thread));
  assert.throws(() => s.result('save_comment', edit, { ...thread, parentId: null }));
  assert.throws(() => s.result('save_comment', edit, { ...thread, parentId: project }));
});

test('short QA publication requires fresh comments and resources after the last write', () => {
  const launch = { id: 'launch-id', mainVideo: null };
  const body = 'report ' + launch.id;
  const use = (id, op) => ({ id, type: 'tool_use', name: 'mcp__linear__' + op, input: {} });
  const answer = (id, value) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(value) });
  const comments = [use('c', 'list_comments'), answer('c', { comments: [{ id: issue, body }], hasNextPage: false })];
  const resources = [use('r', 'get_issue'), answer('r', { ...task, attachments: [] })];
  const independent = [...comments, ...resources].map(event => event.type !== 'tool_use' ? event : {
    ...event, input: event.id === 'c' ? { issueId: issue } : { id: issue }, tools: new Set([event.name]),
  });
  const verify = (events, parent = independent) => verifyReadback(events, { commentId: issue, body }, launch,
    parent, { issueId: issue, issue: task.id });
  for (const missing of [[], independent.slice(0, 2), independent.slice(2)]) {
    assert.throws(() => verify([...comments, ...resources], missing), /независимое/);
  }
  for (const reset of [[], [{ type: 'instruction' }], [use('write', 'save_comment')]]) {
    const prefix = reset.length ? [...resources, ...reset] : [];
    assert.throws(() => verify([...prefix, ...comments]));
    assert.throws(() => verify([...prefix, ...comments, use('r2', 'get_issue'), answer('r2', task)]));
    assert.throws(() => verify([...prefix, ...comments, use('r2', 'get_issue'), answer('r2', { ...task, attachments: [{}] })]));
    assert.doesNotThrow(() => verify([...prefix, ...comments, ...resources]));
    assert.throws(() => verify([...prefix, ...comments, ...resources, use('r3', 'get_issue'), answer('r3', { isError: true })]));
  }
});

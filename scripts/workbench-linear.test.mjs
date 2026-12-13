import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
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

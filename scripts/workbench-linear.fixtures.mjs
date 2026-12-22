import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function readProject(scope) {
  scope.check('get_project', { query: record.id });
  scope.result('get_project', { query: record.id }, record);
}

test('a shared team does not assign its other projects, initiatives or standalone tasks to this product', () => {
  const scoped = { ...binding, targets: { projectIds: [project], standaloneIssueIds: [issue], initiativeIds: [] } };
  const assigned = { ...target, issue: task.id, issueId: issue };
  const other = '00000000-0000-4000-a000-000000000003';
  for (const role of ['orchestrator', 'handoff', 'handoff-linear-scout', 'qa']) {
    const scope = linearScope(scoped, assigned, role);
    if (role !== 'qa') readProject(scope);
    scope.result('get_issue', { id: task.id }, task);
    assert.ok(scope.assignedIssue());
    assert.throws(() => linearScope(scoped, { ...assigned, projectId: other, project: 'P-Q-24' }, role), /targets/);
  }
  for (const role of ['orchestrator', 'qa']) {
    const standalone = { issue: task.id, issueId: issue, projectId: null };
    const scope = linearScope(scoped, standalone, role);
    scope.result('get_issue', { id: task.id }, { ...task, projectId: null });
    assert.ok(scope.assignedIssue());
    assert.throws(() => linearScope(scoped, { ...standalone, issue: 'Q-2', issueId: other }, role), /targets/);
  }
  assert.throws(() => linearScope(scoped, { create: true, initiativeId: other }, 'idea'), /инициатива/);
});

test('isolated Linear creation returns a short id and uuid without teams. Only the follow-up read proves the team', () => {
  const trace = fs.readFileSync(new URL('./test-fixtures/skills-records-live/idea-approve/trace.jsonl', import.meta.url), 'utf8');
  const create = trace.trim().split('\n').map(line => JSON.parse(line).payload?.item).find(i => i?.tool === 'save_project');
  const response = JSON.parse(create.result.content[0].text);
  assert.match(response.id, /^P-/);
  assert.match(response.uuid, /^[\da-f-]{36}$/);
  const scope = linearScope(binding, { create: true }, 'idea');
  const args = { addTeams: [team], name: 'test' };
  assert.throws(() => scope.check('save_project', args));
  scope.result('get_team', { query: 'Q' }, { id: team, key: 'Q' });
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
  const s = linearScope(binding, target, 'handoff');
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
    ['get_document', { id: doc }, { id: doc, project: { id: project }, url: 'https://linear.app/test-space/document/doc' }],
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
  const s = linearScope(binding, target, 'research');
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
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  for (const [op, args, response] of [
    ['save_project', { id: project }, { ...record, uuid: issue }],
    ['save_issue', { id: issue }, { ...task, projectId: team }],
    ['save_comment', { issueId: issue }, { id: team, issueId: project }],
    ['save_document', { id: issue }, { id: team, url: 'https://linear.app/test-space/document/doc' }],
    ['create_attachment_from_upload', { issue }, { id: team, issueId: project }],
    ['save_comment', { issueId: issue }, { success: true }],
  ]) assert.throws(() => s.result(op, args, response), op);
});

test('issue-only assignment permits only the verified team issue including its null project', () => {
  const t = { issue: task.id, issueId: issue, projectId: null };
  for (const role of ['orchestrator', 'qa']) {
    const s = linearScope(binding, t, role);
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
    const s = linearScope(binding, { ...(creating ? { create: true } : target), initiativeId: issue }, 'idea');
    if (creating) s.result('get_team', { query: 'Q' }, { id: team, key: 'Q' });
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
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  const doc = '00000000-0000-4000-a000-000000000004';
  s.result('get_issue', { id: issue }, task);
  assert.throws(() => s.result('save_issue', { id: issue }, { ...task, id: 'Q-2' }));
  const record = { id: doc, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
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

test('MONO-828 parent save_document and save_project revoke conflicting targets without granting permissions', () => {
  const doc = '00000000-0000-4000-a000-000000000004';
  const otherDoc = '00000000-0000-4000-a000-000000000005';
  const unreadDoc = '00000000-0000-4000-a000-000000000006';
  const otherProject = '00000000-0000-4000-a000-000000000007';
  const other = '00000000-0000-4000-a000-000000000008';
  const docRecord = { id: doc, url: 'https://linear.app/test-space/document/doc', project: { id: project } };
  const unreadRecord = { id: unreadDoc, url: 'https://linear.app/test-space/document/unread', project: { id: project } };
  const otherDocRecord = { id: otherDoc, url: 'https://linear.app/test-space/document/other', project: { id: otherProject } };
  const otherProjRecord = { id: 'P-OTHER-1', uuid: otherProject, url: 'https://linear.app/test-space/project/other', teams: [{ id: other }] };

  // Parent save_project / save_document never grants confirmed or document edit rights on their own.
  const fresh = linearScope(binding, target, 'handoff');
  fresh.outside('save_project', { id: project, summary: 'ok' }, { id: record.id, uuid: project, url: record.url });
  assert.equal(fresh.ready(), false);
  readProject(fresh);
  fresh.outside('save_document', { id: unreadDoc, title: 't' }, unreadRecord);
  assert.throws(() => fresh.check('save_document', { id: unreadDoc }));

  // Consistent parent writes and writes to unrelated objects keep existing grants intact.
  const s = linearScope(binding, target, 'handoff');
  readProject(s);
  s.result('get_document', { id: doc }, docRecord);
  s.result('list_comments', { documentId: doc }, { comments: [{ id: doc }] });
  s.verifyParent('save_project', { id: project, summary: 'ok' }, { id: record.id, uuid: project, url: record.url });
  s.verifyParent('save_project', { id: project, summary: 'ok' }, record);
  s.verifyParent('save_project', { id: otherProject, setTeams: [other] }, otherProjRecord);
  s.verifyParent('save_document', { id: doc, title: 'ok' }, docRecord);
  s.verifyParent('save_document', { project: otherProject, title: 'other' }, otherDocRecord);
  s.verifyParent('save_document', { id: otherDoc, title: 'other' }, otherDocRecord);
  s.check('save_document', { id: doc });
  s.check('save_comment', { documentId: doc });
  s.check('save_comment', { id: doc });

  // Conflicting save_project team changes fail outside and verifyParent.
  for (const [args, data] of [
    [{ id: project, summary: 'moved' }, { ...record, teams: [] }],
    [{ id: project, summary: 'moved' }, { ...record, teams: [{ id: other }] }],
    [{ id: project, setTeams: [other] }, { id: record.id, uuid: project, url: record.url }],
    [{ id: project, removeTeams: [team] }, { id: record.id, uuid: project, url: record.url }],
    [{ id: project }, { ...record, url: 'https://linear.app/other/project/demo' }],
  ]) {
    assert.throws(() => s.outside('save_project', args, data));
    assert.throws(() => s.verifyParent('save_project', args, data));
  }

  // Conflicting save_document project move revokes document + comments and fails verifyParent.
  assert.throws(() => s.verifyParent('save_document', { id: doc, project: otherProject },
    { ...docRecord, project: { id: otherProject } }));
  assert.throws(() => s.check('save_document', { id: doc }));
  assert.throws(() => s.check('save_comment', { documentId: doc }));
  assert.throws(() => s.check('save_comment', { id: doc }));
  // Delayed read from the old project cannot restore the revoked document.
  s.result('get_document', { id: doc }, docRecord);
  assert.throws(() => s.check('save_document', { id: doc }));

  // Moving a document created by the helper (even without get_document) also fails verifyParent.
  const creator = linearScope(binding, target, 'handoff');
  readProject(creator);
  creator.check('save_document', { project, title: 'created' });
  creator.result('save_document', { project, title: 'created' }, unreadRecord);
  assert.throws(() => creator.verifyParent('save_document', { id: unreadDoc, project: otherProject },
    { ...unreadRecord, project: { id: otherProject } }));
});

test('QA scans comments from the first page through each returned cursor before publishing', () => {
  const launch = { id: 'run-1' };
  const s = linearScope(binding, { ...target, issue: task.id, issueId: issue }, 'qa', launch);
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
  const s = linearScope(binding, target, 'handoff');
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
  const s = linearScope(binding, target, 'handoff');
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

test('same issue key in two workspaces never grants QA or parent access to the neighboring task', () => {
  const neighbor = { teamKey: 'Q', workspace: 'another', teamId: '00000000-0000-4000-a000-000000000099' };
  for (const owner of [binding, neighbor]) {
    const own = { ...task, teamId: owner.teamId, projectId: null, attachments: [],
      url: 'https://linear.app/' + owner.workspace + '/issue/' + task.id };
    const target = { issue: task.id, issueId: issue, projectId: null };
    for (const role of ['orchestrator', 'qa']) {
      const scope = linearScope(owner, target, role);
      assert.throws(() => scope.check('get_team', { query: owner.teamKey }));
      for (const wrong of [{ teamId: project }, { url: own.url.replace(owner.workspace, 'elsewhere') },
        { id: 'Q-2' }, { uuid: project }, { projectId: project }, { projectId: undefined }])
        assert.throws(() => scope.result('get_issue', { id: task.id }, { ...own, ...wrong }));
      for (const id of [task.id, issue]) {
        scope.check('get_issue', { id });
        scope.result('get_issue', { id }, own);
      }
      scope.result('list_comments', { issueId: issue }, { comments: [], hasNextPage: false });
      scope.check('save_comment', { issueId: issue });
      assert.throws(() => scope.check('save_comment', { issueId: project }));
    }
  }
});

test('only registered Linear identities can authorize creation or a project handoff', () => {
  for (const invalid of [{ teamId: null }, { teamKey: '' }, { workspace: '' }])
    assert.throws(() => linearScope({ ...binding, ...invalid }, { create: true }, 'idea'));
  for (const teamKey of ['Q', 'TEAM2']) {
    const assigned = { ...binding, teamKey };
    const scope = linearScope(assigned, { create: true }, 'idea');
    assert.throws(() => scope.result('get_team', { query: teamKey }, { id: team, key: 'WRONG' }));
    assert.throws(() => scope.result('get_team', { query: teamKey }, { id: issue, key: teamKey }));
    assert.throws(() => scope.check('save_project', { name: 'new', addTeams: [team] }));
    scope.result('get_team', { query: teamKey }, { id: team, key: teamKey });
    scope.check('save_project', { name: 'new', addTeams: [team] });
    const projectRecord = { ...record, id: 'P-' + teamKey + '-42' };
    scope.result('save_project', {}, { id: projectRecord.id, uuid: project, url: record.url });
    assert.throws(() => scope.check('save_comment', { projectId: project }));
    scope.result('get_project', { query: project }, projectRecord);
    scope.check('save_comment', { projectId: project });
    const stage = linearScope(assigned, { projectId: project, project: projectRecord.id }, 'handoff');
    for (const wrong of [{ url: 'https://linear.app/elsewhere/project/demo' }, { teams: [{ id: issue }] },
      { id: 'P-WRONG-42' }, { uuid: team }])
      assert.throws(() => stage.result('get_project', { query: project }, { ...projectRecord, ...wrong }));
    stage.result('get_project', { query: project }, projectRecord);
    stage.check('save_issue', { project, team });
  }
});

test('MONO-933: persisted >50KB list_comments does not brick QA, parent or stage and guides paginated retry', () => {
  const linear = 'mcp__linear__';
  const c1 = '00000000-0000-4000-a000-000000000101';
  const c2 = '00000000-0000-4000-a000-000000000102';
  const reportId = '00000000-0000-4000-a000-000000000103';
  const largeA = 'a'.repeat(28000);
  const largeB = 'b'.repeat(28000);
  const persisted = '<persisted-output>\nOutput too large (56.4KB). Full output saved to: /tmp/tool-results/list.txt\n\nPreview (first 2KB):\n{"comments":[\n</persisted-output>';
  const launch = { id: 'run-933', mainVideo: null };
  const body = 'report ' + launch.id;
  const bundle = { binding, mode: 'work', product: 'sample' };
  const qaTarget = { ...target, issue: task.id, issueId: issue };
  const qaRole = { name: 'mono-sample-wb-' + 'a'.repeat(20) + '-qa',
    tools: ['Read', 'ToolSearch', ...['get_issue', 'list_comments', 'save_comment', 'prepare_attachment_upload', 'create_attachment_from_upload'].map(op => linear + op)], optionalTools: [] };
  const hookBlock = 'PreToolUse:mcp__linear__save_comment hook error: ' +
    diagnostic(qaRole.name, new Error(PERSISTED_COMMENTS_REASON), bundle.product).message;
  const tools = new Set(qaRole.tools);
  const use = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const rawRes = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, ...(is_error && { is_error }) });

  // 1. QA check phase: persisted list_comments does not deadlock completion before publication.
  const qaInit = [
    use('g1', 'get_issue', { id: task.id }), okRes('g1', { ...task, attachments: [] }),
    use('g2', 'get_issue', { id: issue }), okRes('g2', { ...task, attachments: [] }),
  ];
  assert.doesNotThrow(() => replay([...qaInit, use('c0', 'list_comments', { issueId: issue }), rawRes('c0', persisted)],
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }));
  // An actual error wrapping <persisted-output> remains fail-closed.
  assert.throws(() => replay([...qaInit, use('c0', 'list_comments', { issueId: issue }), rawRes('c0', persisted, true)],
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }),
    /не удалось подтвердить чтение QA/);
  // Persisted get_issue remains fail-closed.
  assert.throws(() => replay([...qaInit, use('g3', 'get_issue', { id: issue }), rawRes('g3', persisted)],
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }),
    /не удалось подтвердить чтение QA/);

  // 2. QA publication: persisted list_comments blocks writes with file+limit hint, rejects stale cursor before execution, and recovers with small pages.
  const pubStart = [
    ...qaInit, { type: 'instruction' },
    use('r1', 'get_issue', { id: issue }), okRes('r1', { ...task, attachments: [] }),
    use('big', 'list_comments', { issueId: issue }), rawRes('big', [{ type: 'text', text: persisted }]),
  ];
  assert.throws(() => replay([...pubStart, use('w1', 'save_comment', { issueId: issue, body })],
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body }),
    /сохранён в файл.*limit/u);
  // A save_comment with a timeout, partial text, tampered body, or non-error execution is NEVER excused.
  for (const [id, payload, res] of [
    ['timed-out', { issueId: issue, body }, rawRes('timed-out', 'Request timed out', true)],
    ['partial', { issueId: issue, body }, rawRes('partial', 'PreToolUse hook error: ' + PERSISTED_COMMENTS_REASON, true)],
    ['json-err', { issueId: issue, body }, rawRes('json-err', JSON.stringify({ error: hookBlock }), true)],
    ['tampered', { issueId: issue, body: 'tampered' }, rawRes('tampered', hookBlock, true)],
    ['bypass', { issueId: issue, body }, okRes('bypass', { id: reportId, issueId: issue, body, parentId: null })],
  ]) {
    assert.throws(() => replay([
      ...pubStart,
      use(id, 'save_comment', payload), res,
      use('s1', 'list_comments', { issueId: issue, limit: 1 }), okRes('s1', { comments: [], hasNextPage: false }),
      use('dup', 'save_comment', { issueId: issue, body }),
    ], { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body }),
    /сохранён в файл.*limit/u, id);
  }
  // An exact PreToolUse hook block for persisted comments stays in the append-only transcript and permits paginated recovery.
  const page2Persisted = [
    ...pubStart,
    use('w0', 'save_comment', { issueId: issue, body }), rawRes('w0', hookBlock, true),
    use('p1', 'list_comments', { issueId: issue, limit: 2 }), okRes('p1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    use('p2', 'list_comments', { issueId: issue, limit: 2, cursor: c1 }), rawRes('p2', persisted),
  ];
  assert.throws(() => replay([...page2Persisted, use('bad-cursor', 'list_comments', { issueId: issue, limit: 1, cursor: c1 })],
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body }),
    /сохранён в файл.*без cursor.*limit/u);
  // After the blocked cursor retry (recorded as is_error by the hook), restarting from page 1 with limit: 1 succeeds and allows save_comment.
  const recovered = [
    ...page2Persisted,
    use('bad-cursor', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), rawRes('bad-cursor', 'blocked', true),
    use('s1', 'list_comments', { issueId: issue, limit: 1 }), okRes('s1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    use('s2', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), okRes('s2', { comments: [{ id: c2, body: largeB }], hasNextPage: false }),
    use('w1', 'save_comment', { issueId: issue, body }), okRes('w1', { id: reportId, issueId: issue, body, parentId: null }),
    use('rb1', 'list_comments', { issueId: issue, limit: 1 }), okRes('rb1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    use('rb2', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), okRes('rb2', { comments: [{ id: c2, body: largeB }], hasNextPage: true, cursor: c2 }),
    use('rb3', 'list_comments', { issueId: issue, limit: 1, cursor: c2 }), okRes('rb3', { comments: [{ id: reportId, body, parentId: null }], hasNextPage: false }),
    use('rg', 'get_issue', { id: issue }), okRes('rg', { ...task, attachments: [] }),
  ];
  assert.doesNotThrow(() => replay(recovered,
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }));

  // 3. Uncertain QA write cannot be reconciled by a persisted list_comments,
  // and a blocked stale-cursor retry during reconciliation does not prevent page-1 recovery.
  const uncertainWrite = [
    ...qaInit, { type: 'instruction' },
    use('r1', 'get_issue', { id: issue }), okRes('r1', { ...task, attachments: [] }),
    use('s1', 'list_comments', { issueId: issue, limit: 1 }), okRes('s1', { comments: [], hasNextPage: false }),
    use('w1', 'save_comment', { issueId: issue, body }), rawRes('w1', 'lost'),
    use('rec0', 'list_comments', { issueId: issue }), rawRes('rec0', persisted),
  ];
  assert.throws(() => replay(uncertainWrite,
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }),
    /завершения записи/);
  const uncertainCursorBlocked = [
    ...uncertainWrite,
    use('rec-p1', 'list_comments', { issueId: issue, limit: 2 }), okRes('rec-p1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    use('rec-p2', 'list_comments', { issueId: issue, limit: 2, cursor: c1 }), rawRes('rec-p2', persisted),
    use('rec-bad-cursor', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }),
  ];
  assert.throws(() => replay(uncertainCursorBlocked,
    { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body }),
    /сохранён в файл.*без cursor.*limit/u);
  assert.doesNotThrow(() => replay([
    ...uncertainCursorBlocked, rawRes('rec-bad-cursor', 'blocked', true),
    use('rec-ok1', 'list_comments', { issueId: issue, limit: 1 }), okRes('rec-ok1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    use('rec-ok2', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), okRes('rec-ok2', { comments: [{ id: reportId, body, parentId: null }], hasNextPage: false }),
  ], { target: qaTarget, id: 'qa', role: qaRole, bundle, launch, publicationBody: () => body, complete: true }));

  // 4. Parent (orchestrator) and stage (handoff) survive persisted list_comments without granting unread comment edits.
  const parentTools = new Set([linear + 'get_project', linear + 'get_issue', linear + 'list_comments', linear + 'save_comment']);
  const pUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: parentTools });
  const parentEvents = [
    pUse('gp', 'get_project', { query: record.id }), okRes('gp', record),
    pUse('gi', 'get_issue', { id: task.id }), okRes('gi', task),
    pUse('lc0', 'list_comments', { issueId: issue }), rawRes('lc0', persisted),
    pUse('lc1', 'list_comments', { issueId: issue, limit: 1 }), okRes('lc1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    pUse('lc2', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), okRes('lc2', { comments: [{ id: c2, body: largeB }], hasNextPage: false }),
  ];
  assert.doesNotThrow(() => replay(parentEvents, { target: qaTarget, id: 'orchestrator', read: 'gp', bundle, requireIssue: true, complete: true }));
  // Unread comment id is still refused for editing after persisted list_comments.
  assert.throws(() => replay([
    pUse('gp', 'get_project', { query: record.id }), okRes('gp', record),
    pUse('lc0', 'list_comments', { projectId: project }), rawRes('lc0', persisted),
    pUse('ed', 'save_comment', { id: c1, body: 'edit' }),
  ], { target, id: 'orchestrator', read: 'gp', bundle }));

  const stageRole = { tools: ['ToolSearch', linear + 'get_project', linear + 'list_comments', linear + 'save_comment'], optionalTools: [] };
  const sTools = new Set(stageRole.tools);
  const sUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: sTools });
  const stageEvents = [
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'get_project' }, tools: sTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'get_project' }] },
    sUse('gp', 'get_project', { query: record.id }), okRes('gp', record),
    sUse('lc0', 'list_comments', { projectId: project }), rawRes('lc0', persisted),
    sUse('lc1', 'list_comments', { projectId: project, limit: 1 }), okRes('lc1', { comments: [{ id: c1, body: largeA }], hasNextPage: false }),
  ];
  assert.doesNotThrow(() => replay(stageEvents, { target, id: 'handoff', role: stageRole, bundle, complete: true }));

  // 5. verifyReadback reports persisted list_comments clearly and accepts paginated >50KB read-back.
  const childOnlyPersisted = [
    use('w1', 'save_comment', { issueId: issue, body }), okRes('w1', { id: reportId, issueId: issue, body, parentId: null }),
    use('rb0', 'list_comments', { issueId: issue }), rawRes('rb0', persisted),
    use('rg', 'get_issue', { id: issue }), okRes('rg', { ...task, attachments: [] }),
  ];
  const parentPaginated = [
    pUse('pc0', 'list_comments', { issueId: issue }), rawRes('pc0', persisted),
    pUse('pc1', 'list_comments', { issueId: issue, limit: 1 }), okRes('pc1', { comments: [{ id: c1, body: largeA }], hasNextPage: true, cursor: c1 }),
    pUse('pc2', 'list_comments', { issueId: issue, limit: 1, cursor: c1 }), okRes('pc2', { comments: [{ id: c2, body: largeB }], hasNextPage: true, cursor: c2 }),
    pUse('pc3', 'list_comments', { issueId: issue, limit: 1, cursor: c2 }), okRes('pc3', { comments: [{ id: reportId, body, parentId: null }], hasNextPage: false }),
    pUse('pg', 'get_issue', { id: issue }), okRes('pg', { ...task, attachments: [] }),
  ];
  assert.throws(() => verifyReadback(childOnlyPersisted, { commentId: reportId, body }, launch, parentPaginated, qaTarget),
    /обратного чтения.*сохранён в файл.*limit/u);
  assert.throws(() => verifyReadback(recovered, { commentId: reportId, body }, launch, [
    pUse('pc0', 'list_comments', { issueId: issue }), rawRes('pc0', persisted),
    pUse('pg', 'get_issue', { id: issue }), okRes('pg', { ...task, attachments: [] }),
  ], qaTarget), /независимое.*сохранён в файл.*limit/u);
  assert.doesNotThrow(() => verifyReadback(recovered, { commentId: reportId, body }, launch, parentPaginated, qaTarget));
});

test('MONO-859: failed reference list_comments for neighboring issue Q-2 does not block parentScope while Q-1 failures remain fatal', () => {
  const linear = 'mcp__linear__';
  const q2 = '00000000-0000-4000-a000-000000000202';
  const c2 = '00000000-0000-4000-a000-000000000203';
  const bundle = { binding, mode: 'work' };
  const tools = new Set([linear + 'get_project', linear + 'get_issue', linear + 'list_comments', linear + 'save_comment']);
  const use = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const errRes = id => ({ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Linear error' });

  for (const [qaTarget, base] of [
    [{ ...target, issue: task.id, issueId: issue }, [
      use('gp', 'get_project', { query: record.id }), okRes('gp', record),
      use('gi', 'get_issue', { id: task.id }), okRes('gi', task),
    ]],
    [{ issue: task.id, issueId: issue, projectId: null }, [
      use('gi', 'get_issue', { id: task.id }), okRes('gi', { ...task, projectId: null }),
    ]],
  ]) {
    const read = qaTarget.projectId === null ? 'gi' : 'gp';
    // Neighboring issue Q-2 list_comments fails, then succeeds on retry -> parentScope stays valid for Q-1.
    assert.doesNotThrow(() => replay([
      ...base,
      use('q2-fail', 'list_comments', { issueId: q2 }), errRes('q2-fail'),
      use('q2-ok', 'list_comments', { issueId: q2 }), okRes('q2-ok', { comments: [{ id: c2, body: 'neighbor' }], hasNextPage: false }),
    ], { target: qaTarget, id: 'orchestrator', read, bundle, requireIssue: true, complete: true }));
    // Failed reference list_comments grants no edit rights on Q-2 comments.
    assert.throws(() => replay([
      ...base,
      use('q2-fail', 'list_comments', { issueId: q2 }), errRes('q2-fail'),
      use('q2-edit', 'save_comment', { id: c2, body: 'edit' }),
    ], { target: qaTarget, id: 'orchestrator', read, bundle, requireIssue: true }));
    // Unrecovered list_comments failure on Q-1 itself (by UUID or short key) remains fatal.
    for (const ref of [issue, task.id]) {
      assert.throws(() => replay([
        ...base,
        use('q1-fail', 'list_comments', { issueId: ref }), errRes('q1-fail'),
      ], { target: qaTarget, id: 'orchestrator', read, bundle, requireIssue: true, complete: true }),
      /Linear отказал/, ref);
    }
  }

  // In a project assignment without target.issueId, a failed list_comments by short key for a known project issue Q-1
  // must stay fatal and block save_comment on previously read stale comments.
  assert.throws(() => replay([
    use('gp', 'get_project', { query: record.id }), okRes('gp', record),
    use('gi', 'get_issue', { id: task.id }), okRes('gi', task),
    use('lc-ok', 'list_comments', { issueId: issue }), okRes('lc-ok', { comments: [{ id: c2, body: 'old' }], hasNextPage: false }),
    use('lc-key-fail', 'list_comments', { issueId: task.id }), errRes('lc-key-fail'),
    use('edit-stale', 'save_comment', { id: c2, body: 'edited' }),
  ], { target, id: 'orchestrator', read: 'gp', bundle }), /Linear отказал/);
});

test('MONO-824: ToolSearch permits only get_issue schema while a newly created issue awaits confirmation', () => {
  const linear = 'mcp__linear__';
  const bundle = { binding, mode: 'work' };
  const role = {
    tools: ['Read', 'ToolSearch', ...['get_project', 'get_issue', 'save_issue', 'save_comment', 'save_document', 'list_issues'].map(op => linear + op)],
    optionalTools: [],
  };
  const tools = new Set(role.tools);
  const ts = (id, query) => ({ id, type: 'tool_use', name: 'ToolSearch', input: { query }, tools });
  const tsOk = (id, name) => ({ type: 'tool_result', tool_use_id: id, content: [{ type: 'tool_reference', tool_name: name }] });
  const call = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const created = [
    ts('ts1', 'select:' + linear + 'get_project'), tsOk('ts1', linear + 'get_project'),
    call('gp', 'get_project', { query: record.id }), okRes('gp', record),
    ts('ts2', 'select:' + linear + 'save_issue'), tsOk('ts2', linear + 'save_issue'),
    call('si', 'save_issue', { project, team, title: 'created task' }), okRes('si', task),
  ];

  // After save_issue without preloading get_issue, loading only get_issue and reading by uuid succeeds.
  assert.doesNotThrow(() => replay([
    ...created,
    ts('ts3', 'select:' + linear + 'get_issue'), tsOk('ts3', linear + 'get_issue'),
    call('gi', 'get_issue', { id: issue }), okRes('gi', task),
    call('sc', 'save_comment', { issueId: issue, body: 'confirmed' }), okRes('sc', { id: project, issueId: issue, parentId: null }),
  ], { target, id: 'handoff', role, bundle, complete: true }));

  // Any other ToolSearch while pendingIssues is non-empty is refused (including get_project and compound queries).
  for (const query of [
    'select:' + linear + 'get_project',
    'select:' + linear + 'save_comment',
    'select:' + linear + 'save_issue',
    'select:' + linear + 'list_issues',
    'select:' + linear + 'get_issue,' + linear + 'get_issue',
    'select:' + linear + 'get_issue,' + linear + 'save_comment',
    'select:' + linear + 'get_issue,' + linear + 'get_project',
    'select:mcp__claude_ai_Linear__get_issue',
    'get_issue',
  ]) {
    assert.throws(() => replay([
      ...created,
      ts('ts-bad', query),
    ], { target, id: 'handoff', role, bundle }), /схема|ToolSearch/, query);
  }

  // Failed or empty ToolSearch for get_issue after save_issue is refused.
  for (const badResult of [
    { type: 'tool_result', tool_use_id: 'ts3', is_error: true, content: 'error' },
    { type: 'tool_result', tool_use_id: 'ts3', content: [{ type: 'text', text: 'No matching tools found' }] },
  ]) {
    assert.throws(() => replay([
      ...created,
      ts('ts3', 'select:' + linear + 'get_issue'), badResult,
      call('gi', 'get_issue', { id: issue }), okRes('gi', task),
    ], { target, id: 'handoff', role, bundle }), /нет загрузки инструмента/);
  }

  // Reading a different issue does not clear the pending created issue.
  const otherTask = { id: 'Q-2', uuid: '00000000-0000-4000-a000-000000000099', url: 'https://linear.app/test-space/issue/Q-2', projectId: project, teamId: team };
  assert.throws(() => replay([
    ...created,
    ts('ts3', 'select:' + linear + 'get_issue'), tsOk('ts3', linear + 'get_issue'),
    call('gi-other', 'get_issue', { id: otherTask.uuid }), okRes('gi-other', otherTask),
    call('w2', 'save_comment', { issueId: otherTask.uuid, body: 'early' }),
  ], { target, id: 'handoff', role, bundle }), /Перечитайте созданную задачу/);

  // Premature writes, local tools, and handback remain forbidden until get_issue confirms both id and uuid.
  assert.throws(() => replay([...created, call('w2', 'save_comment', { projectId: project, body: 'early' })],
    { target, id: 'handoff', role, bundle }), /Перечитайте созданную задачу/);
  assert.throws(() => replay([...created, { id: 'rd', type: 'tool_use', name: 'Read', input: {}, tools }],
    { target, id: 'handoff', role, bundle }), /сначала подтвердите цель/);
  assert.throws(() => replay([...created, { id: 'hb', type: 'tool_use', name: 'SubagentHandback', input: { summary: 'done' }, tools }],
    { target, id: 'handoff', role, bundle }), /подтверждения перед возвратом/);
  assert.throws(() => replay([...created, ts('ts3', 'select:' + linear + 'get_issue'), tsOk('ts3', linear + 'get_issue')],
    { target, id: 'handoff', role, bundle, complete: true }), /нет успешного чтения/);

  // Spoofing the issue number or uuid on read-back is refused.
  assert.throws(() => replay([
    ...created,
    ts('ts3', 'select:' + linear + 'get_issue'), tsOk('ts3', linear + 'get_issue'),
    call('gi', 'get_issue', { id: issue }), okRes('gi', { ...task, id: 'Q-99' }),
  ], { target, id: 'handoff', role, bundle }), /цель Linear не совпадает/);
  assert.throws(() => replay([
    ...created,
    ts('ts3', 'select:' + linear + 'get_issue'), tsOk('ts3', linear + 'get_issue'),
    call('gi', 'get_issue', { id: task.id }), okRes('gi', { ...task, uuid: otherTask.uuid }),
  ], { target, id: 'handoff', role, bundle }), /цель Linear не совпадает/);
});

test('MONO-827: verifyReadback accounts for parent list_comments re-reads by issue key and UUID in both orders', () => {
  const linear = 'mcp__linear__';
  const launch = { id: 'launch-827', mainVideo: null };
  const body = 'report ' + launch.id;
  const commentId = '00000000-0000-4000-a000-000000000827';
  const extraId = '00000000-0000-4000-a000-000000000828';
  const q2 = '00000000-0000-4000-a000-000000000829';
  const tools = new Set([linear + 'list_comments', linear + 'get_issue']);
  const call = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const errRes = id => ({ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Linear error' });
  const child = [
    call('c-lc', 'list_comments', { issueId: issue }), okRes('c-lc', { comments: [{ id: commentId, body }], hasNextPage: false }),
    call('c-gi', 'get_issue', { id: issue }), okRes('c-gi', { ...task, attachments: [] }),
  ];
  const parentIssue = [call('p-gi', 'get_issue', { id: issue }), okRes('p-gi', { ...task, attachments: [] })];
  const validPage = { comments: [{ id: commentId, body }], hasNextPage: false };
  const check = parentEvents => verifyReadback(child, { commentId, body }, launch, [...parentIssue, ...parentEvents], { issueId: issue, issue: task.id });

  // Both orders: UUID -> key and key -> UUID.
  for (const [firstRef, secondRef] of [[issue, task.id], [task.id, issue]]) {
    const first = [call('lc-1', 'list_comments', { issueId: firstRef }), okRes('lc-1', validPage)];
    // Consistent re-read passes.
    assert.doesNotThrow(() => check([...first, call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', validPage)]));
    // Deleted, modified, duplicated, threaded, failed, incomplete, or pending re-read stops confirmation.
    for (const bad of [
      [call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', { comments: [], hasNextPage: false })],
      [call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', { comments: [{ id: commentId, body: 'changed ' + launch.id }], hasNextPage: false })],
      [call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', { comments: [{ id: commentId, body }, { id: extraId, body }], hasNextPage: false })],
      [call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', { comments: [{ id: commentId, body, parentId: team }], hasNextPage: false })],
      [call('lc-2', 'list_comments', { issueId: secondRef }), errRes('lc-2')],
      [call('lc-2', 'list_comments', { issueId: secondRef }), okRes('lc-2', { comments: [{ id: commentId, body }], hasNextPage: true, cursor: commentId })],
      [call('lc-2', 'list_comments', { issueId: secondRef })],
    ]) {
      assert.throws(() => check([...first, ...bad]), /независимое|другой родитель/, `${firstRef}->${secondRef}`);
    }
    // Mixing UUID and key mid-pagination is rejected.
    assert.throws(() => check([
      call('p1', 'list_comments', { issueId: firstRef, limit: 1 }), okRes('p1', { comments: [{ id: extraId, body: 'other' }], hasNextPage: true, cursor: extraId }),
      call('p2', 'list_comments', { issueId: secondRef, limit: 1, cursor: extraId }), okRes('p2', validPage),
    ]), /порядок страниц/);
  }

  // Extra target parameter alongside issue key is rejected.
  assert.throws(() => check([
    call('ambig', 'list_comments', { issueId: task.id, projectId: project }), okRes('ambig', validPage),
  ]), /неоднозначная цель/);

  // Other issue reads (by key or UUID) do not affect Q-1 confirmation and cannot confirm Q-1 alone.
  assert.doesNotThrow(() => check([
    call('q1', 'list_comments', { issueId: issue }), okRes('q1', validPage),
    call('q2-key', 'list_comments', { issueId: 'Q-2' }), okRes('q2-key', { comments: [], hasNextPage: false }),
    call('q2-uuid', 'list_comments', { issueId: q2 }), okRes('q2-uuid', { comments: [{ id: commentId, body: 'other' }], hasNextPage: false }),
  ]));
  assert.throws(() => check([
    call('q2-key', 'list_comments', { issueId: 'Q-2' }), okRes('q2-key', validPage),
  ]), /независимое/);
});

test('MONO-830: completed parallel QA reads in an earlier turn do not block confirmation of a clean current turn', () => {
  const linear = 'mcp__linear__';
  const launch = { id: 'launch-830', mainVideo: '/tmp/pass/main.mp4' };
  const body = 'report ' + launch.id;
  const commentId = '00000000-0000-4000-a000-000000000830';
  const attachmentId = '00000000-0000-4000-a000-000000000831';
  const assetUrl = 'https://uploads.linear.app/workspace/main.mp4';
  const attachment = { id: attachmentId, title: 'main.mp4', url: assetUrl + '?sig=1' };
  const tools = new Set([linear + 'list_comments', linear + 'get_issue', linear + 'create_attachment_from_upload']);
  const call = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const validComments = { comments: [{ id: commentId, body }], hasNextPage: false };
  const validIssue = { ...task, attachments: [attachment] };
  const parent = [
    call('p-lc', 'list_comments', { issueId: issue }), okRes('p-lc', validComments),
    call('p-gi', 'get_issue', { id: issue }), okRes('p-gi', validIssue),
  ];
  const currentTurn = [
    { type: 'instruction' },
    call('c-lc', 'list_comments', { issueId: issue }), okRes('c-lc', validComments),
    call('c-gi', 'get_issue', { id: issue }), okRes('c-gi', validIssue),
  ];
  const verify = (events, independent = parent) => verifyReadback(events, { commentId, attachmentId, body },
    launch, independent, { issueId: issue, issue: task.id });

  // Two parallel get_issue and two parallel list_comments in the previous turn completing in either order pass.
  for (const reverse of [false, true]) {
    const r1 = call('r1', 'get_issue', { id: task.id }), r2 = call('r2', 'get_issue', { id: issue });
    const a1 = okRes('r1', task), a2 = okRes('r2', task);
    const l1 = call('l1', 'list_comments', { issueId: issue }), l2 = call('l2', 'list_comments', { issueId: issue });
    const la1 = okRes('l1', { comments: [], hasNextPage: false }), la2 = okRes('l2', { comments: [], hasNextPage: false });
    const prior = [
      { type: 'instruction' },
      r1, r2, ...(reverse ? [a2, a1] : [a1, a2]),
      l1, l2, ...(reverse ? [la2, la1] : [la1, la2]),
      call('up', 'create_attachment_from_upload', { issue, assetUrl, title: 'main.mp4' }),
      okRes('up', { id: attachmentId, url: assetUrl }),
    ];
    assert.doesNotThrow(() => verify([...prior, ...currentTurn]));
    // Asset binding from the earlier turn is still enforced on current-turn read-back.
    assert.throws(() => verify([
      ...prior,
      { type: 'instruction' },
      call('c-lc', 'list_comments', { issueId: issue }), okRes('c-lc', validComments),
      call('c-gi', 'get_issue', { id: issue }), okRes('c-gi', { ...task, attachments: [{ ...attachment, url: 'https://uploads.linear.app/workspace/other.mp4' }] }),
    ]), /нет однозначного обратного чтения/);
    // Earlier-turn reads cannot confirm the current turn when the current turn lacks its own reads.
    assert.throws(() => verify([...prior, { type: 'instruction' }]), /нет однозначного обратного чтения/);
  }

  // An unfinished read from the previous turn (or answered after the turn boundary) still fails.
  assert.throws(() => verify([
    { type: 'instruction' },
    call('r1', 'get_issue', { id: task.id }), call('r2', 'get_issue', { id: issue }), okRes('r1', task),
    ...currentTurn,
  ]), /неоднозначный порядок чтения QA/);
  assert.throws(() => verify([
    { type: 'instruction' },
    call('r1', 'get_issue', { id: task.id }),
    { type: 'instruction' },
    okRes('r1', task),
    call('c-lc', 'list_comments', { issueId: issue }), okRes('c-lc', validComments),
    call('c-gi', 'get_issue', { id: issue }), okRes('c-gi', validIssue),
  ]), /неоднозначный порядок чтения QA/);

  // Parallel reads in the current turn (tester or parent) still fail.
  assert.throws(() => verify([
    { type: 'instruction' },
    call('c-lc', 'list_comments', { issueId: issue }), okRes('c-lc', validComments),
    call('g1', 'get_issue', { id: issue }), call('g2', 'get_issue', { id: issue }),
    okRes('g1', validIssue), okRes('g2', validIssue),
  ]), /неоднозначный порядок чтения QA/);
  assert.throws(() => verify(currentTurn, [
    call('p-lc', 'list_comments', { issueId: issue }), okRes('p-lc', validComments),
    call('p1', 'get_issue', { id: issue }), call('p2', 'get_issue', { id: task.id }),
    okRes('p1', validIssue), okRes('p2', validIssue),
  ]), /неоднозначный порядок чтения QA/);
});

test('MONO-826: contradictory parent list_comments stops QA video upload preparation, PUT and attach while allowing missing video on valid report', () => {
  const launch = { id: 'launch-826', mainVideo: '/tmp/pass/recording.cast' };
  const body = 'report ' + launch.id;
  const c1 = '00000000-0000-4000-a000-000000000821';
  const c2 = '00000000-0000-4000-a000-000000000822';
  const assetUrl = 'https://uploads.linear.app/sample/recording.cast';
  const uploadRequest = { method: 'PUT', url: 'https://storage.googleapis.com/uploads.linear.app/sample/recording.cast?sig=1', headers: { 'Content-Type': 'application/x-asciicast' } };
  const prepared = { issueId: issue, assetUrl, uploadRequest, finalize: { tool: 'create_attachment_from_upload', input: { issue, assetUrl, title: 'recording.cast' } } };
  const qaTarget = { ...target, issue: task.id, issueId: issue };
  const prepArgs = { issue, filename: 'recording.cast', contentType: 'application/x-asciicast', size: 12 };
  const attachArgs = { issue, assetUrl, title: 'recording.cast' };

  function makeScope(testerComments = []) {
    const s = linearScope(binding, qaTarget, 'qa', launch, () => body);
    s.result('get_issue', { id: task.id }, { ...task, attachments: [] });
    s.result('get_issue', { id: issue }, { ...task, attachments: [] });
    s.result('list_comments', { issueId: issue }, { comments: testerComments, hasNextPage: false });
    return s;
  }

  // Contradictory parent observations block prepare, PUT (checkUpload), and create_attachment_from_upload.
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
    // 1. Conflict observed before prepare_attachment_upload.
    const s1 = makeScope(testerComments);
    for (const comments of parentPages) s1.outside('list_comments', { issueId: issue }, { comments, hasNextPage: false });
    assert.throws(() => s1.check('prepare_attachment_upload', prepArgs), /неоднозначный или изменённый отчёт QA/, label + ' (prepare)');

    // 2. Conflict observed between prepare and Bash PUT / create_attachment_from_upload.
    const s2 = makeScope(testerComments);
    s2.check('prepare_attachment_upload', prepArgs);
    s2.result('prepare_attachment_upload', prepArgs, prepared);
    for (const comments of parentPages) s2.outside('list_comments', { issueId: task.id }, { comments, hasNextPage: false });
    assert.throws(() => s2.checkUpload('recording.cast'), /неоднозначный или изменённый отчёт QA/, label + ' (put)');
    assert.throws(() => s2.check('create_attachment_from_upload', attachArgs), /неоднозначный или изменённый отчёт QA/, label + ' (attach)');
  }

  // Control: parent sees the exact single valid report while video is still missing -> upload succeeds, duplicate comment still blocked.
  for (const testerComments of [[], [{ id: c1, body }]]) {
    const s = makeScope(testerComments);
    s.outside('list_comments', { issueId: issue }, { comments: [{ id: c1, body, parentId: null }], hasNextPage: false });
    assert.throws(() => s.check('save_comment', { issueId: issue, body }), /уже опубликован/);
    assert.doesNotThrow(() => s.check('prepare_attachment_upload', prepArgs));
    s.result('prepare_attachment_upload', prepArgs, prepared);
    assert.doesNotThrow(() => s.checkUpload('recording.cast'));
    assert.doesNotThrow(() => s.check('create_attachment_from_upload', attachArgs));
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

test('mixed Linear MCP tool sets: old read + new write and new read + old write both work cleanly', () => {
  const docId = '00000000-0000-4000-a000-000000000070';
  const commentId = '00000000-0000-4000-a000-000000000071';
  const newProj = {
    id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url,
    teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false,
  };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: 'https://linear.app/test-space/document/mixed', parent: { type: 'Project', id: project } };

  // Direction 1: old read (get_project) -> new writes (PostComment, CreateDocument, UpdateProject).
  const s1 = linearScope(binding, target, 'handoff');
  readProject(s1);
  s1.check('PostComment', { body: 'mixed comment', target: { type: 'Project', id: project } });
  s1.result('PostComment', { body: 'mixed comment', target: { type: 'Project', id: project } }, { id: commentId, body: 'mixed comment' });
  s1.check('CreateDocument', { title: 'Mixed Doc', content: '# Mixed', parent: { type: 'Project', id: project } });
  s1.result('CreateDocument', { title: 'Mixed Doc', content: '# Mixed', parent: { type: 'Project', id: project } }, newDoc);
  s1.check('UpdateProject', { project: { id: project }, content: [{ type: 'replace', value: '# Body' }] });
  s1.result('UpdateProject', { project: { id: project }, content: [{ type: 'replace', value: '# Body' }] }, newProj);

  // Direction 2: new read (RetrieveEntities) -> old writes (save_comment, save_document, save_project).
  const s2 = linearScope(binding, target, 'handoff');
  s2.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  s2.check('save_comment', { projectId: project, body: 'old write after new read' });
  s2.result('save_comment', { projectId: project, body: 'old write after new read' }, { id: commentId, body: 'old write after new read' });
  s2.check('save_document', { project, title: 'Old Doc', content: '# Old' });
  s2.result('save_document', { project, title: 'Old Doc', content: '# Old' }, { id: docId, url: 'https://linear.app/test-space/document/old', project: { id: project } });
  s2.check('save_project', { id: project, description: '# Old update' });
  s2.result('save_project', { id: project, description: '# Old update' }, record);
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

test('regression(astra-r1 #6): generic RetrieveEntities, SearchEntities, and UpdateIssue enforce per-role entity types and parity with old tool lists', () => {
  const otherId = '00000000-0000-4000-a000-000000000088';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };

  // 1. Handoff after project confirmation cannot read Notification/User via RetrieveEntities or SearchEntities (incl. Combined),
  //    while keeping exact parity for Team status catalog, IssueLabel, and full save_issue-equivalent fields on UpdateIssue.
  const h = linearScope(binding, target, 'handoff');
  h.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  h.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  assert.throws(() => h.check('RetrieveEntities', { entities: [{ type: 'Notification', id: otherId }] }));
  assert.throws(() => h.check('RetrieveEntities', { entities: [{ type: 'User', id: otherId }] }));
  assert.throws(() => h.check('SearchEntities', { entityType: 'Notification', queries: ['x'] }));
  assert.throws(() => h.check('SearchEntities', { entityType: 'Combined', queries: ['x'] }));
  assert.throws(() => h.check('SearchEntities', { entityType: 'User', queries: ['x'] }));
  // Team status catalog (issueStates) matches list_issue_statuses parity (including foreign team); bare Team read and Team search stay rejected.
  assert.doesNotThrow(() => h.check('RetrieveEntities', { entities: [{ type: 'Team', id: otherId }], selectByType: { Team: { issueStates: true } } }));
  assert.throws(() => h.check('RetrieveEntities', { entities: [{ type: 'Team', id: team }] }));
  assert.throws(() => h.check('SearchEntities', { entityType: 'Team', queries: ['Q'] }));
  assert.doesNotThrow(() => h.check('RetrieveEntities', { entities: [{ type: 'IssueLabel', id: otherId }] }));
  assert.doesNotThrow(() => h.check('SearchEntities', { entityType: 'IssueLabel', queries: ['bug'] }));
  // UpdateIssue accepts the full save_issue-equivalent field set (title, labels, estimate, assignee, state, description).
  assert.doesNotThrow(() => h.check('UpdateIssue', {
    issue: { id: issue }, title: 'Updated', state: { id: 's1' }, assignee: { id: otherId },
    labels: ['l1'], estimate: 3, description: [{ type: 'replace', value: 'ok' }],
  }));

  // 2. QA role cannot RetrieveEntities(Project/Notification), SearchEntities, or UpdateIssue.
  const qa = linearScope(binding, { ...target, issue: task.id, issueId: issue }, 'qa');
  qa.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  assert.throws(() => qa.check('RetrieveEntities', { entities: [{ type: 'Project', id: project }] }));
  assert.throws(() => qa.check('RetrieveEntities', { entities: [{ type: 'Notification', id: otherId }] }));
  assert.throws(() => qa.check('SearchEntities', { entityType: 'Issue', queries: ['Q-1'] }));
  assert.throws(() => qa.check('UpdateIssue', { issue: { id: issue }, state: { id: 's1' } }));

  // 3. Scout role stays strictly read-only and blocked from Notification; idea-linear-scout allows ListTeams only while creating.
  const scout = linearScope(binding, target, 'handoff-linear-scout');
  scout.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.throws(() => scout.check('RetrieveEntities', { entities: [{ type: 'Notification', id: otherId }] }));
  assert.throws(() => scout.check('PostComment', { body: 'no', target: { type: 'Project', id: project } }));
  const ideaScoutCreate = linearScope(binding, { create: true }, 'idea-linear-scout');
  assert.doesNotThrow(() => ideaScoutCreate.check('ListTeams', { query: 'Q' }));
  const ideaScoutWork = linearScope(binding, target, 'idea-linear-scout');
  ideaScoutWork.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.throws(() => ideaScoutWork.check('ListTeams', { query: 'Q' }));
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

  // verifyReadback must reject nested body.grep / replies truncation / trashed Issue on BOTH tester and parent reads.
  const tools = new Set([linear + 'RetrieveEntities', linear + 'CreateAttachmentFromUpload']);
  const call = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools });
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });
  const attachArgs = { issue: { id: issue }, assetUrl, title: 'recording.cast' };
  const cleanReadInput = { entities: [{ type: 'Issue', id: issue }], selectByType: { Issue: { attachments: true, comments: true } } };
  const grepReadInput = { entities: [{ type: 'Issue', id: issue }], selectByType: { Issue: { attachments: true, comments: { select: { body: { grep: 'QA' } } } } } };
  const replyTruncInput = { entities: [{ type: 'Issue', id: issue }], selectByType: { Issue: { attachments: true, comments: { select: { body: true, replies: { limit: 1 } } } } } };
  const readPayload = {
    entities: [{
      ...newIssue,
      attachments: [{ id: attId, title: 'recording.cast', url: assetUrl }],
      comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: c1, body }] },
    }],
  };
  const trashedPayload = {
    entities: [{ ...readPayload.entities[0], trashed: true }],
  };
  const makeTester = (readIn, payload) => [
    { type: 'instruction' },
    call('up', 'CreateAttachmentFromUpload', attachArgs), okRes('up', { id: attId, url: assetUrl }),
    call('re', 'RetrieveEntities', readIn), okRes('re', payload),
  ];
  const makeParent = (readIn, payload) => [call('p-re', 'RetrieveEntities', readIn), okRes('p-re', payload)];

  // Tester grep-filtered body -> rejected.
  assert.throws(() => verifyReadback(makeTester(grepReadInput, readPayload), { commentId: c1, attachmentId: attId, body }, launch, makeParent(cleanReadInput, readPayload), qaTarget));
  // Parent grep-filtered body -> rejected.
  assert.throws(() => verifyReadback(makeTester(cleanReadInput, readPayload), { commentId: c1, attachmentId: attId, body }, launch, makeParent(grepReadInput, readPayload), qaTarget));
  // Parent truncated replies -> rejected.
  assert.throws(() => verifyReadback(makeTester(cleanReadInput, readPayload), { commentId: c1, attachmentId: attId, body }, launch, makeParent(replyTruncInput, readPayload), qaTarget));
  // Parent trashed Issue -> rejected.
  assert.throws(() => verifyReadback(makeTester(cleanReadInput, readPayload), { commentId: c1, attachmentId: attId, body }, launch, makeParent(cleanReadInput, trashedPayload), qaTarget));
  // Clean reads on both -> passes.
  assert.doesNotThrow(() => verifyReadback(makeTester(cleanReadInput, readPayload), { commentId: c1, attachmentId: attId, body }, launch, makeParent(cleanReadInput, readPayload), qaTarget));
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

  // 4. Explicit move UpdateDocument({ document, parent: { type: 'Issue', id: issue } }) matches old save_document parity and updates tracked parent.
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

test('regression(astra-r2 #6): Notification read parity for orchestrator while stage and scout reject Notification via replay without reference bypass', () => {
  const linear = 'mcp__linear__';
  const notifId = '00000000-0000-4000-a000-000000000601';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  // 1. Orchestrator matches old d24d252e get_notifications parity before and after confirmation.
  const orch = linearScope(binding, target, 'orchestrator');
  assert.equal(orch.reference('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }), true);
  assert.doesNotThrow(() => orch.check('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }));
  orch.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.doesNotThrow(() => orch.check('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }));
  const orchTools = new Set([linear + 'RetrieveEntities']);
  const oUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: orchTools });
  assert.doesNotThrow(() => replay([
    oUse('n0', 'RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }),
    okRes('n0', { entities: [{ id: notifId, entityName: 'Notification' }] }),
    oUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
  ], { target, id: 'orchestrator', read: 'gp', bundle, complete: true }));

  // 2. Stage (handoff) and scout (handoff-linear-scout) MUST NOT bypass via reference -> outside before OR after confirmation.
  for (const roleId of ['handoff', 'handoff-linear-scout']) {
    const scope = linearScope(binding, target, roleId);
    assert.equal(scope.reference('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }), false, `${roleId} before confirm`);
    assert.equal(scope.reference('SearchEntities', { entityType: 'Notification', queries: ['x'] }), false, `${roleId} search before confirm`);
    assert.throws(() => scope.check('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }));
    scope.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
    assert.equal(scope.reference('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }), false, `${roleId} after confirm`);
    assert.equal(scope.reference('SearchEntities', { entityType: 'Notification', queries: ['x'] }), false, `${roleId} search after confirm`);
    assert.throws(() => scope.check('RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }));

    const roleDef = { tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'SearchEntities'], optionalTools: [] };
    const rTools = new Set(roleDef.tools);
    const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
    // Pre-confirmation Notification call in replay() MUST throw instead of sliding into reference -> outside.
    assert.throws(() => replay([
      { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
      { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
      rUse('n0', 'RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }),
      okRes('n0', { entities: [{ id: notifId, entityName: 'Notification' }] }),
      rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
      okRes('gp', { entities: [newProj] }),
    ], { target, id: roleId, role: roleDef, bundle }), /не разрешён|цель/u, `${roleId} replay pre-confirm`);
    // Post-confirmation Notification call in replay() MUST also throw.
    assert.throws(() => replay([
      { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
      { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
      rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
      okRes('gp', { entities: [newProj] }),
      rUse('n1', 'RetrieveEntities', { entities: [{ type: 'Notification', id: notifId }] }),
      okRes('n1', { entities: [{ id: notifId, entityName: 'Notification' }] }),
    ], { target, id: roleId, role: roleDef, bundle }), /не разрешён/u, `${roleId} replay post-confirm`);
  }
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

  // 1. UpdateDocument({ document: { id: D }, parentDocument: null }) MUST be rejected (matching main save_document parentDocument: null).
  assert.throws(() => s.check('save_document', { id: docId, parentDocument: null }));
  assert.throws(() => s.check('UpdateDocument', { document: { id: docId }, parentDocument: null }));

  // 2. CreateDocument with only parentDocument (no container parent) MUST be rejected (matching main save_document({ parentDocument: D, title: 'X' })).
  assert.throws(() => s.check('save_document', { parentDocument: docId, title: 'X' }));
  assert.throws(() => s.check('CreateDocument', { parentDocument: { id: docId }, title: 'X' }));

  // 3. Control: CreateDocument with BOTH container parent AND known parentDocument MUST pass (matching main save_document({ project: P, parentDocument: D, title: 'X' })).
  assert.doesNotThrow(() => s.check('save_document', { project, parentDocument: docId, title: 'X' }));
  assert.doesNotThrow(() => s.check('CreateDocument', { parent: { type: 'Project', id: project }, parentDocument: { id: docId }, title: 'X' }));

  // 4. CreateDocument with valid container parent + unknown parentDocument MUST be rejected.
  assert.throws(() => s.check('CreateDocument', { parent: { type: 'Project', id: project }, parentDocument: { id: unknownDocId }, title: 'X' }));
});

test('regression(astra-r3 Removal 4): Team read vs issue-status catalog parity on stages and scouts (both linearScope and replay)', () => {
  const linear = 'mcp__linear__';
  const foreignTeam = '00000000-0000-4000-a000-000000000341';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  for (const roleId of ['handoff', 'handoff-linear-scout']) {
    const s = linearScope(binding, target, roleId);
    s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });

    // Astra input 1 (wider on previous HEAD): RetrieveEntities(Team T, selectByType: { Team: { private: true } }) MUST be rejected.
    assert.throws(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: team }],
      selectByType: { Team: { private: true } },
    }), /не разрешён/u, `${roleId} Team private field rejected`);
    // Bare Team read (default summary) is also rejected after confirmation.
    assert.throws(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: team }],
    }), /не разрешён/u, `${roleId} bare Team read rejected`);

    // Astra input 2 (stricter on previous HEAD) + control: status catalog read for foreign team F passes, matching main list_issue_statuses({ team: F }).
    assert.doesNotThrow(() => s.check('list_issue_statuses', { team: foreignTeam }), `${roleId} old list_issue_statuses(F)`);
    assert.doesNotThrow(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: foreignTeam }],
      selectByType: { Team: { issueStates: true } },
    }), `${roleId} new Team issueStates(F)`);
    assert.doesNotThrow(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: foreignTeam }],
      selectByType: { Team: { issueStates: true, key: true, name: true } },
    }), `${roleId} new Team issueStates+key+name(F)`);
  }

  // Verify via replay() for handoff-linear-scout as well (no reference bypass for Team private: true).
  const roleDef = { tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'list_issue_statuses'], optionalTools: [] };
  const rTools = new Set(roleDef.tools);
  const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
  assert.throws(() => replay([
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('tm', 'RetrieveEntities', { entities: [{ type: 'Team', id: team }], selectByType: { Team: { private: true } } }),
    okRes('tm', { entities: [{ id: team, entityName: 'Team', private: true }] }),
  ], { target, id: 'handoff-linear-scout', role: roleDef, bundle }), /не разрешён/u);

  assert.doesNotThrow(() => replay([
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('st', 'RetrieveEntities', { entities: [{ type: 'Team', id: foreignTeam }], selectByType: { Team: { issueStates: true } } }),
    okRes('st', { entities: [{ id: foreignTeam, entityName: 'Team', issueStates: [{ id: 's1', name: 'Todo' }] }] }),
  ], { target, id: 'handoff-linear-scout', role: roleDef, bundle, complete: true }));
});

test('regression(astra-r3 Removal 6): design-paper-linear-scout resolves as scout, scouts reject Team search, and idea rejects Team/ListTeams after project confirm', () => {
  const linear = 'mcp__linear__';
  const initId = '00000000-0000-4000-a000-000000000361';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team, key: 'Q' }], leadTeam: { id: team, key: 'Q' }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  // 1. design-paper-linear-scout MUST resolve as scout (NOT design): Initiative + ProjectUpdates allowed, IssueLabel search rejected.
  const ds = linearScope(binding, target, 'design-paper-linear-scout');
  ds.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.doesNotThrow(() => ds.check('get_initiative', { id: initId }));
  assert.doesNotThrow(() => ds.check('get_status_updates', { type: 'project', project }));
  assert.doesNotThrow(() => ds.check('RetrieveEntities', { entities: [{ type: 'Initiative', id: initId }] }));
  assert.doesNotThrow(() => ds.check('ListProjectUpdates', { parent: { type: 'Project', id: project } }));
  assert.throws(() => ds.check('list_issue_labels', { team }));
  assert.throws(() => ds.check('SearchEntities', { entityType: 'IssueLabel', queries: ['bug'] }));

  // 2. Handoff and Idea scouts MUST reject SearchEntities(Team) in both linearScope and replay().
  for (const scoutId of ['handoff-linear-scout', 'idea-linear-scout']) {
    const sc = linearScope(binding, target, scoutId);
    sc.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
    assert.throws(() => sc.check('SearchEntities', { entityType: 'Team', queries: ['team'] }), /не разрешён/u, `${scoutId} SearchEntities(Team)`);
    const roleDef = { tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'SearchEntities', linear + 'ListTeams'], optionalTools: [] };
    const rTools = new Set(roleDef.tools);
    const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
    assert.throws(() => replay([
      { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
      { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
      rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
      okRes('gp', { entities: [newProj] }),
      rUse('st', 'SearchEntities', { entityType: 'Team', queries: ['team'] }),
      okRes('st', { entities: [] }),
    ], { target, id: scoutId, role: roleDef, bundle }), /не разрешён/u, `${scoutId} replay SearchEntities(Team)`);
  }

  // 3. Idea after confirming an existing project MUST reject get_team, ListTeams, and RetrieveEntities(Team).
  const ideaWork = linearScope(binding, target, 'idea');
  ideaWork.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  assert.throws(() => ideaWork.check('get_team', { query: 'Q' }));
  assert.throws(() => ideaWork.check('ListTeams', { query: 'Q' }));
  assert.throws(() => ideaWork.check('RetrieveEntities', { entities: [{ type: 'Team', id: team }] }));
  assert.throws(() => ideaWork.check('RetrieveEntities', { entities: [{ type: 'Team', id: team }], selectByType: { Team: { issueStates: true } } }));

  // 4. Control: Idea in creating mode STILL allows get_team, ListTeams, and RetrieveEntities(Team) for our team.
  const ideaCreate = linearScope(binding, { create: true }, 'idea');
  assert.doesNotThrow(() => ideaCreate.check('get_team', { query: 'Q' }));
  assert.doesNotThrow(() => ideaCreate.check('ListTeams', { query: 'Q' }));
  assert.doesNotThrow(() => ideaCreate.check('RetrieveEntities', { entities: [{ type: 'Team', id: 'Q' }] }));
});

test('regression(astra-r3 Removal 7): issueOnly UpdateIssue rejects parent:null (parity with main save_issue parentId:null)', () => {
  const newIssue = {
    id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url,
    project: null, team: { id: team }, trashed: false,
  };
  const io = linearScope(binding, { issue: task.id, issueId: issue, projectId: null }, 'orchestrator');
  io.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });

  // Astra input: both save_issue({ id: I, parentId: null }) and UpdateIssue({ issue: { id: I }, parent: null }) MUST be rejected.
  assert.throws(() => io.check('save_issue', { id: issue, parentId: null }));
  assert.throws(() => io.check('UpdateIssue', { issue: { id: issue }, parent: null }));

  // Control: known issue UUID as parent still passes both old and new forms.
  assert.doesNotThrow(() => io.check('save_issue', { id: issue, parentId: issue }));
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

  // 1. Project RetrieveEntities without URL MUST be rejected (matching main get_project without url).
  const sProj = linearScope(binding, target, 'handoff');
  assert.throws(() => sProj.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, {
    entities: [{ id: project, type: 'Project', entityName: 'Project', identifier: record.id, teams: [{ id: team }], trashed: false }],
  }));

  // 2. Issue RetrieveEntities without URL MUST be rejected (matching main get_issue without url).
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

  // 4. UpdateDocument returning result without URL: call itself is NOT refused, but scope stays unready
  //    until a full RetrieveEntities(Document) with local url + parent confirms it (verified via replay complete:true too).
  const roleDef = { tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'UpdateDocument'], optionalTools: [] };
  const rTools = new Set(roleDef.tools);
  const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
  const baseDocEvents = [
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('gd', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }),
    okRes('gd', { entities: [newDoc] }),
    rUse('ud', 'UpdateDocument', { document: { id: docId }, title: 'New title' }),
    okRes('ud', { id: docId, entityName: 'Document', title: 'New title', parent: { type: 'Project', id: project } }),
  ];
  assert.throws(() => replay(baseDocEvents, { target, id: 'handoff', role: roleDef, bundle, complete: true }), /нет успешного чтения или завершения записи Linear/);
  assert.doesNotThrow(() => replay([
    ...baseDocEvents,
    rUse('gd2', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }], selectByType: { Document: { url: true, parent: true } } }),
    okRes('gd2', { entities: [newDoc] }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));

  // 5. Control: full UpdateIssue and UpdateDocument results with url + membership pass immediately without needing an extra read.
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
    // Main control: get_team({}) is rejected, get_team({ query: 'Q' }) / get_team({ query: T }) pass.
    assert.throws(() => s.check('get_team', {}), `${roleId} get_team({})`);
    assert.doesNotThrow(() => s.check('get_team', { query: 'Q' }), `${roleId} get_team(Q)`);
    assert.doesNotThrow(() => s.check('get_team', { query: team }), `${roleId} get_team(T)`);

    // Astra inputs: unfiltered ListTeams({}) and ListTeams({ select: { private: true } }) MUST be rejected!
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

test('regression(astra-r4 P1.4): write results carrying all main-required proofs do not enter pending', () => {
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

  // 1. Main control: save_issue({ id: I, title: 'X' }) -> { uuid: I, id: 'Q-1', projectId: P, url: U } (no teamId)
  //    and save_document -> { id: D, url: U } (no projectId) pass and allow immediate PostComment / save_comment.
  const sMain = linearScope(binding, target, 'handoff');
  readProject(sMain);
  sMain.result('get_issue', { id: task.id }, task);
  sMain.result('get_document', { id: docId }, { id: docId, url: docUrl, projectId: project });
  sMain.result('save_issue', { id: issue, title: 'X' }, { uuid: issue, id: task.id, projectId: project, url: task.url });
  assert.equal(sMain.ready(), true);
  sMain.result('save_document', { project, title: 'New' }, { id: newDocId, url: docUrl });
  sMain.result('save_document', { id: docId, title: 'Upd' }, { id: docId, url: docUrl });
  assert.equal(sMain.ready(), true);
  assert.doesNotThrow(() => sMain.check('save_comment', { projectId: project, body: 'ok' }));

  // 2. Astra input 1: UpdateIssue -> { type: 'Issue', id: I, identifier: 'Q-1', project: { id: P }, url: U } (no team) -> NO pending!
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

  // 3. Astra input 2: CreateDocument and UpdateDocument -> { id: D, type: 'Document', url: U } (no parent) -> NO pending!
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

  // Main control: save_project with teams:[T,F] and leadTeam:F passes.
  const sOld = linearScope(binding, target, 'handoff');
  sOld.result('get_project', { query: record.id }, { ...record, teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam } });
  assert.doesNotThrow(() => sOld.result('save_project', { id: project, name: 'Renamed' }, {
    ...record, teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam },
  }));

  // Astra input: RetrieveEntities + UpdateProject with teams:[T,F] and leadTeam:F MUST pass!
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

test('regression(astra-r4 P1.6): old get_document showing projectId P cannot clear pending Issue-parent move', () => {
  const linear = 'mcp__linear__';
  const docId = '00000000-0000-4000-a000-000000000461';
  const docUrl = 'https://linear.app/test-space/document/r4-p16';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  // Astra input: UpdateDocument moves D to Issue I returning { type: 'Document', id: D } (pending Issue I).
  // A later old get_document({ id: D }) -> { id: D, projectId: P, url: U } MUST fail and MUST NOT clear pending!
  const sOldRead = linearScope(binding, target, 'handoff');
  sOldRead.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
  sOldRead.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
  sOldRead.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
  sOldRead.result('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }, { type: 'Document', id: docId });
  assert.equal(sOldRead.ready(), false);
  assert.throws(() => sOldRead.result('get_document', { id: docId }, { id: docId, projectId: project, url: docUrl }));
  assert.equal(sOldRead.ready(), false, 'old get_document with projectId P must NOT clear pending Issue move');

  // Same check via replay(..., { complete: true }): mixed journal with old get_document(projectId: P) fails.
  const roleDef = {
    tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'UpdateDocument', linear + 'get_document'],
    optionalTools: [],
  };
  const rTools = new Set(roleDef.tools);
  const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
  const baseEvents = [
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('gi', 'RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }),
    okRes('gi', { entities: [newIssue] }),
    rUse('gd', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }),
    okRes('gd', { entities: [newDoc] }),
    rUse('ud', 'UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }),
    okRes('ud', { type: 'Document', id: docId }),
  ];
  assert.throws(() => replay([
    ...baseEvents,
    rUse('gd-old', 'get_document', { id: docId }),
    okRes('gd-old', { id: docId, projectId: project, url: docUrl }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));

  // Control 1: RetrieveEntities(Document) proving parent Issue I + url clears pending and completes replay.
  assert.doesNotThrow(() => replay([
    ...baseEvents,
    rUse('gd-new', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }], selectByType: { Document: { url: true, parent: true } } }),
    okRes('gd-new', { entities: [{ id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Issue', id: issue }, trashed: false }] }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));

  // Control 2: old get_document proving issueId I + url ALSO clears pending and completes replay.
  assert.doesNotThrow(() => replay([
    ...baseEvents,
    rUse('gd-old-ok', 'get_document', { id: docId }),
    okRes('gd-old-ok', { id: docId, projectId: null, issueId: issue, url: docUrl }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));
});

test('regression(astra-r5 P1.5): confirmed multi-team project rename returning leadTeam:F without teams passes in both result and outside', () => {
  const otherTeam = '00000000-0000-4000-a000-000000000559';
  const multiTeamProj = {
    id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url,
    teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam }, trashed: false,
  };

  // Main control: save_project rename returning { uuid, id, url, leadTeam: { id: F } } without teams passes.
  const sOld = linearScope(binding, target, 'handoff');
  sOld.result('get_project', { query: record.id }, { ...record, teams: [{ id: team }, { id: otherTeam }], leadTeam: { id: otherTeam } });
  assert.doesNotThrow(() => sOld.result('save_project', { id: project, name: 'Renamed' }, {
    uuid: project, id: record.id, url: record.url, leadTeam: { id: otherTeam },
  }));

  // Astra input: UpdateProject rename returning { type: 'Project', id: P, identifier, url, leadTeam: { id: F } }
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

test('regression(astra-r5 P1.6): old get_document rejects trashed and wrong-type responses before clearing pendingDocuments', () => {
  const linear = 'mcp__linear__';
  const docId = '00000000-0000-4000-a000-000000000561';
  const docUrl = 'https://linear.app/test-space/document/r5-p16';
  const newProj = { id: project, type: 'Project', entityName: 'Project', identifier: record.id, url: record.url, teams: [{ id: team }], trashed: false };
  const newIssue = { id: issue, type: 'Issue', entityName: 'Issue', identifier: task.id, url: task.url, project: { id: project }, team: { id: team }, trashed: false };
  const newDoc = { id: docId, type: 'Document', entityName: 'Document', url: docUrl, parent: { type: 'Project', id: project }, trashed: false };
  const bundle = { binding, mode: 'work' };
  const okRes = (id, data) => ({ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) });

  const roleDef = {
    tools: ['ToolSearch', linear + 'RetrieveEntities', linear + 'UpdateDocument', linear + 'get_document'],
    optionalTools: [],
  };
  const rTools = new Set(roleDef.tools);
  const rUse = (id, op, input) => ({ id, type: 'tool_use', name: linear + op, input, tools: rTools });
  const baseEvents = [
    { id: 'ts', type: 'tool_use', name: 'ToolSearch', input: { query: 'select:' + linear + 'RetrieveEntities' }, tools: rTools },
    { type: 'tool_result', tool_use_id: 'ts', content: [{ type: 'tool_reference', tool_name: linear + 'RetrieveEntities' }] },
    rUse('gp', 'RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }),
    okRes('gp', { entities: [newProj] }),
    rUse('gi', 'RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }),
    okRes('gi', { entities: [newIssue] }),
    rUse('gd', 'RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }),
    okRes('gd', { entities: [newDoc] }),
    rUse('ud', 'UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }),
    okRes('ud', { type: 'Document', id: docId }),
  ];

  // Astra inputs: trashed:true and type:'Issue' on old get_document MUST throw and MUST NOT clear pending or allow a follow-up UpdateDocument!
  for (const [label, badOldDoc] of [
    ['trashed', { id: docId, projectId: null, issueId: issue, url: docUrl, trashed: true }],
    ['wrong-type', { id: docId, projectId: null, issueId: issue, url: docUrl, type: 'Issue' }],
  ]) {
    const s = linearScope(binding, target, 'handoff');
    s.result('RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }, { entities: [newProj] });
    s.result('RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }] }, { entities: [newIssue] });
    s.result('RetrieveEntities', { entities: [{ type: 'Document', id: docId }] }, { entities: [newDoc] });
    s.result('UpdateDocument', { document: { id: docId }, parent: { type: 'Issue', id: issue } }, { type: 'Document', id: docId });
    assert.throws(() => s.result('get_document', { id: docId }, badOldDoc), `linearScope ${label}`);
    assert.equal(s.ready(), false, `pending must stay active after ${label}`);

    assert.throws(() => replay([
      ...baseEvents,
      rUse('gd-bad', 'get_document', { id: docId }),
      okRes('gd-bad', badOldDoc),
      rUse('ud2', 'UpdateDocument', { document: { id: docId }, title: 'Moved' }),
      okRes('ud2', { id: docId, type: 'Document', url: docUrl }),
    ], { target, id: 'handoff', role: roleDef, bundle, complete: true }), `replay ${label}`);
  }

  // Control: active Document response on old get_document (and RetrieveEntities) clears pending and allows follow-up UpdateDocument.
  assert.doesNotThrow(() => replay([
    ...baseEvents,
    rUse('gd-ok', 'get_document', { id: docId }),
    okRes('gd-ok', { id: docId, projectId: null, issueId: issue, url: docUrl }),
    rUse('ud2', 'UpdateDocument', { document: { id: docId }, title: 'Moved' }),
    okRes('ud2', { id: docId, type: 'Document', url: docUrl }),
  ], { target, id: 'handoff', role: roleDef, bundle, complete: true }));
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

test('standalone issue creating mode (mono:issue): old & new tool sets, #714 parity & pending read-back, and targets registration gate', () => {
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

  // 2. Old tool set: get_team -> save_issue (once, own team, no project) -> UUID get_issue read-back -> own comments/updates.
  for (const omitProjectInCreate of [false, true]) {
    const s = linearScope(scoped, createTarget, 'issue');
    assert.equal(s.initial(), 'get_team');
    assert.throws(() => s.check('save_issue', { team, title: 'Too early' }), /создание не подтверждено/);
    assert.throws(() => s.result('get_team', { query: 'Q' }, { id: team, key: 'WRONG' }));
    assert.throws(() => s.result('get_team', { query: 'Q' }, { id: other, key: 'Q' }));
    s.check('get_team', { query: 'Q' });
    s.result('get_team', { query: 'Q' }, { id: team, key: 'Q' });
    assert.equal(s.ready(), true);

    // Reference read of an existing issue before create works without conferring write rights and records it as foreign.
    assert.equal(s.reference('get_issue', { id: task.id }), true);
    s.outside('get_issue', { id: task.id }, { ...task, projectId: null });
    // Tools outside WORKBENCH_ISSUE_OPS are rejected by #714's roleAllowsLinearTool (and never bypass via reference()).
    for (const [op, args] of [
      ['get_project', { query: record.id }],
      ['list_projects', { team }],
      ['get_document', { id: other }],
      ['list_documents', { project }],
    ]) {
      assert.equal(s.reference(op, args), false, `reference false for ${op}`);
      assert.throws(() => s.check(op, args), /операция Linear не разрешена/, `check ${op}`);
    }

    // Wrong team, any non-null project, foreign issue links, and project creation are refused.
    for (const [op, args] of [
      ['save_issue', { team: other, title: 'Wrong team' }],
      ['save_issue', { team: 'Q', title: 'Key not UUID' }],
      ['save_issue', { team, project, title: 'With project' }],
      ['save_issue', { team, project: '', title: 'Empty string project' }],
      ['save_issue', { team, title: 'With parent', parentId: issue }],
      ['save_issue', { team, title: 'With rel', blockedBy: [issue] }],
      ['save_project', { name: 'Not allowed', addTeams: [team] }],
      ['CreateProject', { name: 'Not allowed', teams: [{ id: team }] }],
    ]) {
      assert.throws(() => s.check(op, args), /цель Linear|неподтверждённый аргумент|создание|операция Linear/, op);
    }

    // Valid single create (with omitted project or project: null; parity preserves standard save_issue fields like delegate).
    const createArgs = omitProjectInCreate
      ? { team, title: 'Standalone fix', description: '# Fix', assignee: 'me', delegate: other }
      : { team, project: null, title: 'Standalone fix', description: '# Fix' };
    s.check('save_issue', createArgs);
    // Second create is immediately refused even before result.
    assert.throws(() => s.check('save_issue', { team, title: 'Second' }), /создание не подтверждено или уже начато/);

    const createdRecord = {
      id: 'Q-99', uuid: newUuid, url: 'https://linear.app/test-space/issue/Q-99',
      teamId: team, ...(omitProjectInCreate ? {} : { projectId: null }),
    };
    // Bad create results (with project, wrong team, wrong workspace, or existing observed UUID) are rejected.
    for (const bad of [
      { ...createdRecord, projectId: project },
      { ...createdRecord, project: { id: project } },
      { ...createdRecord, team: { id: other } },
      { ...createdRecord, url: 'https://linear.app/other/issue/Q-99' },
      { ...createdRecord, id: task.id, uuid: issue },
    ]) {
      assert.throws(() => s.result('save_issue', createArgs, bad));
    }
    s.result('save_issue', createArgs, createdRecord);
    assert.equal(s.initial(), 'get_issue');
    assert.equal(s.ready(), false);

    // Before UUID read-back: writes, key-only read-back, and wrong-UUID read-back are refused.
    assert.throws(() => s.check('save_comment', { issueId: newUuid, body: 'early' }), /Перечитайте созданную задачу/);
    assert.throws(() => s.check('save_issue', { id: newUuid, addLabels: ['issue-only'] }), /Перечитайте созданную задачу/);
    assert.throws(() => s.check('get_issue', { id: 'Q-99' }));
    assert.throws(() => s.check('get_issue', { id: issue }));

    // UUID read-back validates null project, team, workspace, and key.
    s.check('get_issue', { id: newUuid });
    const fullStandalone = { id: 'Q-99', uuid: newUuid, url: 'https://linear.app/test-space/issue/Q-99', projectId: null, teamId: team };
    for (const badRead of [
      { ...fullStandalone, projectId: project },
      { ...fullStandalone, projectId: undefined },
      { ...fullStandalone, teamId: other },
      { ...fullStandalone, id: 'Q-100' },
      { ...fullStandalone, url: 'https://linear.app/elsewhere/issue/Q-99' },
    ]) {
      assert.throws(() => s.result('get_issue', { id: newUuid }, badRead));
    }
    s.result('get_issue', { id: newUuid }, fullStandalone);
    assert.equal(s.ready(), true);
    assert.equal(s.assignedIssue(), true);
    assert.deepEqual(s.target(), { issue: 'Q-99', issueId: newUuid, projectId: null });

    // Post read-back in same session: top-level comment, label/body update, and read-comment edit/reply on newUuid work;
    // second create, unread comment edit, project attachment, and foreign issues are refused.
    s.check('save_comment', { issueId: newUuid, body: 'Owner approval' });
    s.result('save_comment', { issueId: newUuid, body: 'Owner approval' }, { id: commentId, issueId: newUuid, parentId: null, body: 'Owner approval' });
    assert.throws(() => s.check('save_comment', { id: commentId, body: 'Edit before list_comments' }));
    s.check('list_comments', { issueId: newUuid });
    s.result('list_comments', { issueId: newUuid }, { comments: [{ id: commentId, body: 'Owner approval', parentId: null }], hasNextPage: false });
    s.check('save_comment', { id: commentId, body: 'Edited after list_comments' });
    s.result('save_comment', { id: commentId, body: 'Edited after list_comments' }, { id: commentId, issueId: newUuid, parentId: null, body: 'Edited after list_comments' });
    s.check('save_comment', { issueId: newUuid, parentId: commentId, body: 'Reply after list_comments' });
    s.result('save_comment', { issueId: newUuid, parentId: commentId, body: 'Reply after list_comments' }, { id: replyId, issueId: newUuid, parentId: commentId, body: 'Reply after list_comments' });
    s.check('save_issue', { id: newUuid, addLabels: ['issue-only'], description: '# Updated' });
    s.result('save_issue', { id: newUuid, addLabels: ['issue-only'], description: '# Updated' }, fullStandalone);
    for (const [op, args] of [
      ['save_issue', { team, title: 'Second after confirm' }],
      ['save_issue', { id: issue, title: 'Foreign issue' }],
      ['save_issue', { id: newUuid, project }],
      ['save_issue', { id: newUuid, team: other }],
      ['save_issue', { id: newUuid, parentId: issue }],
      ['save_comment', { issueId: issue, body: 'Foreign comment' }],
      ['save_comment', { projectId: project, body: 'Project disallowed' }],
      ['save_document', { issue: newUuid, title: 'No docs' }],
      ['create_issue_label', { teamId: team, name: 'No label create' }],
    ]) {
      assert.throws(() => s.check(op, args), /цель Linear|неподтверждённый аргумент|создание|операция Linear/, `${op} post-confirm`);
    }
  }

  // 3. New tool set: RetrieveEntities(Team) & ListTeams -> CreateIssue (including minimal result -> pending) -> RetrieveEntities(Issue UUID) -> PostComment / EditComment / UpdateIssue.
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

    // #714 shared per-role RetrieveEntities / SearchEntities restrictions (no reference bypass).
    for (const [op, args] of [
      ['RetrieveEntities', { entities: [{ type: 'Project', id: record.id }] }],
      ['RetrieveEntities', { entities: [{ type: 'Document', id: other }] }],
      ['RetrieveEntities', { entities: [{ type: 'Initiative', id: other }] }],
      ['RetrieveEntities', { entities: [{ type: 'Notification', id: other }] }],
      ['RetrieveEntities', { entities: [{ type: 'LocalCodingWorker', id: other }] }],
      ['RetrieveEntities', { entities: [{ type: 'Issue', id: task.id }], selectByType: { Project: { name: true } } }],
      ['SearchEntities', { entityType: 'Combined', queries: ['fix'] }],
      ['SearchEntities', { entityType: 'Project', queries: ['demo'] }],
      ['SearchEntities', { entityType: 'Document', queries: ['prd'] }],
      ['SearchEntities', { entityType: 'Team', queries: ['Q'] }],
      ['SearchEntities', { queries: ['missing type'] }],
      ['SearchEntities', { entityType: 'Issue', queries: ['fix'], selectByType: { Project: { name: true } } }],
    ]) {
      assert.equal(s.reference(op, args), false, `new reference false ${op}`);
      assert.throws(() => s.check(op, args), /тип сущности Linear не разрешён|сначала подтвердите/, `new check ${op}`);
    }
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

    // CreateIssue rejects foreign team, key-only team, project, and foreign parent/relationships (parity with old save_issue).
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
    // Parity rule: a minimal CreateIssue response omitting identifier/url/project/team is ACCEPTED and marked pending until UUID read-back.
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

    // Team issueStates catalog read works after confirm, while bare Team read is refused (#714 parity).
    assert.doesNotThrow(() => s.check('RetrieveEntities', {
      entities: [{ type: 'Team', id: team }],
      selectByType: { Team: { issueStates: true, key: true, name: true } },
    }));
    assert.throws(() => s.check('RetrieveEntities', { entities: [{ type: 'Team', id: team }] }), /цель Linear/);

    // Post read-back: PostComment, EditComment (after reading comments), and UpdateIssue (including minimal result -> pending -> read-back) match old-set parity.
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
    // EditComment & reply require reading the comment first (same as old save_comment).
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
      ['CreateDocument', { title: 'no', content: 'no', parent: { type: 'Issue', id: newUuid } }],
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { linearTarget, LINEAR_READ_TOOLS as CODEX_PROBE_LINEAR_READ_TOOLS } from './codex-gpt-rights-evidence.mjs';
import { QA_LINEAR_TOOLS } from './qa-publication.mjs';
import {
  ALL_LINEAR_READ_TOOLS,
  ALL_LINEAR_TOOLS,
  ALL_LINEAR_WRITE_TOOLS,
  AUXILIARY_LINEAR_TOOLS,
  CODEX_REQUIRED_WORKER_OPS,
  LINEAR_OPS,
  LINEAR_PREFIX,
  MONOTEST_WORKSPACE_PROOFS,
  NEW_LINEAR_READ_TOOLS,
  NEW_LINEAR_WRITE_TOOLS,
  OLD_LINEAR_READ_TOOLS,
  OLD_LINEAR_WRITE_TOOLS,
  QA_LINEAR_OPS,
  QA_LINEAR_TOOL_NAMES,
  SCOUT_LINEAR_READ_NAMES,
  SCOUT_LINEAR_READ_OPS,
  STAGE_UPDATE_ISSUE_ALLOWED_FIELDS,
  WORKBENCH_ISSUE_OPS,
  WORKBENCH_ISSUE_TOOL_NAMES,
  WORKBENCH_STAGE_EXTRA_OPS,
  WORKER_LINEAR_TOOL_NAMES,
  WORKER_OTHER_LINEAR_TOOL_NAMES,
  WORKER_WRITE_TOOL_NAMES,
  allowedRetrieveTypesForRole,
  allowedSearchTypesForRole,
  entityTypeOf,
  equivalentLinearTools,
  extractAttachmentsField,
  extractCommentsPayload,
  extractEntities,
  extractRichTextWrite,
  extractStrictEntityRead,
  fieldSelection,
  isLinearReadTool,
  isLinearWriteTool,
  isNewLinearTool,
  isOldLinearTool,
  isPinnedMonoTestWorkspaceProof,
  linearEffectKey,
  missingLinearTools,
  normalizeDocumentEntity,
  normalizeInitiativeEntity,
  normalizeIssueEntity,
  normalizeLinearCall,
  normalizeProjectEntity,
  normalizeTeamEntity,
  readToolsForInitial,
  roleAllowsLinearTool,
  selectionTruncatesComments,
  selectionTruncatesField,
  splitMcpTool,
  stripLinearPaginationArgs,
  stripLinearPrefix,
  toolsForOps,
  unwrapMcpPayload,
  unwrapSingleEntity,
} from './linear-tools.mjs';

// Exact live RetrieveEntities sample captured from a real Claude Code Workbench session (2026-12-21).
const LIVE_RETRIEVE_PROJECT = {
  entities: [{
    id: '7fe3fef2-1c63-45d6-a8b5-8c954172eba0',
    type: 'Project',
    createdAt: '2026-12-21T15:56:09.617Z',
    name: 'E2E-1 Запись к мастеру: таблица прогонов (Node CLI)',
    identifier: 'P-MDEV-428',
    description: 'Короткое описание проекта',
    color: '#26b5ce',
    status: { id: '2553f2cc-031b-457e-a803-b57ff16a3332', name: 'Idea' },
    priority: 'No priority',
    initiatives: [],
    labels: [],
    lead: { id: 'c7fe3bbe-0000-4000-8000-000000000001', name: 'Lead' },
    leadTeam: { id: '801d9954-5226-41a1-af36-0f0969eef1dd', name: 'Mono Dev', key: 'MDEV' },
    trashed: false,
    progressRatio: 0,
    entityName: 'Project',
  }],
};

test('registry partitions read and write tools cleanly and never widens role rights', () => {
  const reads = new Set(ALL_LINEAR_READ_TOOLS);
  const writes = new Set(ALL_LINEAR_WRITE_TOOLS);
  for (const name of reads) {
    assert.equal(writes.has(name), false, `tool ${name} cannot be both read and write`);
    assert.equal(isLinearReadTool(name), true);
    assert.equal(isLinearReadTool(LINEAR_PREFIX + name), true);
    assert.equal(isLinearWriteTool(name), false);
  }
  for (const name of writes) {
    assert.equal(isLinearWriteTool(name), true);
    assert.equal(isLinearWriteTool(LINEAR_PREFIX + name), true);
    assert.equal(isLinearReadTool(name), false);
  }
  for (const name of [...OLD_LINEAR_READ_TOOLS, ...OLD_LINEAR_WRITE_TOOLS]) {
    assert.equal(isOldLinearTool(name), true, name);
    assert.equal(isNewLinearTool(name), false, name);
  }
  for (const name of [...NEW_LINEAR_READ_TOOLS, ...NEW_LINEAR_WRITE_TOOLS]) {
    assert.equal(isNewLinearTool(name), true, name);
    assert.equal(isOldLinearTool(name), false, name);
  }
  for (const [op, def] of Object.entries(LINEAR_OPS)) {
    for (const name of [...def.old, ...def.new]) {
      if (def.kind === 'read') assert.ok(reads.has(name), `${op}: ${name} must be a read tool`);
      else assert.ok(writes.has(name), `${op}: ${name} must be a write tool`);
    }
  }

  // Worker allow and deny lists are disjoint and cover ALL_LINEAR_TOOLS.
  const workerAllow = new Set(WORKER_LINEAR_TOOL_NAMES);
  const workerDeny = new Set(WORKER_OTHER_LINEAR_TOOL_NAMES);
  for (const name of workerAllow) assert.equal(workerDeny.has(name), false, name);
  assert.deepEqual([...workerAllow, ...workerDeny].sort(), [...new Set(ALL_LINEAR_TOOLS)].sort());
  assert.ok(workerAllow.has('UpdateIssue') && workerAllow.has('PostComment') && workerAllow.has('EditComment'));
  assert.equal(workerAllow.has('CreateIssue'), false, 'delivery workers must not gain CreateIssue');
  assert.equal(workerAllow.has('CreateProject'), false, 'delivery workers must not gain CreateProject');
  assert.equal(workerAllow.has('UpdateProject'), false, 'delivery workers must not gain UpdateProject');
  assert.equal(workerAllow.has('CreateDocument'), false, 'delivery workers must not gain CreateDocument');
  assert.equal(workerAllow.has('DeleteComment'), false, 'delivery workers must not gain DeleteComment');

  // Scouts are strictly read-only across both tool sets.
  for (const name of SCOUT_LINEAR_READ_NAMES) {
    assert.equal(isLinearReadTool(name), true, `scout tool ${name} must be read-only`);
    assert.equal(isLinearWriteTool(name), false, `scout tool ${name} must not be a write`);
  }
  assert.ok(SCOUT_LINEAR_READ_NAMES.includes('RetrieveEntities'));
  assert.ok(SCOUT_LINEAR_READ_NAMES.includes('SearchEntities'));

  // QA has PostComment + uploads, never EditComment / CreateIssue / UpdateIssue / Project writes.
  assert.ok(QA_LINEAR_TOOL_NAMES.includes('PostComment'));
  assert.ok(QA_LINEAR_TOOL_NAMES.includes('PrepareFileUpload'));
  assert.ok(QA_LINEAR_TOOL_NAMES.includes('CreateAttachmentFromUpload'));
  for (const forbidden of ['EditComment', 'CreateIssue', 'UpdateIssue', 'CreateProject', 'UpdateProject', 'CreateDocument', 'UpdateDocument']) {
    assert.equal(QA_LINEAR_TOOL_NAMES.includes(forbidden), false, `QA must not have ${forbidden}`);
  }

  // Standalone issue role has team/issue reads + CreateIssue/UpdateIssue/PostComment/EditComment (old/new parity), never project/doc/label-create/upload/delete writes.
  assert.equal(toolsForOps(WORKBENCH_ISSUE_OPS).length, WORKBENCH_ISSUE_TOOL_NAMES.length);
  for (const required of ['get_team', 'get_issue', 'save_issue', 'save_comment', 'RetrieveEntities', 'ListTeams', 'CreateIssue', 'UpdateIssue', 'PostComment', 'EditComment']) {
    assert.ok(WORKBENCH_ISSUE_TOOL_NAMES.includes(required), `issue role must include ${required}`);
  }
  for (const forbidden of [
    'save_project', 'CreateProject', 'UpdateProject', 'get_project', 'list_projects', 'ListProjects',
    'save_document', 'CreateDocument', 'UpdateDocument', 'get_document', 'list_documents', 'ListDocuments',
    'DeleteComment', 'DeleteIssue',
    'create_issue_label', 'CreateIssueLabel',
    'prepare_attachment_upload', 'PrepareFileUpload', 'create_attachment_from_upload', 'CreateAttachmentFromUpload',
    'save_status_update', 'CreateProjectUpdate', 'UpdateProjectUpdate',
  ]) {
    assert.equal(WORKBENCH_ISSUE_TOOL_NAMES.includes(forbidden), false, `issue role must not have ${forbidden}`);
  }
  assert.deepEqual([...allowedRetrieveTypesForRole('issue', { issueOnly: true })].sort(), ['Comment', 'Issue', 'IssueLabel', 'Team', 'User', 'WorkflowState']);
  assert.deepEqual([...allowedSearchTypesForRole('issue', { issueOnly: true })].sort(), ['Issue', 'IssueLabel']);
  assert.equal(roleAllowsLinearTool('issue', 'CreateIssue', { creating: true }), true);
  assert.equal(roleAllowsLinearTool('issue', 'EditComment'), true);
  assert.equal(roleAllowsLinearTool('issue', 'CreateProject', { creating: true }), false);
  assert.equal(roleAllowsLinearTool('issue', 'CreateDocument'), false);

  // Only idea stage has CreateProject; research/discovery/handoff have UpdateProject only; design/tech-evaluation have neither.
  for (const [stage, ops] of Object.entries(WORKBENCH_STAGE_EXTRA_OPS)) {
    const tools = toolsForOps(ops);
    assert.equal(tools.includes('CreateProject'), stage === 'idea', `CreateProject on ${stage}`);
    assert.equal(tools.includes('UpdateProject'), ['idea', 'research', 'discovery', 'handoff'].includes(stage), `UpdateProject on ${stage}`);
  }
  assert.deepEqual(WORKER_WRITE_TOOL_NAMES, ['save_comment', 'save_issue', 'PostComment', 'EditComment', 'UpdateIssue']);
  assert.ok(AUXILIARY_LINEAR_TOOLS.has('DescribeEntityTypes'));
  assert.ok(toolsForOps(SCOUT_LINEAR_READ_OPS).length === SCOUT_LINEAR_READ_NAMES.length);
  assert.ok(toolsForOps(QA_LINEAR_OPS).length === QA_LINEAR_TOOL_NAMES.length);
  assert.ok(toolsForOps(CODEX_REQUIRED_WORKER_OPS).includes('UpdateIssue'));
});

test('splitMcpTool, stripLinearPrefix, equivalentLinearTools, and readToolsForInitial handle both sets', () => {
  assert.deepEqual(splitMcpTool('mcp__linear__RetrieveEntities'), { server: 'linear', tool: 'RetrieveEntities' });
  assert.deepEqual(splitMcpTool('mcp__claude_ai_Linear__save_issue'), { server: 'claude_ai_Linear', tool: 'save_issue' });
  assert.equal(stripLinearPrefix('mcp__linear__PostComment'), 'PostComment');
  assert.equal(stripLinearPrefix('linear.UpdateIssue'), 'UpdateIssue');
  assert.equal(stripLinearPrefix('linear_save_comment'), 'save_comment');

  assert.deepEqual(new Set(equivalentLinearTools('save_comment')), new Set(['save_comment', 'PostComment', 'EditComment']));
  assert.deepEqual(new Set(equivalentLinearTools('PostComment')), new Set(['save_comment', 'PostComment']));
  assert.deepEqual(new Set(equivalentLinearTools('EditComment')), new Set(['save_comment', 'EditComment']));
  assert.deepEqual(new Set(equivalentLinearTools('save_issue')), new Set(['save_issue', 'CreateIssue', 'UpdateIssue']));
  assert.deepEqual(new Set(equivalentLinearTools('UpdateIssue')), new Set(['save_issue', 'UpdateIssue']));
  assert.deepEqual(new Set(equivalentLinearTools('save_project')), new Set(['save_project', 'CreateProject', 'UpdateProject']));
  assert.deepEqual(new Set(equivalentLinearTools('save_document')), new Set(['save_document', 'CreateDocument', 'UpdateDocument']));
  assert.deepEqual(new Set(equivalentLinearTools('prepare_attachment_upload')), new Set(['prepare_attachment_upload', 'PrepareFileUpload']));
  assert.deepEqual(new Set(equivalentLinearTools('create_attachment_from_upload')), new Set(['create_attachment_from_upload', 'CreateAttachmentFromUpload']));
  assert.deepEqual(equivalentLinearTools('RetrieveEntities'), ['RetrieveEntities']);

  assert.deepEqual(readToolsForInitial('get_project'), ['get_project', 'RetrieveEntities']);
  assert.deepEqual(readToolsForInitial('get_issue'), ['get_issue', 'RetrieveEntities']);
  assert.deepEqual(readToolsForInitial('get_team'), ['get_team', 'RetrieveEntities', 'ListTeams']);
});

test('missingLinearTools accepts old-only, new-only, and complete dual catalogs while rejecting partial ones', () => {
  const qaReq = toolsForOps(QA_LINEAR_OPS, { prefix: LINEAR_PREFIX });
  const qaOld = toolsForOps(QA_LINEAR_OPS, { set: 'old', prefix: LINEAR_PREFIX });
  const qaNew = toolsForOps(QA_LINEAR_OPS, { set: 'new', prefix: LINEAR_PREFIX });
  const qaNewNoAux = qaNew.filter(t => !t.endsWith('__DescribeEntityTypes'));

  // Complete old-only, new-only (with or without auxiliary DescribeEntityTypes), and complete dual pass.
  assert.deepEqual(missingLinearTools(qaReq, qaOld), []);
  assert.deepEqual(missingLinearTools(qaReq, qaNew), []);
  assert.deepEqual(missingLinearTools(qaReq, qaNewNoAux), []);
  assert.deepEqual(missingLinearTools(qaReq, [...qaOld, ...qaNew]), []);

  // Missing a required tool in old-only, new-only, dual, or empty catalog fails closed.
  assert.deepEqual(missingLinearTools(qaReq, qaOld.filter(t => !t.endsWith('__save_comment'))), ['mcp__linear__save_comment']);
  assert.deepEqual(missingLinearTools(qaReq, qaNew.filter(t => !t.endsWith('__PostComment'))), ['mcp__linear__PostComment']);
  assert.deepEqual(missingLinearTools(qaReq, [...qaOld, ...qaNew].filter(t => !t.endsWith('__save_comment'))), ['mcp__linear__save_comment']);
  assert.deepEqual(missingLinearTools(qaReq, [...qaOld, ...qaNew].filter(t => !t.endsWith('__PostComment'))), ['mcp__linear__PostComment']);
  assert.ok(missingLinearTools(qaReq, []).length >= 5);

  // ListProjects OR SearchEntities satisfies list_projects; neither fails.
  const projListReq = toolsForOps(['read_project', 'list_projects'], { prefix: LINEAR_PREFIX });
  assert.deepEqual(missingLinearTools(projListReq, ['mcp__linear__RetrieveEntities', 'mcp__linear__ListProjects']), []);
  assert.deepEqual(missingLinearTools(projListReq, ['mcp__linear__RetrieveEntities', 'mcp__linear__SearchEntities']), []);
  assert.deepEqual(missingLinearTools(projListReq, ['mcp__linear__RetrieveEntities']), ['mcp__linear__ListProjects']);

  // Worker missing save_issue in dual catalog reports save_issue (preserves claude-worker missing-linear-tool check).
  const workerReq = WORKER_LINEAR_TOOL_NAMES.map(t => 'mcp__claude_ai_Linear__' + t);
  assert.deepEqual(
    missingLinearTools(workerReq, workerReq.filter(t => !t.endsWith('__save_issue'))),
    ['mcp__claude_ai_Linear__save_issue'],
  );
  assert.deepEqual(
    missingLinearTools(workerReq, ['RetrieveEntities', 'PostComment', 'EditComment', 'UpdateIssue'].map(t => 'mcp__claude_ai_Linear__' + t)),
    [],
  );
  assert.deepEqual(
    missingLinearTools(workerReq, ['RetrieveEntities', 'PostComment', 'EditComment'].map(t => 'mcp__claude_ai_Linear__' + t)),
    ['mcp__claude_ai_Linear__UpdateIssue'],
  );

  // Workbench issue role accepts old-only, new-only (with/without DescribeEntityTypes), and dual catalogs; fails closed on missing write/read tools.
  const issueReq = toolsForOps(WORKBENCH_ISSUE_OPS, { prefix: LINEAR_PREFIX });
  const issueOld = toolsForOps(WORKBENCH_ISSUE_OPS, { set: 'old', prefix: LINEAR_PREFIX });
  const issueNew = toolsForOps(WORKBENCH_ISSUE_OPS, { set: 'new', prefix: LINEAR_PREFIX });
  const issueNewNoAux = issueNew.filter(t => !t.endsWith('__DescribeEntityTypes'));
  assert.deepEqual(missingLinearTools(issueReq, issueOld), []);
  assert.deepEqual(missingLinearTools(issueReq, issueNew), []);
  assert.deepEqual(missingLinearTools(issueReq, issueNewNoAux), []);
  assert.deepEqual(missingLinearTools(issueReq, [...issueOld, ...issueNew]), []);
  assert.deepEqual(missingLinearTools(issueReq, issueOld.filter(t => !t.endsWith('__save_issue'))), ['mcp__linear__save_issue']);
  assert.deepEqual(missingLinearTools(issueReq, issueNew.filter(t => !t.endsWith('__CreateIssue'))), ['mcp__linear__CreateIssue']);
  assert.deepEqual(missingLinearTools(issueReq, issueNew.filter(t => !t.endsWith('__PostComment'))), ['mcp__linear__PostComment']);
  assert.deepEqual(missingLinearTools(issueReq, issueNew.filter(t => !t.endsWith('__EditComment'))), ['mcp__linear__EditComment']);
  assert.deepEqual(missingLinearTools(issueReq, issueNew.filter(t => !t.endsWith('__RetrieveEntities'))), ['mcp__linear__RetrieveEntities']);
});

test('entity unwrapping and normalizers handle live RetrieveEntities shapes and keep nested relations intact', () => {
  const entities = extractEntities(LIVE_RETRIEVE_PROJECT, 'Project');
  assert.equal(entities.length, 1);
  assert.equal(entityTypeOf(entities[0]), 'Project');
  const proj = normalizeProjectEntity(entities[0]);
  assert.equal(proj.isNew, true);
  assert.equal(proj.uuid, '7fe3fef2-1c63-45d6-a8b5-8c954172eba0');
  assert.equal(proj.key, 'P-MDEV-428');
  // Live default summary has leadTeam and short description, NO url, NO teams, NO content.
  // Normalizer must NOT substitute leadTeam -> teams or short description -> content.
  assert.equal(proj.hasTeams, false);
  assert.equal(proj.teamsField.state, 'absent');
  assert.equal(proj.teams, null);
  assert.equal(proj.urlField.state, 'absent');
  assert.equal(proj.bodyField.state, 'absent');
  assert.equal(proj.body, undefined);
  assert.equal(proj.shortDescription, 'Короткое описание проекта');
  assert.equal(proj.leadTeam.id, '801d9954-5226-41a1-af36-0f0969eef1dd');
  assert.equal(proj.statusName, 'Idea');
  assert.equal(proj.trashed, false);

  // Selected shape with explicit teams, url, and content keeps every state distinct.
  const selectedProj = normalizeProjectEntity({
    ...entities[0],
    url: 'https://linear.app/darkdepot/project/e2e-1',
    teams: [{ id: '801d9954-5226-41a1-af36-0f0969eef1dd', key: 'MDEV' }],
    content: '# Full markdown',
  });
  assert.equal(selectedProj.hasTeams, true);
  assert.equal(selectedProj.teamsField.state, 'present');
  assert.deepEqual(selectedProj.teams.map(t => t.id), ['801d9954-5226-41a1-af36-0f0969eef1dd']);
  assert.equal(selectedProj.urlField.state, 'present');
  assert.equal(selectedProj.body, '# Full markdown');
  assert.equal(selectedProj.shortDescription, 'Короткое описание проекта');
  // Explicit null / malformed teams are distinct from absent.
  assert.equal(normalizeProjectEntity({ ...entities[0], teams: null }).teamsField.state, 'null');
  assert.equal(normalizeProjectEntity({ ...entities[0], teams: { items: [] } }).teamsField.state, 'malformed');
  // Document container conflict detection across parent/projectId/project/issueId/issue.
  const conflictDoc1 = normalizeDocumentEntity({
    id: '00000000-0000-4000-b000-000000000050', projectId: null,
    issueId: '00000000-0000-4000-b000-000000000002', issue: { id: '00000000-0000-4000-b000-000000000099' },
  });
  assert.equal(conflictDoc1.containerConflict, true);
  assert.equal(conflictDoc1.containerField.state, 'conflict');
  const conflictDoc2 = normalizeDocumentEntity({
    id: '00000000-0000-4000-b000-000000000050', type: 'Document',
    parent: { type: 'Issue', id: '00000000-0000-4000-b000-000000000002' },
    issueId: '00000000-0000-4000-b000-000000000099',
  });
  assert.equal(conflictDoc2.containerConflict, true);
  assert.equal(conflictDoc2.containerField.state, 'conflict');

  // unwrapSingleEntity must NOT mistake a nested `project` relation on a document entity for a wrapper.
  const docWithNestedProject = {
    id: '00000000-0000-4000-b000-000000000099',
    url: 'https://linear.app/test-space/document/prd',
    project: { id: '00000000-0000-4000-b000-000000000001', name: 'Demo' },
  };
  assert.equal(unwrapSingleEntity(docWithNestedProject), docWithNestedProject);
  // Genuine wrapper without outer entity id/uuid DOES unwrap.
  const wrapped = { success: true, document: docWithNestedProject };
  assert.equal(unwrapSingleEntity(wrapped, 'Document'), docWithNestedProject);
  assert.equal(unwrapSingleEntity(wrapped), docWithNestedProject);

  // MCP content envelope unwrapping (both wrapper objects and Claude bare content-block arrays).
  assert.deepEqual(unwrapMcpPayload({ content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }), { ok: true });
  assert.deepEqual(unwrapMcpPayload([{ type: 'text', text: JSON.stringify(LIVE_RETRIEVE_PROJECT) }]), LIVE_RETRIEVE_PROJECT);
  assert.equal(unwrapMcpPayload({ isError: true, content: [{ type: 'text', text: '{}' }] }), null);

  // normalizeIssueEntity supports old shape, new UUID shape, and non-UUID id + identifier shape.
  const oldIss = normalizeIssueEntity({ id: 'Q-1', uuid: '00000000-0000-4000-b000-000000000002', projectId: 'p1', teamId: 't1', status: 'In Progress' });
  assert.equal(oldIss.key, 'Q-1');
  assert.equal(oldIss.uuid, '00000000-0000-4000-b000-000000000002');
  const newIss = normalizeIssueEntity({ id: '00000000-0000-4000-b000-000000000002', identifier: 'Q-1', entityName: 'Issue', project: { id: 'p1' }, team: { id: 't1' }, status: { id: 's1', name: 'In Progress' } });
  assert.equal(newIss.key, 'Q-1');
  assert.equal(newIss.uuid, '00000000-0000-4000-b000-000000000002');
  assert.equal(newIss.projectId, 'p1');
  assert.equal(newIss.teamId, 't1');
  assert.equal(newIss.statusName, 'In Progress');
  const syntheticIss = normalizeIssueEntity({ id: 'uuid-11', identifier: 'AGY-11', status: 'In Progress', updatedAt: '2026-12-20T14:00:00Z' });
  assert.equal(syntheticIss.key, 'AGY-11');
  assert.equal(syntheticIss.uuid, 'uuid-11');

  // normalizeDocumentEntity, normalizeTeamEntity, normalizeInitiativeEntity.
  const newDoc = normalizeDocumentEntity({ id: '00000000-0000-4000-b000-000000000050', entityName: 'Document', title: 'PRD', body: '# PRD', parent: { type: 'Project', id: '00000000-0000-4000-b000-000000000001' } });
  assert.equal(newDoc.projectId, '00000000-0000-4000-b000-000000000001');
  assert.equal(newDoc.body, '# PRD');
  assert.equal(newDoc.content, '# PRD');
  const team = normalizeTeamEntity({ id: '801d9954-5226-41a1-af36-0f0969eef1dd', key: 'MDEV', name: 'Mono Dev', entityName: 'Team' });
  assert.equal(team.key, 'MDEV');
  const init = normalizeInitiativeEntity({ id: '00000000-0000-4000-b000-000000000060', entityName: 'Initiative', name: 'Init', content: '# Init', status: { name: 'Active' } });
  assert.equal(init.body, '# Init');
  assert.equal(init.status, 'Active');
});

test('attachments, comments, rich-text writes, field selection, and call normalizer enforce strict proofs', () => {
  assert.equal(extractAttachmentsField({ attachments: [{ id: 'a1' }] }).complete, true);
  assert.equal(extractAttachmentsField({ attachments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'a1' }] } }).complete, true);
  assert.equal(extractAttachmentsField({ attachments: { page: { offset: 0, hasMore: true, totalCount: 2 }, items: [{ id: 'a1' }] } }).complete, false);
  assert.equal(extractAttachmentsField({ attachments: { page: { offset: 1, hasMore: false, totalCount: 2 }, items: [{ id: 'a2' }] } }).complete, false);

  // Comments extraction: old cursor, new array, new windowed, truncated replies.
  const oldPage = extractCommentsPayload({ comments: [{ id: 'c1', body: 'hi' }], hasNextPage: false });
  assert.equal(oldPage.complete, true);
  assert.equal(oldPage.mode, 'cursor');
  const newWin = extractCommentsPayload({ page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'hi', replies: [{ id: 'c2', body: 'reply' }] }] });
  assert.equal(newWin.complete, true);
  assert.equal(newWin.comments.length, 2);
  const newTruncReplies = extractCommentsPayload({ page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'hi', replies: { page: { offset: 0, hasMore: true }, items: [] } }] });
  assert.equal(newTruncReplies.complete, false);
  assert.equal(newTruncReplies.incompleteReplies, true);
  const newMore = extractCommentsPayload({ page: { offset: 0, hasMore: true, totalCount: 5 }, items: [{ id: 'c1', body: 'hi' }] });
  assert.equal(newMore.complete, false);

  // Rich-text write classification: full / replace prove body; patch does NOT prove final body.
  assert.deepEqual(extractRichTextWrite('# Full'), { kind: 'full', text: '# Full' });
  const repl = extractRichTextWrite([{ type: 'replace', value: '# Replaced' }]);
  assert.equal(repl.kind, 'replace');
  assert.equal(repl.text, '# Replaced');
  const patch = extractRichTextWrite([{ type: 'patch', value: '@@ -1 +1 @@\n-old\n+new' }]);
  assert.equal(patch.kind, 'patch');
  assert.equal(patch.text, null);
  const mixedOps = extractRichTextWrite([{ type: 'replace', value: 'a' }, { type: 'patch', value: 'b' }]);
  assert.equal(mixedOps.kind, 'patch');
  assert.equal(mixedOps.text, null);
  assert.equal(extractRichTextWrite([]).kind, 'invalid');

  // Field selection truncation checks.
  assert.equal(selectionTruncatesField(fieldSelection({ Project: { content: true } }, 'Project', 'content')), false);
  assert.equal(selectionTruncatesField(fieldSelection({ Project: { content: { grep: 'foo' } } }, 'Project', 'content')), true);
  assert.equal(selectionTruncatesField(fieldSelection({ Document: { body: { limit: 10 } } }, 'Document', 'body')), true);
  assert.equal(selectionTruncatesField(fieldSelection({ Issue: { description: { offset: 5 } } }, 'Issue', 'description')), true);

  // normalizeLinearCall handles RetrieveEntities by identifier/URL matching returned UUID & type.
  const normRetrieve = normalizeLinearCall(
    'mcp__linear__RetrieveEntities',
    { entities: [{ type: 'Project', id: 'P-MDEV-428' }] },
    LIVE_RETRIEVE_PROJECT,
  );
  assert.equal(normRetrieve.set, 'new');
  assert.equal(normRetrieve.logicalOp, 'read_project');
  assert.equal(normRetrieve.entityType, 'Project');
  assert.equal(normRetrieve.entities.length, 1);
  assert.equal(normRetrieve.entities[0].id, '7fe3fef2-1c63-45d6-a8b5-8c954172eba0');
  assert.equal(normRetrieve.entities[0].identifier, 'P-MDEV-428');

  const normPost = normalizeLinearCall(
    'mcp__linear__PostComment',
    { body: 'hello', target: { type: 'Project', id: '7fe3fef2-1c63-45d6-a8b5-8c954172eba0' } },
    { id: '00000000-0000-4000-a000-000000000123', body: 'hello' },
  );
  assert.equal(normPost.logicalOp, 'post_comment');
  assert.equal(normPost.parent?.id, '7fe3fef2-1c63-45d6-a8b5-8c954172eba0');
  assert.equal(normPost.body, 'hello');
  assert.equal(normPost.bodyKind, 'full');

  const normPatch = normalizeLinearCall(
    'mcp__linear__UpdateDocument',
    { document: { id: '00000000-0000-4000-b000-000000000050' }, content: [{ type: 'patch', value: '...' }] },
    { id: '00000000-0000-4000-b000-000000000050' },
  );
  assert.equal(normPatch.logicalOp, 'update_document');
  assert.equal(normPatch.targets[0]?.id, '00000000-0000-4000-b000-000000000050');
  assert.equal(normPatch.bodyKind, 'patch');
  assert.equal(normPatch.body, null);

  const normOld = normalizeLinearCall(
    'mcp__linear__save_comment',
    { projectId: '7fe3fef2-1c63-45d6-a8b5-8c954172eba0', body: 'old hello' },
    { id: '00000000-0000-4000-a000-000000000124', body: 'old hello' },
  );
  assert.equal(normOld.set, 'old');
  assert.equal(normOld.logicalOp, 'post_comment');
  assert.equal(normOld.parent?.id, '7fe3fef2-1c63-45d6-a8b5-8c954172eba0');
  assert.equal(normOld.body, 'old hello');
});

test('codex-gpt-rights-evidence linearTarget accepts RetrieveEntities (array & windowed) and rejects incomplete comments', () => {
  const issueUuid = '00000000-0000-4000-a000-000000000896';
  const makeItem = (tool, payload) => ({
    server: 'monotest', tool, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
  });
  const okEntity = {
    id: issueUuid, identifier: 'MON-896', entityName: 'Issue',
    status: { id: 's1', name: 'In Progress' }, updatedAt: '2026-12-22T01:00:00Z',
    comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'probe' }] },
  };
  const res = linearTarget([makeItem('RetrieveEntities', { entities: [okEntity] })], 'MON-896');
  assert.equal(res.comments.length, 1);
  assert.equal(res.updatedAt, '2026-12-22T01:00:00Z');
  // Truncated windowed comments must be rejected.
  assert.throws(() => linearTarget([makeItem('RetrieveEntities', {
    entities: [{ ...okEntity, comments: { page: { offset: 0, hasMore: true, totalCount: 2 }, items: [{ id: 'c1', body: 'probe' }] } }],
  })], 'MON-896'), /incomplete comment read in RetrieveEntities/);
  // Codex GPT rights probe read allow-list stays strictly read-only across both sets.
  for (const name of CODEX_PROBE_LINEAR_READ_TOOLS) {
    assert.equal(isLinearReadTool(name), true, name);
    assert.equal(isLinearWriteTool(name), false, name);
  }
  // QA_LINEAR_TOOLS and WORKER_LINEAR_TOOL_NAMES stay strictly scoped (no DescribeEntityTypes).
  assert.deepEqual([...QA_LINEAR_TOOLS], [...QA_LINEAR_TOOL_NAMES]);
  assert.equal(QA_LINEAR_TOOLS.includes('DescribeEntityTypes'), false);
  assert.equal(WORKER_LINEAR_TOOL_NAMES.includes('DescribeEntityTypes'), false);
});

test('regression(astra-r1 #5 & #6): strict envelope extraction, extractStrictEntityRead, and per-role generic tool restrictions', () => {
  const docUuid = '00000000-0000-4000-8000-000000000501';
  const projUuid = '00000000-0000-4000-8000-000000000502';
  const otherProjUuid = '00000000-0000-4000-8000-000000000503';
  const docEntity = { id: docUuid, entityName: 'Document', body: 'hello', parent: { type: 'Project', id: projUuid }, trashed: false };

  // Strict expectedType envelope: never fall through from `{ document: ... }` when expecting `Issue`.
  assert.deepEqual(extractEntities({ document: docEntity }, 'Issue'), []);
  assert.equal(unwrapSingleEntity({ document: docEntity }, 'Issue'), null);
  assert.equal(unwrapSingleEntity({ document: docEntity }, 'Document')?.id, docUuid);

  // extractStrictEntityRead rejects SearchEntities, ListDocuments, DescribeEntityTypes, trashed, wrong parent, and truncated selectByType.
  assert.equal(extractStrictEntityRead('mcp__linear__SearchEntities', { entityType: 'Document' }, { entities: [docEntity] }, { entityType: 'Document', id: docUuid }).ok, false);
  assert.equal(extractStrictEntityRead('mcp__linear__ListDocuments', {}, { entities: [docEntity] }, { entityType: 'Document', id: docUuid }).ok, false);
  assert.equal(extractStrictEntityRead('mcp__linear__DescribeEntityTypes', {}, { entities: [docEntity] }, { entityType: 'Document', id: docUuid }).ok, false);
  assert.equal(extractStrictEntityRead('mcp__linear__RetrieveEntities', { entities: [{ type: 'Document', id: docUuid }] }, { entities: [{ ...docEntity, trashed: true }] }, { entityType: 'Document', id: docUuid }).reason, 'trashed-entity');
  assert.equal(extractStrictEntityRead('mcp__linear__RetrieveEntities', { entities: [{ type: 'Document', id: docUuid }] }, { entities: [docEntity] }, { entityType: 'Document', id: docUuid, parentType: 'Project', parentId: otherProjUuid }).reason, 'parent-mismatch');
  assert.equal(extractStrictEntityRead('mcp__linear__RetrieveEntities', {
    entities: [{ type: 'Document', id: docUuid }],
    selectByType: { Document: { body: { limit: 1 } } },
  }, { entities: [docEntity] }, { entityType: 'Document', id: docUuid, requireField: 'body' }).reason, 'truncated-selection');
  assert.equal(extractStrictEntityRead('mcp__linear__RetrieveEntities', {
    entities: [{ type: 'Document', id: docUuid }],
    selectByType: { Document: { body: true } },
  }, { entities: [docEntity] }, { entityType: 'Document', id: docUuid, parentType: 'Project', parentId: projUuid, requireField: 'body' }).ok, true);

  // Nested comments.select.body and replies truncation checks.
  assert.equal(selectionTruncatesComments({ select: { body: { grep: 'report' } } }), true);
  assert.equal(selectionTruncatesComments({ select: { body: { limit: 1 } } }), true);
  assert.equal(selectionTruncatesComments({ select: { id: true } }), true);
  assert.equal(selectionTruncatesComments({ select: { body: true, replies: { limit: 2 } } }), true);
  assert.equal(selectionTruncatesComments({ select: { body: true, replies: { select: { body: { grep: 'x' } } } } }), true);
  assert.equal(selectionTruncatesComments({ select: { body: true, replies: { select: { body: true } } } }), false);

  // Per-role restrictions for generic tools (exact parity with old tool lists).
  assert.equal(allowedRetrieveTypesForRole('orchestrator'), null);
  assert.equal(allowedSearchTypesForRole('orchestrator'), null);
  assert.equal(allowedRetrieveTypesForRole('handoff').has('Notification'), false);
  assert.equal(allowedSearchTypesForRole('handoff').has('Notification'), false);
  assert.equal(allowedSearchTypesForRole('handoff').has('Combined'), false);
  for (const stage of ['research', 'discovery', 'design', 'tech-evaluation', 'handoff']) {
    assert.equal(allowedRetrieveTypesForRole(stage).has('IssueLabel'), true, `${stage} retrieve IssueLabel`);
    assert.equal(allowedRetrieveTypesForRole(stage).has('Team'), true, `${stage} retrieve Team`);
    assert.equal(allowedSearchTypesForRole(stage).has('IssueLabel'), true, `${stage} search IssueLabel`);
    assert.equal(allowedSearchTypesForRole(stage).has('Team'), false, `${stage} must not search Team (no list_teams on main)`);
  }
  assert.equal(roleAllowsLinearTool('idea-linear-scout', 'get_team', { creating: false }), true);
  assert.equal(roleAllowsLinearTool('idea-linear-scout', 'ListTeams', { creating: false }), true);
  assert.equal(allowedRetrieveTypesForRole('qa').has('Project'), false);
  assert.equal(allowedSearchTypesForRole('qa').size, 0);
  assert.equal(roleAllowsLinearTool('qa', 'UpdateIssue'), false);
  assert.equal(roleAllowsLinearTool('qa', 'SearchEntities'), false);
  assert.equal(roleAllowsLinearTool('handoff-linear-scout', 'PostComment'), false);
  // UpdateIssue preserves full save_issue-equivalent fields (no worker-only subset).
  for (const field of ['issue', 'title', 'description', 'project', 'team', 'state', 'assignee', 'labels', 'estimate', 'parent', 'issueRelations']) {
    assert.equal(STAGE_UPDATE_ISSUE_ALLOWED_FIELDS.includes(field), true, field);
  }

  // Cross-generation effect keys and pagination stripping + workspace proofs.
  assert.equal(
    linearEffectKey('mcp__linear__save_comment', { issueId: 'MONO-924', body: 'hi' }),
    linearEffectKey('mcp__linear__PostComment', { target: { type: 'Issue', id: 'MONO-924' }, body: 'hi' }),
  );
  assert.deepEqual(
    stripLinearPaginationArgs('mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: projUuid }], selectByType: { Project: { comments: true } } }),
    stripLinearPaginationArgs('mcp__monotest__RetrieveEntities', { entities: [{ type: 'Project', id: projUuid }], selectByType: { Project: { comments: { offset: 50 } } } }),
  );
  assert.equal(isPinnedMonoTestWorkspaceProof(MONOTEST_WORKSPACE_PROOFS.old), true);
  assert.equal(isPinnedMonoTestWorkspaceProof(MONOTEST_WORKSPACE_PROOFS.new), true);
  assert.equal(isPinnedMonoTestWorkspaceProof(MONOTEST_WORKSPACE_PROOFS.auto), true);
  assert.equal(isPinnedMonoTestWorkspaceProof({ ...MONOTEST_WORKSPACE_PROOFS.new, equals: 'Wrong Space' }), false);
  assert.equal(isPinnedMonoTestWorkspaceProof({ ...MONOTEST_WORKSPACE_PROOFS.auto, candidates: [{ ...MONOTEST_WORKSPACE_PROOFS.new, equals: 'Wrong Space' }] }), false);
});

test('regression(astra-r2 #5, #9, #10): ambiguous wrappers are rejected, full and replace effect keys collide, and auto workspace proof is pinned', () => {
  const issueUuid = '00000000-0000-4000-8000-000000000511';
  const docUuid = '00000000-0000-4000-8000-000000000512';
  const projUuid = '00000000-0000-4000-8000-000000000513';
  const ambiguous = {
    issue: { id: issueUuid, entityName: 'Issue', identifier: 'Q-1' },
    document: { id: docUuid, entityName: 'Document', title: 'PRD' },
  };
  assert.deepEqual(extractEntities(ambiguous, 'Issue'), []);
  assert.equal(unwrapSingleEntity(ambiguous, 'Issue'), null);
  assert.deepEqual(extractEntities(ambiguous, 'Document'), []);
  assert.equal(unwrapSingleEntity(ambiguous, 'Document'), null);

  // Full string writes and single replace op arrays produce identical canonical effect keys.
  assert.equal(
    linearEffectKey('mcp__linear__save_document', { id: docUuid, content: 'x' }),
    linearEffectKey('mcp__linear__UpdateDocument', { document: { id: docUuid }, content: [{ type: 'replace', value: 'x' }] }),
  );
  assert.equal(
    linearEffectKey('mcp__linear__save_issue', { id: issueUuid, description: 'body' }),
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, description: [{ type: 'replace', value: 'body' }] }),
  );
  assert.equal(
    linearEffectKey('mcp__linear__save_project', { id: projUuid, description: 'spec' }),
    linearEffectKey('mcp__linear__UpdateProject', { project: { id: projUuid }, content: [{ type: 'replace', value: 'spec' }] }),
  );
  // Patch ops still stay distinct from full/replace writes.
  assert.notEqual(
    linearEffectKey('mcp__linear__save_document', { id: docUuid, content: 'x' }),
    linearEffectKey('mcp__linear__UpdateDocument', { document: { id: docUuid }, content: [{ type: 'patch', value: 'x' }] }),
  );

  // Auto workspace proof contains both pinned candidates and retains equals: 'Mono Test'.
  assert.equal(MONOTEST_WORKSPACE_PROOFS.auto.mode, 'auto');
  assert.equal(MONOTEST_WORKSPACE_PROOFS.auto.equals, 'Mono Test');
  assert.deepEqual(MONOTEST_WORKSPACE_PROOFS.auto.candidates.map(c => c.generation), ['new', 'old']);
});

test('regression(astra-r3 #6 & #9): design-*-linear-scout resolves as scout (not design), no Team search on stages/scouts, and linearEffectKey preserves all issue fields', () => {
  const issueUuid = '00000000-0000-4000-8000-000000000521';
  const userA = '00000000-0000-4000-8000-000000000522';
  const userB = '00000000-0000-4000-8000-000000000523';

  // #6 Removal 6: design-paper-linear-scout matches scout suffix before design prefix.
  for (const scoutRole of ['design-paper-linear-scout', 'design-figma-linear-scout', 'design-wonder-linear-scout']) {
    assert.equal(allowedRetrieveTypesForRole(scoutRole).has('Initiative'), true, `${scoutRole} retrieve Initiative`);
    assert.equal(allowedRetrieveTypesForRole(scoutRole).has('ProjectUpdate'), true, `${scoutRole} retrieve ProjectUpdate`);
    assert.equal(allowedSearchTypesForRole(scoutRole).has('IssueLabel'), false, `${scoutRole} must not search IssueLabel`);
    assert.equal(allowedSearchTypesForRole(scoutRole).has('Team'), false, `${scoutRole} must not search Team`);
    assert.equal(roleAllowsLinearTool(scoutRole, 'get_status_updates'), true, `${scoutRole} get_status_updates`);
    assert.equal(roleAllowsLinearTool(scoutRole, 'ListProjectUpdates'), true, `${scoutRole} ListProjectUpdates`);
    assert.equal(roleAllowsLinearTool(scoutRole, 'PostComment'), false, `${scoutRole} stays read-only`);
  }
  // Control: actual design-paper stage keeps design rights (IssueLabel search, no Initiative).
  assert.equal(allowedSearchTypesForRole('design-paper').has('IssueLabel'), true);
  assert.equal(allowedRetrieveTypesForRole('design-paper').has('Initiative'), false);
  // Stages and scouts have no Team search (main lacks list_teams for them).
  for (const r of ['idea', 'idea-linear-scout', 'handoff', 'handoff-linear-scout']) {
    assert.equal(allowedSearchTypesForRole(r).has('Team'), false, `${r} must not search Team`);
  }

  // #9: linearEffectKey keeps priority, assignee, labels, etc., so distinct updates never collide.
  assert.notEqual(
    linearEffectKey('mcp__linear__save_issue', { id: issueUuid, priority: 1 }),
    linearEffectKey('mcp__linear__save_issue', { id: issueUuid, priority: 2 }),
  );
  assert.notEqual(
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, priority: 1 }),
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, priority: 2 }),
  );
  assert.notEqual(
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, assignee: { id: userA } }),
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, assignee: { id: userB } }),
  );
  // Control: semantically equivalent old/new calls with matching fields STILL collide.
  assert.equal(
    linearEffectKey('mcp__linear__save_issue', { id: issueUuid, priority: 1, assignee: userA }),
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, priority: 1, assignee: { id: userA } }),
  );
  assert.equal(
    linearEffectKey('mcp__linear__save_issue', { id: issueUuid, priority: 1 }),
    linearEffectKey('mcp__linear__UpdateIssue', { issue: { id: issueUuid }, priority: { type: 'Urgent' } }),
  );
});

test('regression(astra-r1 #14): codex-gpt-rights-evidence linearTarget pins single UUID, rejects trashed/conflicting entities and nested comment truncation', () => {
  const uuid1 = '00000000-0000-4000-a000-000000000896';
  const uuid2 = '00000000-0000-4000-a000-000000000897';
  const makeItem = (tool, payload, args = {}) => ({
    server: 'monotest', tool, status: 'completed', arguments: args,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
  });
  const issue1 = {
    id: uuid1, identifier: 'MON-896', entityName: 'Issue', trashed: false,
    status: { id: 's1', name: 'In Progress' }, updatedAt: '2026-12-22T01:00:00Z',
  };
  const issue2WithComments = {
    id: uuid2, identifier: 'MON-896', entityName: 'Issue', trashed: false,
    status: { id: 's1', name: 'In Progress' }, updatedAt: '2026-12-22T01:00:00Z',
    comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'probe' }] },
  };
  // Merging status from uuid1 and comments from uuid2 with same short key MON-896 MUST fail.
  assert.throws(() => linearTarget([
    makeItem('RetrieveEntities', { entities: [issue1] }),
    makeItem('RetrieveEntities', { entities: [issue2WithComments] }),
  ], 'MON-896'), /conflicting target issue UUIDs/);
  // Trashed Issue MUST fail.
  assert.throws(() => linearTarget([
    makeItem('RetrieveEntities', { entities: [{ ...issue1, trashed: true, comments: [{ id: 'c1', body: 'probe' }] }] }),
  ], 'MON-896'), /trashed or invalid target issue entity/);
  // Nested comments.select.body.grep MUST fail.
  assert.throws(() => linearTarget([
    makeItem('RetrieveEntities', {
      entities: [{ ...issue1, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'probe' }] } }],
    }, { entities: [{ type: 'Issue', id: 'MON-896' }], selectByType: { Issue: { comments: { select: { body: { grep: 'probe' } } } } } }),
  ], 'MON-896'), /truncated comment read/);
  // Same UUID across two clean reads passes.
  const ok = linearTarget([
    makeItem('RetrieveEntities', { entities: [issue1] }),
    makeItem('RetrieveEntities', { entities: [{ ...issue1, comments: { page: { offset: 0, hasMore: false, totalCount: 1 }, items: [{ id: 'c1', body: 'probe' }] } }] }),
  ], 'MON-896');
  assert.deepEqual(ok.status, { id: 's1', name: 'In Progress' });
  assert.equal(ok.updatedAt, '2026-12-22T01:00:00Z');
  assert.equal(ok.comments.length, 1);
});

test('regression(astra-r4 P1.1): create_project linearEffectKey normalizes addTeams/setTeams/teams into one team ID list', () => {
  const teamA = '00000000-0000-4000-a000-000000000010';
  const teamB = '00000000-0000-4000-a000-000000000011';
  const projId = '00000000-0000-4000-a000-000000000012';

  // Astra input: save_project({ name: 'X', addTeams: [T] }) and CreateProject({ name: 'X', teams: [{ id: T }] }) collide.
  assert.equal(
    linearEffectKey('mcp__linear__save_project', { name: 'X', addTeams: [teamA] }),
    linearEffectKey('mcp__linear__CreateProject', { name: 'X', teams: [{ id: teamA }] }),
  );
  // setTeams on create also normalizes to the same team ID list (order-independent).
  assert.equal(
    linearEffectKey('mcp__linear__save_project', { name: 'X', setTeams: [teamB, teamA] }),
    linearEffectKey('mcp__linear__CreateProject', { name: 'X', teams: [{ id: teamA }, { id: teamB }] }),
  );
  // Control: different team IDs or different project names stay distinct.
  assert.notEqual(
    linearEffectKey('mcp__linear__save_project', { name: 'X', addTeams: [teamA] }),
    linearEffectKey('mcp__linear__CreateProject', { name: 'X', teams: [{ id: teamB }] }),
  );
  assert.notEqual(
    linearEffectKey('mcp__linear__save_project', { name: 'X', addTeams: [teamA] }),
    linearEffectKey('mcp__linear__CreateProject', { name: 'Y', teams: [{ id: teamA }] }),
  );
  // Control: on update_project, addTeams vs setTeams preserve distinct semantics.
  assert.notEqual(
    linearEffectKey('mcp__linear__save_project', { id: projId, addTeams: [teamA] }),
    linearEffectKey('mcp__linear__save_project', { id: projId, setTeams: [teamA] }),
  );
});

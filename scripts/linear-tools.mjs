// Single source of truth for Linear's MCP tool set, plus normalizers for
// transcript calls and payloads.
// Zero internal repo imports so this module can be copied alongside out-of-pack
// boundary hooks under <monoRoot>/hooks/.

const ANY_UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MCP_TOOL_RE = /^mcp__([\w-]+)__([A-Za-z_][A-Za-z0-9_]*)$/u;

export const isAnyUuid = value => typeof value === 'string' && ANY_UUID_RE.test(value);
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (obj, key) => isObj(obj) && Object.hasOwn(obj, key);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

export function splitMcpTool(name) {
  if (typeof name !== 'string') return null;
  const match = MCP_TOOL_RE.exec(name);
  return match ? { server: match[1], tool: match[2] } : null;
}

export function stripLinearPrefix(name) {
  if (typeof name !== 'string') return '';
  const mcp = splitMcpTool(name);
  if (mcp) return mcp.tool;
  const dotted = /^linear[._]([A-Za-z_][A-Za-z0-9_]*)$/u.exec(name);
  if (dotted) return dotted[1];
  return name;
}

// Complete inventories of read-only and mutating Linear MCP tools.
// Anything outside ALL_LINEAR_READ_TOOLS fails closed as non-read.
export const NEW_LINEAR_READ_TOOLS = Object.freeze([
  'AggregateInitiatives',
  'AggregateProjects',
  'CheckTriageResponsibility',
  'DescribeEntityTypes',
  'ExtractImages',
  'GenerateReleaseNoteContent',
  'GetCurrentUser',
  'GetProjectUpdateDraft',
  'GetPullRequestCheckLogs',
  'GetPullRequestDiff',
  'GetPullRequestFile',
  'GetRiskAssessment',
  'ListAutomationRepositories',
  'ListAutomations',
  'ListCycles',
  'ListDocumentTemplates',
  'ListDocuments',
  'ListEligibleTeamsForSkillSharing',
  'ListInboxNotifications',
  'ListInitiativeLabels',
  'ListInitiativeUpdates',
  'ListInitiativeViews',
  'ListInitiativesInView',
  'ListIssueLabels',
  'ListIssueTemplates',
  'ListIssueViews',
  'ListIssues',
  'ListProjectLabels',
  'ListProjectTemplates',
  'ListProjectUpdates',
  'ListProjectViews',
  'ListProjects',
  'ListPullRequests',
  'ListReleaseNotes',
  'ListReleasePipelines',
  'ListReleases',
  'ListReviewCriteria',
  'ListTeamMembers',
  'ListTeamResources',
  'ListTeams',
  'ListUserSkills',
  'ListUsers',
  'ListWorkspaceResources',
  'QueryInitiativeActivity',
  'QueryIssueActivity',
  'QueryProjectActivity',
  'ReadFile',
  'ReadSkillGuide',
  'RetrieveEntities',
  'SearchDocumentation',
  'SearchEntities',
  'SuggestDocumentProperties',
  'SuggestIconProperties',
  'SuggestInitiativeProperties',
  'SuggestIssueProperties',
  'SuggestProjectProperties',
  'SuggestReleaseProperties',
  'ViewImage',
]);

export const NEW_LINEAR_WRITE_TOOLS = Object.freeze([
  'AddTeamMember',
  'BulkAddTeamMember',
  'BulkUpdateIssue',
  'CreateAttachmentFromUpload',
  'CreateAutomation',
  'CreateDocument',
  'CreateDocumentTemplate',
  'CreateFile',
  'CreateInitiative',
  'CreateInitiativeLabel',
  'CreateInitiativeUpdate',
  'CreateInitiativeView',
  'CreateIssue',
  'CreateIssueLabel',
  'CreateIssueTemplate',
  'CreateIssueView',
  'CreateProject',
  'CreateProjectLabel',
  'CreateProjectMilestone',
  'CreateProjectSlackChannel',
  'CreateProjectTemplate',
  'CreateProjectUpdate',
  'CreateProjectView',
  'CreateRelease',
  'CreateReleaseNote',
  'CreateTeam',
  'CreateTeamResource',
  'CreateUserSkill',
  'CreateWorkspaceResource',
  'DeleteAttachment',
  'DeleteAutomation',
  'DeleteComment',
  'DeleteDocument',
  'DeleteDocumentTemplate',
  'DeleteInitiative',
  'DeleteInitiativeLabel',
  'DeleteInitiativeUpdate',
  'DeleteInitiativeUpdateDraft',
  'DeleteInitiativeView',
  'DeleteIssue',
  'DeleteIssueLabel',
  'DeleteIssueView',
  'DeleteProject',
  'DeleteProjectLabel',
  'DeleteProjectMilestone',
  'DeleteProjectUpdate',
  'DeleteProjectUpdateDraft',
  'DeleteProjectView',
  'DeletePullRequestComment',
  'DeleteReviewCriterion',
  'DeleteTeamResource',
  'DeleteUserSkill',
  'DeleteWorkspaceResource',
  'EditAutomation',
  'EditComment',
  'EditPullRequestComment',
  'EnablePullRequestAutoMerge',
  'MergeInitiativeLabels',
  'MergeIssueLabels',
  'MergeProjectLabels',
  'MergePullRequest',
  'PinDocument',
  'PostComment',
  'PrepareFileUpload',
  'RemoveTeamMember',
  'RerunPullRequestReview',
  'ResolveComment',
  'RestoreDocument',
  'RestoreInitiative',
  'RestoreInitiativeLabel',
  'RestoreIssue',
  'RestoreIssueLabel',
  'RestoreProject',
  'RestoreProjectLabel',
  'RetireInitiativeLabel',
  'RetireIssueLabel',
  'RetireProjectLabel',
  'RetryPullRequestCheck',
  'RunAutomation',
  'SaveReviewCriterion',
  'SetReminder',
  'ShareDocument',
  'SubmitPullRequestReview',
  'UpdateAutomation',
  'UpdateCycle',
  'UpdateDocument',
  'UpdateDocumentTemplate',
  'UpdateInboxNotification',
  'UpdateInitiative',
  'UpdateInitiativeLabel',
  'UpdateInitiativeUpdate',
  'UpdateInitiativeView',
  'UpdateIssue',
  'UpdateIssueLabel',
  'UpdateIssueTemplate',
  'UpdateIssueView',
  'UpdateProject',
  'UpdateProjectLabel',
  'UpdateProjectMilestone',
  'UpdateProjectTemplate',
  'UpdateProjectUpdate',
  'UpdateProjectView',
  'UpdatePullRequest',
  'UpdatePullRequestReviewFinding',
  'UpdateRelease',
  'UpdateReleaseNote',
  'UpdateRiskAssessment',
  'UpdateTeam',
  'UpdateTeamMemberRole',
  'UpdateTeamResource',
  'UpdateUserSkill',
  'UpdateWorkspaceResource',
  'UpsertInitiativeUpdateDraft',
  'UpsertProjectUpdateDraft',
]);

const READ_SET = new Set(NEW_LINEAR_READ_TOOLS);
const WRITE_SET = new Set(NEW_LINEAR_WRITE_TOOLS);

export function isLinearReadTool(name) {
  return READ_SET.has(stripLinearPrefix(name));
}

export function isLinearWriteTool(name) {
  return WRITE_SET.has(stripLinearPrefix(name));
}

export function isNewLinearTool(name) {
  const bare = stripLinearPrefix(name);
  return READ_SET.has(bare) || WRITE_SET.has(bare);
}

// Initial / required read tool names for a given logical read operation.
export function readToolsForInitial(initialOp) {
  if (initialOp === 'read_team') return Object.freeze(['RetrieveEntities', 'ListTeams']);
  if (['read_project', 'read_issue', 'read_document'].includes(initialOp)) return Object.freeze(['RetrieveEntities']);
  return Object.freeze([initialOp]);
}

// --- Payload & entity normalizers ---

export function unwrapMcpPayload(value) {
  if (value == null) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  if (Array.isArray(value)) {
    if (value.length === 1 && isObj(value[0]) && value[0].type === 'text' && typeof value[0].text === 'string') {
      if (value[0].isError || value[0].is_error) return null;
      try { return JSON.parse(value[0].text); } catch { return null; }
    }
    return value;
  }
  if (!isObj(value)) return value;
  if (value.isError || value.is_error) return null;
  if (Array.isArray(value.content)) {
    if (value.content.some(block => block?.isError || block?.is_error)) return null;
    if (value.structuredContent != null) return value.structuredContent;
    if (value.content.length === 1 && value.content[0]?.type === 'text' && typeof value.content[0].text === 'string') {
      try { return JSON.parse(value.content[0].text); } catch { return null; }
    }
    return null;
  }
  if (value.structuredContent != null) return value.structuredContent;
  return value;
}

export function entityTypeOf(entity) {
  if (!isObj(entity)) return null;
  if (typeof entity.entityName === 'string' && entity.entityName) return entity.entityName;
  if (typeof entity.type === 'string' && /^[A-Z]/.test(entity.type)) return entity.type;
  return null;
}

function isNewEntityShape(entity) {
  if (!isObj(entity)) return false;
  if (typeof entity.entityName === 'string') return true;
  if (typeof entity.type === 'string' && /^[A-Z]/.test(entity.type) && !has(entity, 'uuid')) return true;
  return isAnyUuid(entity.id) && !has(entity, 'uuid') && (has(entity, 'identifier') || has(entity, 'leadTeam') || has(entity, 'parent') || has(entity, 'body'));
}

const WRAPPER_KEYS = Object.freeze({
  Project: 'project',
  Issue: 'issue',
  Document: 'document',
  Comment: 'comment',
  Team: 'team',
  Initiative: 'initiative',
  Attachment: 'attachment',
  IssueLabel: 'label',
  ProjectUpdate: 'projectUpdate',
  ProjectMilestone: 'milestone',
});

const ALL_WRAPPER_KEY_SET = Object.freeze(new Set(Object.values(WRAPPER_KEYS)));

function matchesExpectedType(entity, expectedType) {
  if (!expectedType) return true;
  const actual = entityTypeOf(entity);
  return !actual || actual === expectedType;
}

export function extractEntities(data, expectedType = null) {
  const payload = unwrapMcpPayload(data);
  if (!payload) return [];
  if (Array.isArray(payload)) {
    return payload.filter(e => isObj(e) && matchesExpectedType(e, expectedType));
  }
  if (!isObj(payload)) return [];
  if (Array.isArray(payload.entities)) {
    return payload.entities.filter(e => isObj(e) && matchesExpectedType(e, expectedType));
  }
  if (Array.isArray(payload.results)) {
    return payload.results.filter(e => isObj(e) && matchesExpectedType(e, expectedType));
  }
  if (Array.isArray(payload.items)) {
    return payload.items.filter(e => isObj(e) && matchesExpectedType(e, expectedType));
  }
  if (isObj(payload.entity)) {
    return matchesExpectedType(payload.entity, expectedType) ? [payload.entity] : [];
  }
  // Only unwrap wrapper keys like `{ document: { ... }, success: true }` when the
  // outer payload is NOT already an entity itself (otherwise nested relations like
  // `document.project` would be mistaken for a wrapped entity).
  const alreadyEntity = isAnyUuid(payload.id) || isAnyUuid(payload.uuid) ||
    has(payload, 'entityName') || has(payload, '__typename');
  if (!alreadyEntity) {
    const presentWrappers = [...ALL_WRAPPER_KEY_SET].filter(key => isObj(payload[key]));
    if (expectedType) {
      const expectedKey = WRAPPER_KEYS[expectedType];
      // Strict expected envelope: reject both foreign wrappers (e.g. `{ document }`
      // when expecting `Issue`) and ambiguous multi-wrapper envelopes (`{ issue, document }`).
      if (presentWrappers.some(key => key !== expectedKey)) return [];
      if (expectedKey && isObj(payload[expectedKey])) {
        const wrapped = payload[expectedKey];
        return matchesExpectedType(wrapped, expectedType) ? [wrapped] : [];
      }
    } else {
      const wrappedKeys = presentWrappers.filter(
        key => isAnyUuid(payload[key].id) || isAnyUuid(payload[key].uuid)
      );
      if (wrappedKeys.length === 1) return [payload[wrappedKeys[0]]];
      if (wrappedKeys.length > 1) return [];
    }
  }
  if (!matchesExpectedType(payload, expectedType)) return [];
  return [payload];
}

export function unwrapSingleEntity(data, expectedType = null) {
  const list = extractEntities(data, expectedType);
  return list.length === 1 ? list[0] : null;
}

// Three-state field classifiers: keep absent, null, valid-present, malformed,
// and conflict as distinct states everywhere without substituting fields.
function classifyStringField(raw, key) {
  if (!has(raw, key)) return { state: 'absent', value: undefined };
  const val = raw[key];
  if (val === null) return { state: 'null', value: null };
  if (nonempty(val)) return { state: 'present', value: val };
  return { state: 'malformed', value: val };
}

function classifyTextField(raw, key) {
  if (!has(raw, key)) return { state: 'absent', value: undefined };
  const val = raw[key];
  if (val === null) return { state: 'null', value: null };
  if (typeof val === 'string') return { state: 'present', value: val };
  return { state: 'malformed', value: val };
}

function classifyArrayField(raw, key) {
  if (!has(raw, key)) return { state: 'absent', value: undefined };
  const val = raw[key];
  if (val === null) return { state: 'null', value: null };
  if (Array.isArray(val)) return { state: 'present', value: val };
  return { state: 'malformed', value: val };
}

function classifyRefField(raw, key) {
  if (!has(raw, key)) return { state: 'absent', value: undefined };
  const val = raw[key];
  if (val === null) return { state: 'null', value: null };
  if (isObj(val) && nonempty(val.id)) return { state: 'present', value: val.id, raw: val };
  return { state: 'malformed', value: val };
}

// Inspect both scalar ID (e.g. projectId) and ref object (e.g. project) without
// silently preferring one over the other; flag any conflict or malformed entry.
function classifyLinkedId(raw, idKey, objKey, { allowLegacyDisplayString = false } = {}) {
  const idF = classifyStringField(raw, idKey);
  let objF;
  if (!has(raw, objKey)) {
    objF = { state: 'absent', value: undefined };
  } else if (raw[objKey] === null) {
    objF = { state: 'null', value: null };
  } else if (isObj(raw[objKey]) && nonempty(raw[objKey].id)) {
    objF = { state: 'present', value: raw[objKey].id };
  } else if (allowLegacyDisplayString && typeof raw[objKey] === 'string' && has(raw, idKey)) {
    // Old snake_case Linear responses include a display-name string alongside projectId/teamId.
    objF = { state: 'absent', value: undefined };
  } else {
    objF = { state: 'malformed', value: raw[objKey] };
  }
  const present = [idF, objF].filter(f => f.state !== 'absent');
  if (!present.length) return { state: 'absent', value: undefined };
  if (present.some(f => f.state === 'malformed')) return { state: 'malformed', value: undefined };
  const nonNull = present.filter(f => f.state === 'present');
  const nulls = present.filter(f => f.state === 'null');
  if (nonNull.length && nulls.length) return { state: 'conflict', value: undefined };
  if (nonNull.length > 1 && new Set(nonNull.map(f => f.value)).size > 1) {
    return { state: 'conflict', value: undefined };
  }
  if (nonNull.length) return { state: 'present', value: nonNull[0].value };
  return { state: 'null', value: null };
}

// Inspect every present container link on a Document (parent, projectId, project,
// issueId, issue, initiativeId, initiative) and flag any conflict or malformed link.
function classifyDocumentContainers(raw, isNew) {
  const links = [];
  if (has(raw, 'parent')) {
    const val = raw.parent;
    if (val === null) {
      links.push({ field: 'parent', kind: 'any', state: 'null', type: null, id: null });
    } else if (isObj(val) && nonempty(entityTypeOf(val)) && nonempty(val.id)) {
      const t = entityTypeOf(val);
      links.push({ field: 'parent', kind: t, state: 'present', type: t, id: val.id });
    } else {
      links.push({ field: 'parent', kind: 'any', state: 'malformed', type: null, id: null });
    }
  }
  for (const [idKey, objKey, kind] of [
    ['projectId', 'project', 'Project'],
    ['issueId', 'issue', 'Issue'],
    ['initiativeId', 'initiative', 'Initiative'],
  ]) {
    if (has(raw, idKey)) {
      const val = raw[idKey];
      if (val === null) links.push({ field: idKey, kind, state: 'null', type: kind, id: null });
      else if (nonempty(val)) links.push({ field: idKey, kind, state: 'present', type: kind, id: val });
      else links.push({ field: idKey, kind, state: 'malformed', type: kind, id: null });
    }
    if (has(raw, objKey)) {
      const val = raw[objKey];
      if (val === null) {
        links.push({ field: objKey, kind, state: 'null', type: kind, id: null });
      } else if (isObj(val) && nonempty(val.id)) {
        links.push({ field: objKey, kind, state: 'present', type: kind, id: val.id });
      } else if (!isNew && typeof val === 'string' && has(raw, idKey)) {
        // Legacy display string alongside id field.
      } else {
        links.push({ field: objKey, kind, state: 'malformed', type: kind, id: null });
      }
    }
  }
  if (!links.length) return { state: 'absent', type: null, id: null, links };
  if (links.some(l => l.state === 'malformed')) return { state: 'conflict', type: null, id: null, links };
  const nonNull = links.filter(l => l.state === 'present');
  const nulls = links.filter(l => l.state === 'null');
  if (!nonNull.length) return { state: 'null', type: null, id: null, links };
  const targetType = nonNull[0].type;
  const targetId = nonNull[0].id;
  if (nonNull.some(l => l.type !== targetType || l.id !== targetId)) {
    return { state: 'conflict', type: null, id: null, links };
  }
  if (nulls.some(l => l.kind === 'any' || l.kind === targetType)) {
    return { state: 'conflict', type: null, id: null, links };
  }
  return { state: 'present', type: targetType, id: targetId, links };
}

export function normalizeProjectEntity(raw) {
  if (!isObj(raw)) return null;
  const isNew = isNewEntityShape(raw) || (isAnyUuid(raw.id) && !has(raw, 'uuid')) ||
    (typeof raw.identifier === 'string' && !has(raw, 'uuid'));
  const uuidField = classifyStringField(raw, isNew ? 'id' : 'uuid');
  const keyField = classifyStringField(raw, isNew ? 'identifier' : 'id');
  const urlField = classifyStringField(raw, 'url');
  // Never substitute leadTeam for teams, and never substitute short description for content.
  const teamsField = classifyArrayField(raw, 'teams');
  const leadTeamField = classifyRefField(raw, 'leadTeam');
  const bodyField = classifyTextField(raw, isNew ? 'content' : 'description');
  const shortDescriptionField = classifyTextField(raw, isNew ? 'description' : 'summary');
  return {
    raw,
    isNew,
    type: entityTypeOf(raw) ?? 'Project',
    uuidField,
    keyField,
    urlField,
    teamsField,
    leadTeamField,
    bodyField,
    shortDescriptionField,
    uuid: uuidField.state === 'present' ? uuidField.value : null,
    key: keyField.state === 'present' ? keyField.value : null,
    name: raw.name,
    url: urlField.state === 'present' ? urlField.value : (urlField.state === 'null' ? null : undefined),
    teams: teamsField.state === 'present' ? teamsField.value : null,
    hasTeams: teamsField.state !== 'absent',
    leadTeam: leadTeamField.state === 'present' ? leadTeamField.raw : null,
    status: raw.status,
    statusName: typeof raw.status === 'string' ? raw.status : raw.status?.name,
    body: bodyField.state === 'present' ? bodyField.value : undefined,
    shortDescription: shortDescriptionField.state === 'present' ? shortDescriptionField.value : undefined,
    description: raw.description,
    content: raw.content,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    trashed: raw.trashed === true,
    comments: raw.comments,
  };
}

export function normalizeIssueEntity(raw) {
  if (!isObj(raw)) return null;
  const isNew = isNewEntityShape(raw) || (isAnyUuid(raw.id) && !has(raw, 'uuid')) ||
    (typeof raw.identifier === 'string' && !has(raw, 'uuid'));
  const uuidField = classifyStringField(raw, isNew ? 'id' : 'uuid');
  const keyField = classifyStringField(raw, isNew ? 'identifier' : 'id');
  const urlField = classifyStringField(raw, 'url');
  const projectField = classifyLinkedId(raw, 'projectId', 'project', { allowLegacyDisplayString: !isNew });
  const teamField = classifyLinkedId(raw, 'teamId', 'team', { allowLegacyDisplayString: !isNew });
  const projectConflict = projectField.state === 'conflict' || projectField.state === 'malformed';
  const teamConflict = teamField.state === 'conflict' || teamField.state === 'malformed';
  const statusName = typeof raw.status === 'string' ? raw.status : raw.status?.name;
  return {
    raw,
    isNew,
    type: entityTypeOf(raw) ?? 'Issue',
    uuidField,
    keyField,
    urlField,
    projectField,
    teamField,
    projectConflict,
    teamConflict,
    uuid: uuidField.state === 'present' ? uuidField.value : null,
    key: keyField.state === 'present' ? keyField.value : null,
    title: raw.title,
    url: urlField.state === 'present' ? urlField.value : (urlField.state === 'null' ? null : undefined),
    projectId: projectField.state === 'present' ? projectField.value : (projectField.state === 'null' ? null : undefined),
    hasProject: projectField.state !== 'absent',
    teamId: teamField.state === 'present' ? teamField.value : null,
    hasTeam: teamField.state !== 'absent',
    team: raw.team ?? null,
    description: raw.description,
    status: raw.status,
    statusName,
    statusType: raw.statusType,
    labels: raw.labels,
    attachments: raw.attachments,
    comments: raw.comments,
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt,
    trashed: raw.trashed === true,
  };
}

export function normalizeDocumentEntity(raw) {
  if (!isObj(raw)) return null;
  const isNew = isNewEntityShape(raw) || has(raw, 'parent') || has(raw, 'body');
  const idField = classifyStringField(raw, 'id');
  const urlField = classifyStringField(raw, 'url');
  const containerField = classifyDocumentContainers(raw, isNew);
  const containerConflict = containerField.state === 'conflict';
  const parentType = containerField.state === 'present' ? containerField.type : null;
  const projectId = containerField.state === 'present' && containerField.type === 'Project' ? containerField.id : null;
  const initiativeId = containerField.state === 'present' && containerField.type === 'Initiative' ? containerField.id : null;
  const issueId = containerField.state === 'present' && containerField.type === 'Issue' ? containerField.id : null;
  const bodyField = classifyTextField(raw, has(raw, 'body') ? 'body' : 'content');
  const bodyConflict = has(raw, 'body') && has(raw, 'content') && raw.body !== raw.content;
  const body = !bodyConflict && bodyField.state === 'present' ? bodyField.value : undefined;
  return {
    raw,
    isNew,
    type: entityTypeOf(raw) ?? 'Document',
    idField,
    urlField,
    containerField,
    containerConflict,
    bodyField,
    bodyConflict,
    id: idField.state === 'present' ? idField.value : null,
    title: raw.title,
    body,
    content: body,
    url: urlField.state === 'present' ? urlField.value : (urlField.state === 'null' ? null : undefined),
    parentType,
    projectId,
    initiativeId,
    issueId,
    parentDocumentId: raw.parentDocument?.id ?? raw.parentDocumentId ?? null,
    workspaceLevel: raw.workspaceLevel === true,
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt,
    trashed: raw.trashed === true,
    comments: raw.comments,
  };
}

export function normalizeTeamEntity(raw) {
  if (!isObj(raw)) return null;
  const idField = classifyStringField(raw, 'id');
  const keyField = classifyStringField(raw, 'key');
  const urlField = classifyStringField(raw, 'url');
  return {
    raw,
    type: entityTypeOf(raw) ?? 'Team',
    idField,
    keyField,
    urlField,
    id: idField.state === 'present' ? idField.value : null,
    key: keyField.state === 'present' ? keyField.value : null,
    name: raw.name,
    url: urlField.state === 'present' ? urlField.value : (urlField.state === 'null' ? null : undefined),
    retired: raw.retired === true,
    issueStates: raw.issueStates,
  };
}

export function normalizeInitiativeEntity(raw) {
  if (!isObj(raw)) return null;
  const isNew = isNewEntityShape(raw) || (isAnyUuid(raw.id) && !has(raw, 'uuid')) ||
    (typeof raw.identifier === 'string' && !has(raw, 'uuid'));
  const idField = classifyStringField(raw, isNew ? 'id' : (has(raw, 'uuid') ? 'uuid' : 'id'));
  const bodyField = classifyTextField(raw, isNew ? 'content' : (has(raw, 'content') ? 'content' : 'description'));
  const shortDescriptionField = classifyTextField(raw, isNew ? 'description' : 'summary');
  const status = typeof raw.status === 'string' ? raw.status : raw.status?.name ?? null;
  return {
    raw,
    isNew,
    type: entityTypeOf(raw) ?? 'Initiative',
    idField,
    bodyField,
    shortDescriptionField,
    id: idField.state === 'present' ? idField.value : null,
    key: raw.identifier ?? null,
    name: raw.name,
    body: bodyField.state === 'present' ? bodyField.value : undefined,
    shortDescription: shortDescriptionField.state === 'present' ? shortDescriptionField.value : undefined,
    status,
    url: raw.url,
    trashed: raw.trashed === true,
    comments: raw.comments,
  };
}

// Extract attachments from either an old Issue object or a new RetrieveEntities Issue.
// Supports both plain arrays and windowed { page, items } lists.
export function extractAttachmentsField(entity) {
  if (!isObj(entity) || !has(entity, 'attachments')) return { present: false, complete: false, items: null };
  const field = entity.attachments;
  if (Array.isArray(field)) return { present: true, complete: true, items: field };
  if (isObj(field) && Array.isArray(field.items) && isObj(field.page) && typeof field.page.hasMore === 'boolean') {
    const offset = field.page.offset ?? 0;
    const total = field.page.totalCount;
    const complete = offset === 0 && field.page.hasMore === false &&
      (total === undefined || field.items.length === total);
    return { present: true, complete, items: field.items, page: field.page };
  }
  return { present: true, complete: false, items: null };
}

function flattenCommentItems(list, flattenReplies) {
  const out = [];
  let incompleteReplies = false;
  for (const item of list) {
    if (!isObj(item)) {
      out.push(item);
      continue;
    }
    out.push(item);
    if (!flattenReplies || !has(item, 'replies') || item.replies == null) continue;
    let replies = null;
    if (Array.isArray(item.replies)) {
      replies = item.replies;
    } else if (isObj(item.replies) && Array.isArray(item.replies.items) && isObj(item.replies.page)) {
      const offset = item.replies.page.offset ?? 0;
      const total = item.replies.page.totalCount;
      if (offset !== 0 || item.replies.page.hasMore !== false ||
          (total !== undefined && item.replies.items.length !== total)) {
        incompleteReplies = true;
      }
      replies = item.replies.items;
    } else {
      incompleteReplies = true;
    }
    if (replies) {
      for (const reply of replies) {
        if (isObj(reply)) {
          out.push(has(reply, 'parentId') || has(reply, 'parent') ? reply : { ...reply, parentId: item.id });
        } else {
          out.push(reply);
        }
      }
    }
  }
  return { items: out, incompleteReplies };
}

// Extract comments from any Linear representation:
// - plain comment array: [...]
// - RetrieveEntities entity wrapper: { entities: [{ id, identifier, comments: [...] | { page, items } }] }
// - single entity object or saved payload with `comments`
// - bare windowed list: { page: { offset, count, totalCount, hasMore }, items: [...] }
export function extractCommentsPayload(raw, { flattenReplies = true } = {}) {
  const value = unwrapMcpPayload(raw);
  if (!value) return null;
  if (Array.isArray(value)) {
    const { items, incompleteReplies } = flattenCommentItems(value, flattenReplies);
    return { mode: 'array', comments: items, complete: !incompleteReplies, incompleteReplies, rawCount: value.length };
  }
  if (!isObj(value)) return null;
  // RetrieveEntities wrapper: require exactly one entity so a multi-entity call is never ambiguous.
  if (Array.isArray(value.entities)) {
    if (value.entities.length !== 1 || !isObj(value.entities[0])) return null;
    const entity = value.entities[0];
    if (!has(entity, 'comments')) return null;
    const inner = extractCommentsPayload(entity.comments, { flattenReplies });
    if (!inner) return null;
    return {
      ...inner,
      entity,
      entityId: typeof entity.id === 'string' ? entity.id : null,
      entityKey: typeof entity.identifier === 'string' ? entity.identifier : null,
      entityType: entityTypeOf(entity),
    };
  }
  // Windowed EntityList: { page: { offset, count, totalCount, hasMore }, items: [...] }
  if (isObj(value.page) && Array.isArray(value.items) && typeof value.page.hasMore === 'boolean') {
    const offset = value.page.offset ?? 0;
    const total = value.page.totalCount;
    const count = value.page.count;
    const validWindow = Number.isInteger(offset) && offset >= 0 &&
      (count === undefined || count === value.items.length) &&
      (total === undefined || (Number.isInteger(total) && offset + value.items.length <= total));
    const { items, incompleteReplies } = flattenCommentItems(value.items, flattenReplies);
    const complete = validWindow && offset === 0 && value.page.hasMore === false &&
      (total === undefined || value.items.length === total) && !incompleteReplies;
    return {
      mode: 'window',
      comments: items,
      page: value.page,
      rawCount: value.items.length,
      validWindow,
      complete,
      incompleteReplies,
    };
  }
  // Object or entity carrying `comments`
  if (has(value, 'comments')) {
    if (Array.isArray(value.comments)) {
      const { items, incompleteReplies } = flattenCommentItems(value.comments, flattenReplies);
      const isCursor = typeof value.hasNextPage === 'boolean';
      return {
        mode: isCursor ? 'cursor' : 'array',
        comments: items,
        rawCount: value.comments.length,
        ...(isCursor ? { hasNextPage: value.hasNextPage, cursor: value.cursor } : {}),
        complete: (isCursor ? !value.hasNextPage : true) && !incompleteReplies,
        incompleteReplies,
        ...(typeof value.issueId === 'string' ? { issueId: value.issueId } : {}),
        ...(typeof value.issueKey === 'string' ? { issueKey: value.issueKey } : {}),
        ...(typeof value.id === 'string' && !has(value, 'hasNextPage') ? { entityId: value.id, entityKey: value.identifier ?? null, entityType: entityTypeOf(value) } : {}),
      };
    }
    if (isObj(value.comments)) {
      const inner = extractCommentsPayload(value.comments, { flattenReplies });
      if (!inner) return null;
      return {
        ...inner,
        entity: value,
        entityId: typeof value.id === 'string' ? value.id : null,
        entityKey: typeof value.identifier === 'string' ? value.identifier : null,
        entityType: entityTypeOf(value),
      };
    }
  }
  return null;
}

// Classify rich-text write inputs (old string vs new Update* patch/replace ops).
// A patch op does NOT prove the final document/description body; body-equality
// verifiers must require a RetrieveEntities read-back for `kind === 'patch'`.
export function extractRichTextWrite(value) {
  if (typeof value === 'string') return { kind: 'full', text: value };
  if (Array.isArray(value) && value.length > 0) {
    for (const op of value) {
      if (!isObj(op) || !['patch', 'replace'].includes(op.type) || typeof op.value !== 'string') {
        return { kind: 'invalid', text: null };
      }
    }
    const last = value.at(-1);
    if (last.type === 'replace') return { kind: 'replace', text: last.value, ops: value };
    return { kind: 'patch', text: null, ops: value };
  }
  return { kind: 'invalid', text: null };
}

// Check whether a RetrieveEntities selectByType selection filters or slices a field.
export function fieldSelection(selectByType, entityType, field) {
  if (!isObj(selectByType) || !isObj(selectByType[entityType])) return undefined;
  return selectByType[entityType][field];
}

export function selectionTruncatesField(selection, { allowWindow = false } = {}) {
  if (selection === undefined || selection === true) return false;
  if (!isObj(selection)) return true;
  if (has(selection, 'grep')) return true;
  if (!allowWindow && (has(selection, 'offset') || has(selection, 'limit'))) return true;
  if (allowWindow) {
    if (has(selection, 'offset') && (!Number.isSafeInteger(selection.offset) || selection.offset < 0)) return true;
    if (has(selection, 'limit') && (!Number.isSafeInteger(selection.limit) || selection.limit <= 0)) return true;
  }
  if (has(selection, 'select') && selection.select !== undefined && !isObj(selection.select)) return true;
  return false;
}

function selectionTruncatesReplyList(replySelection, depth = 0) {
  if (depth > 4) return true;
  if (selectionTruncatesField(replySelection, { allowWindow: false })) return true;
  if (isObj(replySelection) && has(replySelection, 'select')) {
    const sel = replySelection.select;
    if (!isObj(sel)) return true;
    if (!has(sel, 'body') || selectionTruncatesField(sel.body, { allowWindow: false })) return true;
    if (has(sel, 'replies') && selectionTruncatesReplyList(sel.replies, depth + 1)) return true;
  }
  return false;
}

// Recursively check a RetrieveEntities `comments` selection, including nested
// `comments.select.body` and `comments.select.replies` (and their nested `body`).
export function selectionTruncatesComments(selection, { allowWindow = false } = {}) {
  if (selectionTruncatesField(selection, { allowWindow })) return true;
  if (isObj(selection) && has(selection, 'select')) {
    const sel = selection.select;
    if (!isObj(sel)) return true;
    if (!has(sel, 'body') || selectionTruncatesField(sel.body, { allowWindow: false })) return true;
    if (has(sel, 'replies') && selectionTruncatesReplyList(sel.replies, 0)) return true;
  }
  return false;
}

function selectByTypeViolatesField(selectByType, entityType, requireField, allowCommentWindow) {
  const typeSel = isObj(selectByType) && isObj(selectByType[entityType]) ? selectByType[entityType] : null;
  if (!requireField) {
    if (!typeSel) return false;
    // Even without an explicit requireField, reject truncated rich-text fields
    // when they are explicitly requested in selectByType.
    for (const f of ['body', 'content', 'description']) {
      if (has(typeSel, f) && selectionTruncatesField(typeSel[f], { allowWindow: false })) return true;
    }
    return false;
  }
  if (requireField === 'comments') {
    if (typeSel && !has(typeSel, 'comments')) return true;
    return selectionTruncatesComments(typeSel?.comments, { allowWindow: allowCommentWindow });
  }
  if (requireField === 'body') {
    if (!typeSel) return false;
    if (entityType === 'Document') {
      if (has(typeSel, 'body')) return selectionTruncatesField(typeSel.body, { allowWindow: false });
      if (has(typeSel, 'content')) return selectionTruncatesField(typeSel.content, { allowWindow: false });
      return true;
    }
    if (entityType === 'Project' || entityType === 'Initiative') {
      return !has(typeSel, 'content') || selectionTruncatesField(typeSel.content, { allowWindow: false });
    }
    if (entityType === 'Issue') {
      return !has(typeSel, 'description') || selectionTruncatesField(typeSel.description, { allowWindow: false });
    }
    if (entityType === 'Comment') {
      return !has(typeSel, 'body') || selectionTruncatesField(typeSel.body, { allowWindow: false });
    }
    return false;
  }
  if (!typeSel) return false;
  if (!has(typeSel, requireField)) return true;
  return selectionTruncatesField(typeSel[requireField], { allowWindow: false });
}

function entityMatchesParent(entity, entityType, parentType, parentId) {
  if (!parentType && !parentId) return true;
  if (entityType === 'Document') {
    const doc = normalizeDocumentEntity(entity);
    if (!doc || doc.workspaceLevel || doc.containerConflict || doc.containerField.state !== 'present') return false;
    if (parentType && doc.parentType !== parentType) return false;
    if (parentId) {
      if (parentType === 'Initiative') return doc.initiativeId === parentId;
      if (parentType === 'Issue') return doc.issueId === parentId;
      return doc.projectId === parentId;
    }
    return true;
  }
  if (entityType === 'Issue') {
    const iss = normalizeIssueEntity(entity);
    if (!iss || iss.projectConflict) return false;
    if (parentType && parentType !== 'Project') return false;
    return !parentId || (iss.projectField.state === 'present' && iss.projectId === parentId);
  }
  if (entityType === 'Comment') {
    if (parentType === 'Project') return (entity.projectId ?? entity.project?.id) === parentId;
    if (parentType === 'Issue') {
      return (entity.issueId ?? entity.issue?.id) === parentId ||
        (entity.issue?.identifier !== undefined && entity.issue.identifier === parentId);
    }
    if (parentType === 'Document') return (entity.documentId ?? entity.document?.id) === parentId;
    if (parentType === 'Initiative') return (entity.initiativeId ?? entity.initiative?.id) === parentId;
    return false;
  }
  return true;
}

// Shared strict evidence extractor for direct Linear reads across all verifiers.
// Refuses SearchEntities, List*, and DescribeEntityTypes; binds to the RESULT
// entity (exact entityName/type, valid UUID, not trashed/retired, matching parent,
// and complete untruncated selectByType fields).
export function extractStrictEntityRead(toolName, input = {}, result = undefined, {
  entityType = null,
  id = null,
  recordId = null,
  allowKey = false,
  parentType = null,
  parentId = null,
  requireField = null,
  allowCommentWindow = false,
} = {}) {
  const bare = stripLinearPrefix(toolName);
  if (bare !== 'RetrieveEntities') {
    return { ok: false, reason: 'disallowed-read-tool' };
  }
  const payload = unwrapMcpPayload(result);
  if (!payload || !isObj(payload) || payload.error || payload.isError || payload.is_error ||
      payload.errors?.length || payload.success === false) {
    return { ok: false, reason: 'failed-response' };
  }
  const args = isObj(input) ? input : {};
  if (!Array.isArray(payload.entities)) return { ok: false, reason: 'missing-entities' };
  const ents = payload.entities.filter(isObj);
  const wantId = id ?? recordId;

  // 1. Direct top-level entity lookup (unless caller explicitly requested Comment
  //    or recordId is only present inside an entity's `comments` list).
  if (entityType !== 'Comment') {
    const topMatches = ents.filter(ent => {
      const t = entityTypeOf(ent);
      if (!t || (entityType && t !== entityType)) return false;
      if (!wantId) return true;
      return ent.id === wantId || (allowKey && (ent.identifier === wantId || ent.key === wantId));
    });
    if (topMatches.length > 1) return { ok: false, reason: 'ambiguous-entity' };
    if (topMatches.length === 1 && (wantId || ents.length === 1)) {
      const ent = topMatches[0];
      const actualType = entityTypeOf(ent);
      if (!isAnyUuid(ent.id)) return { ok: false, reason: 'invalid-uuid' };
      if (ent.trashed === true || (actualType === 'Team' && ent.retired === true)) {
        return { ok: false, reason: 'trashed-entity' };
      }
      if (!entityMatchesParent(ent, actualType, parentType, parentId)) {
        return { ok: false, reason: 'parent-mismatch' };
      }
      if (selectByTypeViolatesField(args.selectByType, actualType, requireField, allowCommentWindow)) {
        return { ok: false, reason: 'truncated-selection' };
      }
      return {
        ok: true,
        entity: ent,
        entityType: actualType,
        uuid: ent.id,
        key: typeof ent.identifier === 'string' ? ent.identifier : (typeof ent.key === 'string' ? ent.key : null),
        fromNew: true,
      };
    }
    if (entityType !== null || !recordId) {
      return { ok: false, reason: ents.length > 1 && !wantId ? 'ambiguous-entity' : 'not-found' };
    }
  }

  // 2. Comment lookup inside a returned parent entity's `comments` field
  //    (or a standalone Comment entity with verified parent ownership).
  const commentMatches = [];
  for (const ent of ents) {
    const t = entityTypeOf(ent);
    if (!t || !isAnyUuid(ent.id)) continue;
    if (ent.trashed === true) return { ok: false, reason: 'trashed-entity' };
    if (t === 'Comment') {
      if (parentType || parentId) {
        if (!entityMatchesParent(ent, 'Comment', parentType, parentId)) continue;
      }
      if (selectByTypeViolatesField(args.selectByType, 'Comment', 'body', false)) {
        return { ok: false, reason: 'truncated-selection' };
      }
      if (!recordId || ent.id === recordId) {
        const actualParent = ent.projectId || ent.project?.id
          ? { parentType: 'Project', parentId: ent.projectId ?? ent.project.id }
          : ent.issueId || ent.issue?.id
            ? { parentType: 'Issue', parentId: ent.issueId ?? ent.issue.id }
            : ent.documentId || ent.document?.id
              ? { parentType: 'Document', parentId: ent.documentId ?? ent.document.id }
              : ent.initiativeId || ent.initiative?.id
                ? { parentType: 'Initiative', parentId: ent.initiativeId ?? ent.initiative.id }
                : { parentType: parentType ?? null, parentId: parentId ?? null };
        commentMatches.push({ entity: ent, ...actualParent });
      }
      continue;
    }
    if (!has(ent, 'comments')) continue;
    if (parentType && t !== parentType) continue;
    if (parentId && ent.id !== parentId) continue;
    if (selectionTruncatesComments(fieldSelection(args.selectByType, t, 'comments'), { allowWindow: allowCommentWindow })) {
      return { ok: false, reason: 'truncated-selection' };
    }
    const extracted = extractCommentsPayload(ent.comments);
    if (!extracted || extracted.incompleteReplies) return { ok: false, reason: 'incomplete-comments' };
    if (recordId) {
      const hit = extracted.comments.find(c => c?.id === recordId);
      if (hit) {
        if (hit.trashed === true) return { ok: false, reason: 'trashed-entity' };
        commentMatches.push({ entity: hit, parentType: t, parentId: ent.id });
      }
    } else {
      if (extracted.comments.some(c => c?.trashed === true)) return { ok: false, reason: 'trashed-entity' };
      return {
        ok: true,
        entity: ent,
        entityType: 'Comment',
        uuid: ent.id,
        key: typeof ent.identifier === 'string' ? ent.identifier : null,
        parentType: t,
        parentId: ent.id,
        comments: extracted.comments,
        extracted,
        fromNew: true,
      };
    }
  }
  if (commentMatches.length !== 1) return { ok: false, reason: commentMatches.length > 1 ? 'ambiguous-entity' : 'not-found' };
  return {
    ok: true,
    entity: commentMatches[0].entity,
    entityType: 'Comment',
    uuid: commentMatches[0].entity.id,
    key: null,
    parentType: commentMatches[0].parentType,
    parentId: commentMatches[0].parentId,
    fromNew: true,
  };
}

// Strip pagination parameters from a Linear list/RetrieveEntities call's input so
// callers can verify that constant query arguments do not drift between pages.
export function stripLinearPaginationArgs(toolName, input = {}) {
  const bare = stripLinearPrefix(toolName);
  if (!isObj(input)) return input;
  if (bare === 'RetrieveEntities') {
    if (!isObj(input.selectByType)) return { ...input };
    const selectByType = {};
    for (const [type, typeSel] of Object.entries(input.selectByType)) {
      if (isObj(typeSel) && isObj(typeSel.comments)) {
        const { offset: _offset, ...restComments } = typeSel.comments;
        selectByType[type] = { ...typeSel, comments: Object.keys(restComments).length === 0 ? true : restComments };
      } else {
        selectByType[type] = typeSel;
      }
    }
    return { ...input, selectByType };
  }
  const { skip: _skip, offset: _offset, ...rest } = input;
  return rest;
}

const MONOTEST_PROOF = Object.freeze({
  tool: 'mcp__monotest__GetCurrentUser',
  input: Object.freeze({ select: Object.freeze({ organization: true }) }),
  path: Object.freeze(['organization', 'name']),
  equals: 'Mono Test',
});
export const MONOTEST_WORKSPACE_PROOFS = Object.freeze({
  new: MONOTEST_PROOF,
  default: MONOTEST_PROOF,
});

export function isPinnedMonoTestWorkspaceProof(proof) {
  if (!isObj(proof) || proof.equals !== 'Mono Test' || !Array.isArray(proof.path)) return false;
  return proof.tool === MONOTEST_PROOF.tool &&
    JSON.stringify(proof.path) === '["organization","name"]' &&
    isObj(proof.input) && Object.keys(proof.input).length === 1 &&
    isObj(proof.input.select) && Object.keys(proof.input.select).length === 1 &&
    proof.input.select.organization === true;
}

// Normalize a single transcript tool call (name + input + optional result) into
// a canonical logical operation descriptor.
export function normalizeLinearCall(toolName, input = {}, result = undefined) {
  const rawName = stripLinearPrefix(toolName);
  const kind = isLinearReadTool(rawName) ? 'read' : isLinearWriteTool(rawName) ? 'write' : 'unknown';
  const args = isObj(input) ? input : {};
  const base = {
    rawName,
    set: kind === 'unknown' ? 'unknown' : 'new',
    kind,
    logicalOp: null,
    entityType: null,
    targets: [],
    parent: null,
    body: null,
    bodyKind: 'none',
    entities: result !== undefined ? extractEntities(result) : [],
  };

  if (rawName === 'RetrieveEntities') {
    const reqs = Array.isArray(args.entities)
      ? args.entities.filter(e => isObj(e) && nonempty(e.type) && nonempty(e.id)).map(e => ({ type: e.type, id: e.id }))
      : [];
    const types = [...new Set(reqs.map(r => r.type))];
    const entityType = types.length === 1 ? types[0] : null;
    const logicalOp = entityType === 'Project' ? 'read_project'
      : entityType === 'Issue' ? 'read_issue'
      : entityType === 'Document' ? 'read_document'
      : entityType === 'Team' ? 'read_team'
      : entityType === 'Initiative' ? 'read_initiative'
      : entityType === 'User' ? 'read_user'
      : entityType === 'WorkflowState' ? 'read_issue_status'
      : 'retrieve_entities';
    return { ...base, logicalOp, entityType, targets: reqs };
  }
  if (rawName === 'SearchEntities') {
    const entityType = typeof args.entityType === 'string' ? args.entityType : null;
    const logicalOp = entityType === 'Project' ? 'query_projects'
      : entityType === 'Issue' ? 'query_issues'
      : entityType === 'Document' ? 'query_documents'
      : entityType === 'Team' ? 'query_teams'
      : entityType === 'IssueLabel' ? 'query_issue_labels'
      : entityType === 'Initiative' ? 'query_initiatives'
      : entityType === 'User' ? 'query_users'
      : 'search_entities';
    return { ...base, logicalOp, entityType };
  }
  if (rawName === 'DescribeEntityTypes') return { ...base, logicalOp: 'describe_entity_types' };
  if (rawName === 'ListTeams') {
    return { ...base, logicalOp: 'query_teams', entityType: 'Team', targets: nonempty(args.query) ? [{ type: 'Team', id: args.query }] : [] };
  }
  if (rawName === 'ListProjects') return { ...base, logicalOp: 'query_projects', entityType: 'Project' };
  if (rawName === 'ListIssues') return { ...base, logicalOp: 'query_issues', entityType: 'Issue' };
  if (rawName === 'ListDocuments') return { ...base, logicalOp: 'query_documents', entityType: 'Document' };
  if (rawName === 'ListIssueLabels') return { ...base, logicalOp: 'query_issue_labels', entityType: 'IssueLabel' };
  if (rawName === 'ListInitiativesInView') return { ...base, logicalOp: 'query_initiatives', entityType: 'Initiative' };
  if (rawName === 'ListProjectUpdates') return { ...base, logicalOp: 'query_project_updates', entityType: 'ProjectUpdate' };
  if (rawName === 'GetCurrentUser') return { ...base, logicalOp: 'read_user', entityType: 'User' };
  if (rawName === 'ListUsers') return { ...base, logicalOp: 'query_users', entityType: 'User' };

  // Writes
  if (rawName === 'PostComment') {
    const target = isObj(args.target) && nonempty(args.target.type) && nonempty(args.target.id) ? args.target : null;
    const fieldMap = { Project: 'projectId', Issue: 'issueId', Document: 'documentId', Initiative: 'initiativeId', Comment: 'parentId' };
    const parent = target && fieldMap[target.type] ? { field: fieldMap[target.type], type: target.type, id: target.id } : null;
    return {
      ...base,
      logicalOp: 'post_comment',
      entityType: 'Comment',
      targets: target ? [{ type: target.type, id: target.id }] : [],
      parent,
      body: typeof args.body === 'string' ? args.body : null,
      bodyKind: typeof args.body === 'string' ? 'full' : 'none',
    };
  }
  if (rawName === 'EditComment') {
    const id = isObj(args.comment) && nonempty(args.comment.id) ? args.comment.id : null;
    return {
      ...base,
      logicalOp: 'edit_comment',
      entityType: 'Comment',
      targets: id ? [{ type: 'Comment', id }] : [],
      body: typeof args.body === 'string' ? args.body : null,
      bodyKind: typeof args.body === 'string' ? 'full' : 'none',
    };
  }
  if (rawName === 'CreateIssue') {
    const bodyInfo = has(args, 'description') && args.description !== null
      ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return {
      ...base,
      logicalOp: 'create_issue',
      entityType: 'Issue',
      parent: isObj(args.project) && nonempty(args.project.id) ? { field: 'projectId', type: 'Project', id: args.project.id } : null,
      body: bodyInfo.text,
      bodyKind: bodyInfo.kind,
    };
  }
  if (rawName === 'UpdateIssue') {
    const id = isObj(args.issue) && nonempty(args.issue.id) ? args.issue.id : null;
    const bodyInfo = has(args, 'description') ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return {
      ...base,
      logicalOp: 'update_issue',
      entityType: 'Issue',
      targets: id ? [{ type: 'Issue', id }] : [],
      parent: isObj(args.project) && nonempty(args.project.id) ? { field: 'projectId', type: 'Project', id: args.project.id } : null,
      body: bodyInfo.text,
      bodyKind: bodyInfo.kind,
    };
  }
  if (rawName === 'CreateProject') {
    const bodyInfo = has(args, 'content') ? extractRichTextWrite(args.content)
      : has(args, 'description') ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return { ...base, logicalOp: 'create_project', entityType: 'Project', body: bodyInfo.text, bodyKind: bodyInfo.kind };
  }
  if (rawName === 'UpdateProject') {
    const id = isObj(args.project) && nonempty(args.project.id) ? args.project.id : null;
    const bodyInfo = has(args, 'content') ? extractRichTextWrite(args.content)
      : has(args, 'description') ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return {
      ...base,
      logicalOp: 'update_project',
      entityType: 'Project',
      targets: id ? [{ type: 'Project', id }] : [],
      body: bodyInfo.text,
      bodyKind: bodyInfo.kind,
    };
  }
  if (rawName === 'CreateDocument') {
    const bodyInfo = has(args, 'content') ? extractRichTextWrite(args.content) : { kind: 'none', text: null };
    const parent = isObj(args.parent) && nonempty(args.parent.type) && nonempty(args.parent.id)
      ? { field: args.parent.type === 'Project' ? 'projectId' : args.parent.type === 'Issue' ? 'issueId' : 'parentId', type: args.parent.type, id: args.parent.id }
      : null;
    return { ...base, logicalOp: 'create_document', entityType: 'Document', parent, body: bodyInfo.text, bodyKind: bodyInfo.kind };
  }
  if (rawName === 'UpdateDocument') {
    const id = isObj(args.document) && nonempty(args.document.id) ? args.document.id : null;
    const bodyInfo = has(args, 'content') ? extractRichTextWrite(args.content) : { kind: 'none', text: null };
    const parent = isObj(args.parent) && nonempty(args.parent.type) && nonempty(args.parent.id)
      ? { field: args.parent.type === 'Project' ? 'projectId' : args.parent.type === 'Issue' ? 'issueId' : 'parentId', type: args.parent.type, id: args.parent.id }
      : null;
    return {
      ...base,
      logicalOp: 'update_document',
      entityType: 'Document',
      targets: id ? [{ type: 'Document', id }] : [],
      parent,
      body: bodyInfo.text,
      bodyKind: bodyInfo.kind,
    };
  }
  if (rawName === 'CreateIssueLabel') {
    return { ...base, logicalOp: 'add_issue_label', entityType: 'IssueLabel' };
  }
  if (rawName === 'PrepareFileUpload') {
    const issueId = args.issue?.id ?? null;
    return {
      ...base,
      logicalOp: 'start_file_upload',
      entityType: 'Attachment',
      parent: nonempty(issueId) ? { field: 'issueId', type: 'Issue', id: issueId } : null,
    };
  }
  if (rawName === 'CreateAttachmentFromUpload') {
    const issueId = args.issue?.id ?? null;
    return {
      ...base,
      logicalOp: 'attach_uploaded_file',
      entityType: 'Attachment',
      parent: nonempty(issueId) ? { field: 'issueId', type: 'Issue', id: issueId } : null,
    };
  }
  if (rawName === 'CreateProjectUpdate' || rawName === 'UpdateProjectUpdate') {
    const projectId = args.projectId;
    return {
      ...base,
      logicalOp: 'write_status_update',
      entityType: 'ProjectUpdate',
      parent: nonempty(projectId) ? { field: 'projectId', type: 'Project', id: projectId } : null,
      body: typeof args.body === 'string' ? args.body : null,
      bodyKind: typeof args.body === 'string' ? 'full' : 'none',
    };
  }
  return base;
}

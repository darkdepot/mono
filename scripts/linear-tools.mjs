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
// Anything outside NEW_LINEAR_READ_TOOLS fails closed as non-read.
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

const READ_SET = new Set(NEW_LINEAR_READ_TOOLS);

export function isLinearReadTool(name) {
  return READ_SET.has(stripLinearPrefix(name));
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

const MONOTEST_PROOF = Object.freeze({
  tool: 'mcp__monotest__GetCurrentUser',
  input: Object.freeze({ select: Object.freeze({ organization: true }) }),
  path: Object.freeze(['user', 'organization', 'name']),
  equals: 'Mono Test',
});
export const MONOTEST_WORKSPACE_PROOFS = Object.freeze({
  new: MONOTEST_PROOF,
  default: MONOTEST_PROOF,
});

export function isPinnedMonoTestWorkspaceProof(proof) {
  if (!isObj(proof) || proof.equals !== 'Mono Test' || !Array.isArray(proof.path)) return false;
  return proof.tool === MONOTEST_PROOF.tool &&
    JSON.stringify(proof.path) === '["user","organization","name"]' &&
    isObj(proof.input) && Object.keys(proof.input).length === 1 &&
    isObj(proof.input.select) && Object.keys(proof.input.select).length === 1 &&
    proof.input.select.organization === true;
}

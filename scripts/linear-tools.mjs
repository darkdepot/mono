// Single source of truth for Linear's old (snake_case) and new (PascalCase) MCP
// tool sets, plus normalizers for transcript calls and payloads.
// Zero internal repo imports so this module can be copied alongside out-of-pack
// boundary hooks under <monoRoot>/hooks/.

export const LINEAR_PREFIX = 'mcp__linear__';
const LOWER_UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const ANY_UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const MCP_TOOL_RE = /^mcp__([\w-]+)__([A-Za-z_][A-Za-z0-9_]*)$/u;

export const isUuid = value => typeof value === 'string' && LOWER_UUID_RE.test(value);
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

export function isLinearServerName(server) {
  return typeof server === 'string' && /linear/i.test(server);
}

// Logical Linear operations mapped to both MCP tool generations.
export const LINEAR_OPS = Object.freeze({
  // Reads
  read_project: Object.freeze({ kind: 'read', entityType: 'Project', old: Object.freeze(['get_project']), new: Object.freeze(['RetrieveEntities']) }),
  list_projects: Object.freeze({ kind: 'read', entityType: 'Project', old: Object.freeze(['list_projects']), new: Object.freeze(['ListProjects', 'SearchEntities']) }),
  read_issue: Object.freeze({ kind: 'read', entityType: 'Issue', old: Object.freeze(['get_issue']), new: Object.freeze(['RetrieveEntities']) }),
  list_issues: Object.freeze({ kind: 'read', entityType: 'Issue', old: Object.freeze(['list_issues']), new: Object.freeze(['ListIssues', 'SearchEntities']) }),
  read_document: Object.freeze({ kind: 'read', entityType: 'Document', old: Object.freeze(['get_document']), new: Object.freeze(['RetrieveEntities']) }),
  list_documents: Object.freeze({ kind: 'read', entityType: 'Document', old: Object.freeze(['list_documents']), new: Object.freeze(['ListDocuments', 'SearchEntities']) }),
  read_team: Object.freeze({ kind: 'read', entityType: 'Team', old: Object.freeze(['get_team']), new: Object.freeze(['RetrieveEntities', 'ListTeams']) }),
  list_teams: Object.freeze({ kind: 'read', entityType: 'Team', old: Object.freeze(['list_teams']), new: Object.freeze(['ListTeams', 'SearchEntities']) }),
  list_comments: Object.freeze({ kind: 'read', entityType: 'Comment', old: Object.freeze(['list_comments']), new: Object.freeze(['RetrieveEntities']) }),
  read_issue_status: Object.freeze({ kind: 'read', entityType: 'WorkflowState', old: Object.freeze(['get_issue_status']), new: Object.freeze(['RetrieveEntities']) }),
  list_issue_statuses: Object.freeze({ kind: 'read', entityType: 'WorkflowState', old: Object.freeze(['list_issue_statuses']), new: Object.freeze(['RetrieveEntities']) }),
  list_issue_labels: Object.freeze({ kind: 'read', entityType: 'IssueLabel', old: Object.freeze(['list_issue_labels']), new: Object.freeze(['ListIssueLabels', 'SearchEntities']) }),
  read_initiative: Object.freeze({ kind: 'read', entityType: 'Initiative', old: Object.freeze(['get_initiative']), new: Object.freeze(['RetrieveEntities']) }),
  list_initiatives: Object.freeze({ kind: 'read', entityType: 'Initiative', old: Object.freeze(['list_initiatives']), new: Object.freeze(['ListInitiativesInView', 'SearchEntities']) }),
  list_status_updates: Object.freeze({ kind: 'read', entityType: 'ProjectUpdate', old: Object.freeze(['get_status_updates']), new: Object.freeze(['ListProjectUpdates', 'RetrieveEntities']) }),
  read_user: Object.freeze({ kind: 'read', entityType: 'User', old: Object.freeze(['get_user']), new: Object.freeze(['GetCurrentUser', 'RetrieveEntities']) }),
  list_users: Object.freeze({ kind: 'read', entityType: 'User', old: Object.freeze(['list_users']), new: Object.freeze(['ListUsers', 'SearchEntities']) }),
  extract_images: Object.freeze({ kind: 'read', entityType: null, old: Object.freeze(['extract_images']), new: Object.freeze(['ExtractImages']) }),
  describe_entity_types: Object.freeze({ kind: 'read', entityType: null, old: Object.freeze([]), new: Object.freeze(['DescribeEntityTypes']) }),

  // Writes
  post_comment: Object.freeze({ kind: 'write', entityType: 'Comment', old: Object.freeze(['save_comment']), new: Object.freeze(['PostComment']) }),
  edit_comment: Object.freeze({ kind: 'write', entityType: 'Comment', old: Object.freeze(['save_comment']), new: Object.freeze(['EditComment']) }),
  write_comment: Object.freeze({ kind: 'write', entityType: 'Comment', old: Object.freeze(['save_comment']), new: Object.freeze(['PostComment', 'EditComment']) }),
  create_issue: Object.freeze({ kind: 'write', entityType: 'Issue', old: Object.freeze(['save_issue']), new: Object.freeze(['CreateIssue']) }),
  update_issue: Object.freeze({ kind: 'write', entityType: 'Issue', old: Object.freeze(['save_issue']), new: Object.freeze(['UpdateIssue']) }),
  write_issue: Object.freeze({ kind: 'write', entityType: 'Issue', old: Object.freeze(['save_issue']), new: Object.freeze(['CreateIssue', 'UpdateIssue']) }),
  create_project: Object.freeze({ kind: 'write', entityType: 'Project', old: Object.freeze(['save_project']), new: Object.freeze(['CreateProject']) }),
  update_project: Object.freeze({ kind: 'write', entityType: 'Project', old: Object.freeze(['save_project']), new: Object.freeze(['UpdateProject']) }),
  write_project: Object.freeze({ kind: 'write', entityType: 'Project', old: Object.freeze(['save_project']), new: Object.freeze(['CreateProject', 'UpdateProject']) }),
  create_document: Object.freeze({ kind: 'write', entityType: 'Document', old: Object.freeze(['save_document']), new: Object.freeze(['CreateDocument']) }),
  update_document: Object.freeze({ kind: 'write', entityType: 'Document', old: Object.freeze(['save_document']), new: Object.freeze(['UpdateDocument']) }),
  write_document: Object.freeze({ kind: 'write', entityType: 'Document', old: Object.freeze(['save_document']), new: Object.freeze(['CreateDocument', 'UpdateDocument']) }),
  create_issue_label: Object.freeze({ kind: 'write', entityType: 'IssueLabel', old: Object.freeze(['create_issue_label']), new: Object.freeze(['CreateIssueLabel']) }),
  prepare_attachment_upload: Object.freeze({ kind: 'write', entityType: 'Attachment', old: Object.freeze(['prepare_attachment_upload']), new: Object.freeze(['PrepareFileUpload']) }),
  create_attachment_from_upload: Object.freeze({ kind: 'write', entityType: 'Attachment', old: Object.freeze(['create_attachment_from_upload']), new: Object.freeze(['CreateAttachmentFromUpload']) }),
  write_status_update: Object.freeze({ kind: 'write', entityType: 'ProjectUpdate', old: Object.freeze(['save_status_update']), new: Object.freeze(['CreateProjectUpdate', 'UpdateProjectUpdate']) }),
  write_milestone: Object.freeze({ kind: 'write', entityType: 'ProjectMilestone', old: Object.freeze(['save_milestone']), new: Object.freeze(['CreateProjectMilestone', 'UpdateProjectMilestone']) }),
  write_initiative: Object.freeze({ kind: 'write', entityType: 'Initiative', old: Object.freeze(['save_initiative']), new: Object.freeze(['CreateInitiative', 'UpdateInitiative']) }),
});

// Complete inventories of read-only and mutating Linear MCP tools across both
// tool sets. Anything outside LINEAR_READ_TOOL_SET fails closed as non-read.
export const OLD_LINEAR_READ_TOOLS = Object.freeze([
  'extract_images',
  'get_agent_skill',
  'get_attachment',
  'get_diff',
  'get_diff_threads',
  'get_document',
  'get_initiative',
  'get_issue',
  'get_issue_status',
  'get_milestone',
  'get_notifications',
  'get_project',
  'get_release',
  'get_release_note',
  'get_status_updates',
  'get_team',
  'get_template',
  'get_triage_responsibility',
  'get_user',
  'get_workspace',
  'list_agent_skills',
  'list_comments',
  'list_custom_views',
  'list_cycles',
  'list_diffs',
  'list_documents',
  'list_home_resources',
  'list_initiative_labels',
  'list_initiatives',
  'list_issue_labels',
  'list_issue_statuses',
  'list_issues',
  'list_milestones',
  'list_project_labels',
  'list_projects',
  'list_release_notes',
  'list_release_pipelines',
  'list_releases',
  'list_teams',
  'list_templates',
  'list_users',
  'search_documentation',
  'whoami',
]);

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

export const OLD_LINEAR_WRITE_TOOLS = Object.freeze([
  'create_attachment',
  'create_attachment_from_upload',
  'create_initiative_label',
  'create_issue_label',
  'delete_attachment',
  'delete_comment',
  'delete_diff_comment',
  'delete_home_resource',
  'delete_status_update',
  'mark_notification',
  'merge_diff',
  'prepare_attachment_upload',
  'prepare_file_upload',
  'resolve_diff_thread',
  'restore_initiative_label',
  'restore_issue_label',
  'restore_project_label',
  'retire_initiative_label',
  'retire_issue_label',
  'retire_project_label',
  'save_comment',
  'save_diff_comment',
  'save_document',
  'save_home_pin',
  'save_home_section',
  'save_initiative',
  'save_initiative_label',
  'save_issue',
  'save_issue_label',
  'save_milestone',
  'save_project',
  'save_project_label',
  'save_release',
  'save_release_note',
  'save_status_update',
  'share_document',
  'share_issue',
  'submit_diff_review',
  'unshare_document',
  'unshare_issue',
  'update_diff',
  'update_issue_status',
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

export const ALL_LINEAR_READ_TOOLS = Object.freeze([...OLD_LINEAR_READ_TOOLS, ...NEW_LINEAR_READ_TOOLS]);
export const ALL_LINEAR_WRITE_TOOLS = Object.freeze([...OLD_LINEAR_WRITE_TOOLS, ...NEW_LINEAR_WRITE_TOOLS]);
export const ALL_LINEAR_TOOLS = Object.freeze([...ALL_LINEAR_READ_TOOLS, ...ALL_LINEAR_WRITE_TOOLS].sort());

const OLD_READ_SET = new Set(OLD_LINEAR_READ_TOOLS);
const NEW_READ_SET = new Set(NEW_LINEAR_READ_TOOLS);
const OLD_WRITE_SET = new Set(OLD_LINEAR_WRITE_TOOLS);
const NEW_WRITE_SET = new Set(NEW_LINEAR_WRITE_TOOLS);
const READ_SET = new Set(ALL_LINEAR_READ_TOOLS);
const WRITE_SET = new Set(ALL_LINEAR_WRITE_TOOLS);

// Auxiliary read-only schema-discovery tools present only in the new set.
// Allowed in role/worker lists, never blocking when absent from a catalog.
export const AUXILIARY_LINEAR_TOOLS = Object.freeze(new Set(['DescribeEntityTypes']));

export function linearToolSet(name) {
  const bare = stripLinearPrefix(name);
  if (OLD_READ_SET.has(bare) || OLD_WRITE_SET.has(bare)) return 'old';
  if (NEW_READ_SET.has(bare) || NEW_WRITE_SET.has(bare)) return 'new';
  return 'unknown';
}

export function isLinearReadTool(name) {
  return READ_SET.has(stripLinearPrefix(name));
}

export function isLinearWriteTool(name) {
  return WRITE_SET.has(stripLinearPrefix(name));
}

export function isOldLinearTool(name) {
  const bare = stripLinearPrefix(name);
  return OLD_READ_SET.has(bare) || OLD_WRITE_SET.has(bare);
}

export function isNewLinearTool(name) {
  const bare = stripLinearPrefix(name);
  return NEW_READ_SET.has(bare) || NEW_WRITE_SET.has(bare);
}

export function toolsForOps(ops, { set = 'both', prefix = '' } = {}) {
  const out = [];
  const seen = new Set();
  const push = name => {
    const full = prefix + name;
    if (!seen.has(full)) {
      seen.add(full);
      out.push(full);
    }
  };
  if (set === 'old' || set === 'both') {
    for (const op of ops) {
      const def = LINEAR_OPS[op];
      if (!def) throw new Error(`unknown Linear op: ${op}`);
      for (const name of def.old) push(name);
    }
  }
  if (set === 'new' || set === 'both') {
    for (const op of ops) {
      const def = LINEAR_OPS[op];
      if (!def) throw new Error(`unknown Linear op: ${op}`);
      for (const name of def.new) push(name);
    }
  }
  return Object.freeze(out);
}

// Role & transport logical operation sets (single source of truth).
export const WORKBENCH_PROBE_OPS = Object.freeze(['read_project']);
export const WORKBENCH_PROJECT_READ_OPS = Object.freeze([
  'read_project', 'list_projects', 'read_document', 'list_documents', 'list_comments', 'describe_entity_types',
]);
export const WORKBENCH_RECORD_OPS = Object.freeze([
  'create_document', 'update_document', 'post_comment', 'edit_comment',
]);
export const WORKBENCH_TASK_OPS = Object.freeze([
  'read_issue', 'list_issues', 'list_issue_statuses', 'read_issue_status',
  'list_issue_labels', 'create_issue_label', 'create_issue', 'update_issue',
]);
export const WORKBENCH_STAGE_EXTRA_OPS = Object.freeze({
  idea: Object.freeze(['read_team', 'read_initiative', 'list_initiatives', 'read_issue', 'list_issues', 'create_project', 'update_project']),
  research: Object.freeze([...WORKBENCH_TASK_OPS, 'list_status_updates', 'update_project']),
  discovery: Object.freeze([...WORKBENCH_TASK_OPS, 'update_project']),
  design: WORKBENCH_TASK_OPS,
  'tech-evaluation': WORKBENCH_TASK_OPS,
  handoff: Object.freeze([...WORKBENCH_TASK_OPS, 'update_project']),
});
export const WORKBENCH_ISSUE_OPS = Object.freeze([
  'read_team', 'read_issue', 'list_issues', 'list_comments',
  'read_issue_status', 'list_issue_statuses', 'list_issue_labels',
  'read_user', 'describe_entity_types',
  'create_issue', 'update_issue', 'post_comment', 'edit_comment',
]);
export const SCOUT_LINEAR_READ_OPS = Object.freeze([
  'read_issue', 'list_issues', 'list_comments', 'read_project', 'list_projects',
  'read_document', 'list_documents', 'list_issue_statuses', 'read_issue_status',
  'read_initiative', 'list_initiatives', 'list_status_updates', 'describe_entity_types',
]);
export const QA_LINEAR_OPS = Object.freeze([
  'post_comment', 'list_comments', 'read_issue', 'prepare_attachment_upload', 'create_attachment_from_upload',
]);
export const WORKER_LINEAR_OPS = Object.freeze([
  'read_issue', 'list_comments', 'read_issue_status', 'list_issue_statuses',
  'post_comment', 'edit_comment', 'update_issue',
]);
export const WORKER_WRITE_OPS = Object.freeze(['post_comment', 'edit_comment', 'update_issue']);
export const CODEX_REQUIRED_WORKER_OPS = Object.freeze(['read_issue', 'list_comments', 'post_comment', 'update_issue']);

export const STAGE_UPDATE_ISSUE_ALLOWED_FIELDS = Object.freeze([
  'issue', 'title', 'description', 'project', 'team', 'state', 'assignee', 'delegate',
  'priority', 'labels', 'estimate', 'dueDate', 'links', 'parent', 'issueRelations',
]);

// Canonical per-role Linear restrictions for generic tools (RetrieveEntities,
// SearchEntities) matched 1:1 to each role's old-set tool list.
// Orchestrator had unrestricted get_*/list_* reads on main (d24d252e), so it
// returns null (no entity-type cap).
function canonicalRoleKind(role) {
  if (typeof role !== 'string' || !role) return 'unknown';
  if (role === 'handoff-check') return 'handoff';
  if (role === 'scout' || role === 'linear-scout' || role.endsWith('-linear-scout')) return 'scout';
  if (role === 'design' || role.startsWith('design-')) return 'design';
  return role;
}

const ROLE_RETRIEVE_TYPES = Object.freeze({
  qa: Object.freeze(['Issue']),
  issue: Object.freeze(['Team', 'Issue', 'WorkflowState', 'IssueLabel', 'User', 'Comment']),
  idea: Object.freeze(['Project', 'Document', 'Team', 'Initiative', 'Issue', 'Comment']),
  research: Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'IssueLabel', 'ProjectUpdate', 'Comment']),
  discovery: Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'IssueLabel', 'Comment']),
  design: Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'IssueLabel', 'Comment']),
  'tech-evaluation': Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'IssueLabel', 'Comment']),
  handoff: Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'IssueLabel', 'Comment']),
  scout: Object.freeze(['Project', 'Document', 'Issue', 'WorkflowState', 'Team', 'Initiative', 'ProjectUpdate', 'Comment']),
});

const ROLE_SEARCH_TYPES = Object.freeze({
  qa: Object.freeze([]),
  issue: Object.freeze(['Issue', 'IssueLabel']),
  idea: Object.freeze(['Project', 'Document', 'Initiative', 'Issue']),
  research: Object.freeze(['Project', 'Document', 'Issue', 'IssueLabel', 'ProjectUpdate']),
  discovery: Object.freeze(['Project', 'Document', 'Issue', 'IssueLabel']),
  design: Object.freeze(['Project', 'Document', 'Issue', 'IssueLabel']),
  'tech-evaluation': Object.freeze(['Project', 'Document', 'Issue', 'IssueLabel']),
  handoff: Object.freeze(['Project', 'Document', 'Issue', 'IssueLabel']),
  scout: Object.freeze(['Project', 'Document', 'Issue', 'Initiative', 'ProjectUpdate']),
});

export function allowedRetrieveTypesForRole(role, { issueOnly = false } = {}) {
  const kind = canonicalRoleKind(role);
  if (kind === 'orchestrator') return null;
  if (kind === 'qa') return new Set(ROLE_RETRIEVE_TYPES.qa);
  if (kind === 'issue') return new Set(ROLE_RETRIEVE_TYPES.issue);
  if (issueOnly) return new Set(['Issue']);
  return new Set(ROLE_RETRIEVE_TYPES[kind] ?? []);
}

export function allowedSearchTypesForRole(role, { issueOnly = false } = {}) {
  const kind = canonicalRoleKind(role);
  if (kind === 'orchestrator') return null;
  if (kind === 'issue') return new Set(ROLE_SEARCH_TYPES.issue);
  if (kind === 'qa' || issueOnly) return new Set();
  return new Set(ROLE_SEARCH_TYPES[kind] ?? []);
}

export function roleAllowsLinearTool(role, toolName, { creating = false } = {}) {
  const bare = stripLinearPrefix(toolName);
  const kind = canonicalRoleKind(role);
  if (kind === 'orchestrator') return isLinearReadTool(bare) || isLinearWriteTool(bare);
  if (kind === 'qa') return QA_LINEAR_TOOL_NAMES.includes(bare);
  if (kind === 'issue') return WORKBENCH_ISSUE_TOOL_NAMES.includes(bare);
  if (kind === 'scout') {
    if (SCOUT_LINEAR_READ_NAMES.includes(bare)) return true;
    return (role === 'idea-linear-scout' || creating) && ['get_team', 'ListTeams'].includes(bare);
  }
  const extra = WORKBENCH_STAGE_EXTRA_OPS[kind];
  if (!extra) return false;
  const ops = [...WORKBENCH_PROJECT_READ_OPS, ...WORKBENCH_RECORD_OPS, ...extra];
  return toolsForOps(ops).includes(bare);
}

export const WORKBENCH_LINEAR_WRITE_TOOLS = Object.freeze(
  ALL_LINEAR_WRITE_TOOLS.map(name => LINEAR_PREFIX + name)
);
export const QA_LINEAR_TOOL_NAMES = toolsForOps(QA_LINEAR_OPS);
export const WORKBENCH_ISSUE_TOOL_NAMES = toolsForOps(WORKBENCH_ISSUE_OPS);
export const SCOUT_LINEAR_READ_NAMES = toolsForOps(SCOUT_LINEAR_READ_OPS);
export const WORKER_LINEAR_TOOL_NAMES = toolsForOps(WORKER_LINEAR_OPS);
export const WORKER_WRITE_TOOL_NAMES = toolsForOps(WORKER_WRITE_OPS);
export const WORKER_OTHER_LINEAR_TOOL_NAMES = Object.freeze(
  ALL_LINEAR_TOOLS.filter(name => !WORKER_LINEAR_TOOL_NAMES.includes(name))
);

// Equivalent tool names across old and new sets (used for revocation checks so
// revoking save_comment also revokes PostComment/EditComment and vice versa).
const EQUIVALENCE_GROUPS = Object.freeze([
  ['get_project', 'RetrieveEntities'],
  ['get_issue', 'RetrieveEntities'],
  ['get_document', 'RetrieveEntities'],
  ['get_team', 'RetrieveEntities', 'ListTeams'],
  ['list_teams', 'ListTeams'],
  ['list_projects', 'ListProjects'],
  ['list_issues', 'ListIssues'],
  ['list_documents', 'ListDocuments'],
  ['list_comments', 'RetrieveEntities'],
  ['get_issue_status', 'RetrieveEntities'],
  ['list_issue_statuses', 'RetrieveEntities'],
  ['list_issue_labels', 'ListIssueLabels'],
  ['get_initiative', 'RetrieveEntities'],
  ['list_initiatives', 'ListInitiativesInView'],
  ['get_status_updates', 'ListProjectUpdates'],
  ['get_user', 'GetCurrentUser'],
  ['list_users', 'ListUsers'],
  ['extract_images', 'ExtractImages'],
  ['save_comment', 'PostComment', 'EditComment'],
  ['save_issue', 'CreateIssue', 'UpdateIssue'],
  ['save_project', 'CreateProject', 'UpdateProject'],
  ['save_document', 'CreateDocument', 'UpdateDocument'],
  ['create_issue_label', 'CreateIssueLabel'],
  ['prepare_attachment_upload', 'PrepareFileUpload'],
  ['create_attachment_from_upload', 'CreateAttachmentFromUpload'],
  ['save_status_update', 'CreateProjectUpdate', 'UpdateProjectUpdate'],
  ['save_milestone', 'CreateProjectMilestone', 'UpdateProjectMilestone'],
  ['save_initiative', 'CreateInitiative', 'UpdateInitiative'],
  ['delete_comment', 'DeleteComment'],
  ['delete_attachment', 'DeleteAttachment'],
]);

export function equivalentLinearTools(name) {
  const bare = stripLinearPrefix(name);
  const result = new Set([bare]);
  if (bare === 'RetrieveEntities') return [...result];
  for (const group of EQUIVALENCE_GROUPS) {
    if (!group.includes(bare)) continue;
    if (bare === 'save_comment' || bare === 'save_issue' || bare === 'save_project' || bare === 'save_document' || bare === 'save_status_update' || bare === 'save_milestone' || bare === 'save_initiative') {
      for (const item of group) result.add(item);
    } else if (group[0].startsWith('save_')) {
      result.add(group[0]);
      result.add(bare);
    } else {
      for (const item of group) result.add(item);
    }
  }
  return [...result];
}

// Counterpart requirements for verifying whether a live catalog (old-only,
// new-only, or mixed) satisfies a role's or worker's required Linear tools.
// Each rule specifies what tools in the OTHER generation can replace `tool`
// (filtered to those actually permitted in `allowedSet`).
const OLD_TO_NEW_ALTERNATIVES = Object.freeze({
  get_project: [['RetrieveEntities']],
  list_projects: [['ListProjects'], ['SearchEntities']],
  get_issue: [['RetrieveEntities']],
  list_issues: [['ListIssues'], ['SearchEntities']],
  get_document: [['RetrieveEntities']],
  list_documents: [['ListDocuments'], ['SearchEntities']],
  get_team: [['RetrieveEntities'], ['ListTeams']],
  list_teams: [['ListTeams'], ['SearchEntities']],
  list_comments: [['RetrieveEntities']],
  get_issue_status: [['RetrieveEntities']],
  list_issue_statuses: [['RetrieveEntities']],
  list_issue_labels: [['ListIssueLabels'], ['SearchEntities']],
  get_initiative: [['RetrieveEntities']],
  list_initiatives: [['ListInitiativesInView'], ['SearchEntities']],
  get_status_updates: [['ListProjectUpdates'], ['RetrieveEntities']],
  get_user: [['GetCurrentUser'], ['RetrieveEntities']],
  list_users: [['ListUsers'], ['SearchEntities']],
  extract_images: [['ExtractImages']],
  save_comment: [['PostComment', 'EditComment']],
  save_issue: [['CreateIssue', 'UpdateIssue']],
  save_project: [['CreateProject', 'UpdateProject']],
  save_document: [['CreateDocument', 'UpdateDocument']],
  create_issue_label: [['CreateIssueLabel']],
  prepare_attachment_upload: [['PrepareFileUpload']],
  create_attachment_from_upload: [['CreateAttachmentFromUpload']],
  save_status_update: [['CreateProjectUpdate', 'UpdateProjectUpdate']],
  save_milestone: [['CreateProjectMilestone', 'UpdateProjectMilestone']],
  save_initiative: [['CreateInitiative', 'UpdateInitiative']],
});

const NEW_TO_OLD_ALTERNATIVES = Object.freeze({
  RetrieveEntities: ['get_project', 'get_issue', 'get_document', 'get_team', 'list_comments', 'get_issue_status', 'list_issue_statuses', 'get_initiative', 'get_user'],
  SearchEntities: ['list_projects', 'list_issues', 'list_documents', 'list_teams', 'list_issue_labels', 'list_initiatives', 'list_users'],
  ListProjects: ['list_projects'],
  ListIssues: ['list_issues'],
  ListDocuments: ['list_documents'],
  ListTeams: ['get_team', 'list_teams'],
  ListIssueLabels: ['list_issue_labels'],
  ListInitiativesInView: ['list_initiatives'],
  ListProjectUpdates: ['get_status_updates'],
  GetCurrentUser: ['get_user'],
  ListUsers: ['list_users'],
  ExtractImages: ['extract_images'],
  PostComment: ['save_comment'],
  EditComment: ['save_comment'],
  CreateIssue: ['save_issue'],
  UpdateIssue: ['save_issue'],
  CreateProject: ['save_project'],
  UpdateProject: ['save_project'],
  CreateDocument: ['save_document'],
  UpdateDocument: ['save_document'],
  CreateIssueLabel: ['create_issue_label'],
  PrepareFileUpload: ['prepare_attachment_upload'],
  CreateAttachmentFromUpload: ['create_attachment_from_upload'],
  CreateProjectUpdate: ['save_status_update'],
  UpdateProjectUpdate: ['save_status_update'],
  CreateProjectMilestone: ['save_milestone'],
  UpdateProjectMilestone: ['save_milestone'],
  CreateInitiative: ['save_initiative'],
  UpdateInitiative: ['save_initiative'],
});

// Return missing Linear tool names (with the same prefix as `requiredTools`) when
// `availableTools` does not satisfy every required logical Linear operation in
// `requiredTools`. Accepts old-only, new-only, and complete dual catalogs, while
// refusing partial catalogs that drop a required tool from an active generation.
export function missingLinearTools(requiredTools, availableTools, { optionalTools = [] } = {}) {
  const availSet = availableTools instanceof Set ? availableTools : new Set(availableTools ?? []);
  const optSet = optionalTools instanceof Set ? optionalTools : new Set(optionalTools ?? []);

  // Split by MCP prefix (or bare names when unprefixed).
  const groups = new Map();
  for (const name of requiredTools) {
    if (optSet.has(name)) continue;
    const parts = splitMcpTool(name);
    const prefix = parts ? `mcp__${parts.server}__` : '';
    const bare = parts ? parts.tool : name;
    if (AUXILIARY_LINEAR_TOOLS.has(bare)) continue;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push({ full: name, bare });
  }

  const missing = [];
  for (const [prefix, entries] of groups) {
    const allowedBare = new Set(entries.map(e => e.bare));
    const oldEntries = entries.filter(e => isOldLinearTool(e.bare));
    const newEntries = entries.filter(e => isNewLinearTool(e.bare));
    const otherEntries = entries.filter(e => !isOldLinearTool(e.bare) && !isNewLinearTool(e.bare));
    const availBare = new Set();
    for (const tool of availSet) {
      if (prefix) {
        if (tool.startsWith(prefix)) availBare.add(tool.slice(prefix.length));
      } else {
        availBare.add(stripLinearPrefix(tool));
      }
    }

    const hasOld = [...availBare].some(isOldLinearTool);
    const hasNew = [...availBare].some(isNewLinearTool);
    const seenMissing = new Set();
    const recordMissing = full => {
      if (!seenMissing.has(full)) {
        seenMissing.add(full);
        missing.push(full);
      }
    };

    const satisfiedByNew = bare => {
      if (!Object.hasOwn(OLD_TO_NEW_ALTERNATIVES, bare)) return false;
      for (const group of OLD_TO_NEW_ALTERNATIVES[bare]) {
        // Only require the members of the replacement group that this role allows.
        const needed = group.filter(alt => allowedBare.has(alt));
        if (needed.length > 0 && needed.every(alt => availBare.has(alt))) return true;
      }
      return false;
    };

    const missingNewForOld = entry => {
      const alts = OLD_TO_NEW_ALTERNATIVES[entry.bare] ?? [];
      for (const group of alts) {
        const needed = group.filter(alt => allowedBare.has(alt));
        if (needed.length > 0) {
          for (const alt of needed) {
            if (!availBare.has(alt)) recordMissing(prefix + alt);
          }
          return;
        }
      }
      recordMissing(entry.full);
    };

    const satisfiedByOld = bare => {
      if (!Object.hasOwn(NEW_TO_OLD_ALTERNATIVES, bare)) return false;
      const oldCandidates = NEW_TO_OLD_ALTERNATIVES[bare].filter(alt => allowedBare.has(alt));
      return oldCandidates.length > 0 && oldCandidates.every(alt => availBare.has(alt));
    };

    const checkOldSide = () => {
      if (oldEntries.length > 0) {
        for (const entry of oldEntries) {
          if (!availBare.has(entry.bare)) recordMissing(entry.full);
        }
      } else {
        for (const entry of newEntries) {
          if (!availBare.has(entry.bare) && !satisfiedByOld(entry.bare)) recordMissing(entry.full);
        }
      }
    };

    const checkNewSide = () => {
      if (oldEntries.length > 0) {
        for (const entry of oldEntries) {
          if (!satisfiedByNew(entry.bare)) missingNewForOld(entry);
        }
        // Also ensure any new-only required op without an old counterpart is present.
        for (const entry of newEntries) {
          if (!Object.hasOwn(NEW_TO_OLD_ALTERNATIVES, entry.bare) && !availBare.has(entry.bare)) {
            recordMissing(entry.full);
          }
        }
      } else {
        for (const entry of newEntries) {
          if (!availBare.has(entry.bare)) recordMissing(entry.full);
        }
      }
    };

    if (hasOld && !hasNew) {
      checkOldSide();
    } else if (!hasOld && hasNew) {
      checkNewSide();
    } else if (hasOld && hasNew) {
      checkOldSide();
      checkNewSide();
    } else {
      for (const entry of (oldEntries.length > 0 ? oldEntries : newEntries)) {
        recordMissing(entry.full);
      }
    }
    for (const entry of otherEntries) {
      if (!availBare.has(entry.bare)) recordMissing(entry.full);
    }
  }
  return missing;
}

// Initial / required read tool names for a given logical read operation.
export function readToolsForInitial(initialOp) {
  if (initialOp === 'get_project' || initialOp === 'read_project') return Object.freeze(['get_project', 'RetrieveEntities']);
  if (initialOp === 'get_issue' || initialOp === 'read_issue') return Object.freeze(['get_issue', 'RetrieveEntities']);
  if (initialOp === 'get_document' || initialOp === 'read_document') return Object.freeze(['get_document', 'RetrieveEntities']);
  if (initialOp === 'get_team' || initialOp === 'read_team') return Object.freeze(['get_team', 'RetrieveEntities', 'ListTeams']);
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

export function isNewEntityShape(entity) {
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
// - old list_comments: { comments: [...], hasNextPage?, cursor? }
// - plain comment array: [...]
// - new RetrieveEntities entity wrapper: { entities: [{ id, identifier, comments: [...] | { page, items } }] }
// - single entity object with `comments`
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
  // Old list_comments object or entity carrying `comments`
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

export function selectionRequestsComments(selectByType, entityType) {
  const sel = fieldSelection(selectByType, entityType, 'comments');
  return sel !== undefined;
}

const DIRECT_READ_TOOLS_BY_TYPE = Object.freeze({
  Project: Object.freeze(['get_project', 'RetrieveEntities']),
  Issue: Object.freeze(['get_issue', 'RetrieveEntities']),
  Document: Object.freeze(['get_document', 'RetrieveEntities']),
  Team: Object.freeze(['get_team', 'RetrieveEntities']),
  Initiative: Object.freeze(['get_initiative', 'RetrieveEntities']),
  Comment: Object.freeze(['list_comments', 'RetrieveEntities']),
});
const ANY_DIRECT_READ_TOOLS = Object.freeze(new Set([
  'get_project', 'get_issue', 'get_document', 'get_team', 'get_initiative', 'list_comments', 'RetrieveEntities',
]));
const OLD_TOOL_ENTITY_TYPE = Object.freeze({
  get_project: 'Project',
  get_issue: 'Issue',
  get_document: 'Document',
  get_team: 'Team',
  get_initiative: 'Initiative',
  list_comments: 'Comment',
});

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
  const allowed = entityType ? DIRECT_READ_TOOLS_BY_TYPE[entityType] : null;
  if (allowed ? !allowed.includes(bare) : !ANY_DIRECT_READ_TOOLS.has(bare)) {
    return { ok: false, reason: 'disallowed-read-tool' };
  }
  const payload = unwrapMcpPayload(result);
  if (!payload || !isObj(payload) || payload.error || payload.isError || payload.is_error ||
      payload.errors?.length || payload.success === false) {
    return { ok: false, reason: 'failed-response' };
  }
  const args = isObj(input) ? input : {};

  if (bare === 'RetrieveEntities') {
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

  // Old-set direct reads
  const actualType = OLD_TOOL_ENTITY_TYPE[bare];
  if (entityType && actualType !== entityType) return { ok: false, reason: 'type-mismatch' };
  if (payload.trashed === true || (actualType === 'Team' && payload.retired === true)) {
    return { ok: false, reason: 'trashed-entity' };
  }
  if (bare === 'list_comments') {
    if (parentType || parentId) {
      const field = parentType === 'Project' ? 'projectId' : parentType === 'Issue' ? 'issueId' : parentType === 'Document' ? 'documentId' : null;
      if (field && parentId && args[field] !== parentId) return { ok: false, reason: 'parent-mismatch' };
    }
    const extracted = extractCommentsPayload(payload);
    if (!extracted || extracted.incompleteReplies) return { ok: false, reason: 'incomplete-comments' };
    if (recordId) {
      const hit = extracted.comments.find(c => c?.id === recordId);
      if (!hit) return { ok: false, reason: 'not-found' };
      if (hit.trashed === true) return { ok: false, reason: 'trashed-entity' };
      return { ok: true, entity: hit, entityType: 'Comment', uuid: hit.id, key: null, fromNew: false };
    }
    if (extracted.comments.some(c => c?.trashed === true)) return { ok: false, reason: 'trashed-entity' };
    return { ok: true, entity: payload, entityType: 'Comment', comments: extracted.comments, extracted, fromNew: false };
  }
  const actualUuid = typeof payload.uuid === 'string' ? payload.uuid : (typeof payload.id === 'string' ? payload.id : null);
  const actualKey = typeof payload.id === 'string' ? payload.id : null;
  const wantId = id ?? recordId;
  if (wantId && actualUuid !== wantId && !(allowKey && actualKey === wantId)) {
    return { ok: false, reason: 'id-mismatch' };
  }
  if (!entityMatchesParent(payload, actualType, parentType, parentId)) {
    return { ok: false, reason: 'parent-mismatch' };
  }
  return { ok: true, entity: payload, entityType: actualType, uuid: actualUuid, key: actualKey, fromNew: false };
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function canonicalizeEffectRef(value) {
  if (isObj(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && ['id', 'key', 'name', 'type'].includes(keys[0]) && nonempty(value[keys[0]])) {
      return value[keys[0]];
    }
  }
  return value;
}

function canonicalizePriority(value) {
  if (typeof value === 'number') return value;
  if (isObj(value) && typeof value.value === 'number' && Object.keys(value).length === 1) return value.value;
  if (isObj(value) && typeof value.type === 'string' && Object.keys(value).length === 1) {
    const map = { 'No priority': 0, Urgent: 1, High: 2, Medium: 3, Low: 4 };
    if (Object.hasOwn(map, value.type)) return map[value.type];
  }
  return value;
}

function canonicalizeEstimate(value) {
  if (typeof value === 'number') return value;
  if (isObj(value) && typeof value.points === 'number' && Object.keys(value).length === 1) return value.points;
  return value;
}

function copyRemainingArgs(args, skip) {
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || skip.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function assignRichTextEffect(fields, rawValue, { isPatch = false } = {}) {
  if (isPatch) {
    fields.bodyKind = 'patch';
    fields.body = rawValue;
    return;
  }
  const rt = extractRichTextWrite(rawValue);
  if (rt.kind === 'full' || rt.kind === 'replace') {
    fields.bodyKind = 'full';
    fields.body = rt.text;
  } else if (rt.kind === 'patch') {
    fields.bodyKind = 'patch';
    fields.body = rawValue;
  } else {
    fields.bodyKind = rt.kind;
    fields.body = rawValue;
  }
}

// Cross-generation canonical side-effect key so equivalent old and new Linear
// mutations (e.g. save_comment and PostComment, or save_document(content) and
// UpdateDocument(replace)) collide cleanly in retry/duplicate detection while
// preserving all semantically meaningful arguments (priority, assignee, labels, etc.).
export function linearEffectKey(toolName, input = {}) {
  const bare = stripLinearPrefix(toolName);
  const args = isObj(input) ? input : {};
  if (!isLinearWriteTool(bare)) return null;
  const norm = normalizeLinearCall(bare, args);
  const op = norm.logicalOp ?? bare;
  if (op === 'post_comment') {
    const fields = copyRemainingArgs(args, new Set(['target', 'projectId', 'issueId', 'documentId', 'parentId', 'body']));
    fields.parent = bare === 'save_comment' && nonempty(args.parentId)
      ? { type: 'Comment', id: args.parentId }
      : (norm.parent ? { type: norm.parent.type, id: norm.parent.id } : null);
    if (isObj(args.target) && has(args.target, 'anchor')) fields.anchor = args.target.anchor;
    fields.body = norm.body;
    return `linear:post_comment:${canonicalJson(fields)}`;
  }
  if (op === 'edit_comment') {
    const fields = copyRemainingArgs(args, new Set(['id', 'comment', 'body']));
    fields.id = norm.targets[0]?.id ?? null;
    fields.body = norm.body;
    return `linear:edit_comment:${canonicalJson(fields)}`;
  }
  if (op === 'create_document' || op === 'update_document') {
    const fields = copyRemainingArgs(args, new Set(['id', 'document', 'project', 'issue', 'parent', 'parentDocument', 'content', 'patch']));
    if (op === 'update_document') fields.id = norm.targets[0]?.id ?? null;
    if (norm.parent) fields.parent = { type: norm.parent.type, id: norm.parent.id };
    if (has(args, 'parentDocument')) fields.parentDocument = canonicalizeEffectRef(args.parentDocument);
    if (has(args, 'content')) assignRichTextEffect(fields, args.content);
    else if (has(args, 'patch')) assignRichTextEffect(fields, args.patch, { isPatch: true });
    return `linear:${op}:${canonicalJson(fields)}`;
  }
  if (op === 'create_issue' || op === 'update_issue') {
    const fields = copyRemainingArgs(args, new Set([
      'id', 'issue', 'project', 'team', 'state', 'assignee', 'delegate',
      'parent', 'parentId', 'priority', 'estimate', 'description', 'patch',
    ]));
    if (op === 'update_issue') fields.id = norm.targets[0]?.id ?? null;
    if (has(args, 'project')) fields.project = canonicalizeEffectRef(args.project);
    if (has(args, 'team')) fields.team = canonicalizeEffectRef(args.team);
    if (has(args, 'state')) fields.state = canonicalizeEffectRef(args.state);
    if (has(args, 'assignee')) fields.assignee = canonicalizeEffectRef(args.assignee);
    if (has(args, 'delegate')) fields.delegate = canonicalizeEffectRef(args.delegate);
    if (has(args, 'parent') || has(args, 'parentId')) {
      fields.parent = canonicalizeEffectRef(has(args, 'parent') ? args.parent : args.parentId);
    }
    if (has(args, 'priority')) fields.priority = canonicalizePriority(args.priority);
    if (has(args, 'estimate')) fields.estimate = canonicalizeEstimate(args.estimate);
    if (has(args, 'description')) assignRichTextEffect(fields, args.description);
    else if (has(args, 'patch')) assignRichTextEffect(fields, args.patch, { isPatch: true });
    return `linear:${op}:${canonicalJson(fields)}`;
  }
  if (op === 'create_project' || op === 'update_project') {
    const isNewProj = bare === 'CreateProject' || bare === 'UpdateProject';
    const fields = copyRemainingArgs(args, new Set([
      'id', 'project', 'status', 'state', 'description', 'content', 'summary', 'patch',
      'lead', 'leadTeam', 'priority',
      ...(op === 'create_project' ? ['teams', 'addTeams', 'setTeams'] : []),
    ]));
    if (op === 'create_project') {
      const rawTeams = has(args, 'teams') ? args.teams
        : has(args, 'addTeams') ? args.addTeams
        : has(args, 'setTeams') ? args.setTeams
        : undefined;
      if (Array.isArray(rawTeams)) {
        fields.teams = [...new Set(rawTeams.map(canonicalizeEffectRef))].sort();
      } else if (rawTeams !== undefined) {
        fields.teams = rawTeams;
      }
    }
    if (op === 'update_project') fields.id = norm.targets[0]?.id ?? null;
    if (has(args, 'status') || has(args, 'state')) {
      fields.status = canonicalizeEffectRef(has(args, 'status') ? args.status : args.state);
    }
    if (has(args, 'lead')) fields.lead = canonicalizeEffectRef(args.lead);
    if (has(args, 'leadTeam')) fields.leadTeam = canonicalizeEffectRef(args.leadTeam);
    if (has(args, 'priority')) fields.priority = canonicalizePriority(args.priority);
    if (isNewProj) {
      if (has(args, 'content')) assignRichTextEffect(fields, args.content);
      if (has(args, 'description')) fields.summary = args.description;
    } else {
      if (has(args, 'description')) assignRichTextEffect(fields, args.description);
      else if (has(args, 'patch')) assignRichTextEffect(fields, args.patch, { isPatch: true });
      if (has(args, 'summary')) fields.summary = args.summary;
    }
    return `linear:${op}:${canonicalJson(fields)}`;
  }
  if (op === 'prepare_attachment_upload' || op === 'create_attachment_from_upload') {
    const fields = copyRemainingArgs(args, new Set(['issue']));
    fields.issue = norm.parent?.id ?? canonicalizeEffectRef(args.issue ?? null);
    return `linear:${op}:${canonicalJson(fields)}`;
  }
  if (op === 'create_issue_label') {
    const fields = copyRemainingArgs(args, new Set(['team', 'teamId', 'parent']));
    fields.team = canonicalizeEffectRef(args.team ?? args.teamId ?? null);
    if (has(args, 'parent')) fields.parent = canonicalizeEffectRef(args.parent);
    return `linear:${op}:${canonicalJson(fields)}`;
  }
  return `linear:${op}:${canonicalJson(args)}`;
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
  if (isNewLinearTool(bare)) {
    const { skip: _skip, offset: _offset, ...rest } = input;
    return rest;
  }
  const { cursor: _cursor, ...rest } = input;
  return rest;
}

const MONOTEST_PROOF_OLD = Object.freeze({
  generation: 'old',
  tool: 'mcp__monotest__get_workspace',
  input: Object.freeze({}),
  path: Object.freeze(['name']),
  equals: 'Mono Test',
});
const MONOTEST_PROOF_NEW = Object.freeze({
  generation: 'new',
  tool: 'mcp__monotest__GetCurrentUser',
  input: Object.freeze({ select: Object.freeze({ organization: true }) }),
  path: Object.freeze(['organization', 'name']),
  equals: 'Mono Test',
});
export const MONOTEST_WORKSPACE_PROOFS = Object.freeze({
  old: MONOTEST_PROOF_OLD,
  new: MONOTEST_PROOF_NEW,
  auto: Object.freeze({
    mode: 'auto',
    equals: 'Mono Test',
    candidates: Object.freeze([MONOTEST_PROOF_NEW, MONOTEST_PROOF_OLD]),
  }),
});

export function isPinnedMonoTestWorkspaceProof(proof) {
  if (!isObj(proof) || proof.equals !== 'Mono Test') return false;
  if (proof.mode === 'auto') {
    return Array.isArray(proof.candidates) && proof.candidates.length === 2 &&
      proof.candidates[0]?.tool === MONOTEST_PROOF_NEW.tool &&
      proof.candidates[1]?.tool === MONOTEST_PROOF_OLD.tool &&
      isPinnedMonoTestWorkspaceProof(proof.candidates[0]) &&
      isPinnedMonoTestWorkspaceProof(proof.candidates[1]);
  }
  if (!Array.isArray(proof.path)) return false;
  if (proof.tool === MONOTEST_PROOF_OLD.tool) {
    return JSON.stringify(proof.path) === '["name"]' &&
      (proof.input === undefined || (isObj(proof.input) && Object.keys(proof.input).length === 0));
  }
  if (proof.tool === MONOTEST_PROOF_NEW.tool) {
    return JSON.stringify(proof.path) === '["organization","name"]' &&
      isObj(proof.input) && Object.keys(proof.input).length === 1 &&
      isObj(proof.input.select) && Object.keys(proof.input.select).length === 1 &&
      proof.input.select.organization === true;
  }
  return false;
}

// Normalize a single transcript tool call (name + input + optional result) of
// either tool set into a canonical logical operation descriptor.
export function normalizeLinearCall(toolName, input = {}, result = undefined) {
  const rawName = stripLinearPrefix(toolName);
  const set = linearToolSet(rawName);
  const kind = isLinearReadTool(rawName) ? 'read' : isLinearWriteTool(rawName) ? 'write' : 'unknown';
  const args = isObj(input) ? input : {};
  const base = {
    rawName,
    set,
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
    const logicalOp = entityType === 'Project' ? 'list_projects'
      : entityType === 'Issue' ? 'list_issues'
      : entityType === 'Document' ? 'list_documents'
      : entityType === 'Team' ? 'list_teams'
      : entityType === 'IssueLabel' ? 'list_issue_labels'
      : entityType === 'Initiative' ? 'list_initiatives'
      : entityType === 'User' ? 'list_users'
      : 'search_entities';
    return { ...base, logicalOp, entityType };
  }
  if (rawName === 'DescribeEntityTypes') return { ...base, logicalOp: 'describe_entity_types' };
  if (rawName === 'get_project') {
    return { ...base, logicalOp: 'read_project', entityType: 'Project', targets: nonempty(args.query) ? [{ type: 'Project', id: args.query }] : [] };
  }
  if (rawName === 'get_issue') {
    return { ...base, logicalOp: 'read_issue', entityType: 'Issue', targets: nonempty(args.id) ? [{ type: 'Issue', id: args.id }] : [] };
  }
  if (rawName === 'get_document') {
    return { ...base, logicalOp: 'read_document', entityType: 'Document', targets: nonempty(args.id) ? [{ type: 'Document', id: args.id }] : [] };
  }
  if (rawName === 'get_team') {
    return { ...base, logicalOp: 'read_team', entityType: 'Team', targets: nonempty(args.query) ? [{ type: 'Team', id: args.query }] : [] };
  }
  if (rawName === 'ListTeams' || rawName === 'list_teams') {
    return { ...base, logicalOp: 'list_teams', entityType: 'Team', targets: nonempty(args.query) ? [{ type: 'Team', id: args.query }] : [] };
  }
  if (rawName === 'list_comments') {
    const parent = nonempty(args.projectId) ? { field: 'projectId', type: 'Project', id: args.projectId }
      : nonempty(args.issueId) ? { field: 'issueId', type: 'Issue', id: args.issueId }
      : nonempty(args.documentId) ? { field: 'documentId', type: 'Document', id: args.documentId }
      : null;
    return { ...base, logicalOp: 'list_comments', entityType: 'Comment', parent };
  }
  if (rawName === 'list_projects' || rawName === 'ListProjects') return { ...base, logicalOp: 'list_projects', entityType: 'Project' };
  if (rawName === 'list_issues' || rawName === 'ListIssues') return { ...base, logicalOp: 'list_issues', entityType: 'Issue' };
  if (rawName === 'list_documents' || rawName === 'ListDocuments') return { ...base, logicalOp: 'list_documents', entityType: 'Document' };
  if (rawName === 'list_issue_labels' || rawName === 'ListIssueLabels') return { ...base, logicalOp: 'list_issue_labels', entityType: 'IssueLabel' };
  if (rawName === 'list_issue_statuses' || rawName === 'get_issue_status') return { ...base, logicalOp: rawName === 'get_issue_status' ? 'read_issue_status' : 'list_issue_statuses', entityType: 'WorkflowState' };
  if (rawName === 'get_initiative') return { ...base, logicalOp: 'read_initiative', entityType: 'Initiative' };
  if (rawName === 'list_initiatives' || rawName === 'ListInitiativesInView') return { ...base, logicalOp: 'list_initiatives', entityType: 'Initiative' };
  if (rawName === 'get_status_updates' || rawName === 'ListProjectUpdates') return { ...base, logicalOp: 'list_status_updates', entityType: 'ProjectUpdate' };
  if (rawName === 'get_user' || rawName === 'GetCurrentUser') return { ...base, logicalOp: 'read_user', entityType: 'User' };
  if (rawName === 'list_users' || rawName === 'ListUsers') return { ...base, logicalOp: 'list_users', entityType: 'User' };

  // Writes
  if (rawName === 'save_comment') {
    const parent = nonempty(args.projectId) ? { field: 'projectId', type: 'Project', id: args.projectId }
      : nonempty(args.issueId) ? { field: 'issueId', type: 'Issue', id: args.issueId }
      : nonempty(args.documentId) ? { field: 'documentId', type: 'Document', id: args.documentId }
      : null;
    return {
      ...base,
      logicalOp: has(args, 'id') ? 'edit_comment' : 'post_comment',
      entityType: 'Comment',
      targets: nonempty(args.id) ? [{ type: 'Comment', id: args.id }] : [],
      parent,
      body: typeof args.body === 'string' ? args.body : null,
      bodyKind: typeof args.body === 'string' ? 'full' : 'none',
    };
  }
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
  if (rawName === 'save_issue') {
    const isUpdate = has(args, 'id');
    const bodyInfo = has(args, 'patch') ? { kind: 'patch', text: null }
      : has(args, 'description') ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return {
      ...base,
      logicalOp: isUpdate ? 'update_issue' : 'create_issue',
      entityType: 'Issue',
      targets: nonempty(args.id) ? [{ type: 'Issue', id: args.id }] : [],
      parent: nonempty(args.project) ? { field: 'projectId', type: 'Project', id: args.project } : null,
      body: bodyInfo.text,
      bodyKind: bodyInfo.kind,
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
  if (rawName === 'save_project') {
    const isUpdate = has(args, 'id');
    const bodyInfo = has(args, 'patch') ? { kind: 'patch', text: null }
      : has(args, 'description') ? extractRichTextWrite(args.description) : { kind: 'none', text: null };
    return {
      ...base,
      logicalOp: isUpdate ? 'update_project' : 'create_project',
      entityType: 'Project',
      targets: nonempty(args.id) ? [{ type: 'Project', id: args.id }] : [],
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
  if (rawName === 'save_document') {
    const isUpdate = has(args, 'id');
    const bodyInfo = has(args, 'patch') ? { kind: 'patch', text: null }
      : has(args, 'content') ? extractRichTextWrite(args.content) : { kind: 'none', text: null };
    const parent = nonempty(args.project) ? { field: 'projectId', type: 'Project', id: args.project }
      : nonempty(args.issue) ? { field: 'issueId', type: 'Issue', id: args.issue }
      : null;
    return {
      ...base,
      logicalOp: isUpdate ? 'update_document' : 'create_document',
      entityType: 'Document',
      targets: nonempty(args.id) ? [{ type: 'Document', id: args.id }] : [],
      parent,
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
  if (rawName === 'create_issue_label' || rawName === 'CreateIssueLabel') {
    return { ...base, logicalOp: 'create_issue_label', entityType: 'IssueLabel' };
  }
  if (rawName === 'prepare_attachment_upload' || rawName === 'PrepareFileUpload') {
    const issueId = rawName === 'PrepareFileUpload' ? (args.issue?.id ?? null) : (args.issue ?? null);
    return {
      ...base,
      logicalOp: 'prepare_attachment_upload',
      entityType: 'Attachment',
      parent: nonempty(issueId) ? { field: 'issueId', type: 'Issue', id: issueId } : null,
    };
  }
  if (rawName === 'create_attachment_from_upload' || rawName === 'CreateAttachmentFromUpload') {
    const issueId = rawName === 'CreateAttachmentFromUpload' ? (args.issue?.id ?? null) : (args.issue ?? null);
    return {
      ...base,
      logicalOp: 'create_attachment_from_upload',
      entityType: 'Attachment',
      parent: nonempty(issueId) ? { field: 'issueId', type: 'Issue', id: issueId } : null,
    };
  }
  if (rawName === 'save_status_update' || rawName === 'CreateProjectUpdate' || rawName === 'UpdateProjectUpdate') {
    const projectId = rawName === 'save_status_update' ? args.project : args.projectId;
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

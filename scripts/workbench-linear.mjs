// Replay one caller's calls in order. Only the assignment and the selected product
// binding supply expected identities. Nothing from a transcript is persisted.
import {
  entityTypeOf,
  extractAttachmentsField,
  extractCommentsPayload,
  extractEntities,
  extractRichTextWrite,
  fieldSelection,
  isLinearReadTool,
  isLinearWriteTool,
  normalizeDocumentEntity,
  normalizeIssueEntity,
  normalizeProjectEntity,
  normalizeTeamEntity,
  readToolsForInitial,
  selectionTruncatesComments,
  selectionTruncatesField,
  unwrapSingleEntity,
} from './linear-tools.mjs';

export const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
export function checkLinear({ teamId, teamKey, workspace, probe, targets } = {}, mode) {
  need(uuid(teamId) && typeof teamKey === 'string' && /^[A-Z][A-Z0-9]*$/.test(teamKey) &&
    typeof workspace === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(workspace), 'нет проверенной команды Linear');
  if (targets !== undefined) {
    const fields = ['projectIds', 'standaloneIssueIds', 'initiativeIds'];
    need(targets && fields.every(key => Array.isArray(targets[key]) && targets[key].every(uuid)) &&
      Object.keys(targets).every(key => fields.includes(key)), 'нужны проверенные UUID целей продукта');
  }
  if (mode === 'probe' || probe !== undefined) {
    need(uuid(probe?.projectId) && typeof probe.project === 'string' &&
      probe.project.startsWith('P-' + teamKey + '-') && /^P-[A-Z0-9]+-\d+$/.test(probe.project) &&
      Object.keys(probe).length === 2, 'нет точной цели приватной пробы');
  }
}

const need = (ok, reason = 'цель Linear не совпадает с поручением') => { if (!ok) throw new Error(reason); };
const isObj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (obj, key) => isObj(obj) && Object.hasOwn(obj, key);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
export function listedResources(data) {
  const entity = Array.isArray(data?.entities) ? (data.entities.length === 1 ? data.entities[0] : null) : data;
  const field = extractAttachmentsField(entity);
  return field.present && field.complete && field.items.every(file => nonempty(file?.title));
}
export const isWrite = name => isLinearWriteTool(name);
export const PERSISTED_COMMENTS_REASON =
  'ответ RetrieveEntities (комментарии) сохранён в файл и не разобран: перечитайте все страницы комментариев QA с первой страницы через limit';

// Only the temporary query may rotate between creation and read-back.
// Comparing the raw prefix also rules out credentials, aliases and path
// normalization. Never pass a signed read URL back as the original asset.
export function sameAsset(asset, value) {
  if (!nonempty(value) || !URL.canParse(value) || value.includes('#')) return false;
  const url = new URL(value);
  const resource = 'https://uploads.linear.app' + url.pathname;
  return url.pathname.length > 1 && value.split('?', 1)[0] === resource && (!asset || asset === resource);
}

// The signed destination uses the same object path in Linear's bucket.
// Preserve the whole query for curl. Accept neither a sibling bucket nor
// an alternative authority, redirect, fragment or curl URL expansion.
function uploadDestination(asset, request) {
  if (!sameAsset(asset, asset) || request?.method !== 'PUT' || !nonempty(request.url)) return false;
  const prefix = 'https://storage.googleapis.com/uploads.linear.app' + new URL(asset).pathname + '?';
  return request.url.startsWith(prefix) && request.url.length > prefix.length &&
    !/[\s#{}\[\]\\]/u.test(request.url) && request.headers && typeof request.headers === 'object' &&
    !Array.isArray(request.headers) && Object.keys(request.headers).length > 0 &&
    Object.entries(request.headers).every(([name, value]) => /^[a-z0-9-]+$/iu.test(name) &&
      !/^host$/iu.test(name) && typeof value === 'string' && !/[\r\n]/u.test(value));
}

// A window offset proves continuity only within one traversal. A new
// first page replaces the previous snapshot, including its completion flag.
export function commentPages() {
  const items = new Map();
  let complete = false, ref, mode = null, nextOffset = 0, totalCount;
  const canContinueWindow = (refId, selection) => {
    const reqOffset = selection?.offset ?? 0;
    return !complete && mode === 'window' && ref === refId && Number.isInteger(reqOffset) && reqOffset > 0 && reqOffset === nextOffset;
  };
  function appendWindow(refId, selection, extracted) {
    need(!selectionTruncatesComments(selection, { allowWindow: true }), 'неполная страница комментариев');
    need(extracted && !extracted.incompleteReplies && Array.isArray(extracted.comments), 'неполная страница комментариев');
    if (extracted.mode === 'array') {
      need(!has(selection, 'offset') && !has(selection, 'limit'), 'неполная страница комментариев');
      items.clear();
      mode = 'array';
      ref = refId;
      nextOffset = extracted.rawCount;
      totalCount = extracted.rawCount;
      complete = false;
      for (const item of extracted.comments) {
        need(uuid(item?.id) && !items.has(item.id) && typeof item.body === 'string', 'неоднозначный комментарий');
        items.set(item.id, item.body);
      }
      complete = true;
      return;
    }
    need(extracted.mode === 'window' && extracted.validWindow, 'неполная страница комментариев');
    const reqOffset = selection?.offset ?? 0;
    const pageOffset = extracted.page.offset ?? 0;
    need(Number.isInteger(reqOffset) && reqOffset >= 0 && pageOffset === reqOffset, 'нарушен порядок страниц комментариев');
    if (reqOffset === 0) {
      items.clear();
      mode = 'window';
      ref = refId;
      totalCount = extracted.page.totalCount;
      nextOffset = 0;
    } else {
      need(canContinueWindow(refId, selection) && (totalCount === undefined || extracted.page.totalCount === totalCount),
        'нарушен порядок страниц комментариев');
    }
    complete = false;
    for (const item of extracted.comments) {
      need(uuid(item?.id) && !items.has(item.id) && typeof item.body === 'string', 'неоднозначный комментарий');
      items.set(item.id, item.body);
    }
    nextOffset = pageOffset + extracted.rawCount;
    if (extracted.page.hasMore) {
      need(extracted.rawCount > 0, 'нет следующей страницы комментариев');
    } else {
      need(extracted.page.totalCount === undefined || nextOffset === extracted.page.totalCount,
        'не подтверждён конец списка комментариев');
      complete = true;
    }
  }
  return { appendWindow, canContinueWindow, items, complete: () => complete };
}

export function failedResponse(data) {
  return !data || typeof data !== 'object' || data.error || data.isError || data.is_error ||
    data.errors?.length || data.success === false;
}

const VALID_ISSUE_REL_KEYS = new Set([
  'isRelatedTo', 'isBlocking', 'isBlockedBy', 'isDuplicateOf', 'isDuplicatedBy', 'unrelatedTo',
]);

const NEW_WRITE_ENTITY_TYPE = Object.freeze({
  PostComment: 'Comment',
  EditComment: 'Comment',
  CreateIssue: 'Issue',
  UpdateIssue: 'Issue',
  CreateProject: 'Project',
  UpdateProject: 'Project',
  CreateDocument: 'Document',
  UpdateDocument: 'Document',
  CreateIssueLabel: 'IssueLabel',
  CreateAttachmentFromUpload: 'Attachment',
  CreateProjectUpdate: 'ProjectUpdate',
  UpdateProjectUpdate: 'ProjectUpdate',
});

export function linearScope(binding, target, role, launch, publicationBody) {
  checkLinear(binding);
  const { teamId: team, teamKey, workspace } = binding;
  const issueKey = value => typeof value === 'string' && value.startsWith(teamKey + '-') && /^[A-Z0-9]+-\d+$/.test(value);
  const projectKey = value => typeof value === 'string' && value.startsWith('P-') && issueKey(value.slice(2));
  const local = (value, kind) => {
    const prefix = 'https://linear.app/' + workspace + '/' + kind + '/';
    if (typeof value !== 'string' || !value.startsWith(prefix) || !URL.canParse(value)) return false;
    const url = new URL(value);
    return url.origin + url.pathname === value.split(/[?#]/, 1)[0] && url.pathname.length > prefix.length - url.origin.length;
  };
  const localIssueUrlFor = (value, expectedKey) => {
    if (!local(value, 'issue')) return false;
    const rest = value.slice(('https://linear.app/' + workspace + '/issue/').length);
    return rest === expectedKey || rest.startsWith(expectedKey + '/');
  };
  need(Object.keys(target).every(key => ['project', 'projectId', 'issue', 'issueId', 'create', 'initiativeId'].includes(key)), 'неподтверждённый аргумент Linear');
  if (has(target, 'initiativeId')) need(uuid(target.initiativeId));
  const issueOnly = target.projectId === null;
  const qa = role === 'qa';
  const creating = target.create === true;
  const creatingIssue = creating && issueOnly;
  const creatingProject = creating && !issueOnly;
  if (issueOnly) need(['orchestrator', 'qa', 'issue'].includes(role));
  if (role === 'issue') need(issueOnly);
  if (creatingIssue) {
    need(['issue', 'orchestrator'].includes(role));
    need(Object.keys(target).every(k => ['create', 'projectId'].includes(k)));
  } else if (creatingProject) {
    need(Object.keys(target).every(k => ['create', 'initiativeId'].includes(k)));
  } else {
    if (issueOnly) need(!has(target, 'project') && !has(target, 'initiativeId'));
    need(!has(target, 'create') && (issueOnly || uuid(target.projectId)) && (!has(target, 'project') || projectKey(target.project)));
    if (issueOnly || qa || has(target, 'issue') || has(target, 'issueId')) need(issueKey(target.issue) && uuid(target.issueId));
  }
  // The same team can own several repositories. A valid Linear response
  // alone cannot assign an existing project or standalone issue to one.
  if (binding.targets) {
    const { projectIds, standaloneIssueIds, initiativeIds } = binding.targets;
    need(creating || (issueOnly ? standaloneIssueIds.includes(target.issueId) : projectIds.includes(target.projectId)),
      'цель не зарегистрирована за продуктом. Сверьте targets вне чата');
    need(!target.initiativeId || initiativeIds.includes(target.initiativeId), 'чужая инициатива продукта');
  }
  let project = target.projectId, key = target.project;
  let boundIssueId = target.issueId, boundIssueKey = target.issue;
  let confirmed = false, teamConfirmed = false, attempted = false, taskRead = false, asset;
  let pages = commentPages();
  let persistedComments = false;
  let resourcesRead = false;
  const seenBodies = new Set(), parentReports = new Map(), savedReportIds = new Set(), testerReportIds = new Set(), seenAssets = new Set(), foreignIssueRefs = new Set(), movedDocuments = new Set(), documentParents = new Map();
  let parentReportConflict = false, parentScan;
  const knownReport = id => uuid(id) && (parentReports.has(id) || savedReportIds.has(id) || testerReportIds.has(id));
  // New turns must read both lists for themselves. Keep previous attempts
  // and observations so a missing response never permits a duplicate.
  function newTurn() {
    pages = commentPages();
    persistedComments = false;
    resourcesRead = false;
    asset = undefined;
  }
  function invalidateRead(op, persisted = false, keepPersisted = false, args = null) {
    const invalidateComments = op === 'RetrieveEntities' &&
      fieldSelection(args?.selectByType, 'Issue', 'comments') !== undefined;
    const invalidateIssue = op === 'RetrieveEntities' &&
      (fieldSelection(args?.selectByType, 'Issue', 'attachments') !== undefined || !invalidateComments);
    if (invalidateComments) {
      pages = commentPages();
      if (persisted) persistedComments = true;
      else if (!keepPersisted) persistedComments = false;
    }
    if (invalidateIssue) resourcesRead = false;
  }
  const otherComments = new Set(), otherProjects = new Set(), otherIssues = new Set(), otherDocuments = new Set();
  const issues = new Map(), documents = new Set(), writtenDocuments = new Set(), comments = new Map(), labels = new Set(), projectUpdates = new Set();
  const threads = new Map();
  // Keep even an early negative reply indexed by its short key. A
  // subsequent UUID read can be the first time that key becomes known.
  const rejectedProjects = new Set();
  // Both logs constrain identity. Only own reads add entries to issues
  // and documents, which are the grants consulted by the write checks.
  const issueKeys = new Map(), issueIds = new Map();
  const pendingIssues = new Set(), pendingDocuments = new Map();
  let pendingProject = false;
  const documentIds = new Map(), rejectedDocuments = new Set();
  const hasPending = () => pendingIssues.size > 0 || pendingDocuments.size > 0 || pendingProject;
  if (target.issueId) {
    issueKeys.set(target.issueId, target.issue);
    issueIds.set(target.issue, target.issueId);
  }
  const validTeam = data => {
    const t = data?.idField ? data : normalizeTeamEntity(data);
    if (!t || t.id !== team || t.key !== teamKey || t.retired === true) return false;
    if (t.urlField.state === 'absent' || t.urlField.state === 'null') return true;
    return t.urlField.state === 'present' && local(t.url, 'team');
  };
  function bindIssue(data) {
    if (!issueKey(data.id) || !uuid(data.uuid) ||
        (issueKeys.has(data.uuid) && issueKeys.get(data.uuid) !== data.id) ||
        (issueIds.has(data.id) && issueIds.get(data.id) !== data.uuid)) return false;
    issueKeys.set(data.uuid, data.id);
    issueIds.set(data.id, data.uuid);
    return true;
  }
  function validNewIssue(reqId, iss) {
    if (!iss || iss.trashed || iss.projectConflict || iss.teamConflict) return false;
    if (entityTypeOf(iss.raw) && entityTypeOf(iss.raw) !== 'Issue') return false;
    if (iss.uuidField.state !== 'present' || !uuid(iss.uuid)) return false;
    if (iss.keyField.state !== 'present' || !issueKey(iss.key)) return false;
    if (iss.urlField.state !== 'present' || !local(iss.url, 'issue')) return false;
    if (iss.teamField.state !== 'present' || iss.teamId !== team) return false;
    if (uuid(reqId) && iss.uuid !== reqId) return false;
    if (issueKey(reqId) && iss.key !== reqId) return false;
    if (URL.canParse(reqId) && !localIssueUrlFor(reqId, iss.key)) return false;
    const projectOk = project === null
      ? iss.projectField.state === 'null'
      : (iss.projectField.state === 'present' && iss.projectId === project);
    return projectOk && bindIssue({ id: iss.key, uuid: iss.uuid });
  }
  function documentMatchesParent(doc, expectedParent) {
    if (!doc || doc.workspaceLevel || doc.containerConflict || doc.containerField.state !== 'present') return false;
    if (expectedParent.type === 'Issue') {
      return doc.parentType === 'Issue' && doc.issueId === expectedParent.id && issues.has(doc.issueId);
    }
    return doc.parentType === 'Project' && doc.projectId === expectedParent.id;
  }
  function validNewDocument(reqId, doc, expectedParent = { type: 'Project', id: project }) {
    if (!doc || doc.trashed || doc.workspaceLevel || doc.containerConflict) return false;
    if (entityTypeOf(doc.raw) && entityTypeOf(doc.raw) !== 'Document') return false;
    if (doc.idField.state !== 'present' || !uuid(doc.id)) return false;
    if (uuid(reqId) && doc.id !== reqId) return false;
    if (doc.urlField.state !== 'present' || !local(doc.url, 'document')) return false;
    return documentMatchesParent(doc, expectedParent);
  }
  function revoke(field, id) {
    for (const [key, ref] of comments) if (ref === field + '/' + id) {
      comments.delete(key);
      threads.delete(key);
    }
  }
  // A foreign observation is sticky even when made by a parallel call
  // that predates the order. An older reply cannot restore a binding.
  function foreignIssue(a, data) {
    for (const ref of [data.id, data.uuid, a.id]) if (uuid(ref) || issueKey(ref)) foreignIssueRefs.add(ref);
    for (const [id, key] of issues) if (foreignIssueRefs.has(id) || foreignIssueRefs.has(key)) {
      issues.delete(id);
      revoke('issueId', id);
    }
    if (uuid(data.uuid)) otherIssues.add(data.uuid);
  }
  function foreignDocument(a, data) {
    if (nonempty(a.id)) rejectedDocuments.add(a.id);
    for (const id of [data.id, a.id, documentIds.get(a.id)]) if (uuid(id)) {
      documents.delete(id);
      revoke('documentId', id);
      movedDocuments.add(id);
      otherDocuments.add(id);
    }
  }
  const checkProject = (data, initial) => {
    const p = normalizeProjectEntity(data);
    need(p && !p.trashed && (!entityTypeOf(p.raw) || entityTypeOf(p.raw) === 'Project'));
    need(p.uuidField.state === 'present' && uuid(p.uuid));
    if (!initial) {
      const missing = [];
      if (p.keyField.state === 'absent') missing.push('identifier');
      if (p.urlField.state === 'absent') missing.push('url');
      if (p.teamsField.state === 'absent') missing.push('teams');
      need(!missing.length, `неполный ответ RetrieveEntities для Project: добавьте selectByType.Project.${missing.join('/')}`);
      need(p.keyField.state === 'present' && projectKey(p.key) &&
        p.urlField.state === 'present' && local(p.url, 'project'));
    } else {
      if (p.keyField.state !== 'absent') need(p.keyField.state === 'present' && projectKey(p.key));
      if (p.urlField.state !== 'absent') need(p.urlField.state === 'present' && local(p.url, 'project'));
    }
    need((!p.key || !rejectedProjects.has(p.key)) && !rejectedProjects.has(p.uuid), 'противоречие при чтении проекта');
    if (initial) {
      project = p.uuid;
      if (p.key) key = p.key;
    }
    need(p.uuid === project && (!key || !p.key || p.key === key));
    // Require explicit teams membership (never substitute leadTeam).
    if (!initial || (p.teamsField.state !== 'absent' && p.teamsField.state !== 'null')) {
      need(p.teamsField.state === 'present' && p.teams.some(t => t?.id === team));
    }
    if (p.key) key ??= p.key;
  };
  function checkReport() {
    if (!launch) return;
    const reports = [...pages.items].filter(([id, body]) => body.includes(launch.id) || knownReport(id));
    const ids = new Set(parentReports.keys());
    for (const [id] of reports) ids.add(id);
    for (const id of savedReportIds) ids.add(id);
    need(!parentReportConflict && ids.size <= 1 &&
      (!reports.length || (reports.length === 1 && publicationBody && reports[0][1] === publicationBody())) &&
      [...parentReports.values()].every(body => publicationBody && body === publicationBody()),
      'неоднозначный или изменённый отчёт QA');
  }
  function observeParentReportItems(commentList) {
    let count = 0;
    for (const item of commentList) {
      need(typeof item?.body === 'string', 'неполный комментарий QA');
      const matchesLaunch = Boolean(launch && item.body.includes(launch.id));
      const known = Boolean(launch && knownReport(item.id));
      if (!matchesLaunch && !known) continue;
      count++;
      seenBodies.add(item.body);
      if (count > 1 || !matchesLaunch || item.parentId != null || !publicationBody || item.body !== publicationBody()) {
        parentReportConflict = true;
      }
      if (uuid(item.id)) {
        if (parentReports.has(item.id) && parentReports.get(item.id) !== item.body) parentReportConflict = true;
        parentReports.set(item.id, item.body);
      } else {
        parentReportConflict = true;
      }
    }
    return count;
  }
  function observeParentReportsWindow(refId, selection, extracted) {
    const count = observeParentReportItems(extracted.comments);
    if (!launch || extracted.incompleteReplies) return;
    if (extracted.mode === 'array') {
      if (count === 0 && parentReports.size) parentReportConflict = true;
      parentScan = undefined;
      return;
    }
    if (extracted.mode !== 'window' || !extracted.validWindow) return;
    const pageOffset = extracted.page.offset ?? 0;
    const reqOffset = selection?.offset ?? 0;
    if (pageOffset !== reqOffset) { parentScan = undefined; return; }
    if (reqOffset === 0) parentScan = { mode: 'window', seen: count > 0, nextOffset: pageOffset + extracted.rawCount, ref: refId };
    else if (parentScan?.mode === 'window' && parentScan.nextOffset === reqOffset && parentScan.ref === refId) {
      parentScan.seen ||= count > 0;
      parentScan.nextOffset = pageOffset + extracted.rawCount;
    } else parentScan = undefined;
    if (!extracted.page.hasMore && parentScan) {
      if (!parentScan.seen && parentReports.size) parentReportConflict = true;
      parentScan = undefined;
    }
  }
  // A parallel parent observation may prevent a duplicate. Only the
  // tester's own complete resource list can authorize a new write.
  function observeResources(data) {
    const field = extractAttachmentsField(data);
    const list = field.items ?? [];
    const title = launch?.mainVideo?.split('/').at(-1);
    if (title) need(list.filter(file => file.title === title).length <= 1,
      'неоднозначные вложения QA в ресурсах задачи');
    for (const file of list) seenAssets.add(file.title);
  }
  const commentsHint = fallback => persistedComments ? PERSISTED_COMMENTS_REASON : fallback;
  function checkComments(fallback = 'сначала прочитайте все страницы комментариев QA') {
    need(pages.complete(), commentsHint(fallback));
  }
  function checkResource(title) {
    need(resourcesRead, 'сначала перечитайте ресурсы задачи QA');
    need(!seenAssets.has(title), 'вложение уже опубликовано');
  }
  function checkUpload(title) {
    checkComments();
    checkReport();
    checkResource(title);
  }
  function recordComments(commentList, ref) {
    for (const item of commentList) {
      need(uuid(item.id) && (!comments.has(item.id) || comments.get(item.id) === ref));
      if (qa && nonempty(item.body)) {
        if (launch && item.body.includes(launch.id)) {
          need(item.parentId == null, 'у отчёта QA другой родитель');
          testerReportIds.add(item.id);
        }
        seenBodies.add(item.body);
      }
      const thread = item.parentId ?? null;
      need((thread === null || uuid(thread)) && (!threads.has(item.id) || threads.get(item.id) === thread),
        'не подтверждён родитель комментария');
      threads.set(item.id, thread);
      comments.set(item.id, ref);
    }
  }

  function validateRetrieveEntitiesArgs(a) {
    need(Array.isArray(a.entities) && a.entities.length >= 1 && a.entities.length <= 10);
    for (const item of a.entities) {
      need(isObj(item) && nonempty(item.type) && nonempty(item.id));
    }
    if (has(a, 'selectByType')) need(isObj(a.selectByType));
  }

  function checkRetrieveEntities(a) {
    validateRetrieveEntitiesArgs(a);
    if (creating && !attempted && !confirmed) {
      if (teamConfirmed && a.entities.every(item => item.type === 'Team')) {
        return;
      }
      need(a.entities.length === 1 && a.entities[0].type === 'Team');
      const reqId = a.entities[0].id;
      need([teamKey, team].includes(reqId) || local(reqId, 'team'));
      return;
    }
    if (creatingIssue && !confirmed) {
      need(a.entities.length === 1 && a.entities[0].type === 'Issue');
      need(boundIssueId && a.entities[0].id === boundIssueId);
      return;
    }
    if (qa || issueOnly) {
      if (!qa && confirmed && a.entities.every(item => item.type === 'Team')) {
        return;
      }
      need(a.entities.length === 1 && a.entities[0].type === 'Issue');
      const reqId = a.entities[0].id;
      const matchesKey = Boolean(boundIssueKey) && (reqId === boundIssueKey || localIssueUrlFor(reqId, boundIssueKey));
      const matchesUuid = Boolean(boundIssueId) && reqId === boundIssueId;
      need(matchesKey || ((!qa || taskRead) && matchesUuid));
      if (qa) {
        const commentSel = fieldSelection(a.selectByType, 'Issue', 'comments');
        if (commentSel !== undefined) {
          need(!selectionTruncatesComments(commentSel, { allowWindow: true }), 'неполная страница комментариев');
          if (isObj(commentSel) && has(commentSel, 'offset') && commentSel.offset > 0) {
            need(pages.canContinueWindow(target.issueId, commentSel), persistedComments
              ? 'ответ RetrieveEntities (комментарии) сохранён в файл и не разобран: начните чтение комментариев с первой страницы (offset: 0) с меньшим limit'
              : 'нарушен порядок страниц комментариев: начните чтение комментариев с первой страницы (offset: 0)');
          }
        }
      }
      return;
    }
    if (!confirmed) {
      need(!qa && project && a.entities.length === 1 && a.entities[0].type === 'Project');
      const reqId = a.entities[0].id;
      need(reqId === project || (key && reqId === key && (!attempted || confirmed)) ||
        (!uuid(reqId) && !projectKey(reqId) && local(reqId, 'project')));
      return;
    }
    for (const item of a.entities) {
      if (item.type === 'Project') {
        need(item.id === project || (key && item.id === key) || (!uuid(item.id) && !projectKey(item.id) && local(item.id, 'project')));
      } else if (item.type === 'Issue' && boundIssueId) {
        need([boundIssueId, boundIssueKey].includes(item.id) || (Boolean(boundIssueKey) && localIssueUrlFor(item.id, boundIssueKey)));
      }
    }
  }

  function check(op, a) {
    need(isObj(a));
    if (isWrite(op)) {
      need(!pendingIssues.size, 'не подтверждена цель. Перечитайте созданную задачу');
      need(!pendingDocuments.size && !pendingProject, 'не подтверждена цель. Перечитайте изменённую запись');
    }
    if (has(a, 'query')) need(nonempty(a.query), 'пустой query');
    if (op === 'ListTeams') {
      if (creating && !attempted && !confirmed) {
        need(has(a, 'query') && [teamKey, team].includes(a.query));
        return;
      }
      return;
    }
    if (op === 'RetrieveEntities') {
      checkRetrieveEntities(a);
      return;
    }
    if (op === 'SearchEntities') {
      need(confirmed, 'сначала подтвердите цель чтением Linear');
      need(nonempty(a.entityType));
      need(Array.isArray(a.queries) && a.queries.length >= 1 && a.queries.length <= 5 && a.queries.every(nonempty), 'пустой query');
      if (has(a, 'selectByType')) need(isObj(a.selectByType));
      return;
    }
    if (op === 'DescribeEntityTypes') {
      need(!qa || confirmed || taskRead);
      return;
    }
    if (op === 'CreateProject') {
      if (has(a, 'initiative')) need(target.initiativeId && isObj(a.initiative) && a.initiative.id === target.initiativeId);
      need(creatingProject && teamConfirmed && !attempted && nonempty(a.name) && Array.isArray(a.teams) && a.teams.length === 1,
        'создание не подтверждено или уже начато. Сверьте проект без повторного создания');
      need(a.teams[0]?.id === team && (!has(a, 'leadTeam') || a.leadTeam?.id === team));
      attempted = true;
      return;
    }
    if (op === 'UpdateProject') {
      if (has(a, 'initiative')) {
        need(target.initiativeId && Array.isArray(a.initiative) && a.initiative.length === 1 &&
          a.initiative[0]?.type === 'add' && Array.isArray(a.initiative[0].ids) &&
          a.initiative[0].ids.length === 1 && a.initiative[0].ids[0] === target.initiativeId);
      }
      if (has(a, 'teams')) need(Array.isArray(a.teams) && a.teams.length > 0 && a.teams.every(t => t?.id === team));
      if (has(a, 'content')) need(extractRichTextWrite(a.content).kind !== 'invalid', 'неподтверждённый аргумент Linear');
      need(confirmed && project && isObj(a.project) && a.project.id === project);
      return;
    }
    if (creatingIssue && op === 'CreateIssue') {
      need(teamConfirmed && !attempted && nonempty(a.title),
        'создание не подтверждено или уже начато. Сверьте задачу без повторного создания');
      need(a.team?.id === team && (!has(a, 'project') || a.project === null));
      if (has(a, 'parent')) need(issues.has(a.parent?.id));
      if (has(a, 'relationships')) {
        need(Array.isArray(a.relationships) && a.relationships.every(rel =>
          isObj(rel) && Object.keys(rel).length === 1 && VALID_ISSUE_REL_KEYS.has(Object.keys(rel)[0]) &&
          issues.has(Object.values(rel)[0])));
      }
      attempted = true;
      return;
    }
    if (qa && isWrite(op)) checkReport();
    need(confirmed, 'сначала подтвердите цель чтением Linear');
    if (op === 'CreateIssue') {
      need(!boundIssueId && a.project?.id === project && a.team?.id === team);
      if (has(a, 'parent')) need(issues.has(a.parent?.id));
      if (has(a, 'relationships')) {
        need(Array.isArray(a.relationships) && a.relationships.every(rel =>
          isObj(rel) && Object.keys(rel).length === 1 && VALID_ISSUE_REL_KEYS.has(Object.keys(rel)[0]) &&
          issues.has(Object.values(rel)[0])));
      }
    } else if (op === 'UpdateIssue') {
      need(isObj(a.issue) && issues.has(a.issue.id));
      if (has(a, 'team')) need(a.team?.id === team);
      if (has(a, 'project')) need(project && a.project?.id === project);
      if (has(a, 'parent')) need(isObj(a.parent) && issues.has(a.parent.id));
      if (has(a, 'description')) need(extractRichTextWrite(a.description).kind !== 'invalid', 'неподтверждённый аргумент Linear');
      if (has(a, 'issueRelations')) {
        need(Array.isArray(a.issueRelations) && a.issueRelations.every(rel =>
          isObj(rel) && Object.keys(rel).length === 1 && VALID_ISSUE_REL_KEYS.has(Object.keys(rel)[0]) &&
          issues.has(Object.values(rel)[0])));
      }
    } else if (op === 'CreateDocument') {
      need(has(a, 'parent') && isObj(a.parent) && ((a.parent.type === 'Project' && a.parent.id === project) ||
        (a.parent.type === 'Issue' && issues.has(a.parent.id))));
      if (has(a, 'parentDocument')) need(isObj(a.parentDocument) && documents.has(a.parentDocument.id));
    } else if (op === 'UpdateDocument') {
      need(isObj(a.document) && documents.has(a.document.id));
      if (has(a, 'parent')) {
        need(isObj(a.parent) && ((a.parent.type === 'Project' && a.parent.id === project) ||
          (a.parent.type === 'Issue' && issues.has(a.parent.id))));
      }
      if (has(a, 'parentDocument')) need(isObj(a.parentDocument) && documents.has(a.parentDocument.id));
      if (has(a, 'content')) need(extractRichTextWrite(a.content).kind !== 'invalid', 'неподтверждённый аргумент Linear');
    } else if (op === 'CreateIssueLabel') {
      need(a.team?.id === team && (!has(a, 'parent') || labels.has(a.parent?.id)));
    } else if (op === 'PostComment') {
      need(typeof a.body === 'string' && isObj(a.target));
      if (qa) {
        need(!seenBodies.has(a.body) && ![...seenBodies].some(body => launch && body.includes(launch.id)), 'отчёт уже опубликован');
        need(a.target.type === 'Issue' && a.target.id === target.issueId && issues.has(target.issueId) && !has(a.target, 'anchor'));
        checkComments('сначала перечитайте все комментарии запуска QA');
        need(resourcesRead, 'сначала перечитайте ресурсы задачи QA');
      } else if (a.target.type === 'Project') {
        need(!!project && a.target.id === project);
      } else if (a.target.type === 'Issue') {
        need(issues.has(a.target.id));
      } else if (a.target.type === 'Document') {
        need(documents.has(a.target.id));
      } else if (a.target.type === 'Comment') {
        need(comments.has(a.target.id) && !has(a.target, 'anchor'));
      } else {
        need(false);
      }
    } else if (op === 'EditComment') {
      need(!qa);
      need(typeof a.body === 'string' && isObj(a.comment) && comments.has(a.comment.id));
    } else if (op === 'PrepareFileUpload' || op === 'CreateAttachmentFromUpload') {
      need(target.issueId && isObj(a.issue) && a.issue.id === target.issueId && issues.has(a.issue.id));
      if (qa) checkResource(a.title ?? a.filename);
      if (op === 'PrepareFileUpload') {
        asset = undefined;
      } else {
        need(nonempty(asset) && a.assetUrl === asset, 'нет подтверждённой загрузки для этой задачи');
        asset = undefined;
      }
    } else if (op === 'CreateProjectUpdate') {
      need(a.projectId === project);
    } else if (op === 'UpdateProjectUpdate') {
      need(projectUpdates.has(a.id));
    }
  }

  function destination(op, a, data) {
    if (!data || typeof data !== 'object') return;
    const expectedType = NEW_WRITE_ENTITY_TYPE[op] ?? null;
    const entity = expectedType ? unwrapSingleEntity(data, expectedType) : data;
    if (expectedType) {
      need(isObj(entity) && entity.trashed !== true &&
        (!entityTypeOf(entity) || entityTypeOf(entity) === expectedType));
    } else if (!isObj(entity)) return;
    // Linear returns parentId:null at the top level. An edit by id
    // inherits both the container and the thread from RetrieveEntities.
    const issueRef = a.issueId ?? (typeof a.issue === 'string' ? a.issue : a.issue?.id);
    const expected = { projectId: project, teamId: team, issueId: issueRef,
      documentId: a.documentId ?? (isObj(a.document) ? a.document.id : undefined), parentId: a.parentId };
    if (op === 'PostComment') {
      expected.parentId = a.target?.type === 'Comment' ? a.target.id : null;
      if (a.target?.type === 'Project') expected.projectId = a.target.id;
      else if (a.target?.type === 'Issue') expected.issueId = a.target.id;
      else if (a.target?.type === 'Document') expected.documentId = a.target.id;
      else if (a.target?.type === 'Comment' && comments.has(a.target.id)) {
        const [field, value] = comments.get(a.target.id).split('/');
        expected[field] = value;
      }
    } else if (op === 'EditComment' && comments.has(a.comment?.id)) {
      const [field, value] = comments.get(a.comment.id).split('/');
      expected[field] = value;
      expected.parentId = threads.get(a.comment.id);
    } else if (op === 'CreateDocument' || op === 'UpdateDocument') {
      const exp = has(a, 'parent') && isObj(a.parent)
        ? a.parent
        : (op === 'UpdateDocument' && documentParents.get(a.document?.id)) || { type: 'Project', id: project };
      if (exp.type === 'Project') expected.projectId = exp.id;
      if (exp.type === 'Issue') { expected.projectId = null; expected.issueId = exp.id; }
    } else if (op === 'CreateProjectUpdate') {
      expected.projectId = a.projectId;
    }
    for (const [field, value] of Object.entries(expected)) {
      if (has(entity, field)) need(entity[field] === value);
    }
    if (has(entity, 'project')) {
      need(entity.project === null ? expected.projectId === null : (isObj(entity.project) && entity.project.id === expected.projectId));
    }
    if (has(entity, 'issue')) {
      need(entity.issue === null ? expected.issueId == null : (isObj(entity.issue) && expected.issueId !== undefined && entity.issue.id === expected.issueId));
    }
    if (has(entity, 'document')) {
      need(entity.document === null ? expected.documentId == null : (isObj(entity.document) && expected.documentId !== undefined && entity.document.id === expected.documentId));
    }
    if (has(entity, 'team')) {
      need(isObj(entity.team) && entity.team.id === team);
    }
    if (has(entity, 'teams') && op !== 'CreateProject') {
      need(Array.isArray(entity.teams) && entity.teams.some(t => t?.id === team));
    }
    if (op === 'CreateDocument' || op === 'UpdateDocument') {
      const doc = normalizeDocumentEntity(entity);
      need(doc && !doc.trashed && !doc.workspaceLevel && !doc.containerConflict);
      const expectedParent = has(a, 'parent') && isObj(a.parent)
        ? { type: a.parent.type, id: a.parent.id }
        : (op === 'UpdateDocument' && documentParents.get(a.document?.id)) || { type: 'Project', id: project };
      if (doc.containerField.state !== 'absent') {
        need(doc.containerField.state === 'present');
        if (expectedParent.type === 'Project') need(doc.parentType === 'Project' && doc.projectId === expectedParent.id);
        else if (expectedParent.type === 'Issue') need(doc.parentType === 'Issue' && doc.issueId === expectedParent.id && issues.has(doc.issueId));
        else need(false);
      }
      if (has(entity, 'parentDocument') && entity.parentDocument !== null) {
        need(documents.has(entity.parentDocument.id));
      }
    }
    if (op === 'PostComment' || op === 'EditComment') {
      if (has(entity, 'parent') && entity.parent !== null && isObj(entity.parent)) {
        need(entity.parent.id === expected.parentId);
      }
      if (has(entity, 'initiative') && entity.initiative !== null) need(false);
    }
    if (op === 'CreateAttachmentFromUpload') {
      for (const key of ['assetUrl', 'url']) if (has(entity, key)) need(sameAsset(a.assetUrl, entity[key]));
      if (has(entity, 'title') && has(a, 'title')) need(entity.title === a.title);
    }
    if (qa && op === 'PostComment' && has(entity, 'body')) need(entity.body === a.body);
  }

  function handleRetrieveEntitiesResult(a, data) {
    need(Array.isArray(data.entities), 'неполный ответ RetrieveEntities');
    const byReq = a.entities;
    need(data.entities.length <= byReq.length && data.entities.length > 0, 'неполный ответ RetrieveEntities');
    for (let i = 0; i < data.entities.length; i++) {
      const entity = data.entities[i];
      need(isObj(entity));
      const type = entityTypeOf(entity);
      const req = byReq.length === 1 ? byReq[0]
        : (byReq.find(r => r.type === type && (r.id === entity.id || r.id === entity.identifier || r.id === entity.key || r.id === entity.url)) ?? byReq[i]);
      const reqId = req?.id ?? '';
      if (type === 'Team') {
        const t = normalizeTeamEntity(entity);
        if (creating && !attempted && !confirmed) {
          need(t && t.keyField.state !== 'absent', 'неполный ответ RetrieveEntities для Team: добавьте selectByType.Team.key');
          need(validTeam(t));
          teamConfirmed = true;
        }
      } else if (type === 'Project') {
        checkProject(entity, false);
        confirmed = true;
        pendingProject = false;
        if (has(entity, 'comments')) {
          const extracted = extractCommentsPayload(entity.comments);
          if (extracted && !extracted.incompleteReplies) recordComments(extracted.comments, 'projectId/' + project);
        }
      } else if (type === 'Issue') {
        const iss = normalizeIssueEntity(entity);
        if (creatingIssue) need(attempted && Boolean(boundIssueId) && (confirmed || reqId === boundIssueId));
        const explicitlyForeignProject = !qa && !issueOnly && !boundIssueId && iss &&
          (iss.projectConflict || iss.projectField.state === 'null' ||
            (iss.projectField.state === 'present' && iss.projectId !== project));
        if (explicitlyForeignProject) {
          const wasPending = pendingIssues.has(iss.uuid) || pendingIssues.has(reqId);
          foreignIssue({ id: reqId }, { id: iss.key, uuid: iss.uuid });
          need(!wasPending);
          continue;
        }
        const missing = [];
        if (iss?.keyField.state === 'absent') missing.push('identifier');
        if (iss?.urlField.state === 'absent') missing.push('url');
        if (iss?.projectField.state === 'absent') missing.push('project');
        if (iss?.teamField.state === 'absent') missing.push('team');
        need(!missing.length, `неполный ответ RetrieveEntities для Issue: добавьте selectByType.Issue.${missing.join('/')}`);
        need(validNewIssue(reqId, iss) && (!boundIssueId || (iss.uuid === boundIssueId && (!boundIssueKey || iss.key === boundIssueKey))));
        if (foreignIssueRefs.has(iss.uuid) || foreignIssueRefs.has(iss.key)) {
          need(!boundIssueId);
          continue;
        }
        otherIssues.delete(iss.uuid);
        if (creatingIssue) boundIssueKey ??= iss.key;
        issues.set(iss.uuid, iss.key);
        pendingIssues.delete(iss.uuid);
        if (issueOnly && !qa) confirmed = true;
        if (qa) {
          const att = extractAttachmentsField(entity);
          if (att.present) {
            resourcesRead = listedResources(entity);
            if (resourcesRead) observeResources(entity);
          }
          if (has(entity, 'comments')) {
            const commentSel = fieldSelection(a.selectByType, 'Issue', 'comments');
            const extracted = extractCommentsPayload(entity.comments);
            pages.appendWindow(iss.uuid, commentSel, extracted);
            persistedComments = false;
            recordComments(extracted.comments, 'issueId/' + iss.uuid);
          }
          if (taskRead && reqId === target.issueId) confirmed = true;
          taskRead = true;
        } else if (has(entity, 'comments')) {
          const extracted = extractCommentsPayload(entity.comments);
          if (extracted && !extracted.incompleteReplies) recordComments(extracted.comments, 'issueId/' + iss.uuid);
        }
      } else if (type === 'Document') {
        const doc = normalizeDocumentEntity(entity);
        const pendingParent = pendingDocuments.get(doc?.id) ?? (uuid(reqId) ? pendingDocuments.get(reqId) : undefined);
        const trackedParent = pendingParent ??
          (documentParents.get(doc?.id)?.type === 'Issue' ? documentParents.get(doc.id) : { type: 'Project', id: project });
        const explicitParentMismatch = doc && doc.containerField.state !== 'absent' && !documentMatchesParent(doc, trackedParent);
        if (explicitParentMismatch || doc?.workspaceLevel) {
          foreignDocument({ id: reqId }, { id: doc?.id });
          need(!pendingParent);
          continue;
        }
        const missing = [];
        if (doc?.urlField.state === 'absent') missing.push('url');
        if (doc?.containerField.state === 'absent') missing.push('parent');
        need(!missing.length, `неполный ответ RetrieveEntities для Document: добавьте selectByType.Document.${missing.join('/')}`);
        need(validNewDocument(reqId, doc, trackedParent));
        pendingDocuments.delete(doc.id);
        if (movedDocuments.has(doc.id)) continue;
        otherDocuments.delete(doc.id);
        documents.add(doc.id);
        documentParents.set(doc.id, trackedParent);
        if (has(entity, 'comments')) {
          const extracted = extractCommentsPayload(entity.comments);
          if (extracted && !extracted.incompleteReplies) recordComments(extracted.comments, 'documentId/' + doc.id);
        }
      } else if (type === 'ProjectUpdate') {
        if (uuid(entity.id) && (entity.project?.id === project || entity.projectId === project)) {
          projectUpdates.add(entity.id);
        }
      }
    }
  }

  function result(op, a, data) {
    need(!failedResponse(data) && (!isWrite(op) || (!Array.isArray(data) && Object.keys(data).length)),
      'исход вызова Linear не подтверждён. Перечитайте состояние без повтора записи');
    if (isWrite(op)) {
      destination(op, a, data);
      if (op === 'UpdateProject') {
        const ent = unwrapSingleEntity(data, 'Project');
        const p = normalizeProjectEntity(ent);
        need(p && !p.trashed && (!entityTypeOf(p.raw) || entityTypeOf(p.raw) === 'Project') &&
          p.uuidField.state === 'present' && p.uuid === project);
        if (p.keyField.state !== 'absent') need(p.keyField.state === 'present' && projectKey(p.key) && (!key || p.key === key));
        if (p.urlField.state !== 'absent') need(p.urlField.state === 'present' && local(p.url, 'project'));
        if (p.hasTeams) need(p.teamsField.state === 'present' && p.teams.some(t => t?.id === team));
        const hasFullProjectProof = Boolean(
          p.urlField.state === 'present' && local(p.url, 'project') &&
          p.keyField.state === 'present' && projectKey(p.key) && (!key || p.key === key)
        );
        if (!hasFullProjectProof) pendingProject = true;
      } else if (op === 'CreateIssue' || op === 'UpdateIssue') {
        const ent = unwrapSingleEntity(data, 'Issue');
        const iss = normalizeIssueEntity(ent);
        const targetId = op === 'UpdateIssue' ? a.issue?.id : null;
        need(iss && !iss.trashed && !iss.projectConflict && !iss.teamConflict &&
          (!entityTypeOf(iss.raw) || entityTypeOf(iss.raw) === 'Issue') &&
          iss.uuidField.state === 'present' && uuid(iss.uuid) && (!targetId || iss.uuid === targetId));
        if (iss.keyField.state !== 'absent') {
          need(iss.keyField.state === 'present' && issueKey(iss.key) &&
            (!targetId || iss.key === issues.get(targetId)) && bindIssue({ id: iss.key, uuid: iss.uuid }));
        }
        if (iss.projectField.state !== 'absent') {
          need(project === null ? iss.projectField.state === 'null'
            : (iss.projectField.state === 'present' && iss.projectId === project));
        }
        if (iss.teamField.state !== 'absent') need(iss.teamField.state === 'present' && iss.teamId === team);
        if (iss.urlField.state !== 'absent') need(iss.urlField.state === 'present' && local(iss.url, 'issue'));
        if (op === 'CreateIssue') {
          need(!foreignIssueRefs.has(iss.uuid) && !otherIssues.has(iss.uuid) &&
            (iss.keyField.state !== 'present' || !foreignIssueRefs.has(iss.key)),
            'противоречие при создании задачи');
          if (creatingIssue) {
            boundIssueId = iss.uuid;
            if (iss.keyField.state === 'present') boundIssueKey = iss.key;
          }
        }
        const projectProved = project === null
          ? iss.projectField.state === 'null'
          : (iss.projectField.state === 'present' && iss.projectId === project);
        const hasFullIssueProof = Boolean(
          projectProved &&
          iss.urlField.state === 'present' && local(iss.url, 'issue') &&
          iss.keyField.state === 'present' && issueKey(iss.key) &&
          (!targetId || iss.key === issues.get(targetId))
        );
        if (op === 'CreateIssue' || !hasFullIssueProof) {
          pendingIssues.add(iss.uuid);
        }
      } else if (!['PrepareFileUpload', 'CreateProject'].includes(op)) {
        const expectedType = NEW_WRITE_ENTITY_TYPE[op] ?? null;
        const ent = expectedType ? unwrapSingleEntity(data, expectedType) : data;
        need(isObj(ent) && ent.trashed !== true &&
          (!expectedType || !entityTypeOf(ent) || entityTypeOf(ent) === expectedType));
        const expectedId = op === 'EditComment' ? a.comment?.id
          : op === 'UpdateDocument' ? a.document?.id
          : a.id;
        need(uuid(ent.id) && (!expectedId || ent.id === expectedId));
        if (op === 'CreateDocument' || op === 'UpdateDocument') {
          const doc = normalizeDocumentEntity(ent);
          const expectedParent = has(a, 'parent') && isObj(a.parent)
            ? { type: a.parent.type, id: a.parent.id }
            : (op === 'UpdateDocument' && documentParents.get(a.document?.id)) || { type: 'Project', id: project };
          if (doc.urlField.state !== 'absent') need(doc.urlField.state === 'present' && local(doc.url, 'document'));
          writtenDocuments.add(ent.id);
          const hasFullDocProof = doc.urlField.state === 'present' && local(doc.url, 'document');
          if (has(a, 'parent') && isObj(a.parent)) {
            documentParents.set(ent.id, { type: a.parent.type, id: a.parent.id });
          } else if (op === 'CreateDocument' && !documentParents.has(ent.id)) {
            documentParents.set(ent.id, { type: 'Project', id: project });
          }
          if (!hasFullDocProof) pendingDocuments.set(ent.id, expectedParent);
        }
        if (op === 'CreateAttachmentFromUpload') {
          need(nonempty(ent.url ?? ent.assetUrl));
        }
      }
    }
    if (op === 'ListTeams') {
      if (creating && !attempted && !confirmed) {
        need(has(a, 'query') && [teamKey, team].includes(a.query));
        const list = Array.isArray(data) ? data : (data.teams ?? data.entities ?? data.items ?? []);
        need(Array.isArray(list));
        const matches = list.filter(t => isObj(t) && validTeam(normalizeTeamEntity(t)));
        need(matches.length === 1);
        teamConfirmed = true;
      }
    } else if (op === 'CreateProject') {
      const ent = unwrapSingleEntity(data, 'Project');
      need(isObj(ent));
      checkProject(ent, true);
    } else if (op === 'RetrieveEntities') {
      handleRetrieveEntitiesResult(a, data);
    } else if (qa && op === 'PostComment') {
      const ent = unwrapSingleEntity(data, 'Comment') ?? data;
      seenBodies.add(a.body);
      if (launch && a.body.includes(launch.id) && uuid(ent.id)) savedReportIds.add(ent.id);
    } else if (qa && op === 'CreateAttachmentFromUpload') {
      seenAssets.add(a.title);
    } else if (op === 'ListIssueLabels' && a.view?.type === 'Team' && (a.view.team?.id === team || a.view.team?.key === teamKey)) {
      const list = Array.isArray(data) ? data : (data.labels ?? data.entities ?? data.items ?? []);
      if (Array.isArray(list)) for (const item of list) if (uuid(item?.id)) labels.add(item.id);
    } else if (op === 'ListProjectUpdates' && a.parent?.type === 'Project' && a.parent.id === project) {
      const list = Array.isArray(data) ? data : (data.projectUpdates ?? data.entities ?? data.items ?? []);
      if (Array.isArray(list)) for (const item of list) if (uuid(item?.id)) projectUpdates.add(item.id);
    } else if (op === 'PrepareFileUpload') {
      const { assetUrl, uploadRequest, finalize } = data;
      const respIssueId = data.issueId ?? data.issue?.id;
      need((respIssueId === undefined || respIssueId === target.issueId) && uploadDestination(assetUrl, uploadRequest),
        'не подтверждена цель PUT для задачи QA');
      if (finalize !== undefined) {
        const finIssue = typeof finalize.input?.issue === 'string' ? finalize.input.issue : finalize.input?.issue?.id;
        need(['CreateAttachmentFromUpload', 'mcp__linear__CreateAttachmentFromUpload'].includes(finalize?.tool) &&
          [target.issueId, target.issue].includes(finIssue) && finalize.input?.assetUrl === assetUrl &&
          (finalize.input?.title === undefined || finalize.input.title === a.filename));
      }
      asset = data.assetUrl;
    }
  }
  // Discovery reads cannot grant write access. Bind only objects proven
  // to belong to the assignment. Ignore unrelated parallel parent reads.
  function reference(op, a) {
    if (qa || isWrite(op)) return false;
    if (op === 'RetrieveEntities') {
      const ents = Array.isArray(a?.entities) ? a.entities : [];
      if (role === 'orchestrator' && !creating && !issueOnly && ents.length === 1 && ents[0]?.type === 'Project') {
        const reqId = ents[0].id;
        need(nonempty(reqId), 'пустой query');
        if (uuid(reqId)) return reqId !== project;
        if (projectKey(reqId)) return !key || reqId !== key;
        return !local(reqId, 'project');
      }
      if (role === 'orchestrator' && issueOnly && !creating && ents.length === 1 && ents[0]?.type === 'Issue') {
        const reqId = ents[0].id;
        return ![boundIssueKey, boundIssueId].includes(reqId) && !(Boolean(boundIssueKey) && localIssueUrlFor(reqId, boundIssueKey));
      }
      if (role === 'orchestrator' && !confirmed && !teamConfirmed) return true;
      if (!confirmed && !(teamConfirmed && !attempted)) return false;
      if (issueOnly) {
        if (!boundIssueId) return true;
        return !(ents.length === 1 && ents[0]?.type === 'Issue' &&
          ([boundIssueKey, boundIssueId].includes(ents[0].id) || (Boolean(boundIssueKey) && localIssueUrlFor(ents[0].id, boundIssueKey))));
      }
      if (ents.length === 1 && ents[0]?.type === 'Project') {
        const reqId = ents[0].id;
        if (uuid(reqId)) return reqId !== project;
        if (projectKey(reqId)) return !key || reqId !== key;
        return !local(reqId, 'project');
      }
      if (ents.length === 1 && ents[0]?.type === 'Issue') {
        return !confirmed || (!!boundIssueId && ![boundIssueId, boundIssueKey].includes(ents[0].id) && !(Boolean(boundIssueKey) && localIssueUrlFor(ents[0].id, boundIssueKey)));
      }
      if (ents.length === 1 && ents[0]?.type === 'Document' && !uuid(ents[0].id)) return true;
      return !confirmed;
    }
    if (role === 'orchestrator' && !confirmed && !teamConfirmed && isLinearReadTool(op)) return true;
    if (!confirmed && !(teamConfirmed && !attempted)) return false;
    if (has(a, 'query')) need(nonempty(a.query), 'пустой query');
    if (issueOnly) return true;
    return !confirmed && isLinearReadTool(op);
  }
  // Retain only enough information about other assignments to skip
  // their completed history. Never skip a proposed action.
  function outside(op, a, data, current = true) {
    if (!data) {
      if (!current) return;
      if (op === 'ListTeams') need(!has(a, 'query') || ![teamKey, team].includes(a.query), 'отказ чтения команды');
      if (op === 'UpdateProject' && nonempty(a.project?.id)) {
        rejectedProjects.add(a.project.id);
        need(a.project.id !== project && (!key || a.project.id !== key), 'отказ сохранения проекта');
      }
      if (op === 'UpdateIssue' && nonempty(a.issue?.id)) {
        foreignIssue({ id: a.issue.id }, {});
        need(!boundIssueId || ![boundIssueId, boundIssueKey].includes(a.issue.id), 'отказ чтения задачи');
      }
      if (op === 'UpdateDocument' && nonempty(a.document?.id)) foreignDocument({ id: a.document.id }, {});
      if (op === 'RetrieveEntities' && Array.isArray(a?.entities)) {
        for (const req of a.entities) {
          if (req?.type === 'Team') need(![teamKey, team].includes(req.id), 'отказ чтения команды');
          if (req?.type === 'Project') {
            rejectedProjects.add(req.id);
            need(req.id !== project && req.id !== key, 'отказ повторного чтения проекта');
          }
          if (req?.type === 'Issue') {
            foreignIssue({ id: req.id }, {});
            need(!boundIssueId || ![boundIssueId, boundIssueKey].includes(req.id), 'отказ чтения задачи');
          }
          if (req?.type === 'Document') foreignDocument({ id: req.id }, {});
        }
      }
      return;
    }
    if (op === 'ListTeams') {
      if (current) {
        const list = Array.isArray(data) ? data : (data.teams ?? data.entities ?? data.items ?? []);
        for (const item of Array.isArray(list) ? list : []) {
          if (isObj(item) && (item.id === team || item.key === teamKey)) need(validTeam(normalizeTeamEntity(item)));
        }
      }
    } else if (op === 'UpdateProject' && current) {
      const ent = unwrapSingleEntity(data, 'Project');
      const p = normalizeProjectEntity(ent);
      const reqId = a.project?.id;
      if (project && (reqId === project || (p && ((key && p.key === key) || p.uuid === project)))) {
        need(p && !p.trashed && (!entityTypeOf(p.raw) || entityTypeOf(p.raw) === 'Project'));
        need(p.uuidField.state === 'present' && uuid(p.uuid));
        if (p.keyField.state !== 'absent') need(p.keyField.state === 'present' && projectKey(p.key) && (!key || p.key === key));
        if (p.urlField.state !== 'absent') need(p.urlField.state === 'present' && local(p.url, 'project'));
        need((!p.key || !rejectedProjects.has(p.key)) && !rejectedProjects.has(p.uuid), 'противоречие при чтении проекта');
        need(p.uuid === project);
        need(!uuid(reqId) || reqId === p.uuid);
        if (p.hasTeams) need(p.teamsField.state === 'present' && p.teams.some(t => t?.id === team));
        else if (Array.isArray(a.teams)) {
          need(!a.teams.some(opItem => opItem?.type === 'remove' && opItem.ids?.includes(team)) &&
            (!a.teams.some(opItem => opItem && !opItem.type) || a.teams.some(opItem => opItem?.id === team)));
        }
        if (p.keyField.state === 'absent' || p.urlField.state === 'absent') pendingProject = true;
      } else if (project) {
        for (const ref of [p?.key, reqId]) if (projectKey(ref)) rejectedProjects.add(ref);
      }
    } else if ((op === 'CreateIssue' || op === 'UpdateIssue') && current) {
      const ent = unwrapSingleEntity(data, 'Issue');
      const iss = normalizeIssueEntity(ent);
      const reqId = op === 'UpdateIssue' ? a.issue?.id : undefined;
      if (!iss || iss.trashed || iss.projectConflict || iss.teamConflict ||
          iss.uuidField.state !== 'present' || !uuid(iss.uuid) ||
          (entityTypeOf(iss.raw) && entityTypeOf(iss.raw) !== 'Issue') ||
          (iss.projectField.state !== 'absent' && (project === null ? iss.projectField.state !== 'null' : (iss.projectField.state !== 'present' || iss.projectId !== project))) ||
          (iss.urlField.state !== 'absent' && (iss.urlField.state !== 'present' || !local(iss.url, 'issue'))) ||
          (iss.keyField.state !== 'absent' && (iss.keyField.state !== 'present' || !issueKey(iss.key))) ||
          (reqId && ![iss.key, iss.uuid].includes(reqId)) ||
          (iss.teamField.state !== 'absent' && (iss.teamField.state !== 'present' || iss.teamId !== team)) ||
          (iss.key && !bindIssue({ id: iss.key, uuid: iss.uuid }))) {
        foreignIssue({ id: reqId }, { id: iss?.key, uuid: iss?.uuid });
        need(!boundIssueId || !(foreignIssueRefs.has(boundIssueId) || (Boolean(boundIssueKey) && foreignIssueRefs.has(boundIssueKey))));
      } else if (iss.uuid && (issues.has(iss.uuid) || iss.uuid === boundIssueId) &&
          (iss.projectField.state === 'absent' || iss.urlField.state === 'absent' || iss.keyField.state === 'absent')) {
        pendingIssues.add(iss.uuid);
      }
    } else if ((op === 'CreateDocument' || op === 'UpdateDocument') && current) {
      const ent = unwrapSingleEntity(data, 'Document');
      const doc = normalizeDocumentEntity(ent);
      const reqId = op === 'UpdateDocument' ? a.document?.id : undefined;
      if (!validNewDocument(reqId ?? '', doc) || (nonempty(reqId) && (rejectedDocuments.has(reqId) ||
          (documentIds.has(reqId) && documentIds.get(reqId) !== doc.id)))) {
        foreignDocument({ id: reqId }, { id: doc?.id });
      } else if (nonempty(reqId)) documentIds.set(reqId, doc.id);
    } else if (op === 'RetrieveEntities') {
      const ents = extractEntities(data);
      const reqs = Array.isArray(a?.entities) ? a.entities : [];
      for (let i = 0; i < ents.length; i++) {
        const entity = ents[i];
        const type = entityTypeOf(entity);
        const req = reqs.length === 1 ? reqs[0]
          : (reqs.find(r => r.type === type && (r.id === entity.id || r.id === entity.identifier || r.id === entity.key || r.id === entity.url)) ?? reqs[i]);
        const reqId = req?.id ?? '';
        if (type === 'Team') {
          const t = normalizeTeamEntity(entity);
          if (current && ([teamKey, team].includes(reqId) || t.id === team)) need(validTeam(t));
        } else if (type === 'Project') {
          const p = normalizeProjectEntity(entity);
          if (current && project && (reqId === project || (key && (reqId === key || p.key === key)) || p.uuid === project)) {
            checkProject(entity, false);
            need(!projectKey(reqId) || reqId === p.key);
            need(!uuid(reqId) || reqId === p.uuid);
            pendingProject = false;
          } else {
            if (current) for (const ref of [p.key, reqId]) if (projectKey(ref)) rejectedProjects.add(ref);
            if (p.uuid !== project && uuid(p.uuid) && [p.key, p.uuid].includes(reqId)) otherProjects.add(p.uuid);
            if (has(entity, 'comments')) {
              const extracted = extractCommentsPayload(entity.comments);
              if (extracted) for (const item of extracted.comments) if (uuid(item?.id) && !comments.has(item.id)) otherComments.add(item.id);
            }
          }
        } else if (type === 'Issue') {
          const iss = normalizeIssueEntity(entity);
          if (current && !validNewIssue(reqId, iss)) {
            foreignIssue({ id: reqId }, { id: iss.key, uuid: iss.uuid });
            need(!boundIssueId || !(foreignIssueRefs.has(boundIssueId) || (Boolean(boundIssueKey) && foreignIssueRefs.has(boundIssueKey))));
          } else if (qa && current && iss.uuid === target.issueId) {
            if (has(entity, 'attachments')) {
              if (!listedResources(entity)) resourcesRead = false;
              else observeResources(entity);
            }
            if (has(entity, 'comments')) {
              const commentSel = fieldSelection(a.selectByType, 'Issue', 'comments');
              need(!selectionTruncatesComments(commentSel, { allowWindow: true }), 'неполная страница комментариев');
              const extracted = extractCommentsPayload(entity.comments);
              need(extracted && Array.isArray(extracted.comments), 'нет списка комментариев QA');
              observeParentReportsWindow(iss.uuid, commentSel, extracted);
            }
          } else if (uuid(iss.uuid) && iss.uuid !== boundIssueId && !issues.has(iss.uuid)) {
            otherIssues.add(iss.uuid);
            if (has(entity, 'comments')) {
              const extracted = extractCommentsPayload(entity.comments);
              if (extracted) for (const item of extracted.comments) if (uuid(item?.id) && !comments.has(item.id)) otherComments.add(item.id);
            }
          }
        } else if (type === 'Document') {
          const doc = normalizeDocumentEntity(entity);
          if (!current) {
            if (uuid(doc.id)) otherDocuments.add(doc.id);
          } else if (!validNewDocument(reqId, doc) || rejectedDocuments.has(reqId) ||
              (documentIds.has(reqId) && documentIds.get(reqId) !== doc.id)) {
            foreignDocument({ id: reqId }, { id: doc.id });
          } else documentIds.set(reqId, doc.id);
        }
      }
    }
  }
  function verifyParent(op, a, data) {
    const count = issues.size + documents.size;
    outside(op, a, data);
    need(issues.size + documents.size === count &&
      ![...writtenDocuments].some(id => movedDocuments.has(id)),
      'цель Linear изменилась до итоговой сверки');
  }
  function unrelated(op, a) {
    if (!isObj(a)) return false;
    const commentId = op === 'EditComment' ? a.comment?.id : (op === 'PostComment' && a.target?.type === 'Comment' ? a.target.id : null);
    const projectRef = a.projectId ?? (typeof a.project === 'string' ? a.project : a.project?.id) ??
      (op === 'PostComment' && a.target?.type === 'Project' ? a.target.id
        : (op === 'CreateDocument' || op === 'UpdateDocument') && a.parent?.type === 'Project' ? a.parent.id : null);
    const issueRef = a.issueId ?? (typeof a.issue === 'string' ? a.issue : a.issue?.id) ??
      (op === 'PostComment' && a.target?.type === 'Issue' ? a.target.id
        : (op === 'CreateDocument' || op === 'UpdateDocument') && a.parent?.type === 'Issue' ? a.parent.id : null);
    const docRef = a.documentId ?? (isObj(a.document) ? a.document.id : null) ??
      (op === 'PostComment' && a.target?.type === 'Document' ? a.target.id : null);
    return (commentId != null && !comments.has(commentId) && otherComments.has(commentId)) ||
      otherProjects.has(projectRef) ||
      otherIssues.has(issueRef) ||
      otherDocuments.has(docRef);
  }
  function canExcuseBlockedCursor(op, a) {
    if (!qa || !confirmed || pendingIssues.size || !isObj(a)) return false;
    if (op === 'RetrieveEntities') {
      try {
        validateRetrieveEntitiesArgs(a);
        if (a.entities.length !== 1 || a.entities[0].type !== 'Issue') return false;
        const reqId = a.entities[0].id;
        if (![target.issue, target.issueId].includes(reqId) && !localIssueUrlFor(reqId, target.issue)) return false;
        const commentSel = fieldSelection(a.selectByType, 'Issue', 'comments');
        return isObj(commentSel) && has(commentSel, 'offset') && commentSel.offset > 0 &&
          !pages.canContinueWindow(target.issueId, commentSel);
      } catch { return false; }
    }
    return false;
  }
  function canExcusePersistedWrite(op, a) {
    if (!qa || !persistedComments || !confirmed || pendingIssues.size || pages.complete() || !isObj(a)) return false;
    try {
      checkReport();
      if (op === 'PostComment') {
        need(publicationBody && a.body === publicationBody() && isObj(a.target) &&
          a.target.type === 'Issue' && a.target.id === target.issueId && issues.has(target.issueId) && !has(a.target, 'anchor'));
        need(!seenBodies.has(a.body) && ![...seenBodies].some(body => launch && body.includes(launch.id)));
        need(resourcesRead);
        return true;
      }
      if (op === 'PrepareFileUpload' || op === 'CreateAttachmentFromUpload') {
        need(target.issueId && isObj(a.issue) && a.issue.id === target.issueId && issues.has(a.issue.id));
        checkResource(a.title ?? a.filename);
        const expected = launch?.mainVideo?.split('/').at(-1);
        if (op === 'PrepareFileUpload') {
          need(expected && a.filename === expected);
        } else {
          need(expected && a.title === expected && nonempty(asset) && a.assetUrl === asset);
        }
        return true;
      }
      if (op === 'Bash') {
        checkResource(a.title ?? a.filename);
        return true;
      }
      return false;
    } catch { return false; }
  }
  function ownsCommentParent(aOrOp, maybeArgs) {
    const a = maybeArgs !== undefined ? maybeArgs : aOrOp;
    if (!isObj(a)) return true;
    const ents = Array.isArray(a.entities) ? a.entities : [];
    if (ents.length !== 1 || !isObj(ents[0])) return true;
    const { type, id } = ents[0];
    if (type === 'Project') return id === project || (!!key && id === key);
    if (type === 'Issue') {
      const mapped = issueIds.get(id) ?? id;
      return issues.has(mapped) || (!!boundIssueId && (id === boundIssueId || id === boundIssueKey || (Boolean(boundIssueKey) && localIssueUrlFor(id, boundIssueKey))));
    }
    if (type === 'Document') return documents.has(documentIds.get(id) ?? id);
    return false;
  }
  const initial = () => {
    if (creatingProject) return project ? 'read_project' : 'read_team';
    if (creatingIssue) return boundIssueId ? 'read_issue' : 'read_team';
    return qa || issueOnly ? 'read_issue' : 'read_project';
  };
  const requiredRead = () => pendingIssues.size ? 'read_issue'
    : pendingDocuments.size ? 'read_document'
    : pendingProject ? 'read_project'
    : initial();
  return { check, checkComments, checkUpload, canExcuseBlockedCursor, canExcusePersistedWrite, ownsCommentParent, persistedComments: () => persistedComments, result, reference, outside, verifyParent, unrelated, destination, newTurn, invalidateRead, get pages() { return pages; }, initial,
    initialTools: () => readToolsForInitial(initial()),
    requiredRead,
    requiredReadTools: () => readToolsForInitial(requiredRead()),
    assignedIssue: () => !!boundIssueId && !!boundIssueKey && issues.get(boundIssueId) === boundIssueKey,
    ready: () => !hasPending() && (confirmed || (teamConfirmed && !attempted)),
    target: () => {
      if (!confirmed || !creating) return target;
      return creatingIssue
        ? { issue: boundIssueKey, issueId: boundIssueId, projectId: null }
        : { project: key, projectId: project };
    } };
}

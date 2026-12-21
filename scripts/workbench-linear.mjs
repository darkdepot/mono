// Replay one caller's calls in order. Only the assignment and the selected product
// binding supply expected identities. Nothing from a transcript is persisted.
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
const only = (args, keys) => need(Object.keys(args).every(key => keys.split(' ').includes(key)), 'неподтверждённый аргумент Linear');
const has = (obj, key) => Object.hasOwn(obj, key);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
export const listedResources = data => Array.isArray(data.attachments) && data.attachments.every(file => nonempty(file?.title));
const writes = new Set(['save_project', 'save_issue', 'save_comment', 'save_document', 'create_issue_label',
  'prepare_attachment_upload', 'create_attachment_from_upload', 'save_status_update']);
export const isWrite = name => writes.has(name);
export const PERSISTED_COMMENTS_REASON =
  'ответ list_comments сохранён в файл и не разобран: перечитайте все страницы комментариев QA с первой страницы через limit';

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

// A cursor proves continuity only within one traversal. A new first
// page replaces the previous snapshot, including its completion flag.
export function commentPages() {
  const items = new Map(), cursors = new Set();
  let next, complete = false, ordering, ref;
  const canContinue = args => !complete && nonempty(next) && args.cursor === next && args.orderBy === ordering && args.issueId === ref;
  function append(args, data) {
    if (!has(args, 'cursor')) {
      items.clear();
      cursors.clear();
      ordering = args.orderBy;
      ref = args.issueId;
    } else need(canContinue(args), 'нарушен порядок страниц комментариев');
    complete = false;
    need(typeof data.hasNextPage === 'boolean' && Array.isArray(data.comments), 'неполная страница комментариев');
    for (const item of data.comments) {
      need(uuid(item.id) && !items.has(item.id) && typeof item.body === 'string', 'неоднозначный комментарий');
      items.set(item.id, item.body);
    }
    next = data.cursor;
    if (data.hasNextPage) {
      need(nonempty(next) && next === data.comments.at(-1)?.id && !cursors.has(next) && data.comments.length > 0, 'нет следующей страницы комментариев');
      cursors.add(next);
    } else {
      need(next == null, 'не подтверждён конец списка комментариев');
      complete = true;
    }
  }
  return { append, canContinue, items, complete: () => complete };
}

export function failedResponse(data) {
  return !data || typeof data !== 'object' || data.error || data.isError || data.is_error ||
    data.errors?.length || data.success === false;
}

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
  only(target, 'project projectId issue issueId create initiativeId');
  if (has(target, 'initiativeId')) need(uuid(target.initiativeId));
  const issueOnly = target.projectId === null;
  const qa = role === 'qa';
  const creating = target.create === true;
  if (creating) need(['idea', 'idea-linear-scout', 'orchestrator'].includes(role) && Object.keys(target).every(k => ['create', 'initiativeId'].includes(k)));
  else {
    if (issueOnly) need(['orchestrator', 'qa'].includes(role) && !has(target, 'project') && !has(target, 'initiativeId'));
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
  let confirmed = false, teamConfirmed = false, attempted = false, taskRead = false, asset;
  let pages = commentPages();
  let persistedComments = false;
  let resourcesRead = false;
  const seenBodies = new Set(), parentReports = new Map(), savedReportIds = new Set(), testerReportIds = new Set(), seenAssets = new Set(), foreignIssueRefs = new Set(), movedDocuments = new Set();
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
  function invalidateRead(op, persisted = false, keepPersisted = false) {
    if (op === 'list_comments') {
      pages = commentPages();
      if (persisted) persistedComments = true;
      else if (!keepPersisted) persistedComments = false;
    }
    if (op === 'get_issue') resourcesRead = false;
  }
  const otherComments = new Set(), otherProjects = new Set(), otherIssues = new Set(), otherDocuments = new Set();
  const issues = new Map(), documents = new Set(), writtenDocuments = new Set(), comments = new Map(), labels = new Set();
  const threads = new Map();
  // Keep even an early negative reply indexed by its short key. A
  // subsequent UUID read can be the first time that key becomes known.
  const rejectedProjects = new Set();
  // Both logs constrain identity. Only own reads add entries to issues
  // and documents, which are the grants consulted by the write checks.
  const issueKeys = new Map(), issueIds = new Map();
  const pendingIssues = new Set(), documentIds = new Map(), rejectedDocuments = new Set();
  if (target.issueId) {
    issueKeys.set(target.issueId, target.issue);
    issueIds.set(target.issue, target.issueId);
  }
  const validTeam = data => data.id === team && data.key === teamKey && (!data.url || local(data.url, 'team'));
  function bindIssue(data) {
    if (!issueKey(data.id) || !uuid(data.uuid) ||
        (issueKeys.has(data.uuid) && issueKeys.get(data.uuid) !== data.id) ||
        (issueIds.has(data.id) && issueIds.get(data.id) !== data.uuid)) return false;
    issueKeys.set(data.uuid, data.id);
    issueIds.set(data.id, data.uuid);
    return true;
  }
  const validIssue = (a, data) => [data.id, data.uuid].includes(a.id) &&
    data.projectId === project && data.teamId === team && local(data.url, 'issue') && bindIssue(data);
  const validDocument = (a, data) => uuid(data.id) && (!uuid(a.id) || data.id === a.id) &&
    local(data.url, 'document') && (data.projectId ?? data.project?.id) === project &&
    (!has(data, 'projectId') || data.projectId === project) && (!data.project?.id || data.project.id === project);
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
  const parent = (args, required = true) => {
    const keys = ['projectId', 'documentId', 'issueId'].filter(k => has(args, k));
    if (!required && !keys.length) return;
    need(keys.length === 1);
    const field = keys[0], value = args[field];
    need(field === 'projectId' ? !!project && value === project : field === 'issueId' ? issues.has(value) : documents.has(value));
    if (qa) need(field === 'issueId' && value === target.issueId);
    return field + '/' + value;
  };
  const checkProject = (data, initial) => {
    need(uuid(data.uuid) && projectKey(data.id) && local(data.url, 'project'));
    need(!rejectedProjects.has(data.id) && !rejectedProjects.has(data.uuid), 'противоречие при чтении проекта');
    if (initial) {
      project = data.uuid;
      key = data.id;
    }
    need(data.uuid === project && (!key || data.id === key));
    if (!initial || data.teams != null) need(Array.isArray(data.teams) && data.teams.some(t => t.id === team));
    key ??= data.id;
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
  function observeParentReports(a, data) {
    let count = 0;
    for (const item of data.comments) {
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
    if (!launch || typeof data.hasNextPage !== 'boolean') return;
    if (!has(a, 'cursor')) parentScan = { seen: count > 0, cursor: data.cursor, ref: a.issueId, orderBy: a.orderBy };
    else if (parentScan && parentScan.cursor === a.cursor && parentScan.ref === a.issueId && parentScan.orderBy === a.orderBy) {
      parentScan.seen ||= count > 0;
      parentScan.cursor = data.cursor;
    } else parentScan = undefined;
    if (!data.hasNextPage && parentScan) {
      if (!parentScan.seen && parentReports.size) parentReportConflict = true;
      parentScan = undefined;
    }
  }
  // A parallel parent observation may prevent a duplicate. Only the
  // tester's own complete resource list can authorize a new write.
  function observeResources(data) {
    const title = launch?.mainVideo?.split('/').at(-1);
    if (title) need(data.attachments.filter(file => file.title === title).length <= 1,
      'неоднозначные вложения QA в ресурсах задачи');
    for (const file of data.attachments) seenAssets.add(file.title);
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
  function check(op, a) {
    need(a && typeof a === 'object' && !Array.isArray(a));
    if (isWrite(op)) need(!pendingIssues.size, 'не подтверждена цель. Перечитайте созданную задачу');
    if (has(a, 'query')) need(nonempty(a.query), 'пустой query');
    if (op === 'get_team') {
      need(creating && !attempted && [teamKey, team].includes(a.query));
      return;
    }
    if (op === 'get_project') {
      need(!qa && project && (a.query === project || (key && a.query === key && (!attempted || confirmed))));
      return;
    }
    if (op === 'get_issue' && (qa || issueOnly)) {
      need(a.id === target.issue || ((!qa || taskRead) && a.id === target.issueId));
      return;
    }
    if (op === 'save_project') {
      if (has(a, 'addInitiatives')) need(role === 'idea' && target.initiativeId &&
        Array.isArray(a.addInitiatives) && a.addInitiatives.length === 1 && a.addInitiatives[0] === target.initiativeId);
      only(a, 'addInitiatives id name description patch color icon labels lead links priority startDate startDateResolution state summary targetDate targetDateResolution addTeams setTeams leadTeam');
      const lists = ['addTeams', 'setTeams'].filter(field => has(a, field));
      if (!has(a, 'id')) {
        need(creating && teamConfirmed && !attempted && nonempty(a.name) && lists.length === 1,
          'создание не подтверждено или уже начато. Сверьте проект без повторного создания');
        const teams = a[lists[0]];
        need(Array.isArray(teams) && teams.length === 1 && teams[0] === team && (!has(a, 'leadTeam') || a.leadTeam === team));
        attempted = true;
      } else need(confirmed && project && a.id === project && !lists.length && !has(a, 'leadTeam'));
      return;
    }
    if (qa && isWrite(op)) checkReport();
    if (issueOnly) need(['list_comments', 'save_comment', 'save_issue', 'prepare_attachment_upload',
      'create_attachment_from_upload'].includes(op));
    need(confirmed, 'сначала подтвердите цель чтением Linear');
    if (op === 'get_issue') {
      need(nonempty(a.id) && (!target.issueId || [target.issueId, target.issue].includes(a.id)));
    } else if (op === 'save_issue') {
      only(a, 'id title description patch project team state assignee delegate priority labels addLabels removeLabels estimate dueDate links parentId blockedBy blocks relatedTo removeBlockedBy removeBlocks removeRelatedTo duplicateOf');
      if (has(a, 'id')) need(issues.has(a.id));
      else need(!target.issueId && a.project === project && a.team === team);
      if (has(a, 'team')) need(a.team === team);
      if (has(a, 'project')) need(project && a.project === project);
      for (const field of ['parentId', 'duplicateOf']) if (has(a, field)) need(issues.has(a[field]));
      for (const field of ['blockedBy', 'blocks', 'relatedTo', 'removeBlockedBy', 'removeBlocks', 'removeRelatedTo']) {
        if (has(a, field)) need(Array.isArray(a[field]) && a[field].every(id => issues.has(id)));
      }
    } else if (op === 'save_document') {
      only(a, 'id title content patch color icon project issue parentDocument');
      if (has(a, 'id')) need(documents.has(a.id));
      else need(has(a, 'project') !== has(a, 'issue'));
      if (has(a, 'project')) need(a.project === project && !has(a, 'issue'));
      if (has(a, 'issue')) need(issues.has(a.issue));
      if (has(a, 'parentDocument')) need(documents.has(a.parentDocument));
    } else if (op === 'create_issue_label') {
      only(a, 'teamId name description color isGroup parent');
      need(a.teamId === team && (!has(a, 'parent') || labels.has(a.parent)));
    } else if (op === 'list_comments') {
      only(a, 'projectId issueId documentId orderBy cursor limit');
      parent(a);
      if (qa && has(a, 'cursor')) {
        need(pages.canContinue(a), persistedComments
          ? 'ответ list_comments сохранён в файл и не разобран: начните list_comments с первой страницы без cursor и с меньшим limit'
          : 'нарушен порядок страниц комментариев: начните list_comments с первой страницы без cursor');
      }
    } else if (op === 'save_comment') {
      only(a, 'id body projectId documentId issueId parentId');
      if (qa) need(!seenBodies.has(a.body) && ![...seenBodies].some(body => launch && body.includes(launch.id)), 'отчёт уже опубликован');
      const ref = parent(a, !has(a, 'id'));
      if (qa) {
        checkComments('сначала перечитайте все комментарии запуска QA');
        need(resourcesRead, 'сначала перечитайте ресурсы задачи QA');
      }
      for (const field of ['id', 'parentId']) if (has(a, field)) {
        need(comments.has(a[field]) && (!ref || comments.get(a[field]) === ref));
      }
      if (has(a, 'id') && has(a, 'parentId')) need(threads.get(a.id) === a.parentId);
    } else if (op === 'prepare_attachment_upload' || op === 'create_attachment_from_upload') {
      need(target.issueId && a.issue === target.issueId && issues.has(a.issue));
      if (qa) checkResource(a.title ?? a.filename);
      if (op === 'prepare_attachment_upload') {
        only(a, 'issue filename contentType size title subtitle');
        asset = undefined;
      } else {
        only(a, 'issue assetUrl title subtitle');
        need(nonempty(asset) && a.assetUrl === asset, 'нет подтверждённой загрузки для этой задачи');
        asset = undefined;
      }
    } else if (op === 'save_status_update') {
      only(a, 'type project body health isDiffHidden');
      need(a.type === 'project' && a.project === project);
    } else need(/^(?:get|list)_/.test(op), 'операция Linear не разрешена');
  }

  function destination(op, a, data) {
    if (!data || typeof data !== 'object') return;
    // Linear returns parentId:null at the top level. An edit by id
    // inherits both the container and the thread from list_comments.
    const expected = { projectId: project, teamId: team, issueId: a.issueId ?? a.issue,
      documentId: a.documentId, parentId: a.parentId };
    if (op === 'save_comment') {
      expected.parentId = a.parentId ?? null;
      if (has(a, 'id')) {
        const [field, value] = comments.get(a.id).split('/');
        expected[field] = value;
        expected.parentId = threads.get(a.id);
      }
    }
    for (const [field, value] of Object.entries(expected)) {
      if (has(data, field)) need(data[field] === value);
    }
    if (data.project?.id) need(data.project.id === project);
    if (data.issue?.id) need(data.issue.id === expected.issueId);
    if (op === 'create_attachment_from_upload') {
      for (const key of ['assetUrl', 'url']) if (has(data, key)) need(sameAsset(a.assetUrl, data[key]));
      if (has(data, 'title')) need(data.title === a.title);
    }
    if (qa && op === 'save_comment' && has(data, 'body')) need(data.body === a.body);
  }

  function result(op, a, data) {
    need(!failedResponse(data) && (!isWrite(op) || (!Array.isArray(data) && Object.keys(data).length)),
      'исход вызова Linear не подтверждён. Перечитайте состояние без повтора записи');
    if (isWrite(op)) {
      destination(op, a, data);
      if (op === 'save_project' && has(a, 'id')) {
        need(data.uuid === project && projectKey(data.id) && (!key || data.id === key) && local(data.url, 'project'));
        if (has(data, 'teams')) need(data.teams.some(t => t.id === team));
      } else if (op === 'save_issue') {
        need((!a.id || (data.uuid === a.id && data.id === issues.get(a.id))) &&
          data.projectId === project && local(data.url, 'issue') && bindIssue(data));
        if (!has(a, 'id')) pendingIssues.add(data.uuid);
      } else if (op !== 'prepare_attachment_upload' && op !== 'save_project') {
        need(uuid(data.id) && (!has(a, 'id') || data.id === a.id));
        if (op === 'save_document') {
          need(local(data.url, 'document'));
          writtenDocuments.add(data.id);
        }
        if (op === 'create_attachment_from_upload') {
          need(nonempty(data.url ?? data.assetUrl));
        }
      }
    }
    if (op === 'get_team') {
      need(validTeam(data));
      teamConfirmed = true;
    } else if (op === 'save_project' && !has(a, 'id')) {
      checkProject(data, true);
    } else if (op === 'get_project') {
      checkProject(data, false);
      confirmed = true;
    } else if (op === 'get_issue') {
      if (!qa && !issueOnly && !target.issueId && data.projectId !== project) {
        return foreignIssue(a, data);
      }
      need(validIssue(a, data) && (!target.issueId || (data.id === target.issue && data.uuid === target.issueId)));
      if (foreignIssueRefs.has(data.uuid) || foreignIssueRefs.has(data.id)) {
        need(!target.issueId);
        return;
      }
      otherIssues.delete(data.uuid);
      issues.set(data.uuid, data.id);
      pendingIssues.delete(data.uuid);
      if (issueOnly && !qa) confirmed = true;
      if (qa) {
        resourcesRead = listedResources(data);
        if (resourcesRead) observeResources(data);
        if (taskRead && a.id === target.issueId) confirmed = true;
        taskRead = true;
      }
    } else if (op === 'get_document') {
      if ((data.projectId ?? data.project?.id) !== project) {
        return foreignDocument(a, data);
      }
      need(validDocument(a, data) && data.id === a.id);
      if (movedDocuments.has(data.id)) return;
      otherDocuments.delete(data.id);
      documents.add(data.id);
    } else if (op === 'list_comments') {
      const ref = parent(a);
      if (qa) {
        pages.append(a, data);
        persistedComments = false;
      }
      for (const item of data.comments) {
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
    } else if (qa && op === 'save_comment') {
      seenBodies.add(a.body);
      if (launch && a.body.includes(launch.id) && uuid(data.id)) savedReportIds.add(data.id);
    } else if (qa && op === 'create_attachment_from_upload') {
      seenAssets.add(a.title);
    } else if (op === 'list_issue_labels' && a.team === team) {
      for (const item of data.labels) if (uuid(item.id)) labels.add(item.id);
    } else if (op === 'prepare_attachment_upload') {
      const { assetUrl, uploadRequest, finalize } = data;
      need(data.issueId === target.issueId && uploadDestination(assetUrl, uploadRequest), 'не подтверждена цель PUT для задачи QA');
      need(['create_attachment_from_upload', 'mcp__linear__create_attachment_from_upload'].includes(finalize?.tool) &&
        [target.issueId, target.issue].includes(finalize.input?.issue) && finalize.input.assetUrl === assetUrl &&
        finalize.input.title === (a.title ?? a.filename));
      asset = data.assetUrl;
    }
  }
  // Discovery reads cannot grant write access. Bind only objects proven
  // to belong to the assignment. Ignore unrelated parallel parent reads.
  function reference(op, a) {
    if (qa || isWrite(op)) return false;
    if (role === 'orchestrator' && op === 'get_project' && !creating) {
      need(nonempty(a.query), 'пустой query');
      return a.query !== project && a.query !== key;
    }
    if (role === 'orchestrator' && issueOnly && op === 'get_issue') return ![target.issue, target.issueId].includes(a.id);
    if (role === 'orchestrator' && !confirmed && !teamConfirmed && /^(get|list)_/.test(op)) return true;
    if (!confirmed && !(teamConfirmed && !attempted)) return false;
    if (has(a, 'query')) need(nonempty(a.query), 'пустой query');
    if (issueOnly && !['get_issue', 'list_comments'].includes(op)) return true;
    if (op === 'get_project') {
      need(nonempty(a.query), 'пустой query');
      return a.query !== project && a.query !== key;
    }
    if (op === 'get_issue') return !confirmed || !!target.issueId && ![target.issueId, target.issue].includes(a.id);
    if (op === 'get_document' && !uuid(a.id)) return true;
    if (op === 'list_comments') {
      try { parent(a); } catch { return true; }
    }
    return !confirmed && /^(?:list|get)_/.test(op);
  }
  // Retain only enough information about other assignments to skip
  // their completed history. Never skip a proposed action.
  function outside(op, a, data, current = true) {
    if (!data) {
      if (!current) return;
      if (op === 'get_team') need(![teamKey, team].includes(a.query), 'отказ чтения команды');
      if (op === 'get_project') {
        rejectedProjects.add(a.query);
        need(a.query !== project && a.query !== key, 'отказ повторного чтения проекта');
      }
      if (op === 'save_project' && nonempty(a.id)) {
        rejectedProjects.add(a.id);
        need(a.id !== project && (!key || a.id !== key), 'отказ сохранения проекта');
      }
      if (op === 'get_issue' || op === 'save_issue') {
        foreignIssue(a, {});
        need(!target.issueId || ![target.issueId, target.issue].includes(a.id), 'отказ чтения задачи');
      }
      if (op === 'get_document' || (op === 'save_document' && nonempty(a.id))) foreignDocument(a, {});
      return;
    }
    if (op === 'get_team') {
      if (current && ([teamKey, team].includes(a.query) || data.id === team)) need(validTeam(data));
    } else if (op === 'get_project') {
      if (current && project && (a.query === project || (key && (a.query === key || data.id === key)) || data.uuid === project)) {
        checkProject(data, false);
        need(!projectKey(a.query) || a.query === data.id);
        need(!uuid(a.query) || a.query === data.uuid);
      } else {
        if (current) for (const ref of [data.id, a.query]) if (projectKey(ref)) rejectedProjects.add(ref);
        if (data.uuid !== project && uuid(data.uuid) && [data.id, data.uuid].includes(a.query)) otherProjects.add(data.uuid);
      }
    } else if (op === 'save_project' && current) {
      if (project && (a.id === project || (key && (a.id === key || data.id === key)) || data.uuid === project)) {
        need(uuid(data.uuid) && projectKey(data.id) && local(data.url, 'project'));
        need(!rejectedProjects.has(data.id) && !rejectedProjects.has(data.uuid), 'противоречие при чтении проекта');
        need(data.uuid === project && (!key || data.id === key));
        need(!projectKey(a.id) || a.id === data.id);
        need(!uuid(a.id) || a.id === data.uuid);
        if (has(data, 'teams')) need(Array.isArray(data.teams) && data.teams.some(t => t.id === team));
        else if (has(a, 'setTeams')) need(Array.isArray(a.setTeams) && a.setTeams.includes(team));
        else if (has(a, 'removeTeams')) need(Array.isArray(a.removeTeams) && !a.removeTeams.length);
      } else if (project) {
        for (const ref of [data.id, a.id]) if (projectKey(ref)) rejectedProjects.add(ref);
      }
    } else if (op === 'save_issue' && current) {
      if (data.projectId !== project || !local(data.url, 'issue') ||
          (has(a, 'id') && ![data.id, data.uuid].includes(a.id)) ||
          (has(data, 'teamId') && data.teamId !== team) || (data.team?.id && data.team.id !== team) ||
          (data.project?.id && data.project.id !== project) || !bindIssue(data)) {
        foreignIssue(a, data);
        need(!target.issueId || !(foreignIssueRefs.has(target.issueId) || foreignIssueRefs.has(target.issue)));
      }
    } else if (op === 'get_issue') {
      if (current && !validIssue(a, data)) {
        foreignIssue(a, data);
        need(!target.issueId || !(foreignIssueRefs.has(target.issueId) || foreignIssueRefs.has(target.issue)));
      } else if (qa && current && data.uuid === target.issueId && has(data, 'attachments')) {
        if (!listedResources(data)) resourcesRead = false;
        else observeResources(data);
      } else if (uuid(data.uuid) && data.uuid !== target.issueId && !issues.has(data.uuid)) otherIssues.add(data.uuid);
    } else if (op === 'get_document') {
      // Remember a slug even without a grant. A refusal or conflicting
      // UUID must revoke the document in either response order.
      if (!current) {
        if (uuid(data.id)) otherDocuments.add(data.id);
      } else if (!validDocument(a, data) || rejectedDocuments.has(a.id) ||
          (documentIds.has(a.id) && documentIds.get(a.id) !== data.id)) {
        foreignDocument(a, data);
      } else documentIds.set(a.id, data.id);
    } else if (op === 'save_document' && current) {
      if (!validDocument(a, data) || (nonempty(a.id) && (rejectedDocuments.has(a.id) ||
          (documentIds.has(a.id) && documentIds.get(a.id) !== data.id)))) {
        foreignDocument(a, data);
      } else if (nonempty(a.id)) documentIds.set(a.id, data.id);
    } else if (qa && current && op === 'list_comments' && [target.issueId, target.issue].includes(a.issueId)) {
      need(Array.isArray(data.comments), 'нет списка комментариев QA');
      observeParentReports(a, data);
    } else if (op === 'list_comments' && unrelated(op, a) && Array.isArray(data.comments)) {
      for (const item of data.comments) if (uuid(item.id) && !comments.has(item.id)) otherComments.add(item.id);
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
    return (op === 'save_comment' && !comments.has(a.id) && otherComments.has(a.id)) ||
      otherProjects.has(a.projectId ?? a.project ?? (op === 'save_project' ? a.id : null)) ||
      otherIssues.has(a.issueId ?? a.issue ?? (op === 'save_issue' ? a.id : null)) ||
      otherDocuments.has(a.documentId ?? (op === 'save_document' ? a.id : null));
  }
  function canExcuseBlockedCursor(op, a) {
    if (!qa || op !== 'list_comments' || !confirmed || pendingIssues.size || !a || typeof a !== 'object' || Array.isArray(a)) return false;
    try {
      only(a, 'projectId issueId documentId orderBy cursor limit');
      parent(a);
      return has(a, 'cursor') && !pages.canContinue(a);
    } catch { return false; }
  }
  function canExcusePersistedWrite(op, a) {
    if (!qa || !persistedComments || !confirmed || pendingIssues.size || pages.complete() || !a || typeof a !== 'object' || Array.isArray(a)) return false;
    try {
      checkReport();
      if (op === 'save_comment') {
        only(a, 'id body projectId documentId issueId parentId');
        need(!has(a, 'id') && !has(a, 'parentId') && publicationBody && a.body === publicationBody());
        need(!seenBodies.has(a.body) && ![...seenBodies].some(body => launch && body.includes(launch.id)));
        parent(a, true);
        need(resourcesRead);
        return true;
      }
      if (op === 'prepare_attachment_upload' || op === 'create_attachment_from_upload') {
        need(target.issueId && a.issue === target.issueId && issues.has(a.issue));
        checkResource(a.title ?? a.filename);
        const expected = launch?.mainVideo?.split('/').at(-1);
        if (op === 'prepare_attachment_upload') {
          only(a, 'issue filename contentType size title subtitle');
          need(expected && a.filename === expected && (!has(a, 'title') || a.title === a.filename));
        } else {
          only(a, 'issue assetUrl title subtitle');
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
  function ownsCommentParent(a) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return true;
    const keys = ['projectId', 'documentId', 'issueId'].filter(k => has(a, k));
    if (keys.length !== 1) return true;
    const field = keys[0], value = a[field];
    if (field === 'projectId') return value === project || (!!key && value === key);
    if (field === 'issueId') {
      const id = issueIds.get(value) ?? value;
      return issues.has(id) || (!!target.issueId && (value === target.issueId || value === target.issue));
    }
    return documents.has(documentIds.get(value) ?? value);
  }
  const initial = () => qa || issueOnly ? 'get_issue' : project ? 'get_project' : 'get_team';
  return { check, checkComments, checkUpload, canExcuseBlockedCursor, canExcusePersistedWrite, ownsCommentParent, persistedComments: () => persistedComments, result, reference, outside, verifyParent, unrelated, destination, newTurn, invalidateRead, get pages() { return pages; }, initial,
    requiredRead: () => pendingIssues.size ? 'get_issue' : initial(),
    assignedIssue: () => !!target.issueId && issues.get(target.issueId) === target.issue,
    ready: () => !pendingIssues.size && (confirmed || (teamConfirmed && !attempted)),
    target: () => confirmed && creating ? { project: key, projectId: project } : target };
}

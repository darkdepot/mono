// Replay one caller's calls in order. Only the assignment and Mono's product
// binding supply expected identities. Nothing from a transcript is persisted.
const team = '5042d156-099a-4bcd-8880-447b1dea2ebe';
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
const projectKey = value => typeof value === 'string' && /^P-MONO-\d+$/.test(value);
const issueKey = value => typeof value === 'string' && /^MONO-\d+$/.test(value);
const local = (value, kind) => {
  if (typeof value !== 'string' || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.origin === 'https://linear.app' && !url.username && !url.password &&
    url.pathname.startsWith('/darkdepot/' + kind + '/');
};
const need = (ok, reason = 'цель Linear не совпадает с поручением') => { if (!ok) throw new Error(reason); };
const only = (args, keys) => need(Object.keys(args).every(key => keys.split(' ').includes(key)), 'неподтверждённый аргумент Linear');
const has = (obj, key) => Object.hasOwn(obj, key);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const writes = new Set(['save_project', 'save_issue', 'save_comment', 'save_document', 'create_issue_label',
  'prepare_attachment_upload', 'create_attachment_from_upload', 'save_status_update']);
export const isWrite = name => writes.has(name);

export function linearScope(target, role) {
  only(target, 'project projectId issue issueId create');
  const qa = role === 'qa';
  const creating = target.create === true;
  if (creating) need(['idea', 'idea-linear-scout', 'orchestrator'].includes(role) && Object.keys(target).length === 1);
  else {
    need(!has(target, 'create') && uuid(target.projectId) && (!has(target, 'project') || projectKey(target.project)));
    if (qa || has(target, 'issue') || has(target, 'issueId')) need(issueKey(target.issue) && uuid(target.issueId));
  }
  let project = target.projectId, key = target.project;
  let confirmed = false, teamConfirmed = false, attempted = false, taskRead = false, asset;
  const issues = new Set(), documents = new Set(), comments = new Map(), labels = new Set();
  const parent = (args, required = true) => {
    const keys = ['projectId', 'documentId', 'issueId'].filter(k => has(args, k));
    if (!required && !keys.length) return;
    need(keys.length === 1);
    const field = keys[0], value = args[field];
    need(field === 'projectId' ? value === project : field === 'issueId' ? issues.has(value) : documents.has(value));
    if (qa) need(field === 'issueId' && value === target.issueId);
    return field + '/' + value;
  };
  const checkProject = (data, initial) => {
    need(uuid(data.uuid) && projectKey(data.id) && local(data.url, 'project'));
    if (initial) {
      project = data.uuid;
      key = data.id;
    }
    need(data.uuid === project && (!key || data.id === key));
    if (!initial || data.teams != null) need(Array.isArray(data.teams) && data.teams.some(t => t.id === team));
  };
  function check(op, a) {
    need(a && typeof a === 'object' && !Array.isArray(a));
    if (has(a, 'query')) need(nonempty(a.query), 'пустой query');
    if (op === 'get_team') {
      need(creating && !attempted && ['MONO', team].includes(a.query));
      return;
    }
    if (op === 'get_project') {
      need(!qa && project && (a.query === project || (key && a.query === key && (!attempted || confirmed))));
      return;
    }
    if (op === 'get_issue' && qa) {
      need(a.id === target.issue || (taskRead && a.id === target.issueId));
      return;
    }
    if (op === 'save_project') {
      only(a, 'id name description patch color icon labels lead links priority startDate startDateResolution state summary targetDate targetDateResolution addTeams setTeams leadTeam');
      const lists = ['addTeams', 'setTeams'].filter(field => has(a, field));
      if (!has(a, 'id')) {
        need(creating && teamConfirmed && !attempted && nonempty(a.name) && lists.length === 1,
          'создание не подтверждено или уже начато. Сверьте проект без повторного создания');
        const teams = a[lists[0]];
        need(Array.isArray(teams) && teams.length === 1 && teams[0] === team && (!has(a, 'leadTeam') || a.leadTeam === team));
        attempted = true;
      } else need(confirmed && a.id === project && !lists.length && !has(a, 'leadTeam'));
      return;
    }
    need(confirmed, 'сначала подтвердите цель чтением Linear');
    if (op === 'get_issue') {
      need(nonempty(a.id) && (!target.issueId || [target.issueId, target.issue].includes(a.id)));
    } else if (op === 'save_issue') {
      only(a, 'id title description patch project team state assignee delegate priority labels addLabels removeLabels estimate dueDate links parentId blockedBy blocks relatedTo removeBlockedBy removeBlocks removeRelatedTo duplicateOf');
      if (has(a, 'id')) need(issues.has(a.id));
      else need(!target.issueId && a.project === project && a.team === team);
      if (has(a, 'team')) need(a.team === team);
      if (has(a, 'project')) need(a.project === project);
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
    } else if (op === 'save_comment') {
      only(a, 'id body projectId documentId issueId parentId');
      const ref = parent(a, !has(a, 'id'));
      for (const field of ['id', 'parentId']) if (has(a, field)) {
        need(comments.has(a[field]) && (!ref || comments.get(a[field]) === ref));
      }
      if (has(a, 'id') && has(a, 'parentId')) need(comments.get(a.id) === comments.get(a.parentId));
    } else if (op === 'prepare_attachment_upload' || op === 'create_attachment_from_upload') {
      need(target.issueId && a.issue === target.issueId && issues.has(a.issue));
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

  function result(op, a, data) {
    need(data && typeof data === 'object' && !data.error && !data.isError && !data.is_error &&
      !data.errors?.length && data.success !== false && (!isWrite(op) || (!Array.isArray(data) && Object.keys(data).length)),
      'исход вызова Linear не подтверждён. Перечитайте состояние без повтора записи');
    if (op === 'get_team') {
      need(data.id === team && data.key === 'MONO' && (!data.url || local(data.url, 'team')));
      teamConfirmed = true;
    } else if (op === 'save_project' && !has(a, 'id')) {
      checkProject(data, true);
    } else if (op === 'get_project') {
      checkProject(data, false);
      confirmed = true;
    } else if (op === 'get_issue') {
      need(issueKey(data.id) && uuid(data.uuid) && [data.id, data.uuid].includes(a.id) &&
        (!target.issueId || (data.id === target.issue && data.uuid === target.issueId)) &&
        data.projectId === project && data.teamId === team && local(data.url, 'issue'));
      issues.add(data.uuid);
      if (qa) {
        if (taskRead && a.id === target.issueId) confirmed = true;
        taskRead = true;
      }
    } else if (op === 'get_document') {
      need(uuid(data.id) && data.id === a.id && local(data.url, 'document'));
      const owner = data.projectId ?? data.project?.id;
      need(owner === project && (!data.project?.id || data.project.id === owner));
      documents.add(data.id);
    } else if (op === 'list_comments') {
      const ref = parent(a);
      for (const item of data.comments) {
        need(uuid(item.id) && (!comments.has(item.id) || comments.get(item.id) === ref));
        comments.set(item.id, ref);
      }
    } else if (op === 'list_issue_labels' && a.team === team) {
      for (const item of data.issueLabels) if (uuid(item.id)) labels.add(item.id);
    } else if (op === 'prepare_attachment_upload') {
      need(nonempty(data.assetUrl) && nonempty(data.uploadRequest?.url));
      asset = data.assetUrl;
    }
  }
  return { check, result, initial: () => qa ? 'get_issue' : project ? 'get_project' : 'get_team',
    ready: () => confirmed || (teamConfirmed && !attempted),
    target: () => confirmed && creating ? { project: key, projectId: project } : target };
}

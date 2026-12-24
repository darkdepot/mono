// Checks of a product's Linear binding and of the assigned target.
export const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value);
const need = (ok, reason = 'цель Linear не совпадает с поручением') => { if (!ok) throw new Error(reason); };
const has = (obj, key) => Object.hasOwn(obj, key);

export function checkLinear({ teamId, teamKey, workspace, probe, targets } = {}, mode) {
  need(uuid(teamId) && typeof teamKey === 'string' && /^[A-Z][A-Z0-9]*$/.test(teamKey) &&
    typeof workspace === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(workspace), 'нет проверенной команды Linear');
  if (targets !== undefined) {
    const fields = ['projectIds', 'standaloneIssueIds', 'initiativeIds'];
    need(targets && fields.every(key => Array.isArray(targets[key]) && targets[key].every(uuid)) &&
      Object.keys(targets).every(key => fields.includes(key)), 'нужны проверенные UUID целей продукта');
  }
  if (probe !== undefined) {
    need(uuid(probe?.projectId) && typeof probe.project === 'string' &&
      probe.project.startsWith('P-' + teamKey + '-') && /^P-[A-Z0-9]+-\d+$/.test(probe.project) &&
      Object.keys(probe).length === 2, 'нет точной цели приватной пробы');
  }
}

// Refuses a target that the role or the product binding does not allow. Returns nothing.
export function checkLinearTarget(binding, target, role) {
  checkLinear(binding);
  const { teamKey } = binding;
  const issueKey = value => typeof value === 'string' && value.startsWith(teamKey + '-') && /^[A-Z0-9]+-\d+$/.test(value);
  const projectKey = value => typeof value === 'string' && value.startsWith('P-') && issueKey(value.slice(2));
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
}

export function failedResponse(data) {
  return !data || typeof data !== 'object' || data.error || data.isError || data.is_error ||
    data.errors?.length || data.success === false;
}

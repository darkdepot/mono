// MONO-546 (U12): library view over the settings reader (settings.mjs) kept for the remaining JS readers
// (model-profiles.mjs, project-config.mjs, settings-check.mjs). CLI `mono settings show` lives in native/mono_cli/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile, configRepo, duplicateConfigWarning, modelChoiceRole, packDefaults, readSettings, resolveAliases, roleRoute, roleScope, sectionLabel, settingsHosts } from './settings.mjs';
import { layPersonalRoles, redactError, resolveRole, REVIEW_ROUND_ROLES, wholeConfigRole, WORKER_ROLES } from './runtime.mjs';
import { attemptPersonalRoles, productWorker, withProfile } from './model-profiles.mjs';
import { modelMismatch } from './login-preflight.mjs';
import { namedModelEffort, resolveWebScoutRoute, workerLaunch } from './model-routing.mjs';
import { hasQaRecipe } from './qa-recipe.mjs';

const OWN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOST_LABELS = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
export const ROLE_LABELS = {
  orchestrator: 'Оркестратор', 'second-voice': 'Второй голос', 'second-voice-alt': 'Второй голос для оркестратора GPT',
  'worker-default': 'Основной исполнитель', 'worker-complex': 'Сложный исполнитель', 'worker-claude': 'Исполнитель Claude',
  'code-review': 'Ревьюер кода', 'code-review-checker': 'Проверяющий находок ревью', autoreview: 'Прежний ревьюер (не запускается)',
  'idea-helper': 'Помощник идей', scout: 'Разведчик', qa: 'Тестировщик (модель)',
  'stage-idea': 'Этап Idea', 'stage-research': 'Этап Research', 'stage-discovery': 'Этап Discovery',
  'stage-design': 'Этап Design', 'stage-tech-evaluation': 'Этап Tech Evaluation', 'stage-handoff': 'Этап Handoff',
};
const FAMILY_LABELS = { gpt: 'GPT', claude: 'Claude', antigravity: 'Antigravity' };
const DEPRECATED_KINDS = { warn: 'устарело, предупреждение при проверке', silent: 'устарело, принимается молча', humanText: 'текст человека, перенесите его' };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const getPath = (value, dotted) => dotted.split('.').reduce((at, key) => object(at) && Object.hasOwn(at, key) ? at[key] : undefined, value);
const version = root => { try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return null; } };

function roleView(role, host, settings, defaults) {
  const route = settings.effective.models?.[host]?.[role];
  if (!route) return { error: 'not resolved' };
  if (route.error) return { error: route.error };
  const mismatch = modelMismatch(role, route);
  if (mismatch) return { error: mismatch };
  const override = object(settings.merged.models?.roles?.[role]) ? settings.merged.models.roles[role] : {};
  const family = Object.entries(defaults.models.families).find(([, engine]) => engine === route.engine)?.[0] ?? route.engine;
  const choiceRole = modelChoiceRole(defaults.models, settings.merged.models?.roles, role, route.engine);
  const alias = settings.aliases.find(entry => entry.role === choiceRole);
  const source = field => settings.sources[`models.${host}.${role}.${field}`] ?? 'pack';
  const standard = defaults.models.roles[role]?.[family]?.model ?? null;
  const effortKey = role === 'autoreview' ? 'effortByRisk' : 'effort';
  const named = role !== 'autoreview' ? namedModelEffort(route, override.effort) : null;
  // The provider is shown only by the credential variable's name, never a value.
  const provider = { value: override.provider ?? null, resolved: { ...route.provider, credentialEnv: route.credentialEnv ?? null },
    source: settings.sources[`models.${host}.${role}.provider`] ?? (Object.hasOwn(override, 'provider') ? 'product' : 'pack') };
  return {
    family: { value: override.transport ?? override.engine ?? (choiceRole === role ? alias?.alias : null) ?? null, resolved: family, engine: route.engine, source: source('engine') },
    model: { value: settings.merged.models?.roles?.[choiceRole]?.model ?? null, resolved: route.model, source: source('model'), standard,
      ...(alias ? { alias: alias.alias } : {}) },
    effort: { value: override[effortKey] ?? null, resolved: named ?? route[effortKey] ?? null, source: named ? source('model') : source('effort') },
    provider,
  };
}

// The same settings with the active personal profile laid over one role, as its launch resolves it (MONO-819).
function profileSettings(settings, role, host, packRoot, active) {
  if (!Object.hasOwn(active.roles, role)) return settings;
  const whole = wholeConfigRole(role);
  const base = whole ? settings.merged : roleScope(settings.merged, role, packDefaults(packRoot).models);
  const { config: merged, sources } = withProfile(base, role, { host, packRoot, active });
  if (merged === base) return settings;
  let route, aliases = [];
  try { route = roleRoute(role, merged, { host, packRoot, ...(whole ? { reviewerRole: 'code-review' } : {}) }); aliases = resolveAliases(merged, packRoot).aliases; }
  catch (error) { route = { error: error.message }; }
  return { merged, aliases, effective: { models: { [host]: { [role]: route } } },
    sources: { ...settings.sources, ...Object.fromEntries(Object.entries(sources).map(([field, source]) => [`models.${host}.${role}.${field}`, source])) } };
}

// A review role as a review round resolves it: the product config plus the attempt's personal roles,
// checking review's own route first so foreign role errors never mask review errors, without failing on
// worker-only checks (resolveWorkerRole / worker transport / worker-default modelMismatch).
function reviewLaunch(settings, role, active, packRoot) {
  const defaults = packDefaults(packRoot).models;
  const personalRoles = attemptPersonalRoles(role, active) ?? {};
  const { config, sources } = layPersonalRoles(settings, personalRoles, packRoot);
  const ownRoute = resolveRole(role, roleScope(config, role, defaults), { packRoot });
  const mismatch = Object.hasOwn(personalRoles, role) && modelMismatch(role, ownRoute);
  if (mismatch) throw new Error(mismatch);
  if (object(config.models?.roles)) {
    const reviewRoles = Object.fromEntries(Object.entries(config.models.roles).filter(([name]) => REVIEW_ROUND_ROLES.includes(name)));
    resolveRole(role, { ...config, models: { ...config.models, roles: reviewRoles } }, { packRoot });
  }
  const route = resolveRole(role, config, { packRoot });
  return { config, sources: sources[role] ?? {}, route };
}

// A worker or review role as its launch resolves it: the whole product config counts, then the profile.
function workerSettings(settings, role, host, packRoot, active) {
  const transport = null;
  const isWorker = WORKER_ROLES.includes(role);
  const defaults = packDefaults(packRoot);
  const own = settings.merged.models?.roles?.[role] ?? {};
  const product = isWorker ? productWorker(settings.merged, role, { packRoot, transport }) : own;
  // The pinned transport of another family brought its engine and the legacy fields.
  const inherited = isWorker && product.engine !== own.engine, personal = Object.hasOwn(active.roles, role);
  let launch;
  try { launch = isWorker ? workerLaunch(settings, role, active, packRoot) : reviewLaunch(settings, role, active, packRoot); }
  catch (error) { launch = { config: settings.merged, sources: {}, route: { error: error.message } }; }
  const { models } = launch.config;
  const merged = personal || !inherited ? launch.config : { ...launch.config, models: { ...models, roles: { ...models?.roles, [role]: product } } };
  let aliases = [];
  try { ({ aliases } = resolveAliases(merged, packRoot)); } catch { /* the route names the reason */ }
  const named = { ...(isWorker && transport != null && { engine: 'product' }), ...(inherited && Object.fromEntries(['model', 'effort', 'provider']
    .map(field => [field, product[field] !== undefined && !(field === 'model' && Object.hasOwn(defaults.models.aliases, product.model)) ? 'product' : 'pack']))) };
  const recovered = !launch.route.error && settings.effective.models?.[host]?.[role]?.error
    ? Object.fromEntries(['engine', 'model', 'effort'].map(field => {
      const choiceRole = field === 'model' ? modelChoiceRole(defaults.models, merged.models?.roles, role, launch.route.engine) : role;
      const alias = aliases.find(entry => entry.role === choiceRole);
      return [field, alias && field !== 'effort' ? (field === 'engine' ? 'product' : 'pack')
        : field === 'engine' && merged.models?.roles?.[role]?.transport != null ? 'product'
          : merged.models?.roles?.[choiceRole]?.[field] != null ? 'product' : 'pack'];
    })) : {};
  return { merged, aliases, effective: { models: { [host]: { [role]: launch.route } } },
    sources: { ...settings.sources, ...Object.fromEntries(Object.entries({ ...recovered, ...named, ...launch.sources }).map(([field, source]) => [`models.${host}.${role}.${field}`, source])) } };
}

// Values other than roles: [key, label, product field].
function valueRows(settings) {
  const rows = [];
  const add = (key, label, field, resolved, source) => rows.push({ key, label, value: field ? getPath(settings.merged, field) ?? null : null, resolved, source });
  const { effective, sources } = settings;
  for (const [key, resolved] of Object.entries(effective.delivery ?? {}))
    add(`delivery.${key}`, `Доставка, ${key}`, `orchestration.delivery.${key}`, resolved, sources[`delivery.${key}`]);
  if (effective.reviewBots) add('reviewBots', 'Боты ревью, которых ждёт Ship', 'orchestration.ship.botChecks', effective.reviewBots, sources.reviewBots);
  if ('landing' in effective) add('landing', 'Посадка (landing)', 'landing', effective.landing, sources.landing);
  add('qa.beforeMerge', 'Тестировщик перед вливанием', 'qa.beforeMerge', effective.qa.beforeMerge, sources['qa.beforeMerge']);
  add('qa.recipe', 'Рецепт тестировщика', 'qa', effective.qa.recipe, hasQaRecipe(getPath(settings.merged, 'qa')) ? 'product' : 'pack');
  add('qa.seats', 'Места продукта на симуляторах', 'qa.seats', effective.qa.seats, sources['qa.seats']);
  if (effective.design) {
    add('design.tool', 'Инструмент макетов', 'design.tool', effective.design.tool, sources['design.tool']);
    const labels = { path: 'путь к коду', tool: 'инструмент', main: 'рабочий файл', sandbox: 'песочница' };
    for (const [part, fields] of Object.entries(effective.design.parts ?? {})) {
      for (const [name, label] of Object.entries(labels)) {
        if (!Object.hasOwn(fields, name)) continue;
        const key = `design.parts.${part}.${name}`;
        add(key, `Дизайн, ${part}, ${label}`, key, fields[name], 'product');
      }
    }
  }
  if (effective.linearEstimates) {
    add('linearEstimates.scale', 'Шкала оценок Linear', 'linearEstimates.scale', effective.linearEstimates.scale, sources['linearEstimates.scale']);
  }
  // MONO-1217: `value` carries the whole scheme for agents, the text line only the names in their order of choice.
  if (effective.projectLabels !== undefined)
    add('projectLabels', 'Лейблы проектов', 'projectLabels', effective.projectLabels === false ? 'отключены' : effective.projectLabels.labels.map(label => label.name), 'product');
  return rows;
}

function webScoutView(settings, defaults, packRoot, active) {
  if (!defaults.models.roles.scout?.web) return null;
  const scoped = roleScope(settings.merged, 'scout', defaults.models);
  const { config, sources: profileSources } = Object.hasOwn(active.roles, 'scout')
    ? withProfile(scoped, 'scout', { host: 'claude-code', packRoot, active })
    : { config: scoped, sources: {} };
  let resolved;
  try {
    resolved = resolveWebScoutRoute(config, profileSources, { packRoot });
  } catch (error) {
    return { error: error.message };
  }
  const { route, sources, standard, alias, values, modelFallback } = resolved;
  const family = Object.entries(defaults.models.families).find(([, engine]) => engine === route.engine)?.[0] ?? route.engine;
  return {
    family: { value: values.family, resolved: family, engine: route.engine, source: sources.engine },
    model: { value: values.model, resolved: route.model, source: sources.model, standard, ...(alias ? { alias } : {}) },
    effort: { value: values.effort, resolved: route.effort, source: sources.effort },
    provider: { value: values.provider, resolved: { ...route.provider, credentialEnv: route.credentialEnv ?? null }, source: sources.provider },
    ...(modelFallback ? { modelFallback } : {}),
  };
}

export function settingsView({ file, worktree, config, choices, packRoot = OWN_ROOT, profile = null } = {}) {
  packRoot = path.resolve(packRoot);
  const settings = readSettings({ file, worktree, config, choices, packRoot });
  const defaults = packDefaults(packRoot);
  const errors = [...settings.errors];
  const hosts = settingsHosts(defaults);
  const roles = {};
  const active = profile ?? { roles: {} };
  for (const role of Object.keys(defaults.models.roles)) {
    roles[role] = {};
    for (const host of hosts) {
      const resolved = ['worker-default', 'worker-complex', ...REVIEW_ROUND_ROLES].includes(role)
        ? workerSettings(settings, role, host, packRoot, active)
        : profile ? profileSettings(settings, role, host, packRoot, profile) : settings;
      roles[role][host] = roleView(role, host, resolved, defaults);
    }
  }
  const values = valueRows(settings);
  const webScout = webScoutView(settings, defaults, packRoot, active);
  const duplicateWarning = duplicateConfigWarning(worktree ? path.resolve(worktree) : file ? configRepo(path.resolve(file)) : null);
  return {
    file: file ?? (worktree ? configFile(worktree) : null), pack: { root: packRoot, version: version(packRoot) },
    ...(profile?.name || profile?.problem ? { profile: { name: profile.name, problem: profile.problem } } : {}),
    ...(duplicateWarning ? { warnings: [duplicateWarning] } : {}), shape: settings.shape, roles, ...(webScout ? { webScout } : {}), values, deprecated: settings.deprecated, unknown: settings.unknown, errors, comparison: null,
  };
}

const sourceText = (source, feminine) => source === 'profile' ? 'из личного профиля' : source === 'product' ? (feminine ? 'закреплена продуктом' : 'закреплено продуктом') : 'следует за паком';
const plain = value => value === null ? 'нет' : Array.isArray(value) ? (value.length ? value.join(', ') : 'пусто')
  : object(value) ? Object.entries(value).map(([key, entry]) => `${key} ${typeof entry === 'object' ? JSON.stringify(entry) : entry}`).join(', ') : String(value);
function modelText(model) {
  if (model.resolved === 'session-selected') return 'модель сессии';
  return model.alias && model.alias !== model.resolved ? `${model.alias} → ${model.resolved}` : model.resolved;
}
function providerText(provider) {
  if (!provider || (provider.source === 'pack' && provider.resolved.endpoint === null && provider.resolved.credentialEnv === null)) return '';
  const { id, endpoint, credentialEnv } = provider.resolved;
  return `, провайдер ${id}${endpoint ? ` ${endpoint}` : ''}${credentialEnv ? ` (ключ из ${credentialEnv})` : ''} ${provider.source === 'profile' ? 'из личного профиля' : provider.source === 'product' ? 'закреплён продуктом' : 'следует за паком'}`;
}
function roleLine(view) {
  if (view.error) return `ошибка: ${view.error}`;
  const { family, model, effort } = view;
  const effortText = effort.resolved === null ? 'по сессии' : plain(effort.resolved);
  if ([family, model, effort, view.provider ?? { source: 'pack' }].every(part => part.source === 'pack')) {
    return `${modelText(model)}, глубина ${effortText}, следует за паком${providerText(view.provider)}`;
  }
  const note = model.source === 'product' && model.standard !== null && model.resolved === model.standard ? ' (равна стандарту)' : '';
  return [
    `семья ${FAMILY_LABELS[family.resolved] ?? family.resolved} ${sourceText(family.source, true)}`,
    `модель ${modelText(model)} ${sourceText(model.source, true)}${note}`,
    `глубина ${effortText} ${sourceText(effort.source, true)}`,
  ].join(', ') + providerText(view.provider);
}
function valueText(row) {
  // MONO-531 (U8): the pack has no default mockup tool; the Design stage asks once and records the answer.
  if (row.key === 'design.tool' && row.resolved === null) return `${row.label}: не выбран, этап Design спросит один раз`;
  const resolved = row.key === 'qa.beforeMerge' ? (row.resolved ? 'включён' : 'выключен')
    : row.key === 'qa.recipe' ? ({ config: 'в настройках продукта', registry: 'в реестре пака' }[row.resolved] ?? 'нет')
      : row.key.startsWith('rules.') && row.resolved === null ? 'не включено' : plain(row.resolved);
  return `${row.label}: ${resolved}, ${sourceText(row.source, false)}`;
}

export function renderText(view) {
  const lines = [`Настройки продукта: ${view.file ?? 'переданный файл'} (пак ${view.pack.version ?? 'без версии'})`];
  if (view.profile?.name) lines.push(`Личный профиль: «${view.profile.name}».`);
  if (view.profile?.problem) lines.push(view.profile.problem);
  for (const warning of view.warnings ?? []) lines.push(`Предупреждение: ${warning}.`);
  if (view.shape === 'old') lines.push('Файл старого вида: работает, устаревшие поля перечислены ниже.');
  lines.push('', 'Роли:');
  for (const [role, hosts] of Object.entries(view.roles)) {
    const label = ROLE_LABELS[role] ?? role;
    const hostNames = Object.keys(hosts);
    const roleLines = hostNames.map(host => roleLine(hosts[host]));
    if (hostNames.length && roleLines.every(line => line === roleLines[0])) lines.push(`${label}: ${roleLines[0]}`);
    else for (let i = 0; i < hostNames.length; i++) lines.push(`${label} (${HOST_LABELS[hostNames[i]] ?? hostNames[i]}): ${roleLines[i]}`);
    if (role === 'scout' && view.webScout) {
      const note = view.webScout.modelFallback ? ` (выбранная ${view.webScout.modelFallback.requestedModel} в карантине не используется)` : '';
      lines.push(`Веб-разведчик (карантин Claude): ${roleLine(view.webScout)}${note}`);
    }
  }
  lines.push('', 'Остальное:', ...view.values.map(valueText));
  if (view.deprecated.length) {
    lines.push('', 'Устаревшее:');
    for (const entry of view.deprecated) lines.push(`${entry.field}: ${DEPRECATED_KINDS[entry.kind] ?? entry.kind}`);
  }
  if (view.unknown.length) {
    lines.push('', 'Неизвестные разделы:');
    for (const entry of view.unknown) lines.push(`${sectionLabel(entry.field)}: ${entry.file === 'choices' ? 'в файле выборов' : 'в файле настроек'}, пак его не читает${entry.suggestion ? `; может быть, ${entry.suggestion}?` : ''}`);
  }
  if (view.errors.length) lines.push('', 'Ошибки настроек:', ...view.errors);
  return redactError(lines.join('\n'));
}

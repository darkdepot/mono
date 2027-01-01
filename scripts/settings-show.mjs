#!/usr/bin/env node
// MONO-546 (U12): shows a product's effective settings and where each value comes from. A thin view over the one
// reader (settings.mjs): every value, what an alias resolves to, «следует за паком» or «закреплено продуктом» (for a
// role separately for family and model) and deprecated fields. The text and `--json` come from
// one list of rows. «сменится с X на Y» appears only against another pack folder that has the defaults file. That
// side is read as data only (its defaults file, policy table and QA registry) through this pack's reader: no code of
// the other version runs. Read only: nothing is written.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateIdeaGate, validateResearchGate } from './idea-gate.mjs';
import { configFile, configRepo, duplicateConfigWarning, hasPackDefaults, modelChoiceRole, packDefaults, readSettings, resolveAliases, roleRoute, roleScope, sectionLabel, settingsFile, settingsHosts } from './settings.mjs';
import { layPersonalRoles, redactError, resolveRole, REVIEW_ROUND_ROLES, wholeConfigRole, WORKER_ROLES } from './runtime.mjs';
import { activeProfile, attemptPersonalRoles, productWorker, withProfile } from './model-profiles.mjs';
import { modelMismatch } from './login-preflight.mjs';
import { namedModelEffort, resolveWebScoutRoute, workerLaunch } from './worker-transport.mjs';
import { hasQaRecipe } from './qa-recipe.mjs';
import { extractRef } from './settings-compare.mjs';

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
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const version = root => { try { return fs.readFileSync(path.join(root, 'VERSION'), 'utf8').trim(); } catch { return null; } };

const LAUNCH_CHECKED_ROLES = ['worker-default', 'worker-complex', ...REVIEW_ROUND_ROLES];

function roleView(role, host, settings, defaults) {
  const route = settings.effective.models?.[host]?.[role];
  if (!route) return { error: 'not resolved' };
  if (route.error) return { error: route.error };
  if (!LAUNCH_CHECKED_ROLES.includes(role)) {
    const mismatch = modelMismatch(role, route);
    if (mismatch) return { error: mismatch };
  }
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
  const transport = settings.raw.orchestration?.transport;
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
  for (const [key, field, stage] of [['ideaSince', 'ideaGate.since', 'Idea'], ['researchSince', 'researchGate.since', 'Research']])
    if (effective.rules) add(`rules.${key}`, `Правило ${stage} действует с`, field, effective.rules[key], sources[`rules.${key}`]);
  return rows;
}

// Rule dates the reader passes through unchecked. The product's own fields are checked
// before the defaults fill in, as the config check reads them (an explicit null included); the effective rule dates
// as the gates read them. An invalid one is an error.
function passThroughErrors(settings) {
  const errors = new Set(), rules = settings.effective.rules, merged = settings.merged ?? {};
  try { validateIdeaGate(merged.ideaGate, merged.languages?.linear); } catch (error) { errors.add(`rules: ${error.message}`); }
  try { validateResearchGate(merged.researchGate); } catch (error) { errors.add(`rules: ${error.message}`); }
  if (rules) for (const [check, key] of [[validateIdeaGate, 'ideaSince'], [validateResearchGate, 'researchSince']])
    try { check({ since: rules[key] }); } catch (error) { errors.add(`rules: ${error.message}`); }
  return [...errors];
}
// The QA recipe source as the other pack would find it: the product's own recipe, or that pack's registry.
function recipeFrom(merged, packRoot) {
  if (hasQaRecipe(getPath(merged, 'qa'))) return 'config';
  const name = merged?.projectName;
  if (typeof name !== 'string' || !name.trim() || /[\r\n<>]/.test(name)) return null;
  try { return fs.readFileSync(path.join(packRoot, 'references', 'qa-recipes.md'), 'utf8').split('\n').includes(`<!-- mono-qa product: ${name} -->`) ? 'registry' : null; }
  catch { return null; }
}

function webScoutView(settings, defaults, packRoot, active, next) {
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
  const view = {
    family: { value: values.family, resolved: family, engine: route.engine, source: sources.engine },
    model: { value: values.model, resolved: route.model, source: sources.model, standard, ...(alias ? { alias } : {}) },
    effort: { value: values.effort, resolved: route.effort, source: sources.effort },
    provider: { value: values.provider, resolved: { ...route.provider, credentialEnv: route.credentialEnv ?? null }, source: sources.provider },
    ...(modelFallback ? { modelFallback } : {}),
  };
  if (next) {
    const nextView = next.webScout;
    if (nextView && !nextView.error) {
      for (const part of ['family', 'model', 'effort', 'provider'])
        if (view[part].source === 'pack' && nextView[part] && !same(view[part].resolved, nextView[part].resolved))
          view[part].change = { from: view[part].resolved, to: nextView[part].resolved };
    } else if (!nextView) {
      view.change = { to: 'как обычный разведчик' };
    }
  }
  return view;
}

// The view of one product's settings; `to` is another pack folder to compare with.
export function settingsView({ file, worktree, config, choices, packRoot = OWN_ROOT, to = null, profile = null } = {}) {
  packRoot = path.resolve(packRoot);
  to = to === null ? null : path.resolve(to);
  const settings = readSettings({ file, worktree, config, choices, packRoot });
  if (packRoot !== OWN_ROOT) settings.effective.qa.recipe = recipeFrom(settings.merged, packRoot);
  const defaults = packDefaults(packRoot);
  const errors = [...settings.errors, ...passThroughErrors(settings)];
  if (to && !fs.existsSync(path.join(to, 'scripts'))) throw new Error(`not a pack folder: ${to}`);
  const comparison = to ? { to, version: version(to), available: hasPackDefaults(to) } : null;
  if (comparison && !comparison.available) comparison.reason = 'the other pack version has no settings defaults file';
  const next = comparison?.available ? settingsView({ file, worktree, config, choices, packRoot: to, profile }) : null;
  if (next) comparison.errors = next.errors;
  const hosts = settingsHosts(defaults);
  const roles = {};
  const active = profile ?? { roles: {} };
  for (const role of Object.keys(defaults.models.roles)) {
    roles[role] = {};
    for (const host of hosts) {
      const resolved = LAUNCH_CHECKED_ROLES.includes(role)
        ? workerSettings(settings, role, host, packRoot, active)
        : profile ? profileSettings(settings, role, host, packRoot, profile) : settings;
      const view = roleView(role, host, resolved, defaults);
      const other = next?.roles[role]?.[host];
      if (other && !view.error) for (const part of ['family', 'model', 'effort', 'provider'])
        if (view[part].source === 'pack' && !other.error && other[part] && !same(view[part].resolved, other[part].resolved)) view[part].change = { from: view[part].resolved, to: other[part].resolved };
      roles[role][host] = view;
    }
  }
  const values = valueRows(settings);
  if (next) for (const row of values) {
    const other = next.values.find(entry => entry.key === row.key);
    if (row.source === 'pack' && other && !same(row.resolved, other.resolved)) row.change = { from: row.resolved, to: other.resolved };
  }
  const webScout = webScoutView(settings, defaults, packRoot, active, next);
  const duplicateWarning = duplicateConfigWarning(worktree ? path.resolve(worktree) : file ? configRepo(path.resolve(file)) : null);
  return {
    file: file ?? (worktree ? configFile(worktree) : null), pack: { root: packRoot, version: version(packRoot) },
    ...(profile?.name || profile?.problem ? { profile: { name: profile.name, problem: profile.problem } } : {}),
    ...(duplicateWarning ? { warnings: [duplicateWarning] } : {}), shape: settings.shape, roles, ...(webScout ? { webScout } : {}), values, deprecated: settings.deprecated, unknown: settings.unknown, errors, comparison,
  };
}

const sourceText = (source, feminine) => source === 'profile' ? 'из личного профиля' : source === 'product' ? (feminine ? 'закреплена продуктом' : 'закреплено продуктом') : 'следует за паком';
const plain = value => value === null ? 'нет' : Array.isArray(value) ? (value.length ? value.join(', ') : 'пусто')
  : object(value) ? Object.entries(value).map(([key, entry]) => `${key} ${typeof entry === 'object' ? JSON.stringify(entry) : entry}`).join(', ') : String(value);
const changeText = change => change ? `, сменится с ${plain(change.from)} на ${plain(change.to)}` : '';
function modelText(model) {
  if (model.resolved === 'session-selected') return 'модель сессии';
  return model.alias && model.alias !== model.resolved ? `${model.alias} → ${model.resolved}` : model.resolved;
}
function providerText(provider) {
  if (!provider || (provider.source === 'pack' && provider.resolved.endpoint === null && provider.resolved.credentialEnv === null)) return '';
  const { id, endpoint, credentialEnv } = provider.resolved;
  return `, провайдер ${id}${endpoint ? ` ${endpoint}` : ''}${credentialEnv ? ` (ключ из ${credentialEnv})` : ''} ${provider.source === 'profile' ? 'из личного профиля' : provider.source === 'product' ? 'закреплён продуктом' : 'следует за паком'}`;
}
const providerName = resolved => [resolved.id, resolved.endpoint, resolved.credentialEnv && `ключ из ${resolved.credentialEnv}`].filter(Boolean).join(' ');
function roleLine(view) {
  if (view.error) return `ошибка: ${view.error}`;
  const { family, model, effort } = view;
  const effortText = effort.resolved === null ? 'по сессии' : plain(effort.resolved);
  if ([family, model, effort, view.provider ?? { source: 'pack' }].every(part => part.source === 'pack')) {
    const changes = [['семья', family], ['модель', model], ['глубина', effort]].filter(([, part]) => part.change)
      .map(([name, part]) => `${name} сменится с ${plain(part.change.from)} на ${plain(part.change.to)}`);
    if (view.provider?.change) changes.push(`провайдер сменится с ${providerName(view.provider.change.from)} на ${providerName(view.provider.change.to)}`);
    return `${modelText(model)}, глубина ${effortText}, следует за паком${changes.length ? `; ${changes.join('; ')}` : ''}${providerText(view.provider)}`;
  }
  const note = model.source === 'product' && model.standard !== null && model.resolved === model.standard ? ' (равна стандарту)' : '';
  return [
    `семья ${FAMILY_LABELS[family.resolved] ?? family.resolved} ${sourceText(family.source, true)}${changeText(family.change)}`,
    `модель ${modelText(model)} ${sourceText(model.source, true)}${note}${changeText(model.change)}`,
    `глубина ${effortText} ${sourceText(effort.source, true)}${changeText(effort.change)}`,
  ].join(', ') + providerText(view.provider);
}
function valueText(row) {
  // MONO-531 (U8): the pack has no default mockup tool; the Design stage asks once and records the answer.
  if (row.key === 'design.tool' && row.resolved === null) return `${row.label}: не выбран, этап Design спросит один раз${changeText(row.change)}`;
  const resolved = row.key === 'qa.beforeMerge' ? (row.resolved ? 'включён' : 'выключен')
    : row.key === 'qa.recipe' ? ({ config: 'в настройках продукта', registry: 'в реестре пака' }[row.resolved] ?? 'нет')
      : row.key.startsWith('rules.') && row.resolved === null ? 'не включено' : plain(row.resolved);
  return `${row.label}: ${resolved}, ${sourceText(row.source, false)}${changeText(row.change)}`;
}

export function renderText(view) {
  const lines = [`Настройки продукта: ${view.file ?? 'переданный файл'} (пак ${view.pack.version ?? 'без версии'})`];
  if (view.profile?.name) lines.push(`Личный профиль: «${view.profile.name}».`);
  if (view.profile?.problem) lines.push(view.profile.problem);
  for (const warning of view.warnings ?? []) lines.push(`Предупреждение: ${warning}.`);
  if (view.shape === 'old') lines.push('Файл старого вида: работает, устаревшие поля перечислены ниже.');
  if (view.comparison?.available) lines.push(`Сравнение с паком ${view.comparison.version ?? view.comparison.to}.`);
  lines.push('', 'Роли:');
  for (const [role, hosts] of Object.entries(view.roles)) {
    const label = ROLE_LABELS[role] ?? role;
    const hostNames = Object.keys(hosts);
    const roleLines = hostNames.map(host => roleLine(hosts[host]));
    if (hostNames.length && roleLines.every(line => line === roleLines[0])) lines.push(`${label}: ${roleLines[0]}`);
    else for (let i = 0; i < hostNames.length; i++) lines.push(`${label} (${HOST_LABELS[hostNames[i]] ?? hostNames[i]}): ${roleLines[i]}`);
    if (role === 'scout' && view.webScout) {
      const note = view.webScout.modelFallback ? ` (выбранная ${view.webScout.modelFallback.requestedModel} в карантине не используется)` : '';
      const change = view.webScout.change ? `; в паке ${view.comparison?.version ?? view.comparison?.to}: ${view.webScout.change.to}` : '';
      lines.push(`Веб-разведчик (карантин Claude): ${roleLine(view.webScout)}${change}${note}`);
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
  if (view.comparison?.errors?.length) lines.push('', `Ошибки настроек в паке ${view.comparison.version ?? view.comparison.to}:`, ...view.comparison.errors);
  return redactError(lines.join('\n'));
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2), options = {};
  let extracted = null;
  try {
    while (argv.length) {
      const arg = argv.shift();
      if (['--repo', '--config', '--to', '--to-ref'].includes(arg)) { if (!argv[0] || argv[0].startsWith('--')) throw new Error(`${arg} needs a value`); options[arg.slice(2)] = argv.shift(); }
      else if (arg === '--json') options.json = true;
      else if (arg === '--help') options.help = true;
      else throw new Error(`unknown argument ${arg}`);
    }
    if (options.to && options['to-ref']) throw new Error('use --to or --to-ref, not both');
    if (options.repo && options.config) throw new Error('use --repo or --config, not both');
    if (options.help || (!options.repo && !options.config)) {
      console.log('Usage: settings-show.mjs (--repo PRODUCT_DIR | --config CONFIG_FILE) [--to PACK_DIR | --to-ref TAG] [--json]');
      process.exitCode = options.help ? 0 : 2;
    } else {
      const file = options.config ? settingsFile(path.resolve(options.config)) : configFile(path.resolve(options.repo));
      if (!fs.existsSync(file)) throw new Error(`settings file missing: ${file}`);
      extracted = options['to-ref'] ? extractRef(options['to-ref']) : null;
      const to = extracted ?? (options.to ? path.resolve(options.to) : null);
      const view = settingsView({ file, to, profile: activeProfile() });
      if (view.comparison && !view.comparison.available) console.error(`No comparison: ${options['to-ref'] ?? options.to} has no settings defaults file.`);
      console.log(options.json ? JSON.stringify(view, (_key, value) => typeof value === 'string' ? redactError(value) : value, 2) : renderText(view));
      // Errors on either side (this pack or the compared one) fail the command.
      process.exitCode = view.errors.length || view.comparison?.errors?.length ? 1 : 0;
    }
  } catch (error) { console.error(redactError(error.message)); process.exitCode = 1; }
  finally { if (extracted) fs.rmSync(extracted, { recursive: true, force: true }); }
}

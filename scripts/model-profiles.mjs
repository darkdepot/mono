#!/usr/bin/env node
// MONO-819: the owner's personal model profiles on this computer. The active profile is laid over the product's
// settings last, one launched role at a time, so a role that cannot run here leaves the others alone.
// Product settings checks and the Workbench build never read it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { configFile, packDefaults, roleRoute, roleScope, TRANSPORT_ENGINES, writeFileAtomic } from './settings.mjs';
import { providerFor, redactError, SHORT_CLAUDE_MODEL, stateRoot, wholeConfigRole, withLockSync } from './runtime.mjs';

const FIRST_PROFILE = 'личный';
const ENGINE_WORDS = { gpt: 'codex', codex: 'codex', claude: 'claude', gemini: 'antigravity', antigravity: 'antigravity' };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// MONO_MODEL_PROFILES_FILE keeps the pack's tests away from the owner's file.
export const profilesFile = () => process.env.MONO_MODEL_PROFILES_FILE || path.join(stateRoot(), 'model-profiles.json');
// The launches that take the profile.
export const takesProfile = role => /^stage-/u.test(role) ||
  ['scout', 'idea-helper', 'second-voice', 'qa', 'worker-default', 'worker-complex', 'code-review', 'code-review-checker'].includes(role);

function readProfiles() {
  let data;
  try { data = JSON.parse(fs.readFileSync(profilesFile(), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { active: null, previous: null, profiles: {} };
    throw new Error(error instanceof SyntaxError ? 'файл повреждён, это не JSON' : `файл не читается (${error.code})`);
  }
  if (!object(data) || !object(data.profiles)) throw new Error('незнакомый формат файла');
  return data;
}
// What is wrong with one role's entry; null when it has the shape of a product override.
function entryProblem(role, entry) {
  if (!object(entry)) return 'это не объект';
  for (const [key, value] of Object.entries(entry)) {
    if (!['engine', 'transport', 'model', 'effort', 'provider'].includes(key)) return `неизвестное поле ${key}`;
    if (key === 'provider' ? !object(value) : typeof value !== 'string' || !value.trim()) return `неверное значение ${key}`;
    if (key === 'transport' && !Object.hasOwn(TRANSPORT_ENGINES, value)) return `неизвестный transport ${value}`;
  }
  if (entry.provider) {
    // The launch's own rule; without an engine in the entry the product decides it, so any family may fit.
    const engine = entryEngine(entry), problems = [];
    for (const name of engine ? [engine] : ['claude', 'codex', 'antigravity'])
      try { providerFor(entry.provider, name, role); return null; } catch (error) { problems.push(error.message.replace(/^models: /u, '')); }
    return problems[0];
  }
  return null;
}
function rolesOf(data, name) {
  const profile = Object.hasOwn(data.profiles, name) ? data.profiles[name] : null;
  if (!object(profile) || !object(profile.roles)) throw new Error(`профиля «${name}» нет в profiles или у него нет объекта roles`);
  return profile.roles;
}

// The active profile's roles; `problem` is one line for the output, and the launch goes on with ordinary settings.
export function activeProfile() {
  let name = null, roles = {}, reason = null;
  try {
    const data = readProfiles();
    if (data.active != null) {
      const entries = Object.entries(rolesOf(data, data.active));
      name = data.active;
      roles = Object.fromEntries(entries.filter(([role, entry]) => !entryProblem(role, entry)));
      const bad = entries.map(([role, entry]) => [role, entryProblem(role, entry)]).filter(([, problem]) => problem);
      if (bad.length) reason = `пропущены роли ${bad.map(([role, problem]) => `${role} (${problem})`).join(', ')}`;
    }
  } catch (error) { reason = error.message; }
  return { name, roles, problem: reason && `Личный профиль моделей: ${reason}. ${name ? 'Для них' : 'Сейчас'} действуют обычные настройки (${profilesFile()})` };
}

// The engine an entry names: its own, or the one of an alias or a model name that belongs to one family only.
function entryEngine({ engine, transport, model } = {}) {
  if (transport !== undefined) return TRANSPORT_ENGINES[transport];
  if (engine !== undefined) return engine;
  const { aliases, families, claudeModels, antigravityModels } = packDefaults().models;
  if (typeof model !== 'string') return undefined;
  if (Object.hasOwn(aliases, model)) return families[aliases[model]];
  if (/^gpt-/u.test(model)) return 'codex';
  if (/^claude-.+$/u.test(model) || SHORT_CLAUDE_MODEL.test(model) || Object.hasOwn(claudeModels, model)) return 'claude';
  if (/^gemini-/u.test(model) || Object.hasOwn(antigravityModels, model)) return 'antigravity';
  return undefined;
}

// The product's own settings of a worker role as its launch uses them: a pinned transport of another family than the
// role's default runs that family, and the ordinary Claude worker takes the legacy `worker-claude` fields.
export function productWorker(config, role, { packRoot, transport = config.orchestration?.transport } = {}) {
  const own = config.models?.roles?.[role] ?? {}, engine = TRANSPORT_ENGINES[transport];
  if (!engine || ['model', 'engine', 'transport'].some(field => own[field] !== undefined)) return own;
  try { if (roleRoute(role, roleScope(config, role, packDefaults(packRoot).models), { packRoot }).engine === engine) return own; } catch { return own; }
  const { transport: _transport, ...legacy } = (role === 'worker-default' && engine === 'claude' && config.models?.roles?.['worker-claude']) || {};
  return { ...legacy, ...own, engine };
}

// Lays one role of the profile over the product's config. `sources` names only the fields the profile decided;
// every other field keeps the product's own source. Nothing to lay returns the same config object.
export function withProfile(config, role, { host, packRoot, active = activeProfile(), transport = config.orchestration?.transport }) {
  if (!takesProfile(role) || !Object.hasOwn(active.roles, role)) return { config, sources: {} };
  const { transport: _transport, ...entry } = active.roles[role];
  const engine = entryEngine(active.roles[role]);
  const worker = /^worker-/u.test(role);
  const product = worker ? productWorker(config, role, { packRoot, transport }) : config.models?.roles?.[role] ?? {};
  // A worker runs on the product's pinned transport, whatever family its role would resolve to.
  let productEngine = worker ? TRANSPORT_ENGINES[transport] : undefined;
  try { productEngine ??= roleRoute(role, roleScope(config, role, packDefaults(packRoot).models), { host, packRoot }).engine; } catch { /* the launch names the reason */ }
  // Another family drops the product's engine, transport, model, provider and effort.
  const switched = engine !== undefined && engine !== productEngine;
  const next = switched ? { ...entry, engine } : { ...product, ...entry };
  // An engine without a model means that family's standard model, not the product's or a legacy role's one.
  const standard = engine !== undefined && entry.model === undefined;
  if (standard) {
    const { roles, families } = packDefaults(packRoot).models;
    const model = roles[role]?.[Object.keys(families).find(name => families[name] === engine)]?.model;
    if (model) next.model = model;
  }
  if (!switched && product.transport !== undefined) delete next.engine;
  else if (engine !== undefined) next.engine = engine;
  const source = named => named ? 'profile' : switched ? 'pack' : undefined;
  const sources = { engine: source(engine !== undefined), model: standard ? 'pack' : source(entry.model !== undefined),
    effort: source(entry.effort !== undefined), provider: source(entry.provider !== undefined) };
  return { sources: Object.fromEntries(Object.entries(sources).filter(([, value]) => value)),
    config: { ...config, models: { ...config.models, roles: { ...config.models?.roles, [role]: next } } } };
}

let warned = false;
// The active profile for a launch; a broken file is reported once per process on stderr.
export function launchProfile() {
  const active = activeProfile();
  if (active.problem && !warned) { warned = true; console.error(active.problem); }
  return active;
}
// The config a launch resolves its role from. `active` replaces the live profile with an attempt's own record.
export const launchConfig = (config, role, { active = launchProfile(), ...options }) => withProfile(config, role, { ...options, active }).config;

// MONO-822: the profile's entries a new worker attempt records as `modelRoutes.personalRoles`; undefined when none apply.
export function attemptPersonalRoles(role, active = launchProfile()) {
  const { roles } = active;
  const used = [role === 'worker-complex' ? role : 'worker-default', 'code-review', 'code-review-checker', 'qa'].filter(name => Object.hasOwn(roles, name));
  return used.length ? Object.fromEntries(used.map(name => [name, roles[name]])) : undefined;
}

// MONO-1246: engines whose subscription limit is spent, as `dispatch.mjs --exhausted` names them, in the order a spare is taken.
// MONO-1259: `codex@<ISO time>` names the reset too, and after it the engine is free again; the ready commands carry it.
const SPARE_ORDER = ['claude', 'codex', 'antigravity'];
export function exhaustedEngines(value, now = Date.now()) {
  const engines = String(value).split(',').map(item => item.trim().split('@'));
  if (engines.some(([name, reset]) => !SPARE_ORDER.includes(name) || (reset !== undefined && Number.isNaN(Date.parse(reset)))))
    throw new Error(`--exhausted takes ${SPARE_ORDER.join(', ')}, comma-separated, each with an optional @<ISO reset time>`);
  return SPARE_ORDER.filter(name => engines.some(([engine, reset]) => engine === name && !(Date.parse(reset) <= now)));
}
export const allExhausted = exhausted => SPARE_ORDER.every(name => exhausted.includes(name));
// Moves this attempt's roles off the exhausted engines; `engines` names the engine every role runs on now. The worker
// prefers an engine without this task's review, review and QA one without the worker. A replaced role takes the
// standard model of its new engine. QA has no Antigravity route: with no other engine left it stays (`qaWaits`).
export function spareRoles(personalRoles, { exhausted, workerRole, engines }) {
  const roles = { ...personalRoles }, reviewers = ['code-review', 'code-review-checker'];
  const free = SPARE_ORDER.filter(name => !exhausted.includes(name));
  const move = (role, avoid, candidates = free) => {
    if (!exhausted.includes(engines[role])) return engines[role];
    const engine = candidates.find(name => !avoid.includes(name)) ?? candidates[0];
    if (engine) roles[role] = { engine };
    return engine;
  };
  const worker = move(workerRole, [engines['code-review']]); // the checker's pass is off (MONO-1101)
  for (const role of reviewers) move(role, [worker]);
  const qa = move('qa', [worker], free.filter(name => name !== 'antigravity'));
  return { personalRoles: Object.keys(roles).length ? roles : undefined, qaWaits: qa === undefined };
}

// `checkRoles` is off for the commands that only switch or remove: a wrong role must not keep its profile on.
function change(edit, { checkRoles = true } = {}) {
  const file = profilesFile();
  return withLockSync(file + '.lock', () => {
    let data;
    try {
      data = readProfiles();
      // A damaged file is the owner's to repair: nothing in it is written over.
      if (data.active != null) rolesOf(data, data.active);
      for (const name of Object.keys(data.profiles)) for (const [role, entry] of Object.entries(rolesOf(data, name))) {
        const problem = checkRoles && entryProblem(role, entry);
        if (problem) throw new Error(`Исправьте в файле роль ${role} профиля «${name}»: ${problem}`);
      }
      for (const key of ['active', 'previous']) if (!Object.hasOwn(data.profiles, data[key])) data[key] = null;
      edit(data);
    } catch (error) { throw new Error(`${error.message}. Ничего не записано (${file})`); }
    writeFileAtomic(file, data);
  }, { reclaimDead: true });
}
function activate(data, name) {
  if (data.active === name) return;
  data.previous = data.active;
  data.active = name;
}

function editRoles(data, command, options) {
  const { roles: known } = packDefaults().models;
  const names = options.role?.split(',') ?? [];
  const allowed = Object.keys(known).filter(takesProfile);
  const unknown = names.filter(role => !allowed.includes(role));
  if (!names.length || unknown.length) throw new Error(`Укажите --role из списка: ${allowed.join(', ')}`);
  const { model, effort } = options;
  const engine = options.engine === undefined ? entryEngine({ model }) : ENGINE_WORDS[options.engine.toLowerCase()];
  if ((model ?? options.engine) !== undefined && !engine)
    throw new Error(`Непонятно, чья это модель: ${model ?? options.engine}. Добавьте --engine gpt, claude или antigravity`);
  if (command === 'set' && !engine && effort === undefined) throw new Error('Укажите --model, --engine или --effort');
  // A new «й» typed as two characters is the same name.
  const name = (options.profile ?? data.active ?? FIRST_PROFILE).normalize('NFC');
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(name)) throw new Error('Имя профиля: буквы, цифры, пробел, точка, дефис');
  if (command === 'set' && !Object.hasOwn(data.profiles, name)) data.profiles[name] = { roles: {} };
  const roles = rolesOf(data, name);
  for (const role of names) {
    if (command === 'unset') { delete roles[role]; continue; }
    const old = roles[role] ?? {};
    // Only another engine drops the fields tied to the old one.
    const kept = engine && engine !== entryEngine(old) ? old.effort === undefined ? {} : { effort: old.effort } : old;
    roles[role] = { ...kept, ...(engine && !kept.transport && { engine }), ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
    const problem = entryProblem(role, roles[role]);
    if (problem) throw new Error(`Роль ${role}: ${problem}`);
  }
  if (command === 'set' && options.profile === undefined) activate(data, name);
}

function roleSource(view) {
  if (!view || view.error) return null;
  const sources = new Set([view.family?.source, view.model?.source, view.effort?.source, view.provider?.source].filter(Boolean));
  if (sources.has('profile') && sources.has('product')) return 'из личного профиля и настроек продукта';
  if (sources.has('profile')) return 'из личного профиля';
  if (sources.has('product')) return 'закреплено продуктом';
  return 'следует за паком';
}

function problemFromProfile(entry, problem) {
  if (!entry) return false;
  if (/противоречит orchestration\.transport|unsupported managed worker role\/transport/u.test(problem)) return false;
  if (/только по подписке|native subscription|native .* route|\bprovider\b/u.test(problem)) return entry.provider !== undefined;
  if (/unsupported effort/u.test(problem)) return entry.effort !== undefined;
  if (/unsupported engine\/transport/u.test(problem)) return entry.engine !== undefined || entry.transport !== undefined;
  return entry.model !== undefined || entry.engine !== undefined || entry.transport !== undefined;
}

function problemRole(problem, unknownRoles = []) {
  const unknown = /(?:^|:\s)models:\sunknown roles?:?\s+(.+)$/u.exec(problem);
  if (unknown) return unknown[1];
  const match = /(?:^|:\s)models:\s(?:role\s+)?([^\s:]+):/u.exec(problem)
    ?? /(?:^|:\s)models:\s(?:role\s+)?([^\s:.]+)(?:\.| )/u.exec(problem)
    ?? /^([a-z0-9-]+)\s\(/u.exec(problem);
  return match && (Object.hasOwn(packDefaults().models.roles, match[1]) || unknownRoles.includes(match[1])) ? match[1] : null;
}

function problemHint(role, route, problem, entry) {
  const fromProfile = problemFromProfile(entry, problem);
  const unset = `unset --role ${role}`;
  if ((route?.engine === 'antigravity' && /^(opus|sonnet|haiku)/u.test(route.model ?? '')) ||
      /\((?:opus|sonnet|haiku)\): модель другой семьи, выбран Antigravity/u.test(problem)) {
    return fromProfile
      ? `Antigravity не принимает короткие имена Claude; укажите полное имя Claude через \`set --role ${role} --engine antigravity --model <claude-…>\`, модель Gemini или уберите переопределение (\`${unset}\`)`
      : `Antigravity не принимает короткие имена Claude; в настройках продукта укажите для \`${role}\` полное имя Claude, модель Gemini или уберите переопределение`;
  }
  if (/только короткое имя/u.test(problem)) {
    return fromProfile
      ? `укажите короткое имя (\`set --role ${role} --model opus|sonnet|haiku|fable\`) или уберите переопределение (\`${unset}\`)`
      : `в настройках продукта укажите для \`${role}\` короткое имя (\`opus\`, \`sonnet\`, \`haiku\`, \`fable\`) или уберите переопределение`;
  }
  if (/только по подписке|requires the native subscription|requires a native .* route/u.test(problem)) {
    return fromProfile
      ? `уберите поле \`provider\` для \`${role}\` в личном профиле (${profilesFile()}) или сбросьте роль (\`${unset}\`)`
      : `уберите поле \`provider\` для \`${role}\` в настройках продукта${/только по подписке/u.test(problem) ? ' или запускайте вне Workbench' : ''}`;
  }
  if (/противоречит orchestration\.transport/u.test(problem)) {
    return `в настройках продукта согласуйте \`orchestration.transport\` с семьёй \`${role}\` или уберите \`orchestration.transport\`, чтобы транспорт выбирался по роли`;
  }
  if (/unsupported managed worker role\/transport/u.test(problem)) {
    return 'в настройках продукта укажите для `orchestration.transport` один из поддерживаемых транспортов (`codex-cli`, `claude-cli`, `agy-cli`) или уберите это поле';
  }
  if (/unsupported engine\/transport/u.test(problem)) {
    if (/engine: "codex"/u.test(problem)) {
      return fromProfile
        ? `замените \`engine\` для \`${role}\` на \`codex\` в личном профиле (${profilesFile()}) или задайте роль командой \`set --role ${role} --engine gpt\``
        : `замените в настройках продукта \`"engine": "gpt"\` на \`"engine": "codex"\` для роли \`${role}\``;
    }
    return fromProfile
      ? `укажите поддерживаемый движок (\`claude\`, \`codex\` или \`antigravity\`) для \`${role}\` в личном профиле или сбросьте роль (\`${unset}\`)`
      : `укажите в настройках продукта для \`${role}\` поддерживаемый \`engine\` (\`claude\`, \`codex\` или \`antigravity\`)`;
  }
  if (/модель другой семьи|does not run on engine/u.test(problem)) {
    return fromProfile
      ? `подберите модель и движок одной семьи через \`set --role ${role} --engine <claude|gpt|antigravity> --model <модель>\` или уберите переопределение (\`${unset}\`)`
      : `в настройках продукта задайте для \`${role}\` модель и \`engine\` одной семьи (\`claude\`, \`codex\` или \`antigravity\`) либо уберите лишнее поле`;
  }
  if (/unsupported effort/u.test(problem)) {
    return fromProfile
      ? `укажите допустимую глубину через \`set --role ${role} --effort low|medium|high|xhigh\` или сбросьте роль (\`${unset}\`)`
      : `укажите в настройках продукта допустимое значение \`effort\` для \`${role}\``;
  }
  if (/names the .* family; engine .* is another family/u.test(problem)) {
    return fromProfile
      ? `уберите конфликтующий \`engine\` или замените псевдоним через \`set --role ${role} ...\` (либо \`${unset}\`)`
      : `в настройках продукта уберите конфликтующий \`engine\` у \`${role}\` или используйте псевдоним его семьи`;
  }
  if (/no known review family/u.test(problem)) {
    return fromProfile
      ? `укажите модель GPT, Claude или Gemini через \`set --role ${role} --model <модель>\` или сбросьте роль (\`${unset}\`)`
      : `в настройках продукта укажите для \`${role}\` модель GPT, Claude или Gemini`;
  }
  return fromProfile
    ? `исправьте запись \`${role}\` в личном профиле (${profilesFile()}) или сбросьте её (\`${unset}\`)`
    : `исправьте запись \`${role}\` в настройках продукта и перепроверьте через \`settings-show.mjs\``;
}

async function report(roles, options, active, { show = false } = {}) {
  const { launchView } = await import('./agent-launch.mjs');
  const { HOST_LABELS, ROLE_LABELS, settingsView } = await import('./settings-show.mjs');
  const { hostKind, chatHost } = await import('./workbench-host.mjs');
  const host = options.host ?? chatHost() ?? 'codex';
  const workbench = hostKind() === 'workbench';
  const local = path.resolve(options.config ?? configFile('.')), file = options.config || fs.existsSync(local) ? local : undefined;
  if (show) console.log(`Среда: ${workbench ? `Workbench (${HOST_LABELS[host] ?? host})` : (HOST_LABELS[host] ?? host)}`);
  let view = null;
  if (roles.some(takesProfile)) {
    try { view = settingsView({ ...(file ? { file } : { config: {}, choices: null }), profile: active }); }
    catch (error) {
      if (show) throw error;
      console.log(`Предупреждение: показать модели не удалось — не прочитались настройки продукта${file ? ` (${file})` : ''}: ${error.message}`);
      return;
    }
  }
  const label = role => ROLE_LABELS[role] ?? role;
  const unknownRoles = (view?.errors ?? []).map(error => /^models: unknown role (.+)$/u.exec(error)?.[1]).filter(Boolean);
  const productBroken = role => (view?.errors ?? []).some(error =>
    error.startsWith(`models: ${host} ${role}: `) ||
    (/^models: /u.test(error) && !/^models: (?:claude-code|codex|antigravity) /u.test(error) && !/^models: unknown role /u.test(error)));
  const lines = [], blocked = [];
  for (const role of roles.filter(takesProfile)) {
    const { route, problem } = await launchView({ role, host, file, workbench });
    if (problem) {
      const named = problemRole(problem, unknownRoles);
      const target = named ?? role;
      const fromUnknown = unknownRoles.includes(target) || /(?:^|:\s)models:\sunknown roles?\b/u.test(problem);
      const entry = fromUnknown || (!named && productBroken(role)) ? undefined
        : wholeConfigRole(role)
          ? (target !== 'qa' ? attemptPersonalRoles(role, active)?.[target] : undefined)
          : (target === role ? active.roles[target] : undefined);
      const hint = problemHint(target, route, problem, entry);
      blocked.push(`- ${label(role)}: ${redactError(problem.replace(/\.+$/u, ''))}. Что исправить: ${hint}`);
    } else {
      const source = roleSource(view?.roles?.[role]?.[host]);
      // Claude and Antigravity both run Claude models, so the name alone does not say where.
      lines.push(`- ${label(role)}: ${route.model}${/^claude-/u.test(route.model) ? ` в ${route.engine === 'antigravity' ? 'Antigravity' : 'Claude'}` : ''}, глубина ${route.effort}${source ? `, ${source}` : ''}`);
    }
  }
  if (lines.length) console.log(['Действует на новые запуски:', ...lines].join('\n'));
  if (blocked.length) console.log([`Здесь (${workbench ? 'Workbench' : host}) не запустятся:`, ...blocked].join('\n'));
  const saved = roles.filter(role => !takesProfile(role) && Object.hasOwn(active.roles, role)).map(label);
  if (saved.length) console.log(`Сохранено, но не действует: ${saved.join(', ')}`);
}

async function main([command, ...args]) {
  const { values: options } = parseArgs({ args, options: Object.fromEntries(
    ['profile', 'role', 'model', 'engine', 'effort', 'host', 'config'].map(name => [name, { type: 'string' }])) });
  const before = activeProfile();
  if (command === 'set' || command === 'unset') change(data => editRoles(data, command, options), { checkRoles: command === 'set' });
  else if (command === 'on') change(data => {
    const name = options.profile?.normalize('NFC');
    if (!name) throw new Error('Укажите --profile');
    rolesOf(data, name);
    activate(data, name);
  });
  else if (command === 'off') change(data => activate(data, null), { checkRoles: false });
  else if (command === 'back') change(data => {
    if (data.active === null && data.previous === null) throw new Error('Возвращать нечего: профиль ещё не включали');
    activate(data, data.previous);
  }, { checkRoles: false });
  else if (command !== 'show') throw new Error('Usage: model-profiles.mjs show | set --role ROLE[,ROLE] [--model M] [--engine gpt|claude|antigravity] [--effort E] [--profile NAME]\n' +
    '  | unset --role ROLE[,ROLE] [--profile NAME] | on --profile NAME | off | back   [--host claude-code|codex|antigravity] [--config FILE]');
  const active = activeProfile();
  if (active.problem) { warned = true; console.log(active.problem); }
  console.log(active.name ? `Включён профиль «${active.name}»` : 'Личный профиль не включён, действуют обычные настройки');
  if (command === 'show') try { console.log('Профили: ' + (Object.keys(readProfiles().profiles).join(', ') || 'нет')); } catch { /* named above */ }
  const packRoles = Object.keys(packDefaults().models.roles).filter(takesProfile);
  const roles = command === 'show'
    ? [...new Set([...packRoles, ...Object.keys(active.roles)])]
    : [...new Set([...Object.keys(before.roles), ...Object.keys(active.roles)])]
        .filter(role => JSON.stringify(before.roles[role]) !== JSON.stringify(active.roles[role]));
  if (options.profile && options.profile.normalize('NFC') !== active.name) console.log(`Профиль «${options.profile}» сохранён, но не включён`);
  await report(roles, options, active, { show: command === 'show' });
  if (roles.length && command !== 'show') console.log('Начатые задачи доживают на своих моделях');
}

// runtime.mjs imports this module, so its isMain is not ready here; the command runs after this top level, as in settings.mjs.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)))
  setImmediate(() => main(process.argv.slice(2)).catch(error => { console.error(redactError(error.message)); process.exitCode = 1; }));

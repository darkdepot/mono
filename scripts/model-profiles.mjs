// MONO-819: the owner's personal model profiles on this computer. The active profile is laid over the product's
// settings last, one launched role at a time, so a role that cannot run here leaves the others alone.
// Product settings checks and the Workbench build never read it.
// CLI `mono models` lives in native/mono_cli/models.blood and native/mono_settings/profiles.blood; this module
// keeps the read-only library helpers for the remaining JS readers.
import fs from 'node:fs';
import path from 'node:path';
import { packDefaults, roleRoute, roleScope, TRANSPORT_ENGINES } from './settings.mjs';
import { providerFor, SHORT_CLAUDE_MODEL, stateRoot } from './runtime.mjs';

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
  const { aliases, families } = packDefaults().models;
  if (typeof model !== 'string') return undefined;
  if (Object.hasOwn(aliases, model)) return families[aliases[model]];
  if (/^gpt-/u.test(model)) return 'codex';
  if (/^claude-.+$/u.test(model) || SHORT_CLAUDE_MODEL.test(model)) return 'claude';
  if (/^gemini-/u.test(model)) return 'antigravity';
  return undefined;
}

// The product's own settings of a worker role as its launch uses them: a pinned transport of another family than the
// role's default runs that family, and the ordinary Claude worker takes the legacy `worker-claude` fields.
export function productWorker(config, role, { packRoot, transport = null } = {}) {
  const own = config.models?.roles?.[role] ?? {}, engine = TRANSPORT_ENGINES[transport];
  if (!engine || ['model', 'engine', 'transport'].some(field => own[field] !== undefined)) return own;
  try { if (roleRoute(role, roleScope(config, role, packDefaults(packRoot).models), { packRoot }).engine === engine) return own; } catch { return own; }
  const { transport: _transport, ...legacy } = (role === 'worker-default' && engine === 'claude' && config.models?.roles?.['worker-claude']) || {};
  return { ...legacy, ...own, engine };
}

// Lays one role of the profile over the product's config. `sources` names only the fields the profile decided;
// every other field keeps the product's own source. Nothing to lay returns the same config object.
export function withProfile(config, role, { host, packRoot, active = activeProfile(), transport = null }) {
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

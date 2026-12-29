import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { agentRoute } from './agent-launch.mjs';
import { isNativeRoute } from './login-preflight.mjs';
import { digest, isMain } from './runtime.mjs';
import { DEFAULT_CONNECTORS, validProfile } from './workbench-profiles.mjs';
import { checkSettings } from './workbench-products.mjs';
import { configFile, productId, readSettings } from './settings.mjs';

const pack = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(pack, file), 'utf8');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export const PLUGIN_SCOUT_KINDS = Object.freeze({ 'mono:linear-scout': 'linear', 'mono:code-scout': 'code', 'mono:web-scout': 'web' });
export const PLUGIN_SCOUTS = Object.freeze(Object.keys(PLUGIN_SCOUT_KINDS));
export const PLUGIN_STAGE_IDS = Object.freeze(['idea', 'research', 'discovery', 'design', 'tech-evaluation', 'handoff']);
export const PLUGIN_WORKBENCH_ROLES = Object.freeze({
  idea: 'stage-idea',
  research: 'stage-research',
  discovery: 'stage-discovery',
  design: 'stage-design',
  'tech-evaluation': 'stage-tech-evaluation',
  handoff: 'stage-handoff',
  issue: 'stage-handoff',
  qa: 'qa',
});
export const PLUGIN_ROLES = Object.freeze({
  ...Object.fromEntries(Object.entries(PLUGIN_WORKBENCH_ROLES).map(([id, role]) => ['mono:' + id, { id, role, file: `agents/${id}.md` }])),
  ...Object.fromEntries(Object.entries(PLUGIN_SCOUT_KINDS).map(([name, kind]) => [name, { id: kind + '-scout', role: 'scout', kind, file: `agents/${kind}-scout.md` }])),
});
export const isPluginRole = name => typeof name === 'string' && Object.hasOwn(PLUGIN_ROLES, name);

const routeRoles = ['stage-idea', 'stage-research', 'stage-discovery', 'stage-design', 'stage-tech-evaluation', 'stage-handoff', 'scout', 'qa'];

export function normalizeRevokedRights(revokedRights = []) {
  if (!Array.isArray(revokedRights)) throw new Error('Workbench: неверный список отозванных прав');
  const out = [...new Set(revokedRights)].sort();
  for (const item of out) {
    if (typeof item !== 'string' || !/^[a-z-]+:[A-Za-z0-9_]+$/u.test(item)) {
      throw new Error('Workbench: неверный формат отозванного права ' + item);
    }
  }
  return out;
}

export const rolePrefix = (product, fingerprint) => 'mono-' + product + '-wb-' + fingerprint.slice(0, 20) + '-';

// A stage on another program opens as its own Workbench session (agent-launch.mjs stage). A standalone issue borrows
// the handoff role but is no project stage, so it stays on Claude. A scout runs as a process of its program.
const notNative = (role, route, stage = role.startsWith('stage-') || role === 'scout') => isNativeRoute(route) && (route.engine === 'claude' || stage) ? null
  : `${role}: Workbench requires a native ${stage ? '' : 'Claude '}route. Select a subscription without a custom endpoint or key.`;
// The role's model now, from the live settings and the personal profile, not the one recorded at install.
export function currentRoute(bundle, role, profile, id) {
  const route = agentRoute({ role, host: 'claude-code', file: configFile(bundle.productRoot), profile });
  const reason = notNative(role, route, id === 'issue' ? false : undefined);
  if (reason) throw new Error(reason);
  return route;
}

// productRoot is the caller's trusted checkout. Shared plugin roles live in agents/*.md;
// nothing is written to ~/.claude*/agents.
export function buildWorkbenchRoles({ productRoot, profile, hookRoot, binding, mode = 'work', connectors = DEFAULT_CONNECTORS, revokedRights = [] }) {
  if (!path.isAbsolute(productRoot) || !path.isAbsolute(hookRoot) || /[\0\r\n]/u.test(hookRoot)) {
    throw new Error('Workbench requires absolute product and hook roots');
  }
  const revoked = normalizeRevokedRights(revokedRights);
  if (mode === 'work' && revoked.length > 0) {
    throw new Error('Workbench: рабочий корень не принимает отзыв прав кандидата');
  }
  productRoot = fs.realpathSync(productRoot);
  const { raw, merged } = readSettings({ file: configFile(productRoot) });
  const product = productId(raw);
  if (binding?.productRoot !== productRoot) throw new Error('Workbench: не совпал корень регистрации');
  checkSettings(binding, raw, mode);
  const known = Object.keys(DEFAULT_CONNECTORS);
  if (!validProfile(profile) || mode !== 'work' ||
      Object.keys(connectors ?? {}).sort().join() !== [...known].sort().join() ||
      !known.every(key => typeof connectors[key] === 'string' && /^[\w-]+$/u.test(connectors[key]))) {
    throw new Error('Unknown Workbench profile or mode');
  }
  const agentFiles = Object.fromEntries(Object.values(PLUGIN_ROLES).map(entry => [entry.file, sha256(read(entry.file))]));
  const workRights = { handoff: { revokedRights: [...revoked] } };
  const routes = {};
  const routeErrors = {};
  const warnings = [];
  if (typeof binding.teamName === 'string' && binding.teamName.trim() &&
      typeof raw.linearTeam === 'string' && raw.linearTeam.trim() &&
      binding.teamName !== raw.linearTeam) {
    warnings.push({
      product,
      role: 'linearTeam',
      reason: `имя команды в настройках (${raw.linearTeam}) отличается от списка продуктов (${binding.teamName}); привязка идёт по UUID`,
    });
  }
  for (const role of routeRoles) {
    const route = agentRoute({ role, host: 'claude-code' }, merged);
    const reason = notNative(role, route);
    if (reason) {
      routeErrors[role] = reason;
      warnings.push({ product, role, reason });
      continue;
    }
    routes[role] = route;
  }
  const identity = {
    product, productRoot, binding, profile, connectors: { ...connectors }, mode,
    ...(revoked.length ? { revokedRights: revoked } : {}),
    version: read('VERSION').trim(), rulesVersion: 6,
  };
  const checks = ['linear-tools', 'workbench-products', 'workbench-profiles', 'workbench-publication', 'workbench-log', 'workbench-host', 'workbench-linear', 'agent-launch', 'qa-publication', 'qa-claude-verification']
    .map(name => sha256(read('scripts/' + name + '.mjs')));
  const fingerprint = digest({ ...identity, hookRoot, checks, agentFiles, workRights,
    renderer: sha256(fs.readFileSync(import.meta.filename)) });

  const roles = {};
  for (const [id, role] of Object.entries(PLUGIN_WORKBENCH_ROLES)) {
    const { model = null, effort = null } = routes[role] ?? {};
    roles[id] = {
      name: 'mono:' + id,
      role,
      model,
      effort,
      helpers: PLUGIN_STAGE_IDS.includes(id) ? [...PLUGIN_SCOUTS] : [],
      plugin: true,
      file: path.join(pack, 'agents', id + '.md'),
    };
  }
  const summary = { stages: [...PLUGIN_STAGE_IDS], roleCount: Object.keys(roles).length, linear: 'mcp__linear__' };
  return {
    ...identity, fingerprint, summary, workRights, hook: null, roles,
    ...(warnings.length ? { warnings } : {}),
    ...(Object.keys(routeErrors).length ? { routeErrors } : {}),
  };
}

export function selectWorkbenchRole(bundle, requestedRole) {
  if (!Object.hasOwn(bundle.roles, requestedRole)) throw new Error('неизвестная роль');
  const role = bundle.roles[requestedRole];
  const { model, effort } = currentRoute(bundle, role.role, undefined, requestedRole);
  return { id: requestedRole, role: { ...role, model, effort } };
}

// Legacy file-based role verification (used only when verifying/rolling back older releases).
export function checkWorkbenchRole(bundle, name, bytes) {
  const expected = Object.values(bundle.roles).find(role => role.name === name);
  const expectedSha = expected && (expected.sha256 ?? (expected.bytes !== undefined ? sha256(expected.bytes) : null));
  if (!expected || !expectedSha || sha256(bytes) !== expectedSha) {
    throw new Error(`Workbench: ${name} не совпадает со сборкой. Пересоберите роль и примите актуальную публикацию.`);
  }
  return expected;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    binding: { type: 'string' }, product: { type: 'string' }, profile: { type: 'string' }, hooks: { type: 'string' }, mode: { type: 'string' },
    connectors: { type: 'string' }, 'revoked-rights': { type: 'string' },
  } });
  const bundle = buildWorkbenchRoles({ binding: JSON.parse(values.binding), productRoot: values.product, profile: values.profile, hookRoot: values.hooks, mode: values.mode,
    ...(values.connectors ? { connectors: JSON.parse(values.connectors) } : {}),
    ...(values['revoked-rights'] ? { revokedRights: JSON.parse(values['revoked-rights']) } : {}) });
  console.log(JSON.stringify(bundle));
}

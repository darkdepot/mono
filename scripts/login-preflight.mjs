// MONO-516: the CLI logins an attempt's pinned roles will need, checked where they will run.
// A launch or resume refuses before the attempt is registered when one is logged out (or on an API key, not the
// subscription) after one refresh; the watcher re-checks hourly and reports a change once. Only login status is
// read, never a secret. The real probe is opt-in: the launch and watcher entry points call enableLoginProbe();
// MONO_LOGIN_PROBE_BIN replaces `claude` and `codex` with a fixture (and then no real refresh ever runs);
// MONO_CLAUDE_LOGIN_CHECK=off turns the real probe off.
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { packDefaults } from './settings.mjs';
import { ensureClaudeLogin, inWorkerSandbox, keychainService } from './claude-login.mjs';
import { codexModelProblem, readCodexModelCatalog } from './codex-review-tools.mjs';
import { resolveAgyModel } from './transports/agy-cli.mjs';

const PROFILE = {
  claude: ['CLAUDE_CONFIG_DIR', '.claude', 'Claude', 'claude /login'],
  codex: ['CODEX_HOME', '.codex', 'Codex', 'codex login'],
  antigravity: [null, '.gemini/antigravity-cli', 'Antigravity', 'agy login'],
};
const PROBE_ARGS = {
  claude: ['--safe-mode', '--setting-sources', '', 'auth', 'status', '--json'],
  codex: ['login', 'status'],
  antigravity: ['models'],
};
// The probe sees what a review role sees (scripts/code-review.mjs roleInvocation): never a provider key.
const PROBE_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SystemRoot', 'PATHEXT', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const PROBE_TIMEOUT_MS = 30 * 1000;
const shell = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

let probeEnabled = false;
export function enableLoginProbe() { probeEnabled = true; }
export const loginChecksOff = (env = process.env) => !env.MONO_LOGIN_PROBE_BIN && (!probeEnabled || env.MONO_CLAUDE_LOGIN_CHECK === 'off');

// One login store per target: Claude's keychain entry (the default and an explicit ~/.claude differ), Codex's home.
function storeKey(engine, env) {
  if (engine === 'claude') return `claude:${keychainService(env)}`;
  if (engine === 'antigravity') return `antigravity:${path.resolve(env.HOME || os.homedir(), '.gemini/antigravity-cli')}`;
  return `codex:${path.resolve(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'))}`;
}
function target(engine, env, uses) {
  const [variable, directory] = PROFILE[engine], custom = variable ? env[variable] || null : null;
  // The profile as resolved, printed exactly: the variable's own value, or the default directory.
  const profile = custom ?? path.join(env.HOME || os.homedir(), directory);
  return { key: storeKey(engine, env), engine, profile, custom, env, uses: [...uses] };
}

// Where each role runs: review roles in the collector (launcher env); the ship remark check in the worker,
// whose Claude transport keeps neither CLAUDE_CONFIG_DIR nor CODEX_HOME; the Claude worker itself likewise.
function loginProfiles(role, source, claudeWorker, localWorker = false) {
  if (!localWorker && role !== 'code-review-checker') return [[source, role]];
  const plain = { ...source }; delete plain.CLAUDE_CONFIG_DIR; delete plain.CODEX_HOME;
  if (localWorker) return [[plain, role]];
  return [[source, role], [claudeWorker ? plain : source, 'remark-check']];
}

export function loginTargets(modelRoutes, workerRole, source = process.env, transport = modelRoutes?.workerTransport) {
  const roles = modelRoutes?.roles ?? {}, worker = roles[workerRole];
  const claudeWorker = transport ? transport === 'claude-cli' : workerRole === 'worker-claude';
  const targets = new Map();
  const calls = [['code-review', roles['code-review']?.engine], ['code-review-checker', roles['code-review-checker']?.engine]];
  if (claudeWorker || (worker && native(worker))) calls.push([workerRole, claudeWorker ? 'claude' : worker.engine]);
  for (const [role, engine] of calls) {
    if (!PROFILE[engine]) continue;
    for (const [env, use] of loginProfiles(role, source, claudeWorker, claudeWorker && role === workerRole)) {
      const next = target(engine, env, [use]), known = targets.get(next.key);
      if (!known) targets.set(next.key, next); else if (!known.uses.includes(use)) known.uses.push(use);
    }
  }
  return [...targets.values()];
}

// true subscription login, 'api-key' logged in by an API key, false logged out, null unknown.
export async function probeLogin(engine, source) {
  const status = await probeLoginStatus(engine, source);
  return status === 'missing' ? null : status;
}

// Settings distinguish a missing executable from an inconclusive login check.
export function probeLoginStatus(engine, source, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    const env = Object.fromEntries(PROBE_ENV.filter(name => source[name] !== undefined).map(name => [name, source[name]]));
    if (source.MONO_LOGIN_PROBE_BIN && source.MONO_FAKE_LOGIN) env.MONO_FAKE_LOGIN = source.MONO_FAKE_LOGIN;
    let child, stdout = '', stderr = '', done = false;
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    const bin = source.MONO_LOGIN_PROBE_BIN || (engine === 'antigravity' ? 'agy' : engine);
    const detached = process.platform !== 'win32';
    try { child = spawn(bin, PROBE_ARGS[engine], { cwd: os.tmpdir(), env, detached, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { resolve(error.code === 'ENOENT' ? 'missing' : null); return; }
    const timer = setTimeout(() => {
      if (detached && Number.isSafeInteger(child.pid) && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
      finish(null);
    }, timeoutMs);
    child.stdout.on('data', data => { if (stdout.length < 64 * 1024) stdout += data; });
    child.stderr.on('data', data => { if (stderr.length < 64 * 1024) stderr += data; });
    child.once('error', error => finish(error.code === 'ENOENT' ? 'missing' : null));
    child.once('close', code => {
      if (engine === 'antigravity') {
        const combined = `${stdout}\n${stderr}`;
        if (/please sign in|not logged in/i.test(combined)) return finish(false);
        if (code !== 0) return finish(null);
        return finish(/\S/.test(stdout) ? true : null);
      }
      if (engine === 'codex') {
        const lines = `${stdout}\n${stderr}`.split(/\r?\n/).map(line => line.trim());
        if (lines.some(line => /^not logged in/i.test(line))) return finish(false);
        if (code !== 0) return finish(null);
        if (lines.some(line => /^Logged in using an API key/i.test(line))) return finish('api-key');
        return finish(lines.includes('Logged in using ChatGPT') ? true : null);
      }
      // The status is indented JSON on stdout; stderr diagnostics never decide it.
      let auth; try { auth = JSON.parse(stdout.trim()); } catch { return finish(/not logged in/i.test(stdout) ? false : null); }
      if (auth?.loggedIn === false) return finish(false);
      if (auth?.loggedIn !== true || code !== 0) return finish(null);
      finish(auth.authMethod === 'claude.ai' ? true : 'api-key');
    });
  });
}

const fixtureEnsure = async () => ({ status: 'unknown', reason: 'fixture probe' });
// ok | expiring (a refresh ran and did not renew) | expired | api-key | unknown. A Claude login gets the existing
// refresh at most once per check: early when it expires soon, forced when the CLI reports it logged out.
export async function checkLogin(target, { ensure, probe = probeLogin, now = Date.now } = {}) {
  const verdict = state => state === true ? 'ok' : state === false ? 'expired' : state === 'api-key' ? 'api-key' : 'unknown';
  if (target.engine !== 'claude') return verdict(await probe(target.engine, target.env));
  ensure ??= target.env.MONO_LOGIN_PROBE_BIN ? fixtureEnsure : ensureClaudeLogin;
  let refresh = await ensure({ env: target.env }), state = await probe('claude', target.env);
  if (state === false && !refresh.refreshRan) { refresh = await ensure({ force: true, env: target.env }); state = await probe('claude', target.env); }
  if (state === false || state === 'api-key') return verdict(state);
  if (Number.isFinite(refresh.expiresAt) && refresh.expiresAt <= now()) return 'expired';
  if (refresh.refreshRan && ['failed', 'fresh'].includes(refresh.status)) return 'expiring';
  return verdict(state);
}

export function loginAdvice(target, state = 'expired') {
  const [variable, , name, command] = PROFILE[target.engine];
  const run = target.custom ? `${variable}=${shell(target.custom)} ${command}` : variable ? `env -u ${variable} ${command}` : command;
  const need = state === 'api-key' ? `нужен вход по подписке, не по API-ключу: войди в ${name}` : `войди в ${name}`;
  return `${need} в профиле ${target.profile}: ${run} (нужен для ${target.uses.join(', ')})`;
}

// What the attempt records: each engine, its profile directory as the roles see it (null: the default) and its roles.
// The watcher rebuilds the probe environment from this record, never from its own profile variables.
export const loginRecord = ({ engine, profile, custom, uses }) => ({ engine, profile, configDir: custom, uses });
export function recordedTargets(records, source = process.env) {
  if (!Array.isArray(records)) return [];
  return records.filter(record => PROFILE[record?.engine]).map(record => {
    const env = { ...source }; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
    if (record.configDir && PROFILE[record.engine][0]) env[PROFILE[record.engine][0]] = record.configDir;
    return target(record.engine, env, record.uses ?? []);
  });
}

// Launch and resume: runs the probes and refreshes (outside any shared lock) and returns the record for the
// attempt plus the refusal, if any, which the caller throws under its lock before anything is registered.
export async function checkLogins(modelRoutes, workerRole, { env = process.env, transport, ...options } = {}) {
  const targets = loginTargets(modelRoutes, workerRole, env, transport), records = targets.map(loginRecord);
  if (loginChecksOff(env)) return { records, refusal: null };
  const refused = [];
  for (const item of targets) {
    const state = await checkLogin(item, options);
    if (['expired', 'api-key'].includes(state)) {
      const worker = item.uses.includes(workerRole) && modelRoutes?.roles?.[workerRole];
      refused.push(`${worker ? `${workerRole} (${worker.model}): ` : ''}${loginAdvice(item, state)}`);
    }
  }
  return { records, refusal: refused.length ? `login-expired: ${refused.join('; ')}; the attempt is not registered` : null };
}
export async function requireLogins(modelRoutes, workerRole, options = {}) {
  const { records, refusal } = await checkLogins(modelRoutes, workerRole, options);
  if (refusal) throw new Error(refusal);
  return records;
}

// Watcher: one report per login store and state change to expiring, expired or api-key; ok resets, unknown keeps.
export function loginWatch({ check = checkLogin, report = () => {} } = {}) {
  const last = new Map();
  return async targets => {
    for (const item of targets) {
      if (loginChecksOff(item.env)) continue;
      let state; try { state = await check(item); } catch { state = 'unknown'; }
      if (state === 'unknown' || state === last.get(item.key)) continue;
      last.set(item.key, state);
      if (state !== 'ok') { try { report(state === 'expiring' ? 'login-expiring' : 'login-expired', item, state); } catch {} }
    }
  };
}

// MONO-548 (U5): the pinned models are checked where they will run, before the attempt is registered, beside the logins.
// Codex: the bundled and signed-in catalog, with no model call or provider key. Claude: the pack's list
// in scripts/settings-defaults.json (models.claudeModels); the version of the
// installed Claude Code is not tracked, its refusal shows at the role's first run (runtime.mjs MODEL_CAUSE).
export function codexCatalog(env = process.env) {
  const probeEnv = Object.fromEntries(PROBE_ENV.filter(name => env[name] !== undefined).map(name => [name, env[name]]));
  return readCodexModelCatalog({ cwd: os.tmpdir(), env: probeEnv, bin: env.MONO_MODEL_CATALOG_BIN || 'codex' });
}
const native = route => route?.provider?.endpoint === null && route.credentialEnv === null &&
  ((route.engine === 'codex' && route.provider.id === 'openai') ||
   (route.engine === 'claude' && route.provider.id === 'anthropic') ||
   (route.engine === 'antigravity' && route.provider.id === 'google'));
export { native as isNativeRoute };
const efforts = route => route.effortByRisk ? [...new Set(Object.values(route.effortByRisk))] : [route.effort];

function catalogByProfile(read) {
  const catalogs = new Map();
  return source => {
    const key = storeKey('codex', source);
    if (!catalogs.has(key)) catalogs.set(key, read(source));
    return catalogs.get(key);
  };
}

function modelProblems(role, route, claudeModels, catalog, profiles, antigravityModels = {}) {
  if (route.engine === 'claude') {
    if (!Object.hasOwn(claudeModels, route.model)) return [`модель ${route.model} (${role}) неизвестна этой версии пака: проверь имя или обнови пак`];
    return efforts(route).filter(effort => !claudeModels[route.model].includes(effort))
      .map(effort => `глубина ${effort} модели ${route.model} (${role}) неизвестна этой версии пака: проверь имя или обнови пак`);
  }
  if (route.engine === 'antigravity') {
    let resolved;
    try { resolved = resolveAgyModel(route.model, route.effort, antigravityModels); }
    catch (error) { return [`${role} (${route.model}): ${error.message}`]; }
    if (!Object.hasOwn(antigravityModels, resolved.baseModel))
      return [`модель ${route.model} (${role}) неизвестна этой версии пака: проверь имя или обнови пак`];
    return efforts(route).filter(effort => !antigravityModels[resolved.baseModel].includes(effort))
      .map(effort => `глубина ${effort} модели ${route.model} (${role}) неизвестна этой версии пака: проверь имя или обнови пак`);
  }
  const sources = new Map(profiles.map(([source]) => [storeKey('codex', source), source]));
  return [...sources.values()].flatMap(source => {
    const codex = catalog(source);
    const profile = sources.size > 1 ? `, профиль ${target('codex', source, []).profile}` : '';
    return [...new Set(efforts(route).map(effort => codexModelProblem(codex, route.model, effort)).filter(Boolean))]
      .map(problem => `${role} (${route.model}${profile}): ${problem}`);
  });
}

export function checkModels(modelRoutes, { packRoot, env = process.env, catalog = codexCatalog, transport = modelRoutes?.workerTransport } = {}) {
  const routes = Object.entries(modelRoutes?.roles ?? {}).filter(([, route]) => native(route));
  const claude = routes.filter(([, route]) => route.engine === 'claude');
  const codex = routes.filter(([, route]) => route.engine === 'codex');
  const antigravity = routes.filter(([, route]) => route.engine === 'antigravity');
  const defaults = claude.length || antigravity.length ? packDefaults(packRoot).models : {};
  const known = claude.length ? defaults.claudeModels ?? {} : {};
  const knownAgy = antigravity.length ? defaults.antigravityModels ?? {} : {};
  const refused = [
    ...claude.flatMap(([role, route]) => modelProblems(role, route, known)),
    ...antigravity.flatMap(([role, route]) => modelProblems(role, route, known, null, [], knownAgy)),
  ];
  if (codex.length && (env.MONO_MODEL_CATALOG_BIN || (probeEnabled && !env.MONO_LOGIN_PROBE_BIN))) {
    const lookup = catalogByProfile(catalog);
    for (const [role, route] of codex) {
      refused.push(...modelProblems(role, route, known, lookup, loginProfiles(role, env, transport === 'claude-cli')));
    }
  }
  return { refusal: refused.length ? `model-unavailable: ${refused.join('; ')}; the attempt is not registered` : null };
}

// Settings and session startup share the launch profiles and reuse each login store's result.
export async function checkSettingsModels(routes, { packRoot, env = process.env, catalog = codexCatalog, login = probeLoginStatus, transport, claudeWorker = transport === 'claude-cli', launchHost } = {}) {
  const { claudeModels, antigravityModels = {} } = packDefaults(packRoot).models;
  const errors = [], warnings = [], pending = new Map();
  const lookup = catalogByProfile(catalog);
  for (const [role, route] of routes) {
    if (!['claude', 'codex', 'antigravity'].includes(route.engine)) continue; // Legacy reviewer engines keep their existing routes.
    const engine = route.engine, name = PROFILE[engine][2], label = `${role} (${route.model})`;
    if ((engine === 'claude' && (/^gpt-/u.test(route.model) || /^gemini-/u.test(route.model))) ||
        (engine === 'codex' && (Object.hasOwn(claudeModels, route.model) || /^claude-/u.test(route.model) || /^gemini-/u.test(route.model))) ||
        (engine === 'antigravity' && (/^gpt-/u.test(route.model) || Object.hasOwn(claudeModels, route.model) || /^claude-/u.test(route.model)))) {
      errors.push(`${label}: модель другой семьи, выбран ${name}`);
      continue;
    }
    if (!native(route)) {
      errors.push(`${label}: нужен вход по подписке, не по API-ключу`);
      continue;
    }
    const localWorker = engine === 'claude' && ['worker-default', 'worker-complex', 'worker-claude'].includes(role);
    const profiles = loginProfiles(role, env, claudeWorker, localWorker);
    const issues = modelProblems(role, route, claudeModels, lookup, profiles, antigravityModels);
    if (issues.length) { errors.push(...issues); continue; }
    for (const [source, use] of profiles) {
      const profile = target(engine, source, [use]);
      if (!pending.has(profile.key)) pending.set(profile.key, { result: login(engine, source), routes: new Map() });
      const selected = pending.get(profile.key).routes;
      if (!selected.has(label)) selected.set(label, profile);
    }
  }
  await Promise.all([...pending.values()].map(async ({ result, routes }) => {
    const state = await result;
    for (const [label, profile] of routes) {
      if (state === 'missing') errors.push(`${label}: ${PROFILE[profile.engine][2]} не установлен`);
      else if (profile.engine === 'claude' && launchHost === 'codex' && inWorkerSandbox(env) && (state === false || state === null))
        errors.push(`${label}: вход Claude не виден из песочницы Codex`);
      else if (state === null) warnings.push(`${label}: вход проверить не удалось`);
      else if (state !== true) errors.push(`${label}: ${loginAdvice(profile, state === false ? 'expired' : state)}`);
    }
  }));
  return { errors, warnings };
}

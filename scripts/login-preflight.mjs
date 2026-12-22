// Login target discovery and read-only status helpers.
// Pre-launch login gates, paid refreshes, and model allowlist refusals were removed (MONO-1081):
// Mono passes the configured model identifier to the host and lets the host surface login/model errors directly.
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { keychainService } from './claude-login.mjs';

const PROFILE = {
  claude: ['CLAUDE_CONFIG_DIR', '.claude', 'Claude', 'claude /login'],
  codex: ['CODEX_HOME', '.codex', 'Codex', 'codex login'],
  antigravity: [null, '.gemini/antigravity-cli', 'Antigravity', 'agy login'],
};
const PROBE_ARGS = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
  antigravity: ['models'],
};
const PROBE_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SystemRoot', 'PATHEXT', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const PROBE_TIMEOUT_MS = 30 * 1000;
const shell = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

let probeEnabled = false;
export function enableLoginProbe() { probeEnabled = true; }
export const loginChecksOff = (env = process.env) => !env.MONO_LOGIN_PROBE_BIN && (!probeEnabled || env.MONO_CLAUDE_LOGIN_CHECK === 'off');

function storeKey(engine, env) {
  if (engine === 'claude') return `claude:${keychainService(env)}`;
  if (engine === 'antigravity') return `antigravity:${path.resolve(env.HOME || os.homedir(), '.gemini/antigravity-cli')}`;
  return `codex:${path.resolve(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'))}`;
}
function target(engine, env, uses) {
  const [variable, directory] = PROFILE[engine], custom = variable ? env[variable] || null : null;
  const profile = custom ?? path.join(env.HOME || os.homedir(), directory);
  return { key: storeKey(engine, env), engine, profile, custom, env, uses: [...uses] };
}

function loginProfiles(role, source, claudeWorker, localWorker = false) {
  if (!localWorker && role !== 'code-review-checker') return [[source, role]];
  const plain = { ...source }; delete plain.CLAUDE_CONFIG_DIR; delete plain.CODEX_HOME;
  if (localWorker) return [[plain, role]];
  return [[source, role], [claudeWorker ? plain : source, 'remark-check']];
}

const native = route => route?.provider?.endpoint === null && route.credentialEnv === null &&
  ((route.engine === 'codex' && route.provider.id === 'openai') ||
   (route.engine === 'claude' && route.provider.id === 'anthropic') ||
   (route.engine === 'antigravity' && route.provider.id === 'google'));
export { native as isNativeRoute };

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

export async function probeLogin(engine, source) {
  const status = await probeLoginStatus(engine, source);
  return status === 'missing' ? null : status;
}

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
      let auth; try { auth = JSON.parse(stdout.trim()); } catch { return finish(/not logged in/i.test(stdout) ? false : null); }
      if (auth?.loggedIn === false) return finish(false);
      if (auth?.loggedIn !== true || code !== 0) return finish(null);
      finish(auth.authMethod === 'claude.ai' ? true : 'api-key');
    });
  });
}

export async function checkLogin(target, { probe = probeLogin } = {}) {
  const state = await probe(target.engine, target.env);
  return state === true ? 'ok' : state === false ? 'expired' : state === 'api-key' ? 'api-key' : 'unknown';
}

export function loginAdvice(target, state = 'expired') {
  const [variable, , name, command] = PROFILE[target.engine];
  const run = target.custom ? `${variable}=${shell(target.custom)} ${command}` : variable ? `env -u ${variable} ${command}` : command;
  const need = state === 'api-key' ? `нужен вход по подписке, не по API-ключу: войди в ${name}` : `войди в ${name}`;
  return `${need} в профиле ${target.profile}: ${run} (нужен для ${target.uses.join(', ')})`;
}

export const loginRecord = ({ engine, profile, custom, uses }) => ({ engine, profile, configDir: custom, uses });
export function recordedTargets(records, source = process.env) {
  if (!Array.isArray(records)) return [];
  return records.filter(record => PROFILE[record?.engine]).map(record => {
    const env = { ...source }; delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
    if (record.configDir && PROFILE[record.engine][0]) env[PROFILE[record.engine][0]] = record.configDir;
    return target(record.engine, env, record.uses ?? []);
  });
}

export async function checkLogins(modelRoutes, workerRole, { env = process.env, transport } = {}) {
  const targets = loginTargets(modelRoutes, workerRole, env, transport);
  return { records: targets.map(loginRecord), refusal: null };
}
export async function requireLogins(modelRoutes, workerRole, options = {}) {
  const { records } = await checkLogins(modelRoutes, workerRole, options);
  return records;
}

export function loginWatch() {
  return async () => {};
}

export function checkModels() {
  return { refusal: null };
}

export async function checkSettingsModels(routes = []) {
  const errors = [];
  for (const [role, route] of routes) {
    if (!['claude', 'codex', 'antigravity'].includes(route?.engine)) continue;
    const engine = route.engine, model = String(route.model ?? ''), name = PROFILE[engine][2];
    if ((engine === 'claude' && (/^gpt-/u.test(model) || /^gemini-/u.test(model))) ||
        (engine === 'codex' && (/^(claude-|opus|sonnet|haiku)/u.test(model) || /^gemini-/u.test(model))) ||
        (engine === 'antigravity' && (/^gpt-/u.test(model) || /^(claude-|opus|sonnet|haiku)/u.test(model)))) {
      errors.push(`${role} (${model}): модель другой семьи, выбран ${name}`);
    }
  }
  return { errors, warnings: [] };
}

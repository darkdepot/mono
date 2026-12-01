// MONO-516: the CLI logins an attempt's pinned roles will need, checked where they will run.
// A launch or resume refuses before the attempt is registered when one is logged out after one refresh;
// the watcher re-checks hourly and reports a change once. Only login status is read, never a secret.
// MONO_LOGIN_PROBE_BIN replaces `claude` and `codex` for the status probe (fixtures); under tests and
// MONO_CLAUDE_LOGIN_CHECK=off nothing runs unless that probe is given.
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureClaudeLogin, loginCheckDisabled } from './claude-login.mjs';

const PROFILE = { claude: ['CLAUDE_CONFIG_DIR', '.claude', 'Claude', 'claude /login'], codex: ['CODEX_HOME', '.codex', 'Codex', 'codex login'] };
const PROBE_ARGS = { claude: ['--safe-mode', '--setting-sources', '', 'auth', 'status', '--json'], codex: ['login', 'status'] };
const PROBE_TIMEOUT_MS = 30 * 1000;
const tilde = value => { const home = os.homedir(); return value === home || value.startsWith(home + path.sep) ? '~' + value.slice(home.length) : value; };

export const loginChecksOff = (env = process.env) => !env.MONO_LOGIN_PROBE_BIN && loginCheckDisabled(env);

// Where each role runs: review roles in the collector (launcher env); the ship remark check in the worker,
// whose Claude transport keeps neither CLAUDE_CONFIG_DIR nor CODEX_HOME; the Claude worker itself likewise.
export function loginTargets(modelRoutes, workerRole, source = process.env) {
  const roles = modelRoutes?.roles ?? {}, claudeWorker = workerRole === 'worker-claude';
  const plain = { ...source }; delete plain.CLAUDE_CONFIG_DIR; delete plain.CODEX_HOME;
  const targets = new Map();
  const add = (engine, env, use) => {
    if (!PROFILE[engine]) return;
    const [variable, directory] = PROFILE[engine], custom = env[variable] || null;
    const profile = tilde(custom ? path.resolve(custom) : path.join(env.HOME || os.homedir(), directory)), key = `${engine}:${profile}`;
    const target = targets.get(key) ?? { key, engine, profile, custom, env, uses: [] };
    if (!target.uses.includes(use)) target.uses.push(use);
    targets.set(key, target);
  };
  for (const role of ['code-review', 'code-review-checker']) add(roles[role]?.engine, source, role);
  add(roles['code-review-checker']?.engine, claudeWorker ? plain : source, 'remark-check');
  if (claudeWorker) add('claude', plain, 'worker-claude');
  return [...targets.values()];
}

// true logged in, false logged out, null unknown (the CLI did not start or answered unclearly).
export function probeLogin(engine, env) {
  return new Promise(resolve => {
    const probeEnv = { ...env }; delete probeEnv.MONO_LOGIN_PROBE_BIN;
    let child, out = '', done = false;
    const finish = value => { if (!done) { done = true; clearTimeout(timer); resolve(value); } };
    try { child = spawn(env.MONO_LOGIN_PROBE_BIN || engine, PROBE_ARGS[engine], { cwd: os.tmpdir(), env: probeEnv, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve(null); return; }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(null); }, PROBE_TIMEOUT_MS);
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { if (out.length < 64 * 1024) out += data; });
    child.once('error', () => finish(null));
    child.once('close', code => {
      if (/not logged in/i.test(out)) return finish(false);
      if (engine === 'codex') return finish(code === 0 && /Logged in/.test(out) ? true : null);
      // The CLI prints its status as indented JSON.
      let auth; try { auth = JSON.parse(out.trim()); } catch { return finish(null); }
      finish(auth?.loggedIn === true ? true : auth?.loggedIn === false ? false : null);
    });
  });
}

// ok | expiring (the CLI still answers but its refresh fails) | expired | unknown. A Claude login gets the
// existing refresh once: early when it expires soon, forced when the CLI reports it logged out.
export async function checkLogin(target, { ensure = ensureClaudeLogin, probe = probeLogin, now = Date.now } = {}) {
  if (target.engine !== 'claude') { const state = await probe(target.engine, target.env); return state === true ? 'ok' : state === false ? 'expired' : 'unknown'; }
  let refresh = await ensure({ env: target.env }), state = await probe('claude', target.env);
  if (state === false && !['failed', 'refreshed'].includes(refresh.status)) {
    refresh = await ensure({ force: true, env: target.env }); state = await probe('claude', target.env);
  }
  if (state === false || (refresh.status === 'failed' && Number.isFinite(refresh.expiresAt) && refresh.expiresAt <= now())) return 'expired';
  if (refresh.status === 'failed') return 'expiring';
  return state === true ? 'ok' : 'unknown';
}

export function loginAdvice(target) {
  const [variable, , name, command] = PROFILE[target.engine];
  return `войди в ${name} в профиле ${target.profile}: ${target.custom ? `${variable}=${target.profile} ` : ''}${command} (нужен для ${target.uses.join(', ')})`;
}

// Launch and resume: throws before anything of the attempt is registered.
export async function requireLogins(modelRoutes, workerRole, { env = process.env, ...options } = {}) {
  if (loginChecksOff(env)) return;
  const expired = [];
  for (const target of loginTargets(modelRoutes, workerRole, env)) if (await checkLogin(target, options) === 'expired') expired.push(target);
  if (expired.length) throw new Error(`login-expired: ${expired.map(loginAdvice).join('; ')}; the attempt is not registered`);
}

// Watcher: one report per engine/profile and state change to expiring or expired; ok resets, unknown keeps.
export function loginWatch({ check = checkLogin, report = () => {} } = {}) {
  const last = new Map();
  return async targets => {
    for (const target of targets) {
      if (loginChecksOff(target.env)) continue;
      let state; try { state = await check(target); } catch { state = 'unknown'; }
      if (state === 'unknown' || state === last.get(target.key)) continue;
      last.set(target.key, state);
      if (state !== 'ok') { try { report(`login-${state}`, target); } catch {} }
    }
  };
}

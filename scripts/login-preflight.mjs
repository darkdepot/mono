// Read-only login status and settings model checks.
// Pre-launch login gates, paid refreshes, and model allowlist refusals were removed (MONO-1081):
// Mono passes the configured model identifier to the host and lets the host surface login/model errors directly.
import os from 'node:os';
import { spawn } from 'node:child_process';
import { SHORT_CLAUDE_MODEL, withWorkingGitPath } from './runtime.mjs';

const HOST_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const PROBE_ARGS = {
  claude: ['auth', 'status', '--json'],
  codex: ['login', 'status'],
  antigravity: ['models'],
};
const PROBE_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'USER', 'LOGNAME', 'SystemRoot', 'PATHEXT', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
const PROBE_TIMEOUT_MS = 30 * 1000;
export const isNativeRoute = route => route?.provider?.endpoint === null && route.credentialEnv === null &&
  ((route.engine === 'codex' && route.provider.id === 'openai') ||
   (route.engine === 'claude' && route.provider.id === 'anthropic') ||
   (route.engine === 'antigravity' && route.provider.id === 'google'));

export function probeLoginStatus(engine, source, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    const resolvedSource = withWorkingGitPath(source, { cwd: os.tmpdir() });
    const env = Object.fromEntries(PROBE_ENV.filter(name => resolvedSource[name] !== undefined).map(name => [name, resolvedSource[name]]));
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

// A model name the engine cannot run; null when they fit. Antigravity runs Claude too, by its full name.
export function modelMismatch(role, route) {
  if (!['claude', 'codex', 'antigravity'].includes(route?.engine)) return null;
  const engine = route.engine, model = String(route.model ?? ''), name = HOST_NAMES[engine];
  const exactShortClaude = SHORT_CLAUDE_MODEL.test(model);
  const shortClaude = exactShortClaude || /^(opus|sonnet|haiku)/u.test(model);
  if ((engine === 'claude' && (/^gpt-/u.test(model) || /^gemini-/u.test(model))) ||
      (engine === 'codex' && (/^claude-/u.test(model) || shortClaude || /^gemini-/u.test(model))) ||
      (engine === 'antigravity' && (/^gpt-/u.test(model) || exactShortClaude))) {
    return `${role} (${model}): модель другой семьи, выбран ${name}`;
  }
  return null;
}
export async function checkSettingsModels(routes = []) {
  return { errors: routes.map(([role, route]) => modelMismatch(role, route)).filter(Boolean), warnings: [] };
}

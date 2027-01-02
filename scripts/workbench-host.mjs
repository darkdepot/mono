import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registeredCheckout } from './workbench-products.mjs';
import { resolvedLocation } from './runtime.mjs';
import { installerFolder, monoHome } from './mono-home.mjs';
import { CLAUDE_CODE_SESSION_ENV, CLAUDE_SESSION_ENV } from './host-entry-core.mjs';

const hasOtherClientEnv = (env = process.env) => Boolean(
  env.CODEX_THREAD_ID || env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID,
);

function claudeConfirmedByChain() {
  const { rows } = readAncestors();
  const worker = rows.findIndex(row => isWorkerComm(row.comm));
  const owner = (worker < 0 ? rows : rows.slice(0, worker))
    .findLast(({ comm }) => isCodexProcess(comm) || isClaudeProcess(comm) || isAgyProcess(comm))?.comm ?? '';
  return isClaudeProcess(owner);
}

// Explicit CLAUDE_SESSION_ID always applies. CLAUDE_CODE_SESSION_ID applies as the second source
// only when no Codex/Antigravity env vars are present alongside it, or when the process chain confirms Claude.
export function claudeSessionEnv(env = process.env, { confirmedClaude = null } = {}) {
  if (env[CLAUDE_SESSION_ENV]) return env[CLAUDE_SESSION_ENV];
  if (!env[CLAUDE_CODE_SESSION_ENV]) return undefined;
  if (!hasOtherClientEnv(env)) return env[CLAUDE_CODE_SESSION_ENV];
  const confirmed = confirmedClaude === null ? claudeConfirmedByChain() : Boolean(confirmedClaude);
  return confirmed ? env[CLAUDE_CODE_SESSION_ENV] : undefined;
}

export const home = resolvedLocation(path.resolve(os.homedir()));
export const installerRoot = () => installerFolder(home);
export const workerDir = path.join(home, '.linear/local-coding-worker');
export const workbenchWorktreesDir = (userHome = os.homedir()) =>
  resolvedLocation(path.join(path.resolve(userHome), '.linear/local-coding-worker', 'worktrees'));
export const inside = (dir, cwd) => cwd === dir || cwd.startsWith(dir + path.sep);
export const wbName = name => typeof name === 'string' && /^mono-[a-z0-9][a-z0-9-]*-wb-[a-f0-9]{20}-[a-z-]+$/.test(name);
export const isAgyProcess = file => typeof file === 'string' && file.length > 0 && /^(?:agy|antigravity)(?:\.(?:js|mjs))?$/iu.test(path.basename(file));
const isClaudeProcess = file => typeof file === 'string' && file.length > 0 && /^claude(?:\.(?:js|mjs))?$/iu.test(path.basename(file));
const isCodexProcess = file => /^codex(?:\.(?:js|mjs))?$/iu.test(path.basename(file));
// Clients that name their chat in the environment of every command. A Claude chat is found by its session file.
const CHAT_ID = { antigravity: ['Antigravity', 'ANTIGRAVITY_CONVERSATION_ID'], codex: ['Codex', 'CODEX_THREAD_ID'] };
export const PROCESS_BUDGET_MS = 25000;
export const GUARD_JOURNAL_WAIT_MS = 8000;
export const INITIAL_LINEAR_WAIT_MS = 8000;
export const JOURNAL_TIMEOUT_REASON = 'истекло время проверки журнала Workbench';
const validSessionId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const workerNames = new Set(['linear-local-coding-worker', 'Linear Coding Worker']);
const isWorkerComm = comm => workerNames.has(path.basename(comm)) ||
  /\/Linear Coding Worker\.app(?:\.[^/]+\.old)?\/Contents\/MacOS\//.test(comm);
const cacheDir = () => path.join(monoHome(home), 'workbench-cache');

export class ProcessTimeout extends Error {
  constructor(bin) {
    super('тайм-аут чтения процесса через ' + path.basename(bin) +
      '. Сверьте состояние Linear и журнал сессии, дождитесь снижения нагрузки. Не повторяйте действие вслепую.');
  }
}

export function processBudget(deadline = Infinity, remaining = PROCESS_BUDGET_MS) {
  return { remaining, deadline, retries: 0, retried: false, observed: new Map() };
}

const validCacheName = name => typeof name === 'string' && name.length > 0 &&
  !/[/\\]/.test(name) && name !== '.' && name !== '..';

export function readTrustedCache(name) {
  if (!validCacheName(name)) return null;
  try {
    const file = path.join(cacheDir(), name);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeTrustedCache(name, payload, { prunePrefix, maxFiles } = {}) {
  if (!validCacheName(name)) return;
  let temp;
  try {
    const dir = cacheDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    temp = path.join(dir, `${name}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    fs.writeFileSync(temp, JSON.stringify(payload), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    temp = undefined;
    if (prunePrefix && Number.isInteger(maxFiles) && maxFiles > 0) {
      const siblings = fs.readdirSync(dir)
        .filter(entry => entry.startsWith(prunePrefix) && entry.endsWith('.json') && entry !== name)
        .map(entry => {
          const full = path.join(dir, entry);
          const st = fs.lstatSync(full, { throwIfNoEntry: false });
          return st && !st.isSymbolicLink() && st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
        })
        .filter(Boolean);
      if (siblings.length >= maxFiles) {
        siblings.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const old of siblings.slice(0, siblings.length - maxFiles + 1)) {
          try { fs.unlinkSync(old.full); } catch {}
        }
      }
    }
  } catch {
    // Best-effort cache write; a read-only HOME or concurrent writer never breaks execution.
  } finally {
    if (temp) { try { fs.unlinkSync(temp); } catch {} }
  }
}

function canonicalCwd(dir) {
  try { return fs.realpathSync(dir); }
  catch { return path.resolve(dir); }
}

function parseProcStart(stamp) {
  if (typeof stamp === 'number' && Number.isFinite(stamp)) return stamp > 1e12 ? stamp : stamp * 1000;
  if (typeof stamp === 'string') {
    if (/^\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(stamp)) return Date.parse(stamp + ' UTC');
    if (stamp.endsWith('Z')) return Date.parse(stamp);
  }
  return NaN;
}

// `complete`: the chain was read up to launchd. `ps` may be denied or a parent may be gone.
function readAncestors() {
  const rows = [];
  let pid = process.ppid;
  for (let i = 0; pid > 1 && i < 32; i++) {
    let out;
    try {
      out = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { break; }
    const match = /^(\d+)\s+(.+)$/.exec(out);
    if (!match || Number(match[1]) === pid) break;
    const parent = Number(match[1]);
    rows.push({ pid, parent, comm: match[2] });
    pid = parent;
  }
  return { rows, complete: pid <= 1 };
}

function detectWorkerChild() {
  const { rows } = readAncestors();
  for (let i = 0; i < rows.length; i++) {
    if (isWorkerComm(rows[i].comm)) {
      if (i === 0) return 'other';
      const child = rows[i - 1].comm;
      if (isAgyProcess(child)) return 'antigravity';
      if (isClaudeProcess(child)) return 'claude';
      return 'other';
    }
  }
  return null;
}

// Whose chat runs this command when Codex or Antigravity left its variables, and where; null when they do not tell. The
// topmost client below the worker (below launchd outside Workbench) owns the chat, so a program started from another
// chat stays with it, also through a shell. What Claude left in the same folder never matters to a confirmed owner.
function ownChat() {
  const codex = process.env.CODEX_THREAD_ID;
  const agy = process.env.ANTIGRAVITY_AGENT || process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (!codex && !agy) return null;
  const { rows, complete } = readAncestors();
  const worker = rows.findIndex(row => isWorkerComm(row.comm));
  const owner = (worker < 0 ? rows : rows.slice(0, worker))
    .findLast(({ comm }) => isCodexProcess(comm) || isClaudeProcess(comm) || isAgyProcess(comm))?.comm ?? '';
  // Without the whole chain a Codex thread may belong to a parent chat that only its variables show.
  const hidden = worker < 0 && !complete && (process.env.CLAUDECODE || process.env.ANTIGRAVITY_AGENT);
  let client;
  if (isClaudeProcess(owner)) client = 'claude';
  else if (agy && isAgyProcess(owner)) client = 'antigravity';
  else if (codex && !hidden) client = 'codex';
  else if (agy && !process.env.CLAUDE_SESSION_ID) client = 'antigravity';
  else return null;
  // A Workbench folder is enough for Antigravity: its commands were never required to run below the worker.
  const byFolder = (!complete || client === 'antigravity') && inside(workerDir, fs.realpathSync('.'));
  return { client, workbench: worker >= 0 || byFolder };
}

function findSessionInDir(configDir, cwd, requested) {
  const dir = path.join(configDir, 'sessions');
  let entries;
  try { entries = fs.readdirSync(dir); }
  catch { return null; }
  const matches = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { continue; }
    if (!validSessionId(record?.sessionId) || typeof record?.cwd !== 'string') continue;
    if (canonicalCwd(record.cwd) !== cwd) continue;
    const pid = Number.isInteger(record.pid) ? record.pid : (/^(\d+)\.json$/.test(name) ? Number(name.slice(0, -5)) : null);
    const started = parseProcStart(record.procStart);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch {}
    matches.push({ sessionId: record.sessionId, pid, order: Number.isFinite(started) ? started : mtimeMs, name });
  }
  if (!matches.length) return null;
  if (requested !== undefined) {
    const exact = matches.find(match => match.sessionId === requested);
    if (exact) return exact.sessionId;
  }
  if (matches.length > 1) {
    const ancestorPids = new Set(readAncestors().rows.map(row => row.pid));
    const owned = matches.filter(match => match.pid !== null && ancestorPids.has(match.pid));
    if (owned.length === 1) return owned[0].sessionId;
    if (owned.length > 1) {
      owned.sort((a, b) => b.order - a.order || b.name.localeCompare(a.name));
      return owned[0].sessionId;
    }
  }
  matches.sort((a, b) => b.order - a.order || b.name.localeCompare(a.name));
  return matches[0].sessionId;
}

function readReadyFiles() {
  const list = [];
  try {
    const file = path.join(installerRoot(), 'workbench/ready.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) list.push(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch { /* unreadable ready.json does not claim the workspace */ }
  return list;
}

function isWorkbenchWorkspace(cwd, readyList = readReadyFiles()) {
  if (inside(workerDir, cwd)) return true;
  return readyList.some(ready => {
    try { return Boolean(registeredCheckout(ready, cwd)); }
    catch { return false; }
  });
}

function isPreparedProfileDir(configDir, readyList = readReadyFiles()) {
  if (!configDir) return false;
  const resolved = canonicalCwd(configDir);
  return readyList.some(ready => {
    const dirs = ready?.profileDirs && typeof ready.profileDirs === 'object' ? Object.values(ready.profileDirs) : [];
    if (dirs.some(dir => typeof dir === 'string' && canonicalCwd(dir) === resolved)) return true;
    const keys = ready?.packRoots && typeof ready.packRoots === 'object' ? Object.keys(ready.packRoots) : [];
    return keys.some(key => key !== 'antigravity' && canonicalCwd(path.join(home, '.' + key)) === resolved);
  });
}

function detectWorkbenchClient(cwd) {
  const explicit = process.env.MONO_WORKBENCH_CLIENT;
  if (explicit === 'claude' || explicit === 'antigravity') return explicit;
  const chat = ownChat();
  if (chat) return chat.client;
  if (claudeSessionEnv(process.env, { confirmedClaude: false })) return 'claude';
  if (process.env.CLAUDE_CONFIG_DIR) {
    if (findSessionInDir(process.env.CLAUDE_CONFIG_DIR, cwd)) return 'claude';
    const child = detectWorkerChild();
    if (child === 'antigravity' || child === 'claude') return child;
    if (child) return null;
    if (isPreparedProfileDir(process.env.CLAUDE_CONFIG_DIR)) return 'claude';
    return null;
  }
  if (findSessionInDir(path.join(home, '.claude'), cwd)) return 'claude';
  const child = detectWorkerChild();
  if (child === 'antigravity' || child === 'claude') return child;
  return null;
}

class CheckedOrigin {
  constructor(cwd, kind, configDir, session, client = null, started = null) {
    Object.assign(this, { cwd, kind, configDir, session, client, started });
    Object.freeze(this);
  }
}

export function beforeStateChange(role, configDir, budget = processBudget(), requested) {
  const cwd = fs.realpathSync('.');
  const kind = hostKind(role, budget);
  if (!configDir) return new CheckedOrigin(cwd, kind, false, null, null, null);
  try {
    if (Object.hasOwn(CHAT_ID, configDir)) {
      const { session, started } = currentChatSession(configDir, budget);
      return new CheckedOrigin(cwd, kind, configDir, session, configDir, started);
    }
    const session = currentSession(configDir, cwd, budget, undefined, requested);
    return new CheckedOrigin(cwd, kind, configDir, session, 'claude', null);
  } catch (error) { throw diagnostic(role, error); }
}

export function workbenchClient(_role, budget = processBudget()) {
  if (budget instanceof CheckedOrigin) return budget.client;
  return detectWorkbenchClient(fs.realpathSync('.'));
}

// The `--host` of this chat; null when nothing tells, and the caller names its own default.
export function chatHost() {
  const client = workbenchClient();
  if (Object.hasOwn(CHAT_ID, client)) return client;
  return client === 'claude' || process.env.CLAUDECODE ? 'claude-code' : null;
}

export function hostKind(_role, budget = processBudget()) {
  if (budget instanceof CheckedOrigin) return budget.kind;
  const explicit = process.env.MONO_HOST;
  if (explicit && ['workbench', 'desktop', 'cli', 'legacy'].includes(explicit)) return explicit;
  const owner = ownChat(), chat = owner?.client === 'claude' ? null : owner;
  if (chat?.workbench) return 'workbench';
  const cwd = fs.realpathSync('.');
  const inWorker = inside(workerDir, cwd);
  const hasSessionEnv = !chat && Boolean(
    process.env.MONO_WORKBENCH_CLIENT ||
    process.env.CLAUDE_SESSION_ID ||
    process.env.ANTIGRAVITY_AGENT ||
    process.env.ANTIGRAVITY_CONVERSATION_ID,
  );
  if (hasSessionEnv && inWorker) return 'workbench';
  let readyList = null;
  const readies = () => (readyList ??= readReadyFiles());
  if (hasSessionEnv && isWorkbenchWorkspace(cwd, readies())) return 'workbench';
  if (process.env.CLAUDE_DESKTOP || process.env.ELECTRON_RUN_AS_NODE) return 'desktop';
  if (process.env.TERM_PROGRAM || process.env.TMUX || process.env.SSH_TTY) return 'cli';
  if (chat) return 'legacy';
  if (claudeSessionEnv(process.env, { confirmedClaude: owner?.client === 'claude' }) &&
      (inWorker || isWorkbenchWorkspace(cwd, readies())) &&
      detectWorkerChild() === 'claude') {
    return 'workbench';
  }
  const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  if (findSessionInDir(configDir, cwd)) return 'workbench';
  if (process.env.CLAUDE_CONFIG_DIR && isWorkbenchWorkspace(cwd, readies()) && isPreparedProfileDir(process.env.CLAUDE_CONFIG_DIR, readies())) {
    return 'workbench';
  }
  return 'legacy';
}

export function currentSession(configDir, cwd = fs.realpathSync('.'), budget = processBudget(), checkSession, requested) {
  if (!configDir) throw new Error('нет профиля Claude');
  if (budget instanceof CheckedOrigin && budget.session) {
    checkSession?.(budget.session);
    return budget.session;
  }
  const fromEnv = claudeSessionEnv();
  let sessionId;
  if (fromEnv) {
    if (!validSessionId(fromEnv)) throw new Error('другая сессия Workbench');
    sessionId = fromEnv;
  } else {
    sessionId = findSessionInDir(configDir, cwd, requested);
  }
  if (!sessionId) throw new Error('нет регистрации сессии процесса Claude');
  checkSession?.(sessionId);
  return sessionId;
}

export function currentChatSession(client, budget = processBudget(), checkSession) {
  if (budget instanceof CheckedOrigin && budget.client === client && budget.session) {
    checkSession?.(budget.session);
    return { session: budget.session, started: budget.started };
  }
  const [name, variable] = CHAT_ID[client], sessionId = process.env[variable];
  if (!validSessionId(sessionId)) throw new Error(`нет идентификатора сессии ${name} (${variable})`);
  checkSession?.(sessionId);
  return { session: sessionId, started: Date.now() };
}

export function workbenchSession(cwd, budget = processBudget(), resolveClaudeConfigDir, checkSession, requested) {
  if (budget instanceof CheckedOrigin && budget.session) {
    if (budget.client !== 'claude') {
      checkSession?.(budget.session, budget.client);
      return { client: budget.client, session: budget.session, started: budget.started };
    }
    const configDir = resolveClaudeConfigDir();
    checkSession?.(budget.session, 'claude');
    return { client: 'claude', session: budget.session, configDir };
  }
  const client = typeof resolveClaudeConfigDir === 'function' ? detectWorkbenchClient(cwd) : null;
  if (Object.hasOwn(CHAT_ID, client)) return { client, ...currentChatSession(client, budget, id => checkSession?.(id, client)) };
  const configDir = typeof resolveClaudeConfigDir === 'function' ? resolveClaudeConfigDir() : resolveClaudeConfigDir;
  const session = currentSession(configDir, cwd, budget, id => checkSession?.(id, 'claude'), requested);
  return { client: 'claude', session, configDir };
}

export function diagnostic(role, error, product) {
  if (product) role = product + ' / ' + (role || 'orchestrator');
  if (error instanceof ProcessTimeout)
    return new Error((role ? 'Workbench, ' + role : 'Workbench') + ': ' + error.message);
  if (error?.initialLinearPending) {
    return new Error(`Workbench, ${role || 'orchestrator'}: ${error.message}. Сверьте подключение встроенного сервера Linear в чате и повторите команду.`);
  }
  const reason = error.code || error instanceof SyntaxError ? 'нет корректного файла с доказательством' : error.message;
  return new Error(`Workbench, ${role || 'orchestrator'}: ${reason}. Сверьте поручение и состояние Linear, восстановите комплект и повторите проверку.`);
}

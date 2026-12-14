import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest, readStartEpoch } from './runtime.mjs';

export const home = os.homedir();
export const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
export const probeRoot = path.join(home, '.mono-agent-workflow/workbench-probes', digest(path.resolve(import.meta.dirname, '..')));
export const workerDir = path.join(home, '.linear/local-coding-worker');
export const inside = (dir, cwd) => cwd === dir || cwd.startsWith(dir + path.sep);
export const wbName = name => typeof name === 'string' && /^mono-[a-z0-9][a-z0-9-]*-wb-[a-f0-9]{20}-[a-z-]+$/.test(name);

class ProcessTimeout extends Error {
  constructor(bin) {
    super('тайм-аут чтения процесса через ' + path.basename(bin) +
      '. Сверьте состояние Linear и журнал сессии, дождитесь снижения нагрузки. Не повторяйте действие вслепую.');
  }
}

// One budget per operation. Remember observations only to reject changes:
// every attempt must independently read the entire chain and registration.
export function processBudget(deadline = Infinity) {
  return { remaining: 5000, deadline, retried: false, observed: new Map() };
}

function observe(budget, key, value) {
  if (budget.observed.has(key) && budget.observed.get(key) !== value)
    throw new Error('изменились данные процесса Workbench');
  budget.observed.set(key, value);
}

function command(budget, bin, args, options) {
  const start = performance.now();
  const available = Math.floor(Math.min(budget.remaining, budget.deadline - start));
  if (available < 1) throw new ProcessTimeout(budget.lastCommand ?? bin);
  const timeout = budget.retried ? available : Math.min(options.timeout ?? 1000, available);
  budget.lastCommand = bin;
  let result;
  try {
    result = execFileSync(bin, args, { ...options, timeout });
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw new ProcessTimeout(bin);
    throw error;
  } finally {
    budget.remaining -= performance.now() - start;
  }
  if (budget.remaining < 0 || performance.now() > budget.deadline) throw new ProcessTimeout(bin);
  return result;
}

// Read executable names only. A shell, claude itself, or the directory alone
// cannot distinguish a terminal session from an embedded Claude process.
const workerNames = ['linear-local-coding-worker', 'Linear Coding Worker'];
export function executable(pid, comm, run = execFileSync, session = false) {
  if (path.isAbsolute(comm)) return comm;
  // On macOS ps may show only the basename even with -ww. Only the first
  // txt mapping is the executable. A later mapped library is not evidence.
  if (![...workerNames, 'Claude', 'Terminal', 'iTerm2',
    'wezterm-gui', 'ghostty', 'login', 'tmux', 'tmux: server'].includes(comm)) return comm;
  try {
    const lines = run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
    const file = lines.find(line => line.startsWith('n'))?.slice(1);
    if (lines[0] === 'p' + pid && file && path.isAbsolute(file) && (path.basename(file) === comm || (comm === 'tmux: server' && path.basename(file) === 'tmux'))) return file;
  } catch (error) {
    // Host selection can still recognize a terminal higher in the chain.
    if (error instanceof ProcessTimeout && (session || workerNames.includes(comm))) throw error;
  }
  if (session) throw new Error('не подтверждён путь процесса Workbench');
  return comm;
}

function ancestors(chain, budget, session) {
  const run = command.bind(null, budget);
  let pid = process.ppid;
  for (let i = 0; pid > 1 && i < 32; i++) {
    observe(budget, 'pid' + i, pid);
    let line;
    try {
      line = run('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='],
        { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch (error) {
      if (error instanceof ProcessTimeout) throw error;
      break;
    }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) === pid) break;
    observe(budget, 'ps' + i, line);
    const file = process.platform === 'darwin' ? executable(pid, match[2], run, session) : match[2];
    observe(budget, 'file' + i, file);
    chain.push({ pid, file });
    if (worker(file)) break;
    pid = Number(match[1]);
  }
}

function identify(cwd, budget, configDir, checkSession) {
  observe(budget, 'cwd', cwd);
  for (;;) {
    const chain = [];
    try {
      ancestors(chain, budget, configDir !== undefined);
      if (configDir === undefined) return chain.map(row => row.file);
      return registration(chain, configDir, cwd, budget, checkSession);
    } catch (error) {
      if (!(error instanceof ProcessTimeout)) throw error;
      if (!budget.retried && budget.remaining >= 1 && budget.deadline - performance.now() >= 1) {
        budget.retried = true;
        continue;
      }
      // Outside the Worker directory, host selection has always classified
      // an incomplete chain using the available Desktop / CLI evidence.
      if (configDir === undefined && !inside(workerDir, cwd)) return chain.map(row => row.file);
      throw error;
    }
  }
}

const worker = file => [home + '/Applications', '/Applications'].some(dir =>
  workerNames.some(bin =>
    file === dir + '/Linear Coding Worker.app/Contents/MacOS/' + bin));

export function hostKind(cwd = fs.realpathSync('.'), chain, budget = processBudget()) {
  chain ??= identify(cwd, budget);
  if (chain.some(worker)) return 'workbench';
  if (chain.some(file => /\/(?:Claude|Claude Desktop)\.app\/Contents\/MacOS\/Claude$/.test(file))) return 'desktop';
  if (chain.some(file => /\/(?:Terminal|iTerm2|WezTerm|Ghostty)\.app\/Contents\/MacOS\/(?:Terminal|iTerm2|wezterm-gui|ghostty)$/.test(file) ||
    file === '/usr/bin/login' || /^\/(?:opt\/homebrew|usr\/local|usr)\/(?:Cellar\/tmux\/[\w.]+\/)?bin\/tmux$/.test(file))) return 'cli';
  if (inside(workerDir, cwd)) throw new Error('неизвестен источник запуска в рабочей папке Linear');
  return 'legacy';
}

// Workbench launches Claude directly. Match the registration for that PID
// in the current profile and rule out PID reuse, including after a restart.
export function currentSession(configDir, cwd, budget = processBudget(), checkSession) {
  if (!configDir) throw new Error('нет профиля Claude');
  return identify(cwd, budget, configDir, checkSession);
}

function registration(chain, configDir, cwd, budget, checkSession) {
  const index = chain.findIndex(row => worker(row.file));
  if (index < 1) throw new Error('не подтверждён процесс Linear Coding Worker');
  const { pid } = chain[index - 1];
  const file = path.join(configDir, 'sessions', pid + '.json');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(file) !== file)
    throw new Error('нет регистрации сессии процесса Claude');
  const bytes = fs.readFileSync(file, 'utf8');
  let record;
  try { record = JSON.parse(bytes); }
  catch { throw new Error('повреждена регистрация процесса Claude'); }
  const stamp = record?.procStart;
  const started = typeof stamp === 'number' ? stamp : typeof stamp === 'string' &&
    /^\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(stamp) ? Date.parse(stamp + ' UTC')
    : typeof stamp === 'string' && stamp.endsWith('Z') ? Date.parse(stamp) : NaN;
  if (record?.cwd !== cwd || fs.realpathSync('.') !== cwd || record.pid !== pid || !record.sessionId || !Number.isFinite(started))
    throw new Error('регистрация сессии не совпадает с процессом Claude');
  observe(budget, 'registration', JSON.stringify([file, record.sessionId, stamp]));
  checkSession?.(record.sessionId);
  let epoch;
  try { epoch = readStartEpoch(pid, command.bind(null, budget)); }
  catch (error) { if (error instanceof ProcessTimeout) throw error; }
  if (!epoch || (started !== epoch && started !== epoch / 1000)) throw new Error('регистрация сессии не совпадает с процессом Claude');
  return record.sessionId;
}

export function diagnostic(role, error, product) {
  if (product) role = product + ' / ' + role;
  if (error instanceof ProcessTimeout)
    return new Error('Workbench, ' + role + ': ' + error.message);
  const reason = error.code || error instanceof SyntaxError ? 'нет корректного файла с доказательством' : error.message;
  return new Error(`Workbench, ${role}: ${reason}. Сверьте поручение и состояние Linear, восстановите комплект и откройте новый чат.`);
}

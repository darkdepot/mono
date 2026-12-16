import { execFileSync, spawnSync } from 'node:child_process';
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

class WorkerFailure extends Error {
  constructor(role) {
    super((role ? 'Workbench, ' + role : 'Workbench') +
      '. Не удалось подтвердить подпись Linear Coding Worker после обновления. Перезапустите службу `com.linear.local-coding-worker`.');
  }
}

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
    throw budget.candidate && key !== 'registration' ? new WorkerFailure() : new Error('изменились данные процесса Workbench');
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
    const settings = { ...options, timeout, killSignal: 'SIGKILL' };
    if (bin === '/usr/bin/codesign' && args[0] === '-dv') {
      // codesign writes the signature description to stderr, even on success.
      const display = spawnSync(bin, args, settings);
      if (display.error) throw display.error;
      if (display.status !== 0) throw new WorkerFailure();
      result = display.stderr;
    } else result = execFileSync(bin, args, settings);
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
const identifiers = new Map([
  ['linear-local-coding-worker', 'com.linear.local-coding-worker'],
  ['Linear Coding Worker', 'com.linear.coding-worker'],
]);
export function executable(pid, comm, run = execFileSync) {
  if (path.isAbsolute(comm)) return comm;
  // On macOS ps may show only the basename even with -ww. Only the first
  // txt mapping is the executable. A later mapped library is not evidence.
  if (!['Claude', 'Terminal', 'iTerm2',
    'wezterm-gui', 'ghostty', 'login', 'tmux', 'tmux: server'].includes(comm)) return comm;
  let lines;
  try {
    lines = run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
  } catch (error) {
    if (error instanceof ProcessTimeout) throw error;
  }
  const file = lines?.find(line => line.startsWith('n'))?.slice(1);
  if (lines?.[0] === 'p' + pid && file && path.isAbsolute(file) &&
      (path.basename(file) === comm || (comm === 'tmux: server' && path.basename(file) === 'tmux'))) return file;
  throw new Error('не подтверждён путь процесса Workbench');
}

const readOptions = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
const developer = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists ' +
  'and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "7VZ2S3V9RV"';

function startTime(pid, budget) {
  return readStartEpoch(pid, (_, args, options) => command(budget, '/bin/ps', args, options));
}

function processLine(pid, budget) {
  return command(budget, '/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='], readOptions).trim();
}

// Bracket dynamic verification with the worker's start time and the edge
// from Claude. Never verify the on-disk path, even for the installed app.
function workerRead(read) {
  try { return read(); }
  catch (error) {
    if (error instanceof ProcessTimeout) throw error;
    throw new WorkerFailure();
  }
}

function checkInstance(worker, budget) {
  if (worker.started !== startTime(worker.pid, budget) ||
      worker.child && processLine(worker.child.pid, budget) !== worker.child.line) throw new WorkerFailure();
}

function signedWorker(pid, name, child, budget) {
  const id = identifiers.get(name);
  if (!id) throw new WorkerFailure();
  const started = startTime(pid, budget);
  if (!started) throw new WorkerFailure();
  observe(budget, 'worker', JSON.stringify([pid, started, child?.pid, id]));
  const target = String(pid);
  command(budget, '/usr/bin/codesign', ['--verify', '-R=' + developer + ' and identifier "' + id + '"', target], readOptions);
  const display = command(budget, '/usr/bin/codesign', ['-dv', '--verbose=4', target], readOptions);
  const lines = display.split('\n');
  const field = key => {
    const matches = lines.filter(line => line.startsWith(key + '='));
    if (matches.length === 1) return matches[0].slice(key.length + 1);
  };
  const hash = field('CDHash');
  if (field('Identifier') !== id || field('TeamIdentifier') !== '7VZ2S3V9RV' || !/^[0-9a-f]{40}$/.test(hash))
    throw new WorkerFailure();
  observe(budget, 'signature', hash);
  return { pid, started, child, id, hash };
}

function ancestors(chain, budget, session) {
  const run = command.bind(null, budget);
  let pid = process.ppid, unresolved;
  for (let i = 0; pid > 1 && i < 32; i++) {
    observe(budget, 'pid' + i, pid);
    let line;
    try { line = processLine(pid, budget); }
    catch (error) {
      if (error instanceof ProcessTimeout) throw error;
      break;
    }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) === pid) break;
    const comm = match[2], name = path.basename(comm);
    if (identifiers.has(name) || /\/Linear Coding Worker\.app(?:\.[^/]+\.old)?\/Contents\/MacOS\//.test(comm)) {
      budget.candidate = true;
      if (unresolved) throw unresolved;
      return workerRead(() => signedWorker(pid, name, chain.at(-1), budget));
    }
    observe(budget, 'ps' + i, line);
    let file = comm;
    if (process.platform === 'darwin') {
      try { file = executable(pid, comm, run); }
      catch (error) {
        // A terminal higher up can still prove CLI origin. Never hand a
        // partial chain to registration when host selection finds a worker.
        if (session) throw error;
        unresolved ??= error;
      }
    }
    observe(budget, 'file' + i, file);
    chain.push({ pid, file, line });
    pid = Number(match[1]);
  }
  if (budget.candidate) throw new WorkerFailure();
}

function identify(cwd, budget, configDir, checkSession) {
  observe(budget, 'cwd', cwd);
  for (;;) {
    const chain = [];
    try {
      // Host selection hands its observation to the first registration.
      // A retry, journal poll or subsequent launch check must revalidate it.
      const selected = budget.selected;
      budget.selected = undefined;
      const worker = selected ?? ancestors(chain, budget, configDir !== undefined);
      if (configDir === undefined) {
        if (worker) workerRead(() => checkInstance(worker, budget));
        budget.selected = worker;
        return { worker, chain };
      }
      return registration(worker, configDir, cwd, budget, checkSession);
    } catch (error) {
      if (!(error instanceof ProcessTimeout)) throw error;
      if (!budget.retried && budget.remaining >= 1 && budget.deadline - performance.now() >= 1) {
        budget.retried = true;
        continue;
      }
      if (!budget.candidate && configDir === undefined && !inside(workerDir, cwd)) return { chain };
      throw error;
    }
  }
}

export function hostKind(role, budget = processBudget()) {
  const cwd = fs.realpathSync('.');
  let origin;
  try { origin = identify(cwd, budget); }
  catch (error) { throw diagnostic(role, error); }
  if (origin.worker) return 'workbench';
  const chain = origin.chain.map(row => row.file);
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

function registration(worker, configDir, cwd, budget, checkSession) {
  if (!worker) throw new Error('не подтверждён процесс Linear Coding Worker');
  if (!worker.child) throw new WorkerFailure();
  const { pid } = worker.child;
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
  try { epoch = startTime(pid, budget); }
  catch (error) { if (error instanceof ProcessTimeout) throw error; }
  if (!epoch || (started !== epoch && started !== epoch / 1000)) throw new Error('регистрация сессии не совпадает с процессом Claude');
  workerRead(() => checkInstance(worker, budget));
  return record.sessionId;
}

export function diagnostic(role, error, product) {
  if (error instanceof WorkerFailure) return new WorkerFailure(role);
  if (product) role = product + ' / ' + (role || 'orchestrator');
  if (error instanceof ProcessTimeout)
    return new Error((role ? 'Workbench, ' + role : 'Workbench') + ': ' + error.message);
  const reason = error.code || error instanceof SyntaxError ? 'нет корректного файла с доказательством' : error.message;
  return new Error(`Workbench, ${role || 'orchestrator'}: ${reason}. Сверьте поручение и состояние Linear, восстановите комплект и откройте новый чат.`);
}

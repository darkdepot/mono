import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registeredCheckout } from './workbench-products.mjs';
import { digest, readStartEpoch, resolvedLocation } from './runtime.mjs';

export const home = resolvedLocation(path.resolve(os.homedir()));
export const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
export const probeRoot = path.join(home, '.mono-agent-workflow/workbench-probes', digest(path.resolve(import.meta.dirname, '..')));
export const workerDir = path.join(home, '.linear/local-coding-worker');
export const inside = (dir, cwd) => cwd === dir || cwd.startsWith(dir + path.sep);
export const wbName = name => typeof name === 'string' && /^mono-[a-z0-9][a-z0-9-]*-wb-[a-f0-9]{20}-[a-z-]+$/.test(name);
export const isAgyProcess = file => typeof file === 'string' && file.length > 0 && /^(?:agy|antigravity)(?:\.(?:js|mjs))?$/u.test(path.basename(file));
const ANTIGRAVITY_SENTINEL = Symbol('antigravity');
const validSessionId = id => typeof id === 'string' && /^[\w-]+$/.test(id);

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
export function processBudget(deadline = Infinity, remaining = 5000) {
  return { remaining, deadline, retried: false, observed: new Map() };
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

function signature(target, id, budget) {
  const display = command(budget, '/usr/bin/codesign', ['-dv', '--verbose=4', target], readOptions);
  const lines = display.split('\n');
  const field = key => {
    const matches = lines.filter(line => line.startsWith(key + '='));
    if (matches.length === 1) return matches[0].slice(key.length + 1);
  };
  const hash = field('CDHash');
  if (field('Identifier') !== id || field('TeamIdentifier') !== '7VZ2S3V9RV' || !/^[0-9a-f]{40}$/.test(hash))
    throw new WorkerFailure();
  return hash;
}

function checkInstance(worker, budget) {
  if (worker.started !== startTime(worker.pid, budget) ||
      signature(String(worker.pid), worker.id, budget) !== worker.hash) throw new WorkerFailure();
  let pid = process.ppid;
  for (const row of worker.chain) {
    if (pid !== row.pid || processLine(pid, budget) !== row.line) throw new WorkerFailure();
    pid = row.parent;
  }
  if (pid !== worker.pid || process.ppid !== (worker.chain[0]?.pid ?? worker.pid)) throw new WorkerFailure();
}

function signedWorker(pid, name, chain, budget) {
  const id = identifiers.get(name);
  if (!id) throw new WorkerFailure();
  const started = startTime(pid, budget);
  if (!started) throw new WorkerFailure();
  observe(budget, 'worker', JSON.stringify([pid, started, chain.at(-1)?.pid, id]));
  const target = String(pid);
  const hash = signature(target, id, budget);
  observe(budget, 'signature', hash);
  // Bind the dynamic requirement to the exact image described above, even across exec.
  const requirement = developer + ' and identifier "' + id + '" and cdhash H"' + hash + '"';
  command(budget, '/usr/bin/codesign', ['--verify', '-R=' + requirement, target], readOptions);
  return { pid, started, chain, id, hash };
}

function requiresOrigin(cwd) {
  if (inside(workerDir, cwd)) return true;
  for (const dir of [root, probeRoot]) {
    const file = path.join(dir, 'workbench/ready.json');
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || registeredCheckout(JSON.parse(fs.readFileSync(file, 'utf8')), cwd)) return true;
    } catch { return true; } // Unknown registration cannot justify a fallback.
  }
  return false;
}

function ancestors(chain, budget, session, cwd) {
  const run = command.bind(null, budget);
  let pid = process.ppid, unresolved;
  for (let i = 0; pid > 1 && i < 32; i++) {
    observe(budget, 'pid' + i, pid);
    let line;
    try { line = processLine(pid, budget); }
    catch (error) {
      if (error instanceof ProcessTimeout) throw error;
      if (budget.candidate) throw new WorkerFailure();
      break;
    }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) === pid) break;
    const comm = match[2], name = path.basename(comm);
    if (identifiers.has(name) || /\/Linear Coding Worker\.app(?:\.[^/]+\.old)?\/Contents\/MacOS\//.test(comm)) {
      budget.candidate = true;
      if (unresolved) throw unresolved;
      return workerRead(() => signedWorker(pid, name, chain, budget));
    }
    observe(budget, 'ps' + i, line);
    let file;
    if (process.platform === 'darwin') {
      try { file = executable(pid, comm, run); }
      catch (error) {
        // A terminal higher up can still prove CLI origin. Never hand a
        // partial chain to registration when host selection finds a worker.
        if (session) throw error;
        if (!unresolved || error instanceof ProcessTimeout) unresolved = error;
      }
    }
    if (file) observe(budget, 'file' + i, file);
    chain.push({ pid, file: file ?? comm, line, parent: Number(match[1]) });
    pid = Number(match[1]);
  }
  if (budget.candidate) throw new WorkerFailure();
  if (unresolved instanceof ProcessTimeout && !otherHost(chain)) throw unresolved;
  if (pid !== 1 && (session || requiresOrigin(cwd)))
    throw new Error('не подтверждена цепочка процессов для этой рабочей папки. Проверьте доступ к сведениям о родительском процессе Claude');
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
      const worker = selected ?? ancestors(chain, budget, configDir !== undefined, cwd);
      if (configDir === undefined) {
        if (worker) workerRead(() => checkInstance(worker, budget));
        budget.selected = worker;
        return { worker, chain };
      }
      if (configDir === ANTIGRAVITY_SENTINEL)
        return antigravityRegistration(worker, cwd, budget, checkSession);
      if (typeof configDir === 'function') {
        if (worker && isAgyProcess(worker.chain.at(-1)?.file)) {
          const { session, started } = antigravityRegistration(worker, cwd, budget, id => checkSession?.(id, 'antigravity'));
          return { client: 'antigravity', session, started };
        }
        const resolved = configDir();
        const session = registration(worker, resolved, cwd, budget, id => checkSession?.(id, 'claude'));
        return { client: 'claude', session, configDir: resolved };
      }
      return registration(worker, configDir, cwd, budget, checkSession);
    } catch (error) {
      if (!(error instanceof ProcessTimeout)) throw error;
      if (!budget.retried && budget.remaining >= 1 && budget.deadline - performance.now() >= 1) {
        budget.retried = true;
        continue;
      }
      if (!budget.candidate && configDir === undefined && !requiresOrigin(cwd)) return { chain };
      throw error;
    }
  }
}

// Dispatch and QA complete process reads before their first state change.
// Only the nested checks of that operation can reuse this in-memory result.
class CheckedOrigin {
  constructor(cwd, kind, configDir, session, client = null, started = null) {
    Object.assign(this, { cwd, kind, configDir, session, client, started });
    Object.freeze(this);
  }
}

export function beforeStateChange(role, configDir, budget = processBudget()) {
  const cwd = fs.realpathSync('.');
  const kind = hostKind(role, budget);
  if ((kind === 'workbench') !== !!configDir) throw new WorkerFailure(role);
  try {
    if (configDir === 'antigravity') {
      const { session, started } = currentAntigravitySession(cwd, budget);
      return new CheckedOrigin(cwd, kind, configDir, session, 'antigravity', started);
    }
    const session = configDir && currentSession(configDir, cwd, budget);
    return new CheckedOrigin(cwd, kind, configDir, session, kind === 'workbench' ? 'claude' : null);
  } catch (error) { throw diagnostic(role, error); }
}

export function workbenchClient(role, budget = processBudget()) {
  const cwd = fs.realpathSync('.');
  if (budget instanceof CheckedOrigin) {
    if (budget.cwd !== cwd) throw new WorkerFailure(role);
    return budget.client;
  }
  if (budget.selected) {
    if (budget.observed.get('cwd') !== cwd) throw new WorkerFailure(role);
    return isAgyProcess(budget.selected.chain.at(-1)?.file) ? 'antigravity' : 'claude';
  }
  let origin;
  try { origin = identify(cwd, budget); }
  catch (error) { throw diagnostic(role, error); }
  if (!origin.worker) return null;
  return isAgyProcess(origin.worker.chain.at(-1)?.file) ? 'antigravity' : 'claude';
}

function otherHost(rows) {
  const chain = rows.map(row => row.file);
  if (chain.some(file => /\/(?:Claude|Claude Desktop)\.app\/Contents\/MacOS\/Claude$/.test(file))) return 'desktop';
  if (chain.some(file => /\/(?:Terminal|iTerm2|WezTerm|Ghostty)\.app\/Contents\/MacOS\/(?:Terminal|iTerm2|wezterm-gui|ghostty)$/.test(file) ||
    file === '/usr/bin/login' || /^\/(?:opt\/homebrew|usr\/local|usr)\/(?:Cellar\/tmux\/[\w.]+\/)?bin\/tmux$/.test(file))) return 'cli';
}

export function hostKind(role, budget = processBudget()) {
  const cwd = fs.realpathSync('.');
  if (budget instanceof CheckedOrigin) {
    if (budget.cwd !== cwd) throw new WorkerFailure(role);
    return budget.kind;
  }
  let origin;
  try { origin = identify(cwd, budget); }
  catch (error) { throw diagnostic(role, error); }
  if (origin.worker) return 'workbench';
  const other = otherHost(origin.chain);
  if (other) return other;
  if (inside(workerDir, cwd)) throw new Error('неизвестен источник запуска в рабочей папке Linear');
  return 'legacy';
}

// Workbench launches Claude directly. Match the registration for that PID
// in the current profile and rule out PID reuse, including after a restart.
export function currentSession(configDir, cwd, budget = processBudget(), checkSession) {
  if (!configDir) throw new Error('нет профиля Claude');
  if (budget instanceof CheckedOrigin) {
    if (budget.cwd !== cwd || budget.configDir !== configDir || !budget.session) throw new WorkerFailure();
    checkSession?.(budget.session);
    return budget.session;
  }
  return identify(cwd, budget, configDir, checkSession);
}

export function currentAntigravitySession(cwd, budget = processBudget(), checkSession) {
  if (budget instanceof CheckedOrigin) {
    if (budget.cwd !== cwd || budget.client !== 'antigravity' || !budget.session || !Number.isFinite(budget.started))
      throw new WorkerFailure();
    checkSession?.(budget.session);
    return { session: budget.session, started: budget.started };
  }
  return identify(cwd, budget, ANTIGRAVITY_SENTINEL, checkSession);
}

export function workbenchSession(cwd, budget = processBudget(), resolveClaudeConfigDir, checkSession) {
  if (budget instanceof CheckedOrigin) {
    if (budget.cwd !== cwd || !budget.session) throw new WorkerFailure();
    if (budget.client === 'antigravity') {
      if (!Number.isFinite(budget.started)) throw new WorkerFailure();
      checkSession?.(budget.session, 'antigravity');
      return { client: 'antigravity', session: budget.session, started: budget.started };
    }
    const configDir = resolveClaudeConfigDir();
    if (budget.configDir !== configDir) throw new WorkerFailure();
    checkSession?.(budget.session, 'claude');
    return { client: 'claude', session: budget.session, configDir };
  }
  return identify(cwd, budget, resolveClaudeConfigDir, checkSession);
}

function antigravityRegistration(worker, cwd, budget, checkSession) {
  if (!worker) throw new Error('не подтверждён процесс Linear Coding Worker');
  const child = worker.chain.at(-1);
  if (!child || !isAgyProcess(child.file)) throw new Error('не подтверждён процесс Antigravity в Linear Workbench');
  const sessionId = process.env.ANTIGRAVITY_CONVERSATION_ID;
  if (!validSessionId(sessionId))
    throw new Error('нет идентификатора сессии Antigravity (ANTIGRAVITY_CONVERSATION_ID)');
  if (fs.realpathSync('.') !== cwd)
    throw new Error('изменилась рабочая папка сессии Antigravity');
  let epoch;
  try { epoch = startTime(child.pid, budget); }
  catch (error) { if (error instanceof ProcessTimeout) throw error; }
  if (!Number.isFinite(epoch) || epoch <= 0 || epoch > Date.now())
    throw new Error('не подтверждено начало процесса Antigravity');
  observe(budget, 'registration', JSON.stringify(['antigravity', child.pid, epoch, sessionId]));
  checkSession?.(sessionId);
  workerRead(() => checkInstance(worker, budget));
  return { session: sessionId, started: epoch };
}

function registration(worker, configDir, cwd, budget, checkSession) {
  if (!worker) throw new Error('не подтверждён процесс Linear Coding Worker');
  const child = worker.chain.at(-1);
  if (!child) throw new WorkerFailure();
  const { pid } = child;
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

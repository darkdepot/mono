import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digest, processStartEpoch } from './runtime.mjs';

export const home = os.homedir();
export const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
export const probeRoot = path.join(home, '.mono-agent-workflow/workbench-probes', digest(path.resolve(import.meta.dirname, '..')));
export const workerDir = path.join(home, '.linear/local-coding-worker');
export const inside = (dir, cwd) => cwd === dir || cwd.startsWith(dir + path.sep);
export const wbName = name => typeof name === 'string' && /^mono-[a-z0-9][a-z0-9-]*-wb-[a-f0-9]{20}-[a-z-]+$/.test(name);

// Read executable names only. A shell, claude itself, or the directory alone
// cannot distinguish a terminal session from an embedded Claude process.
export function executable(pid, comm, run = execFileSync) {
  if (path.isAbsolute(comm)) return comm;
  // On macOS ps may show only the basename even with -ww. Only the first
  // txt mapping is the executable. A later mapped library is not evidence.
  if (!['linear-local-coding-worker', 'Linear Coding Worker', 'Claude', 'Terminal', 'iTerm2',
    'wezterm-gui', 'ghostty', 'login', 'tmux', 'tmux: server'].includes(comm)) return comm;
  try {
    const lines = run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'],
      { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n');
    const file = lines.find(line => line.startsWith('n'))?.slice(1);
    if (lines[0] === 'p' + pid && file && path.isAbsolute(file) && (path.basename(file) === comm || (comm === 'tmux: server' && path.basename(file) === 'tmux'))) return file;
  } catch { /* Unconfirmed process names cannot authorize a launch. */ }
  return comm;
}

function ancestors() {
  const chain = [];
  let pid = process.ppid;
  for (let i = 0; pid > 1 && i < 32; i++) {
    let line;
    try {
      line = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='],
        { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { break; }
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) === pid) break;
    chain.push({ pid, file: process.platform === 'darwin' ? executable(pid, match[2]) : match[2] });
    pid = Number(match[1]);
  }
  return chain;
}

const worker = file => [home + '/Applications', '/Applications'].some(dir =>
  ['Linear Coding Worker', 'linear-local-coding-worker'].some(bin =>
    file === dir + '/Linear Coding Worker.app/Contents/MacOS/' + bin));

export function hostKind(cwd = fs.realpathSync('.'), chain = ancestors().map(row => row.file)) {
  if (chain.some(worker)) return 'workbench';
  if (chain.some(file => /\/(?:Claude|Claude Desktop)\.app\/Contents\/MacOS\/Claude$/.test(file))) return 'desktop';
  if (chain.some(file => /\/(?:Terminal|iTerm2|WezTerm|Ghostty)\.app\/Contents\/MacOS\/(?:Terminal|iTerm2|wezterm-gui|ghostty)$/.test(file) ||
    file === '/usr/bin/login' || /^\/(?:opt\/homebrew|usr\/local|usr)\/(?:Cellar\/tmux\/[\w.]+\/)?bin\/tmux$/.test(file))) return 'cli';
  if (inside(workerDir, cwd)) throw new Error('неизвестен источник запуска в рабочей папке Linear');
  return 'legacy';
}

// Workbench launches Claude directly. Match the registration for that PID
// in the current profile and rule out PID reuse, including after a restart.
export function currentSession(configDir, cwd) {
  const chain = ancestors();
  const index = chain.findIndex(row => worker(row.file));
  if (index < 1) throw new Error('не подтверждён процесс Linear Coding Worker');
  const { pid } = chain[index - 1];
  const file = path.join(configDir, 'sessions', pid + '.json');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || fs.realpathSync(file) !== file)
    throw new Error('нет регистрации сессии процесса Claude');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  const epoch = processStartEpoch(pid);
  const stamp = record.procStart;
  const started = typeof stamp === 'number' ? stamp : typeof stamp === 'string' &&
    /^\w{3} \w{3} +\d{1,2} \d\d:\d\d:\d\d \d{4}$/.test(stamp) ? Date.parse(stamp + ' UTC')
    : typeof stamp === 'string' && stamp.endsWith('Z') ? Date.parse(stamp) : NaN;
  if (!epoch || (started !== epoch && started !== epoch / 1000) || record.cwd !== cwd ||
    record.pid !== pid || !record.sessionId) throw new Error('регистрация сессии не совпадает с процессом Claude');
  return record.sessionId;
}

export function diagnostic(role, error, product) {
  if (product) role = product + ' / ' + role;
  const reason = error.code || error instanceof SyntaxError ? 'нет корректного файла с доказательством' : error.message;
  return new Error(`Workbench, ${role}: ${reason}. Сверьте поручение и состояние Linear, восстановите комплект и откройте новый чат.`);
}

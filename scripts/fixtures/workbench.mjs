import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { disableGitAutoMaintenance } from '../runtime.mjs';

export const fixtureGitEnv = disableGitAutoMaintenance({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GIT_TEMPLATE_DIR: '' });

export function fixtureProduct(productRoot, product, index = 0, teamName = 'Cloud House', teamKey = 'Q') {
  const repository = 'sample-' + index + '/app';
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', productRoot, ...args],
    { env: fixtureGitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.mkdirSync(productRoot, { recursive: true });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '--allow-empty', '-qm', 'anchor ' + index);
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  return { productRoot, product, repository, anchor: git('rev-parse', 'HEAD'), copies: [],
    teamName, teamKey, teamId: '00000000-0000-4000-a000-' + String(10 + index).padStart(12, '0'),
    workspace: 'test-space' + (index || ''), probe: { project: 'P-' + teamKey + '-23',
      projectId: '00000000-0000-4000-b000-' + String(1 + index).padStart(12, '0') } };
}

export const registryPath = root => path.join(root, 'workbench/products.json');

// Only the process table is simulated. Session registration and role files are real.
export function workerProcessStub(home) {
  const stub = path.join(home, 'process.mjs');
  fs.writeFileSync(stub, `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
const spawn = child.spawnSync;
child.spawnSync = (bin, args, options) => bin === '/usr/bin/codesign'
  ? { status: 0, stderr: child.execFileSync(bin, args, options) } : spawn(bin, args, options);
child.execFileSync = (bin, ...args) => {
  if (bin === '/usr/bin/codesign' && args[0].at(-1) === '98765002')
    return 'Identifier=com.linear.local-coding-worker\\nTeamIdentifier=7VZ2S3V9RV\\nCDHash=' + 'a'.repeat(40);
  if (process.env.WB_FIXTURE_RETIRE && bin === 'ps') {
    const start = 'Sun Dec 13 10:00:00 2026';
    if (args[0].includes('lstart=')) return start;
    if (args[0].includes('pid=,command=')) return process.pid + ' node';
    return process.pid + ' 1 ' + process.pid + ' S 501 ' + start;
  }
  if ((bin === 'ps' || bin === '/bin/ps') && args[0].includes('lstart=') && args[1].env?.TZ === 'UTC') return 'Sun Dec 13 10:00:00 2026';
  if (bin !== '/bin/ps') return original(bin, ...args);
  if (args[0][1] === '98765001') return '98765002 claude';
  if (args[0][1] === '98765002') return '1 ' + process.env.HOME + '/Applications/Linear Coding Worker.app.df98a262-6d25-4d06-a84f-a4dac5fd1216.old/Contents/MacOS/linear-local-coding-worker';
  return '98765001 /bin/sh';
};
syncBuiltinESMExports();
`);
  return stub;
}

function utcPsStart(date = new Date(Date.now() - 60_000)) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = value => String(value).padStart(2, '0');
  return `${days[date.getUTCDay()]} ${months[date.getUTCMonth()]} ${String(date.getUTCDate()).padStart(2, ' ')} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${date.getUTCFullYear()}`;
}

// Simulate a signed Linear Coding Worker launching an Antigravity (antigravity/agy) session.
export function agyWorkerProcessStub(home, {
  comm = '/Users/operator/.linear/local-coding-worker/agent-packages/fixture/release/antigravity',
  parentComm = '/bin/sh',
  lstart = utcPsStart(),
  unsigned = false,
  file = 'agy-process.mjs',
} = {}) {
  const stub = path.join(home, file);
  fs.writeFileSync(stub, `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync;
const spawn = child.spawnSync;
const comm = ${JSON.stringify(comm)};
const parentComm = ${JSON.stringify(parentComm)};
const start = ${JSON.stringify(lstart)};
const unsigned = ${JSON.stringify(unsigned)};
child.spawnSync = (bin, args, options) => bin === '/usr/bin/codesign'
  ? (unsigned ? { status: 1, stderr: 'not signed' } : { status: 0, stderr: child.execFileSync(bin, args, options) })
  : spawn(bin, args, options);
child.execFileSync = (bin, ...args) => {
  if (bin === '/usr/bin/codesign' && args[0].at(-1) === '98765002') {
    if (unsigned) throw new Error('not signed');
    return 'Identifier=com.linear.local-coding-worker\\nTeamIdentifier=7VZ2S3V9RV\\nCDHash=' + 'a'.repeat(40);
  }
  if (process.env.WB_FIXTURE_RETIRE && bin === 'ps') {
    if (args[0].includes('lstart=')) return start;
    if (args[0].includes('pid=,command=')) return process.pid + ' node';
    return process.pid + ' 1 ' + process.pid + ' S 501 ' + start;
  }
  if ((bin === 'ps' || bin === '/bin/ps') && args[0].includes('lstart=') && args[1]?.env?.TZ === 'UTC') return start;
  if (bin !== '/bin/ps') return original(bin, ...args);
  if (args[0][1] === '98765001') return '98765002 ' + comm;
  if (args[0][1] === '98765002') return '1 ' + process.env.HOME + '/Applications/Linear Coding Worker.app.df98a262-6d25-4d06-a84f-a4dac5fd1216.old/Contents/MacOS/linear-local-coding-worker';
  return '98765001 ' + parentComm;
};
syncBuiltinESMExports();
`);
  return stub;
}

// The process table from the parent of the command upwards; `cut` denies `ps` after these rows.
export function chainStub(home, comms, cut = false) {
  const file = path.join(home, `stub-chain-${randomUUID()}.mjs`);
  fs.writeFileSync(file, `
import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const original = child.execFileSync, comms = ${JSON.stringify(comms)}, first = 98765001;
child.execFileSync = (bin, ...args) => {
  if (bin !== '/bin/ps') return original(bin, ...args);
  const pid = Number(args[0][1]), i = pid < first ? 0 : pid - first + 1;
  if (i >= comms.length) throw Object.assign(new Error('spawnSync /bin/ps EPERM'), { code: 'EPERM' });
  return (i === comms.length - 1 && !${cut} ? 1 : first + i) + ' ' + comms[i];
};
syncBuiltinESMExports();
`);
  return file;
}

import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { before, after, test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import {
  DEFAULT_CHILD_EMERGENCY_MS,
  spawnManagedChild,
  waitForFileState,
  waitForPidExit,
} from './test-fixtures/ready-barrier.mjs';
import { startPackCli } from './test-fixtures/cli-worker.mjs';
import { cloneTree } from './test-fixtures/clone-tree.mjs';
import { RELEASED_COMPACTION_HOOK_SOURCE } from './test-fixtures/released-compaction-hook.mjs';
import { processTable } from './runtime.mjs';
import { createHash } from 'node:crypto';
import { verifyTree } from './pack-tree.mjs';
import { agyTreeDigest } from './pack-catalog.mjs';
import { buildGitFetchEnv, cleanupLegacyClaudeU3Hooks, installPack, installAntigravity } from './pack-install.mjs';
import { agentLogPath, INSTALLER_STEP_LIMITS_S } from './workbench-agent.mjs';
import { createOperation, readOperation, readOperationById, updateOperation } from './workbench-operation.mjs';
import { fixtureProduct, registryPath, fixtureGitEnv, workerProcessStub, agyWorkerProcessStub } from './fixtures/workbench.mjs';
import { registrations } from './workbench-products.mjs';
import { pinAgents, publishProbe, restoreWorkbench, workbenchLocation } from './workbench-install.mjs';
import { customProfileName } from './workbench-profiles.mjs';
import { buildWorkbenchRoles } from './workbench-roles.mjs';
import { confirmQaPublication, formatQaPublication, LEGACY_PUBLICATIONS } from './qa-publication.mjs';
import { openQaPass, publishPassFile, recordStep, settlePass } from './qa-progress.mjs';
import { fixtureReport, writeFixtureVideo, writeQaFixtureInputs } from './fixtures/qa-publication.mjs';
process.env.MONO_LOGIN_PROBE_BIN ??= new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname; // MONO-516: never the real CLI login
let cli;
let templateRoot;
const repoTemplates = new Map();
before(async () => {
  cli = await startPackCli();
  templateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pack-tpl-'));
});
after(async () => {
  await cli?.close();
  repoTemplates.clear();
  if (templateRoot) fs.rmSync(templateRoot, { recursive: true, force: true });
});

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function pathWithoutAgy(bin) {
  const kept = [], omitted = [];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'agy');
    let hasAgy = false;
    try { fs.accessSync(candidate, fs.constants.X_OK); hasAgy = fs.statSync(candidate).isFile(); } catch { /* absent */ }
    if (hasAgy) omitted.push(dir); else kept.push(dir);
  }
  for (const tool of [path.basename(process.execPath), 'git', 'tar', 'sh', 'bash', 'lsof', 'python3']) {
    const existsInKept = kept.some(dir => {
      try { fs.accessSync(path.join(dir, tool), fs.constants.X_OK); return fs.statSync(path.join(dir, tool)).isFile(); } catch { return false; }
    });
    if (existsInKept || fs.existsSync(path.join(bin, tool))) continue;
    for (const dir of omitted) {
      const source = path.join(dir, tool);
      try {
        fs.accessSync(source, fs.constants.X_OK);
        if (fs.statSync(source).isFile()) { fs.symlinkSync(source, path.join(bin, tool)); break; }
      } catch { /* absent */ }
    }
  }
  return [bin, ...kept].join(path.delimiter);
}
// Prevent Git 2.54+ commits from spawning detached `git maintenance run --auto`
// repacks that delete `.git/objects/??` dirs or leave `tmp_pack_*` files while
// `getRepoTemplate` and `git clone --local` are running.
const NO_AUTO_MAINT = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
const NO_AUTO_MAINT_ENV = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'gc.auto',
  GIT_CONFIG_VALUE_1: '0',
};

function getRepoTemplate({ qaPublication = false, tagInstaller = false, workbench = false }, env) {
  const key = `${Number(qaPublication)}-${Number(tagInstaller)}-${Number(workbench)}`;
  if (repoTemplates.has(key)) return repoTemplates.get(key);
  const base = fs.mkdtempSync(path.join(templateRoot, `${key}-`));
  const repo = path.join(base, 'repo');
  try {
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) => execFileSync('git', [...NO_AUTO_MAINT, ...args], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    fs.mkdirSync(path.join(repo, 'skills/ship'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'scripts/watch-workers.mjs'), `import fs from 'node:fs'; import path from 'node:path'; import {execFileSync} from 'node:child_process';
process.on('SIGTERM', () => process.exit(0));
const root=process.argv[process.argv.indexOf('--root')+1],startedAt=new Date().toISOString(),version=fs.readFileSync(new URL('../VERSION',import.meta.url),'utf8').trim();
const pulse=()=>{const f=path.join(root,'watcher.json'),tmpFile=f+'.'+process.pid+'.tmp';fs.writeFileSync(tmpFile,JSON.stringify({pid:process.pid,procStart:execFileSync('ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8'}).trim(),packVersion:version,startedAt,beatAt:new Date().toISOString(),intervalSec:1}));fs.renameSync(tmpFile,f);};pulse();setInterval(pulse,1000);
`);
    fs.writeFileSync(path.join(repo, 'skills/ship/SKILL.md'), '# Ship\n');
    fs.writeFileSync(path.join(repo, 'executable'), '#!/bin/sh\n'); fs.chmodSync(path.join(repo, 'executable'), 0o755);
    fs.symlinkSync('VERSION', path.join(repo, 'version-link'));
    const releases = {};
    const snapshot = (version, suffix = '') => {
      fs.writeFileSync(path.join(repo, 'VERSION'), `${version}\n`);
      git('add', '.'); git('commit', '-qm', version); git('tag', `v${version}`);
      const folder = path.join(base, version + suffix);
      cloneTree(repo, folder, { skip: ['.git'] });
      releases[`v${version}`] = { folder, version, sha: git('rev-parse', 'HEAD') };
    };
    snapshot('1.0.0');
    if (tagInstaller) {
      fs.cpSync(new URL('./', import.meta.url), path.join(repo, 'scripts'), { recursive: true, verbatimSymlinks: true,
        filter: source => !source.split(path.sep).some(part => ['fixtures', 'test-fixtures'].includes(part)) && !source.endsWith('.test.mjs') });
      fs.mkdirSync(path.join(repo, 'references'));
      fs.copyFileSync(new URL('../references/qa-recipes.md', import.meta.url), path.join(repo, 'references/qa-recipes.md'));
    } else if (qaPublication) {
      fs.writeFileSync(path.join(repo, 'scripts/qa-publication.mjs'), '// Release marker\n');
    }
    snapshot('1.1.0');
    if (workbench) {
      for (const name of ['templates', 'agents', 'skills/qa/templates']) {
        fs.cpSync(new URL('../' + name, import.meta.url), path.join(repo, name), { recursive: true });
      }
      snapshot('1.2.0', '-extra');
    }
    git('repack', '-adq');
    const entry = { repo, releases };
    repoTemplates.set(key, entry);
    return entry;
  } catch (error) {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}
function fixture(t, { qaPublication = false, tagInstaller = false, workbench = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-pack-install-'));
  t.after(async () => {
    const pulse = path.join(tmp, 'products/mono/watcher.json');
    if (fs.existsSync(pulse)) {
      let pid = null;
      try { pid = read(pulse).pid; } catch {}
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
        try { await waitForPidExit(pid, { signal: 'SIGTERM', graceMs: 5_000, timeoutMs: DEFAULT_CHILD_EMERGENCY_MS }); }
        catch { /* already exited */ }
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const home = path.join(tmp, 'home'), repo = path.join(tmp, 'repo'), root = path.join(tmp, 'products/mono'), bin = path.join(tmp, 'bin');
  for (const dir of [home, root, bin]) fs.mkdirSync(dir, { recursive: true });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const env = { ...clean, ...fixtureGitEnv, ...NO_AUTO_MAINT_ENV, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: path.join(home, '.codex'), PATH: pathWithoutAgy(bin),
    PACK_FIXTURE: tmp, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const tpl = getRepoTemplate({ qaPublication, tagInstaller, workbench }, env);
  execFileSync('git', [...NO_AUTO_MAINT, 'clone', '--local', '--no-hardlinks', '-q', tpl.repo, repo], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const git = (...args) => execFileSync('git', [...NO_AUTO_MAINT, ...args], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('remote', 'remove', 'origin');
  const releases = { ...tpl.releases };
  atomicJson(path.join(tmp, 'releases.json'), releases);
  atomicJson(path.join(tmp, 'fault.json'), {});
  atomicJson(path.join(root, 'control.json'), { state: 'idle', custom: 'preserve' });
  atomicJson(path.join(root, 'workers.json'), {});
  const config = path.join(tmp, 'product.json'); atomicJson(config, {});
  cli.register(tmp);
  for (const tool of ['claude', 'codex']) { fs.writeFileSync(path.join(bin, tool), cli.script); fs.chmodSync(path.join(bin, tool), 0o755); }
  const profiles = ['.claude', '.claude-second'].map(name => path.join(home, name));
  for (const profile of profiles) {
    atomicJson(path.join(profile, 'settings.json'), { custom: 'keep', extraKnownMarketplaces: { 'mono-marketplace': { autoUpdate: false, source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.0.0' } } } });
    atomicJson(path.join(profile, 'plugins/known_marketplaces.json'), { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.0.0' } } });
    const dest = path.join(profile, 'plugins/cache/mono-marketplace/mono/1.0.0');
    fs.mkdirSync(path.dirname(dest), { recursive: true }); cloneTree(releases['v1.0.0'].folder, dest);
    atomicJson(path.join(profile, 'plugins/installed_plugins.json'), { version: 2, plugins: { 'mono@mono-marketplace': [{ scope: 'user', installPath: dest, version: '1.0.0', gitCommitSha: releases['v1.0.0'].sha }] } });
  }
  const codex = env.CODEX_HOME, dest = path.join(codex, 'plugins/cache/mono-marketplace/mono/1.0.0');
  fs.mkdirSync(path.dirname(dest), { recursive: true }); cloneTree(releases['v1.0.0'].folder, dest);
  fs.writeFileSync(path.join(codex, 'config.toml'), '[marketplaces.mono-marketplace]\nref = "v1.0.0"\n');
  atomicJson(path.join(dest, '.codex-marketplace-install.json'), { revision: releases['v1.0.0'].sha });
  const options = { root, repo, tag: 'v1.1.0', config, home, env, profiles: [], removePlaces: [], codexOutsideWorkbench: false };
  const events = [];
  const host = { processes: () => [] };
  const ps = `#!/bin/sh
stamp='Mon Jan  1 00:00:00 2024'
group=$PPID
if [ -n "$PACK_REAL_GROUPS" ]; then
  group=$(/usr/bin/python3 -I -S -c 'import os,sys; print(os.getpgid(int(sys.argv[1])))' "$PPID") || exit 1
fi
args="$*"
while [ $# -gt 0 ]; do
  if [ "$1" = -p ]; then
    kill -0 "$2" 2>/dev/null || exit 1
    case "$args" in
      *pgid=*) echo "$group" ;;
      *) echo "$stamp" ;;
    esac
    exit 0
  fi
  shift
done
case "$args" in
  *ppid=*) echo "$PPID 1 $group S ${process.getuid()} $stamp" ;;
  *lstart=*) echo "$PPID $stamp" ;;
  *) echo "$PPID node" ;;
esac
`;
  fs.writeFileSync(path.join(bin, 'ps'), ps); fs.chmodSync(path.join(bin, 'ps'), 0o755);
  const runner = path.join(tmp, 'runner.mjs');
  fs.writeFileSync(runner, `import {installPack} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};
const options=${JSON.stringify({ root, repo, config, home, tag: 'v1.1.0', profiles: [], removePlaces: [], codexOutsideWorkbench: false })};
const result=await installPack({...options,env:process.env},{processes:()=>[],...(process.env.PACK_REAL_WATCHER?{}:{restartWatcher:async()=>{}})});
console.log(JSON.stringify(result));process.exitCode=result.code;`);
  return { tmp, home, repo, root, bin, env, profiles, releases, options, host, events, runner, git,
    run: extra => installPack({ ...options, ...extra }, host),
    fault: value => atomicJson(path.join(tmp, 'fault.json'), value),
    calls: () => fs.existsSync(path.join(tmp, 'calls.jsonl')) ? fs.readFileSync(path.join(tmp, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [] };
}

function addClaudeProfile(f, place, tag = 'v1.0.0') {
  const prior = f.releases[tag], folder = path.join(place, 'plugins/cache/mono-marketplace/mono', prior.version);
  fs.mkdirSync(path.dirname(folder), { recursive: true }); cloneTree(prior.folder, folder);
  const entry = { source: { source: 'github', repo: 'darkdepot/mono', ref: tag } };
  atomicJson(path.join(place, 'settings.json'), { extraKnownMarketplaces: { 'mono-marketplace': { ...entry, autoUpdate: false } } });
  atomicJson(path.join(place, 'plugins/known_marketplaces.json'), { 'mono-marketplace': entry });
  atomicJson(path.join(place, 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': [{ scope: 'user', installPath: folder, version: prior.version, gitCommitSha: prior.sha }] } });
}

test('pack ps fixture distinguishes live and missing processes and returns the parent row', t => {
  const { env } = fixture(t);
  const ps = (...args) => spawnSync('ps', args, { env, encoding: 'utf8' });
  const stamp = 'Mon Jan  1 00:00:00 2024';
  assert.equal(ps('-p', String(process.pid), '-o', 'lstart=').stdout.trim(), stamp);
  assert.equal(ps('-p', '2147483647', '-o', 'lstart=').status, 1);
  assert.equal(ps('-ww', '-axo', 'pid=,ppid=,pgid=,stat=,uid=,lstart=').stdout.trim(),
    `${process.pid} 1 ${process.pid} S ${process.getuid()} ${stamp}`);
  assert.equal(ps('-axo', 'pid=,lstart=').stdout.trim(), `${process.pid} ${stamp}`);
});

test('pack repo template disables background maintenance, clones without hardlinks, and cleans up partial builds on failure', t => {
  const f = fixture(t, { tagInstaller: true, workbench: true });
  const tplPackDir = path.join(repoTemplates.get('0-1-1').repo, '.git/objects/pack');
  const clonePackDir = path.join(f.repo, '.git/objects/pack');
  const tplEntries = fs.readdirSync(tplPackDir);
  assert.ok(tplEntries.some(name => name.endsWith('.pack')), `expected repacked template packfile, got ${tplEntries.join(', ')}`);
  assert.deepEqual(tplEntries.filter(name => name.includes('tmp_pack') || name.startsWith('.tmp-')), []);
  const tplPacks = new Map(tplEntries.filter(name => name.endsWith('.pack')).map(name => [name, fs.statSync(path.join(tplPackDir, name)).ino]));
  const clonePacks = fs.readdirSync(clonePackDir).filter(entry => entry.endsWith('.pack'));
  assert.deepEqual(clonePacks.sort(), [...tplPacks.keys()].sort());
  for (const name of clonePacks) {
    const st = fs.statSync(path.join(clonePackDir, name));
    assert.equal(st.nlink, 1, `cloned pack ${name} must not share hardlinks with template`);
    assert.notEqual(st.ino, tplPacks.get(name), `cloned pack ${name} must have its own inode`);
  }
  // A failure after creating version-link must remove the partial staging dir so retries do not cascade with EEXIST.
  assert.throws(() => getRepoTemplate({ qaPublication: true }, { ...f.env, GIT_INDEX_FILE: path.join(f.tmp, 'missing/index') }));
  assert.equal(repoTemplates.has('1-0-0'), false);
  assert.deepEqual(fs.readdirSync(templateRoot).filter(name => name.startsWith('1-0-0-')), []);
  const recovered = fixture(t, { qaPublication: true });
  assert.ok(fs.existsSync(path.join(recovered.repo, 'scripts/qa-publication.mjs')));
});

test('processTable reports the current process uid and start identity', t => {
  let rows;
  try { rows = processTable(); }
  catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') return t.skip('sandbox does not allow ps');
    throw error;
  }
  const self = rows.find(row => row.pid === process.pid);
  assert.equal(self?.uid, process.getuid());
  assert.equal(self.ppid, process.ppid);
  assert.ok(self.procStart);
});

test('processTable accepts a negative uid such as macOS nobody (-2)', t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-ps-negative-uid-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  // A system daemon running as nobody prints uid -2; one such row must not hide the whole table.
  fs.writeFileSync(path.join(bin, 'ps'), `#!/usr/bin/env node
const a = process.argv.slice(2).join(' ');
const start = 'Sat Dec 12 10:00:00 2026';
if (a.includes('pid=,ppid=')) console.log('  1 0 1 Ss -2 ' + start + '\\n  ${process.pid} 1 ${process.pid} S ${process.getuid()} ' + start);
else console.log('  1 ' + start + '\\n  ${process.pid} ' + start);
`);
  fs.chmodSync(path.join(bin, 'ps'), 0o755);
  const runtime = pathToFileURL(path.resolve('scripts/runtime.mjs')).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { processTable } from ${JSON.stringify(runtime)}; console.log(JSON.stringify(processTable().map(r => [r.pid, r.uid])));`],
    { encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
  if (/EPERM|EACCES/.test(result.stderr)) return t.skip('sandbox does not allow the process probe');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[1, -2], [process.pid, process.getuid()]]);
});

function withDarwinProcessStub({ onProbe, stats = { python3Calls: 0, psCommandCalls: 0 } }, fn) {
  const start = 'Mon Dec 21 00:00:00 2026';
  const uid = process.getuid();
  const originalExec = childProcess.execFileSync;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    childProcess.execFileSync = (file, args, options) => {
      if (file === 'ps') {
        const format = args.at(-1);
        if (format === 'pid=,ppid=,pgid=,stat=,uid=,lstart=') {
          return [
            `  1 0 1 Ss 0 ${start}`,
            `  ${process.pid} 1 ${process.pid} S ${uid} ${start}`,
            `  42424 1 42424 S ${uid} ${start}`,
          ].join('\n') + '\n';
        }
        if (format === 'pid=,lstart=') {
          return `  1 ${start}\n  ${process.pid} ${start}\n  42424 ${start}\n`;
        }
        if (format.includes('command=') || format.includes('comm=')) {
          stats.psCommandCalls++;
          throw new Error(`darwin processTable must not invoke ps ${format}`);
        }
      }
      if (file === 'python3' && args[0] === '-I' && args[1] === '-S' && args[2] === '-c') {
        stats.python3Calls++;
        return onProbe(stats.python3Calls, JSON.parse(options.input));
      }
      throw new Error(`unexpected execFileSync in darwin process stub: ${file} ${args.join(' ')}`);
    };
    syncBuiltinESMExports();
    return { value: fn(), stats };
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    childProcess.execFileSync = originalExec;
    syncBuiltinESMExports();
  }
}

test('processTable on darwin retries a failed probe once and fails closed without ps command fallback', async t => {
  await t.test('probe fails once then succeeds -> commands present', () => {
    const { value: rows, stats } = withDarwinProcessStub({
      onProbe: call => {
        if (call === 1) throw new Error('transient probe failure');
        return JSON.stringify([[process.pid, '/usr/bin/node'], [42424, '/bin/codex']]);
      },
    }, () => processTable());
    assert.equal(stats.python3Calls, 2);
    assert.equal(stats.psCommandCalls, 0);
    assert.equal(rows.find(r => r.pid === process.pid)?.command, '/usr/bin/node');
    assert.equal(rows.find(r => r.pid === 42424)?.command, '/bin/codex');
    assert.equal(rows.find(r => r.pid === 1)?.command, '');
  });

  await t.test('probe returns unavailable once then succeeds -> commands present', () => {
    const { value: rows, stats } = withDarwinProcessStub({
      onProbe: call => call === 1 ? 'unavailable\n' : JSON.stringify([[process.pid, '/usr/bin/node'], [42424, '/bin/zsh']]),
    }, () => processTable());
    assert.equal(stats.python3Calls, 2);
    assert.equal(stats.psCommandCalls, 0);
    assert.equal(rows.find(r => r.pid === process.pid)?.command, '/usr/bin/node');
    assert.equal(rows.find(r => r.pid === 42424)?.command, '/bin/zsh');
  });

  await t.test('probe returns empty array once while current process is present -> retries and succeeds', () => {
    const { value: rows, stats } = withDarwinProcessStub({
      onProbe: call => call === 1 ? '[]' : JSON.stringify([[process.pid, '/usr/bin/node'], [42424, '/bin/zsh']]),
    }, () => processTable());
    assert.equal(stats.python3Calls, 2);
    assert.equal(stats.psCommandCalls, 0);
    assert.equal(rows.find(r => r.pid === process.pid)?.command, '/usr/bin/node');
    assert.equal(rows.find(r => r.pid === 42424)?.command, '/bin/zsh');
  });

  await t.test('probe fails twice -> fails closed with empty commands and never calls ps command=', () => {
    const { value: rows, stats } = withDarwinProcessStub({
      onProbe: call => {
        if (call === 1) throw new Error('probe fail 1');
        return 'not-json';
      },
    }, () => processTable());
    assert.equal(stats.python3Calls, 2);
    assert.equal(stats.psCommandCalls, 0);
    assert.deepEqual(rows.map(r => [r.pid, r.command]), [[1, ''], [process.pid, ''], [42424, '']]);
  });

  await t.test('specific process missing from probe stays empty without retry', () => {
    const { value: rows, stats } = withDarwinProcessStub({
      onProbe: () => JSON.stringify([[process.pid, '/usr/bin/node']]),
    }, () => processTable());
    assert.equal(stats.python3Calls, 1);
    assert.equal(stats.psCommandCalls, 0);
    assert.equal(rows.find(r => r.pid === process.pid)?.command, '/usr/bin/node');
    assert.equal(rows.find(r => r.pid === 42424)?.command, '');
  });
});

test('installs the released version in every auto-discovered profile and Codex; verifies fresh sessions', async t => {
  const f = fixture(t), result = await f.run();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.equal(result.code, 0);
  assert.equal(result.places.length, 3);
  assert.ok(result.places.every(p => p.expected === '1.1.0' && p.actual === '1.1.0' && p.verified));
  for (const profile of f.profiles) {
    assert.equal(read(path.join(profile, 'settings.json')).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.1.0');
    assert.equal(read(path.join(profile, 'plugins/known_marketplaces.json'))['mono-marketplace'].source.ref, 'v1.1.0');
  }
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  assert.equal(f.calls().filter(c => c.args[0] === '-p' || c.args[0] === 'exec').length, 3);
});

test('a persistent tree mismatch retries once then rolls EVERY place back to the immutable previous tags', async t => {
  const f = fixture(t); f.fault({ tree: true });
  const result = await f.run();
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.equal(result.code, 1);
  assert.ok(result.places.every(place => place.expected === '1.0.0' && place.actual === '1.0.0' && place.verified));
  assert.equal(f.calls().filter(c => c.profile === f.profiles[1] && c.args[1] === 'update').length, 3, 'two installation attempts and a downgrade');
  assert.ok(!f.calls().some(c => ['uninstall', 'remove', 'install'].includes(c.args[1])), 'downgrade uses update, never a destructive reinstall');
  const record = read(path.join(f.root, 'landing/install/v1.1.0.json'));
  assert.ok(record.places.every(place => place.previous.tag === 'v1.0.0'));
});

test('resume from partial install uses the original baseline and only delivers missing places', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), snapshot = path.join(f.root, 'control.json.pre-update-1.1.0');
  const bytes = [fs.readFileSync(baseline), fs.readFileSync(snapshot)];
  // Model a process killed after one install, retaining its first record.
  const prior = f.releases['v1.0.0'], dest = path.join(f.profiles[1], 'plugins/cache/mono-marketplace/mono/1.0.0');
  atomicJson(path.join(f.profiles[1], 'plugins/installed_plugins.json'), { plugins: { 'mono@mono-marketplace': [{ scope: 'user', version: prior.version, gitCommitSha: prior.sha, installPath: dest }] } });
  const progressFile = path.join(f.root, 'landing/install/v1.1.0.progress.json'), progress = read(progressFile);
  delete progress.outcome; atomicJson(progressFile, progress);
  const offset = f.calls().length, result = await f.run();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  const installs = f.calls().slice(offset).filter(c => c.args[0] === 'plugin' && ['update', 'add'].includes(c.args[1]));
  assert.equal(installs.length, 1); assert.equal(installs[0].profile, f.profiles[1]);
  assert.deepEqual(fs.readFileSync(baseline), bytes[0]); assert.deepEqual(fs.readFileSync(snapshot), bytes[1]);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('Codex list scopes by marketplace with 300s timeout, retries a timeout once, falls back when --marketplace is unsupported, and inspect keeps the first error', async t => {
  for (const [scenario, faults, expectedCalls, expectedOutcome, reason] of [
    ['first call times out', ['timeout'], 5, 'admitted', null],
    ['timeout reported by signal', ['timeout-signal'], 5, 'admitted', null],
    ['second timeout outside inspect', ['timeout', 'timeout'], 3, 'stopped', /ETIMEDOUT/],
    ['first timeout inside inspect', [null, null, null, 'timeout'], 5, 'admitted', null],
    ['second timeout inside inspect', [null, null, null, 'timeout', 'timeout'], 5, 'admitted', /ETIMEDOUT/],
    ['parse error inside inspect', [null, null, null, 'invalid-json'], 4, 'admitted', /JSON|Unexpected/],
    ['Codex refusal inside inspect', [null, null, null, 'refused'], 4, 'admitted', /fixture Codex refusal/],
    ['older Codex without --marketplace falls back to unscoped list', ['unsupported-marketplace', null, 'unsupported-marketplace', null, 'unsupported-marketplace', null, 'unsupported-marketplace', null], 8, 'admitted', null],
  ]) await t.test(scenario, async t => {
    const f = fixture(t);
    if (scenario.includes('older Codex')) f.fault({ codexLocal: true });
    fs.writeFileSync(path.join(f.env.CODEX_HOME, 'config.toml'),
      '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.0.0"\n');
    const isListCall = args => args[0] === 'plugin' && args[1] === 'list' && args.at(-1) === '--json';
    const original = childProcess.execFileSync;
    let calls = 0;
    const seenArgs = [];
    t.mock.method(childProcess, 'execFileSync', (file, args, options) => {
      if (file !== 'codex' || !isListCall(args)) return original(file, args, options);
      assert.equal(options.timeout, 300_000);
      seenArgs.push(args.join(' '));
      const fault = faults[calls++];
      if (fault === 'timeout') {
        throw Object.assign(new Error('spawnSync codex ETIMEDOUT'), { code: 'ETIMEDOUT', signal: 'SIGTERM', status: null });
      }
      if (fault === 'timeout-signal') {
        throw Object.assign(new Error('Command failed: codex plugin list --json'), { signal: 'SIGTERM', status: null });
      }
      return original(file, args, { ...options,
        env: { ...options.env, PACK_CODEX_LIST_FAULT: fault ?? '' },
      });
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const result = await f.run({ tag: 'v1.0.0', checkAdmission: true });
    assert.equal(result.outcome, expectedOutcome, JSON.stringify(result));
    const codex = result.places.find(place => place.kind === 'codex');
    if (expectedOutcome === 'stopped') assert.match(result.reason, reason);
    else if (reason) {
      assert.equal(codex.verified, false);
      assert.match(codex.error, reason);
    } else {
      assert.equal(codex.actual, '1.0.0');
      assert.equal(codex.verified, true);
    }
    const simulatedTimeouts = faults.filter(fault => fault?.startsWith('timeout')).length;
    assert.equal(calls, expectedCalls);
    assert.ok(seenArgs.some(line => line === 'plugin list --marketplace mono-marketplace --json'), 'must query mono-marketplace directly');
    if (scenario.includes('older Codex')) {
      assert.ok(seenArgs.includes('plugin list --json'), 'must fall back to unscoped plugin list when --marketplace is rejected');
      assert.equal(result.localCopies.filter(row => row.pluginId === 'mono@mono-dev').length, 1, 'fallback unscoped list must not duplicate mono@mono-dev');
    }
    assert.equal(f.calls().filter(row => row.tool === 'codex' && isListCall(row.args)).length, expectedCalls - simulatedTimeouts);
  });
});

test('MONO-717: bench root inspection and cleanup helpers fail closed on active or unreadable state', async t => {
  const { inspectBenchRoot, cleanupAbandonedBenchRoot } = await import('./verify-pack-state.mjs');

  // Fail-closed checks: unreadable workers.json, live non-watcher process referencing bench or worktree,
  // process table error, and forged watcher.json never mark a bench abandoned or signal unrelated PIDs.
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-bench-probe-'));
  t.after(() => fs.rmSync(probe, { recursive: true, force: true }));
  const corruptBench = path.join(probe, 'mono-bench-corrupt');
  fs.mkdirSync(corruptBench, { recursive: true });
  fs.writeFileSync(path.join(corruptBench, 'workers.json'), '{broken');
  assert.equal(inspectBenchRoot(corruptBench, { processes: () => [] }).active, true);
  assert.equal(inspectBenchRoot(corruptBench, { processes: () => { throw new Error('ps failed'); } }).active, true);

  const procBench = path.join(probe, 'mono-bench-live-cmd');
  atomicJson(path.join(procBench, 'control.json'), { state: 'idle' });
  atomicJson(path.join(procBench, 'workers.json'), {});
  assert.equal(
    inspectBenchRoot(procBench, {
      processes: () => [{ pid: 5555, ppid: 1, group: 5555, state: 'S', procStart: 's', command: `node runner.mjs --root ${procBench}` }],
    }).active,
    true,
  );
  // A process referencing another bench with a longer prefix (mono-bench-live-cmd-2) must NOT keep mono-bench-live-cmd active.
  assert.equal(
    inspectBenchRoot(procBench, {
      processes: () => [{ pid: 5555, ppid: 1, group: 5555, state: 'S', procStart: 's', command: `node runner.mjs --root ${procBench}-2` }],
    }).active,
    false,
  );
  // Forged watcher.json pointing to an unrelated PID must never be signalled during cleanup.
  const signalled = [];
  atomicJson(path.join(procBench, 'watcher.json'), { pid: 7777, procStart: 'unrelated' });
  const cleanedProbe = await cleanupAbandonedBenchRoot(procBench, {
    processes: () => [{ pid: 7777, ppid: 1, group: 7777, state: 'S', procStart: 'unrelated', command: 'vim notes.txt' }],
    kill: (pid, sig) => signalled.push([pid, sig]),
  });
  assert.equal(cleanedProbe.cleaned, true);
  assert.deepEqual(signalled, [], 'unrelated process from forged watcher.json must never be signalled');

  // 4. Round-1 regressions (all 5 blockers):
  // (a) Corrupt/missing control.json, missing workers.json, or non-boolean halt fail closed (never deleted).
  const corruptControl = path.join(probe, 'mono-bench-corrupt-control');
  atomicJson(path.join(corruptControl, 'workers.json'), {});
  fs.writeFileSync(path.join(corruptControl, 'control.json'), '{broken');
  assert.equal(inspectBenchRoot(corruptControl, { processes: () => [] }).active, true);
  assert.equal((await cleanupAbandonedBenchRoot(corruptControl, { processes: () => [] })).cleaned, false);
  assert.equal(fs.existsSync(corruptControl), true);

  const missingControl = path.join(probe, 'mono-bench-missing-control');
  atomicJson(path.join(missingControl, 'workers.json'), {});
  assert.equal(inspectBenchRoot(missingControl, { processes: () => [] }).active, true);
  assert.equal((await cleanupAbandonedBenchRoot(missingControl, { processes: () => [] })).cleaned, false);
  assert.equal(fs.existsSync(missingControl), true);

  const badHalt = path.join(probe, 'mono-bench-bad-halt');
  atomicJson(path.join(badHalt, 'workers.json'), {});
  atomicJson(path.join(badHalt, 'control.json'), { state: 'active', halt: 'yes' });
  assert.equal(inspectBenchRoot(badHalt, { processes: () => [] }).active, true);
  assert.equal((await cleanupAbandonedBenchRoot(badHalt, { processes: () => [] })).cleaned, false);
  assert.equal(fs.existsSync(badHalt), true);

  const missingWorkers = path.join(probe, 'mono-bench-missing-workers');
  atomicJson(path.join(missingWorkers, 'control.json'), { state: 'active', halt: false });
  assert.equal(inspectBenchRoot(missingWorkers, { processes: () => [] }).active, true);
  assert.equal((await cleanupAbandonedBenchRoot(missingWorkers, { processes: () => [] })).cleaned, false);
  assert.equal(fs.existsSync(missingWorkers), true);

  // (b) A runner passing --watcher /pack/scripts/watch-workers.mjs is NOT misidentified as a watcher (never killed/deleted).
  const spoofBench = path.join(probe, 'mono-bench-runner-arg');
  atomicJson(path.join(spoofBench, 'control.json'), { state: 'active' });
  atomicJson(path.join(spoofBench, 'workers.json'), {});
  const runnerKills = [];
  const runnerRows = () => [{
    pid: 8888, ppid: 1, group: 8888, state: 'S', procStart: 'runner-start',
    argv: [process.execPath, 'runner.mjs', '--root', spoofBench, '--watcher', '/pack/scripts/watch-workers.mjs'],
    command: `${process.execPath} runner.mjs --root ${spoofBench} --watcher /pack/scripts/watch-workers.mjs`,
  }];
  assert.equal(inspectBenchRoot(spoofBench, { processes: runnerRows }).active, true);
  const spoofRes = await cleanupAbandonedBenchRoot(spoofBench, { processes: runnerRows, kill: (pid, sig) => runnerKills.push([pid, sig]) });
  assert.equal(spoofRes.cleaned, false);
  assert.deepEqual(runnerKills, [], 'live runner with watch-workers.mjs in flag value must never be signalled');
  assert.equal(fs.existsSync(spoofBench), true);

  // (c) Process-table read failure while stopping a watcher returns unknown and NEVER sends a signal to a potentially reused PID.
  const flakyBench = path.join(probe, 'mono-bench-flaky-ps');
  atomicJson(path.join(flakyBench, 'control.json'), { state: 'active' });
  atomicJson(path.join(flakyBench, 'workers.json'), {});
  let psCalls = 0;
  const flakyKills = [];
  const flakyPs = () => {
    psCalls += 1;
    if (psCalls <= 2) {
      return [{
        pid: 9991, ppid: 1, group: 9991, state: 'S', procStart: 'w-start',
        argv: [process.execPath, '/pack/scripts/watch-workers.mjs', '--root', flakyBench],
        command: `${process.execPath} /pack/scripts/watch-workers.mjs --root ${flakyBench}`,
      }];
    }
    throw new Error('ps failed mid-stop');
  };
  const flakyRes = await cleanupAbandonedBenchRoot(flakyBench, { processes: flakyPs, kill: (pid, sig) => flakyKills.push([pid, sig]) });
  assert.equal(flakyRes.cleaned, false);
  assert.equal(flakyRes.active, true);
  assert.deepEqual(flakyKills, [], 'must not signal watcher PID when process table read fails');
  assert.equal(fs.existsSync(flakyBench), true);

  // (d) Concurrent dispatch holding benchDir/dispatch.lock prevents cleanup from removing its lock/directory.
  const lockedBench = path.join(probe, 'mono-bench-locked');
  atomicJson(path.join(lockedBench, 'control.json'), { state: 'active' });
  atomicJson(path.join(lockedBench, 'workers.json'), {});
  const { withLock } = await import('./runtime.mjs');
  await withLock(path.join(lockedBench, 'dispatch.lock'), async () => {
    const res = await cleanupAbandonedBenchRoot(lockedBench, { processes: () => [] });
    assert.equal(res.cleaned, false);
    assert.equal(res.active, true);
    assert.equal(fs.existsSync(path.join(lockedBench, 'dispatch.lock')), true);
    assert.equal(fs.existsSync(lockedBench), true);
  });

  // (e) Real OS argv detection on macOS/Linux (using real processTable + readSystemArgv):
  // detects a live `node runner.mjs --root <bench>` child as active and detects a real `watch-workers.mjs` child as watcher.
  // Synchronized via explicit READY/close handshakes (no fixed 150ms sleeps), 60s emergency ceiling, and finally cleanup.
  const realBench = path.join(probe, 'mono-bench-real-os');
  atomicJson(path.join(realBench, 'control.json'), { state: 'active' });
  atomicJson(path.join(realBench, 'workers.json'), {});
  const runnerScript = path.join(probe, 'runner.mjs');
  const watcherScript = path.join(probe, 'watch-workers.mjs');
  const readyChildCode = "process.on('SIGTERM', () => process.exit(0));\nprocess.stdout.write('READY\\n');\nsetInterval(() => {}, 60_000);\n";
  fs.writeFileSync(runnerScript, readyChildCode);
  fs.writeFileSync(watcherScript, readyChildCode);
  const realRunner = await spawnManagedChild(
    process.execPath,
    [runnerScript, '--root', realBench],
    { readyMarker: 'READY', emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'mono-717-real-runner' },
  );
  try {
    const seenRunner = inspectBenchRoot(realBench);
    assert.equal(seenRunner.active, true, `real OS runner must be detected via argv: ${JSON.stringify(seenRunner)}`);
  } finally {
    await realRunner.stop({ signal: 'SIGKILL' });
  }

  const realWatcher = await spawnManagedChild(
    process.execPath,
    [watcherScript, '--root', realBench, '--config', path.join(probe, 'cfg.json')],
    { readyMarker: 'READY', emergencyTimeoutMs: DEFAULT_CHILD_EMERGENCY_MS, label: 'mono-717-real-watcher' },
  );
  try {
    const seenWatcher = inspectBenchRoot(realBench);
    assert.equal(seenWatcher.active, false, `real OS watch-workers.mjs must be classified as watcher, not active runner: ${JSON.stringify(seenWatcher)}`);
    assert.ok(seenWatcher.watchers.some(w => w.pid === realWatcher.pid), `expected real watcher pid ${realWatcher.pid} in ${JSON.stringify(seenWatcher.watchers)}`);
    const realClean = await cleanupAbandonedBenchRoot(realBench);
    await realWatcher.waitForExit({ timeoutMs: DEFAULT_CHILD_EMERGENCY_MS });
    assert.equal(realClean.cleaned, true, JSON.stringify(realClean));
    assert.equal(fs.existsSync(realBench), false);
  } finally {
    await realWatcher.stop();
  }

  // (e2) MONO-1086 regression: post-SIGTERM kernel teardown where ps still lists the exiting watcher
  // while argv read temporarily returns empty must confirm exit via isLive / next poll instead of failing
  // with "identity unavailable after SIGTERM", while a still-live unreadable process fails closed without SIGKILL.
  const midExitBench = path.join(probe, 'mono-bench-mid-exit');
  atomicJson(path.join(midExitBench, 'control.json'), { state: 'active', halt: false });
  atomicJson(path.join(midExitBench, 'workers.json'), {});
  let midExitSignalled = false;
  let midExitPollsAfterTerm = 0;
  const midExitSignals = [];
  const midExitClean = await cleanupAbandonedBenchRoot(midExitBench, {
    processes: () => {
      if (midExitSignalled && midExitPollsAfterTerm >= 2) return [];
      return [{ pid: 9993, ppid: 1, group: 9993, state: 'S', procStart: 'mid-exit-start', command: 'node' }];
    },
    readArgv: () => {
      if (!midExitSignalled) return new Map([[9993, [process.execPath, '/pack/scripts/watch-workers.mjs', '--root', midExitBench]]]);
      midExitPollsAfterTerm += 1;
      return new Map();
    },
    isLive: () => midExitPollsAfterTerm < 2,
    kill: (pid, sig) => {
      midExitSignals.push([pid, sig]);
      if (sig === 'SIGTERM') midExitSignalled = true;
    },
    sleep: async () => {},
  });
  assert.equal(midExitClean.cleaned, true, JSON.stringify(midExitClean));
  assert.deepEqual(midExitSignals, [[9993, 'SIGTERM']]);
  assert.equal(fs.existsSync(midExitBench), false);

  const stuckArgvBench = path.join(probe, 'mono-bench-stuck-argv');
  atomicJson(path.join(stuckArgvBench, 'control.json'), { state: 'active', halt: false });
  atomicJson(path.join(stuckArgvBench, 'workers.json'), {});
  let stuckSignalled = false;
  const stuckSignals = [];
  const stuckClean = await cleanupAbandonedBenchRoot(stuckArgvBench, {
    processes: () => [{ pid: 9994, ppid: 1, group: 9994, state: 'S', procStart: 'stuck-start', command: 'node' }],
    readArgv: () => (stuckSignalled
      ? new Map()
      : new Map([[9994, [process.execPath, '/pack/scripts/watch-workers.mjs', '--root', stuckArgvBench]]])),
    isLive: () => true,
    kill: (pid, sig) => {
      stuckSignals.push([pid, sig]);
      if (sig === 'SIGTERM') stuckSignalled = true;
    },
    sleep: async () => {},
    stopTimeoutMs: 5,
    killTimeoutMs: 5,
  });
  assert.equal(stuckClean.cleaned, false, 'live process with persistently unreadable argv must fail closed');
  assert.equal(stuckClean.active, true);
  assert.deepEqual(stuckSignals, [[9994, 'SIGTERM']], 'must never escalate to SIGKILL when identity stays unreadable');
  assert.equal(fs.existsSync(stuckArgvBench), true);

  // (e3) MONO-1086 regression: a live unrelated process mid-fork/execve during the bulk argv read
  // succeeds on the targeted single-PID retry instead of false-blocking with "process argv unavailable for live pid",
  // while a persistently unreadable live process still fails closed.
  const execRaceBench = path.join(probe, 'mono-bench-exec-race');
  atomicJson(path.join(execRaceBench, 'control.json'), { state: 'active', halt: false });
  atomicJson(path.join(execRaceBench, 'workers.json'), {});
  let argvCalls = 0;
  const execRaceRes = inspectBenchRoot(execRaceBench, {
    processes: () => [{ pid: 9995, ppid: 1, group: 9995, state: 'R', uid: process.getuid(), procStart: 'exec-start', command: '' }],
    readArgv: () => (++argvCalls === 1 ? new Map() : new Map([[9995, ['/usr/bin/git', 'status']]])),
    isLive: () => true,
  });
  assert.equal(execRaceRes.active, false, `mid-execve unrelated pid must resolve on retry: ${JSON.stringify(execRaceRes)}`);
  assert.equal(argvCalls, 2);
  const unreadableLive = inspectBenchRoot(execRaceBench, {
    processes: () => [{ pid: 9996, ppid: 1, group: 9996, state: 'S', uid: process.getuid(), procStart: 'opaque-start', command: '' }],
    readArgv: () => new Map(),
    isLive: () => true,
  });
  assert.equal(unreadableLive.active, true);
  assert.match(unreadableLive.reason, /process argv unavailable for live pid 9996/);

  // (f) Round-2 regression: a late watcher appearing on finalCheck is never left behind after directory deletion.
  const lateWatcherBench = path.join(probe, 'mono-bench-late-watcher');
  atomicJson(path.join(lateWatcherBench, 'control.json'), { state: 'active', halt: false });
  atomicJson(path.join(lateWatcherBench, 'workers.json'), {});
  let lateCalls = 0;
  const lateClean = await cleanupAbandonedBenchRoot(lateWatcherBench, {
    processes: () => {
      lateCalls += 1;
      // First two checks (initial + lockedCheck) see 0 watchers; finalCheck right before delete sees a newly spawned watcher!
      if (lateCalls >= 3) {
        return [{
          pid: 9992, ppid: 1, group: 9992, state: 'S', procStart: 'late-w',
          argv: [process.execPath, '/pack/scripts/watch-workers.mjs', '--root', lateWatcherBench],
          command: `${process.execPath} /pack/scripts/watch-workers.mjs --root ${lateWatcherBench}`,
        }];
      }
      return [];
    },
    kill: () => {},
  });
  assert.equal(lateClean.cleaned, false, 'must not delete bench directory when a watcher appears on finalCheck');
  assert.equal(lateClean.active, true);
  assert.match(lateClean.reason, /watcher restarted/);
  assert.equal(fs.existsSync(lateWatcherBench), true);

  // (g) Process-exit / zombie / PID-reuse race between ps and argv read: dead/zombie/reused processes do not fail-block,
  //     while genuinely live processes and unreadable stat/ps still fail closed.
  const { isProcessStillLive } = await import('./verify-pack-state.mjs');
  const row = { pid: 4702, procStart: 'Mon Dec 21 02:27:00 2026' };
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const esrch = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  const eperm = Object.assign(new Error('EPERM'), { code: 'EPERM' });

  // Linux: ENOENT, zombie (Z), dead (X), or reused PID -> false; live same PID or EACCES -> true.
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => { throw enoent; } }), false);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node (v22)) Z 1 4702 4702' }), false);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) X 1 4702 4702' }), false);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) S 1 4702 4702', readStart: () => 'Mon Dec 21 02:28:00 2026' }), false);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) S 1 4702 4702', readStart: () => 'Mon Dec 21 02:27:00 2026' }), true);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) S 1 4702 4702', readStart: () => '-' }), true);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => { throw eacces; } }), true);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) S 1 4702 4702', readStart: () => null, kill: () => { throw esrch; } }), false);
  assert.equal(isProcessStillLive(row, { platform: 'linux', readFileSync: () => '4702 (node) S 1 4702 4702', readStart: () => null, kill: () => { throw eperm; } }), true);

  // macOS: exited (ps status 1 + ESRCH, or empty output + ESRCH), zombie (Z+), or reused PID -> false;
  //        live same PID, empty output with live kill(0), unparseable lstart ("S -"), or ps error -> true.
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => { throw Object.assign(new Error('gone'), { status: 1, stderr: '' }); }, kill: () => { throw esrch; } }), false);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => '', kill: () => { throw esrch; } }), false);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => '', kill: () => true }), true);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => 'S    -\n' }), true);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => 'Z+   Mon Dec 21 02:27:00 2026\n' }), false);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => 'S    Mon Dec 21 02:28:00 2026\n' }), false);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => 'S    Mon Dec 21 02:27:00 2026\n' }), true);
  assert.equal(isProcessStillLive(row, { platform: 'darwin', execFile: () => { throw Object.assign(new Error('ps failed'), { status: 1, stderr: 'permission denied' }); } }), true);
});

test('a disappeared remembered place stops until explicitly removed, retaining the first record', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), bytes = fs.readFileSync(baseline);
  fs.rmSync(f.profiles[1], { recursive: true, force: true });
  const stopped = await f.run(); assert.equal(stopped.outcome, 'stopped'); assert.match(stopped.reason, /remembered place disappeared/);
  const result = await f.run({ removePlaces: [f.profiles[1]] });
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(result.places.length, 2);
  assert.deepEqual(fs.readFileSync(baseline), bytes);
  assert.equal((await f.run()).outcome, 'installed', 'explicit retirement persists for the next run');
});

test('catalog refusal restores BOTH previous profile records and the original control', async t => {
  const f = fixture(t), files = ['settings.json', 'plugins/known_marketplaces.json'].map(file => path.join(f.profiles[0], file)), values = files.map(read);
  f.fault({ catalog: true }); const result = await f.run();
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  files.forEach((file, i) => assert.deepEqual(read(file), values[i]));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('fresh session missing mono:ship triggers rollback even when all installed bytes match', async t => {
  const f = fixture(t); f.fault({ skill: true }); const result = await f.run();
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.match(result.reason, /fresh session/);
  assert.ok(result.places.every(place => place.actual === '1.0.0' && place.verified));
});

test('failure during replacement and after switch never leaves an installer halt behind', async t => {
  for (const fault of ['replace', 'after-switch']) await t.test(fault, async t => {
    const f = fixture(t);
    if (fault === 'replace') f.fault({ replace: true });
    const result = await installPack(
      fault === 'after-switch' ? { ...f.options, onAfterSwitch: () => { throw new Error('post-switch failed'); } } : f.options,
      f.host,
    );
    assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
    assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  });
});

test('tree verification catches modes, links, missing and extra files independently of version strings', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const folder = path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.1.0');
  fs.chmodSync(path.join(folder, 'executable'), 0o644);
  fs.unlinkSync(path.join(folder, 'version-link')); fs.symlinkSync('wrong', path.join(folder, 'version-link'));
  fs.writeFileSync(path.join(folder, 'extra'), 'unexpected'); fs.rmSync(path.join(folder, 'skills/ship/SKILL.md'));
  const offset = f.calls().length;
  const result = await f.run();
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.ok(result.places.every(place => place.actual === '1.0.0' && place.verified));
  assert.equal(f.calls().slice(offset).filter(c => c.profile === f.profiles[0] && c.args[1] === 'update').length, 3, 'two no-op repair attempts then downgrade');
  assert.equal(fs.statSync(path.join(folder, 'executable')).mode & 0o111, 0);
  assert.equal(fs.readlinkSync(path.join(folder, 'version-link')), 'wrong');
  assert.equal(fs.existsSync(path.join(folder, 'extra')), true);
});

test('a killed installer resumes after first place replacement without losing rollback targets or original control', t => {
  const f = fixture(t); f.fault({ crash: true });
  const first = spawnSync(process.execPath, [f.runner], { env: f.env, encoding: 'utf8' });
  assert.equal(first.signal, 'SIGKILL', first.stdout + first.stderr);
  assert.equal(read(path.join(f.root, 'control.json')).halt ?? false, false);
  const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), snapshot = path.join(f.root, 'control.json.pre-update-1.1.0');
  const bytes = [fs.readFileSync(baseline), fs.readFileSync(snapshot)], offset = f.calls().length;
  const second = spawnSync(process.execPath, [f.runner], { env: f.env, encoding: 'utf8' });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.stdout.trim().split('\n').length, 1, 'single JSON machine result');
  assert.equal(JSON.parse(second.stdout).outcome, 'installed');
  assert.equal(f.calls().slice(offset).filter(c => c.profile === f.profiles[0] && c.args[1] === 'update').length, 0, 'already matching place is not reinstalled');
  assert.deepEqual(fs.readFileSync(baseline), bytes[0]); assert.deepEqual(fs.readFileSync(snapshot), bytes[1]);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('a clean HOME installs default profiles plus explicitly named new profiles', async t => {
  const f = fixture(t); fs.rmSync(f.home, { recursive: true, force: true }); fs.mkdirSync(f.home);
  const extra = path.join(f.home, '.claude-extra'), result = await f.run({ profiles: [extra] });
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(result.places.length, 3);
  assert.ok(result.places.every(place => place.verified));
});

test('wrong installed commit or Codex revision cannot pass on a matching version string', async t => {
  for (const fault of ['commit', 'codexRevision']) await t.test(fault, async t => {
    const f = fixture(t); f.fault({ [fault]: true }); const result = await f.run();
    assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
    assert.ok(result.places.every(place => place.actual === '1.0.0' && place.verified));
  });
});

test('wave verify precedes installation, close follows verification, and failed verification never installs or closes', async t => {
  for (const allowed of [true, false]) await t.test(String(allowed), async t => {
    const f = fixture(t), cycle = [];
    f.host.verifyDrain = async (args, held) => {
      assert.deepEqual(held, { underInstallLocks: true });
      assert.equal(fs.existsSync(path.join(f.root, 'dispatch.lock')), false);
      assert.equal(fs.existsSync(path.join(f.root, 'launch.lock')), false);
      assert.equal(read(path.join(f.root, 'control.json')).halt ?? false, false);
      assert.equal(args['install-sha'], f.releases['v1.1.0'].sha); cycle.push('verify');
      return { code: allowed ? 0 : 1 };
    };
    f.host.closeDrain = async args => { assert.ok(JSON.parse(args.evidence).every(place => place.verified)); cycle.push('close'); return { code: 0 }; };
    const result = await installPack({ ...f.options, wave: true }, f.host);
    assert.equal(result.outcome, allowed ? 'installed' : 'stopped', JSON.stringify(result));
    assert.deepEqual(cycle, allowed ? ['verify', 'close'] : ['verify']);
    if (!allowed) assert.ok(!f.calls().some(c => ['update', 'add'].includes(c.args[1])));
    assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  });
});

test('a corrected release can be retried after completed rollback without recapturing previous versions', async t => {
  const f = fixture(t); f.fault({ tree: true }); assert.equal((await f.run()).outcome, 'rolled-back');
  const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), bytes = fs.readFileSync(baseline);
  f.fault({}); assert.equal((await f.run()).outcome, 'installed');
  assert.deepEqual(fs.readFileSync(baseline), bytes);
});

test('local development and foreign project copies are reported and never updated by the pack installer', async t => {
  const f = fixture(t), file = path.join(f.profiles[0], 'plugins/installed_plugins.json'), registry = read(file);
  const local = { scope: 'project', installPath: '/local/mono', projectPath: '/product', version: '0.0.0' };
  registry.plugins['mono@mono-dev'] = [local];
  registry.plugins['mono@mono-marketplace'].push(local); atomicJson(file, registry);
  const result = await f.run(); assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.equal(result.localCopies.length, 2);
  assert.ok(result.localCopies.every(row => row.projectPath === '/product' && row.version === '0.0.0'));
  assert.ok(f.calls().every(row => !row.args.includes('--scope')), 'no project update commands');
  assert.deepEqual(read(file).plugins['mono@mono-dev'], [local]);
  assert.deepEqual(read(file).plugins['mono@mono-marketplace'].filter(row => row.projectPath), [local]);
});

test('interruption between the two profile replacements restores the original pair when the resumed catalog refuses the pin', async t => {
  const f = fixture(t), settings = path.join(f.profiles[0], 'settings.json'), known = path.join(f.profiles[0], 'plugins/known_marketplaces.json');
  const original = [read(settings), read(known)], runner = fs.readFileSync(f.runner, 'utf8');
  const interrupted = path.join(f.tmp, 'pin-crash.mjs');
  fs.writeFileSync(interrupted, `import fs from 'node:fs'; const rename=fs.renameSync;
fs.renameSync=(from,to)=>{rename(from,to);if(to===${JSON.stringify(settings)}&&JSON.parse(fs.readFileSync(to)).extraKnownMarketplaces['mono-marketplace'].source.ref==='v1.1.0')process.kill(process.pid,'SIGKILL')};\n` + runner);
  const first = spawnSync(process.execPath, [interrupted], { env: f.env, encoding: 'utf8' });
  assert.equal(first.signal, 'SIGKILL', first.stdout + first.stderr);
  assert.equal(read(settings).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.1.0');
  assert.equal(read(known)['mono-marketplace'].source.ref, 'v1.0.0');
  f.fault({ catalog: true });
  const resumed = spawnSync(process.execPath, [f.runner], { env: f.env, encoding: 'utf8' });
  assert.equal(JSON.parse(resumed.stdout).outcome, 'rolled-back', resumed.stdout + resumed.stderr);
  assert.deepEqual([read(settings), read(known)], original);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('a completed installation never restores historical control over later owner changes', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const current = { state: 'draining', halt: true, owner: 'new decision' }, control = path.join(f.root, 'control.json');
  atomicJson(control, current);
  assert.equal((await f.run()).outcome, 'installed'); assert.deepEqual(read(control), current);
});

test('an interrupted Codex metadata write is repaired from the immutable baseline', async t => {
  for (const damaged of ['missing', 'truncated']) await t.test(damaged, async t => {
    const f = workbenchFixture(t); assert.equal((await f.run()).outcome, 'installed');
    const baseline = path.join(f.root, 'landing/install/v1.2.0.json'), bytes = fs.readFileSync(baseline);
    const file = path.join(f.env.CODEX_HOME, 'plugins/cache/mono-marketplace/mono/1.2.0/.codex-marketplace-install.json');
    if (damaged === 'missing') fs.rmSync(file); else fs.writeFileSync(file, '{');
    const offset = f.calls().length, result = await f.run();
    assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(read(file).revision, f.releases['v1.2.0'].sha);
    assert.equal(f.calls().slice(offset).filter(row => row.tool === 'codex' && row.args[1] === 'add').length, 1);
    assert.deepEqual(fs.readFileSync(baseline), bytes);
  });
});

test('a repeat outside Workbench cannot repair a lost Codex proof even with verified progress', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  const file = path.join(f.env.CODEX_HOME, 'plugins/cache/mono-marketplace/mono/1.1.0/.codex-marketplace-install.json');
  const offset = f.calls().length;
  for (const damaged of ['missing', 'truncated']) await t.test(damaged, async () => {
    if (damaged === 'missing') fs.rmSync(file); else fs.writeFileSync(file, '{');
    const result = await f.run();
    assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
    assert.match(result.reason, /previous commit differs/);
    assert.ok(!f.calls().slice(offset).some(c => c.args[1] === 'marketplace'));
  });
});

test('an already matching Claude place disables auto-update without reinstalling its verified plugin', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const file = path.join(f.profiles[0], 'settings.json'), settings = read(file); settings.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true; atomicJson(file, settings);
  const offset = f.calls().length, result = await f.run();
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(read(file).extraKnownMarketplaces['mono-marketplace'].autoUpdate, false);
  assert.ok(!f.calls().slice(offset).some(row => ['update', 'add', 'install'].includes(row.args[1])));
});

test('root paths from shell completion accept a trailing separator', async t => {
  const f = fixture(t), result = await f.run({ root: f.root + path.sep });
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
});

test('a release executable must be executable by its owner, not only by other users', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const file = path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.1.0/executable'); fs.chmodSync(file, 0o641);
  const offset = f.calls().length, result = await f.run();
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.ok(result.places.every(place => place.actual === '1.0.0' && place.verified));
  assert.equal(f.calls().slice(offset).filter(row => row.profile === f.profiles[0] && row.args[1] === 'update').length, 3);
  assert.equal(fs.statSync(file).mode & 0o100, 0, 'same-version update does not replace the corrupt executable');
  assert.ok(fs.statSync(path.join(result.places[0].folders[0], 'executable')).mode & 0o100);
});

test('local-only Claude profiles and Codex local copies are listed without being installed or changed', async t => {
  const f = fixture(t), profile = path.join(f.home, '.claude-dev'), local = { installPath: '/local/mono', projectPath: '/product', version: '0.0.0' };
  const file = path.join(profile, 'plugins/installed_plugins.json'); atomicJson(file, { plugins: { 'mono@mono-dev': [local] } });
  const bytes = fs.readFileSync(file); f.fault({ codexLocal: true });
  const result = await f.run(); assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.equal(result.localCopies.length, 2); assert.ok(result.localCopies.some(row => row.place === profile));
  assert.ok(result.localCopies.some(row => row.pluginId === 'mono@mono-dev' && row.source.path === '/local/codex-mono'));
  assert.deepEqual(fs.readFileSync(file), bytes); assert.ok(!f.calls().some(row => row.profile === profile));
});

test('a Claude profile with only a foreign project copy installs the user scope and preserves the local copy', async t => {
  const f = fixture(t), file = path.join(f.profiles[1], 'plugins/installed_plugins.json'), local = { scope: 'project', projectPath: '/product', installPath: '/local/mono', version: '0.0.0' };
  atomicJson(file, { plugins: { 'mono@mono-marketplace': [local] } });
  const result = await f.run(); assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.ok(f.calls().some(row => row.profile === f.profiles[1] && row.args[1] === 'install'));
  assert.deepEqual(read(file).plugins['mono@mono-marketplace'].filter(row => row.projectPath), [local]);
});

test('recovery after close observes the archived wave and replays close without re-verifying empty pending records', async t => {
  const f = fixture(t), archive = path.join(f.root, `landing/installed/${f.releases['v1.1.0'].sha}.json`);
  let verifies = 0, closes = 0;
  f.host.verifyDrain = async () => { verifies++; return { code: 0 }; };
  f.host.closeDrain = async () => { closes++; atomicJson(archive, { closed: true }); if (closes === 1) throw new Error('interrupted after close'); return { code: 0 }; };
  const first = await installPack({ ...f.options, wave: true }, f.host); assert.equal(first.outcome, 'stopped');
  const offset = f.calls().length, second = await installPack({ ...f.options, wave: true }, f.host);
  assert.equal(second.outcome, 'installed', JSON.stringify(second)); assert.equal(verifies, 1); assert.equal(closes, 2);
  assert.ok(!f.calls().slice(offset).some(row => ['add', 'update', 'install'].includes(row.args[1])));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('the CLI isolates its lock group from a live caller and recovers after the installer child is killed', t => {
  const f = fixture(t), args = [path.resolve('scripts/pack-install.mjs'), '--root', f.root, '--repo', f.repo, '--tag', 'v1.1.0', '--config', f.options.config];
  f.fault({ crash: true });
  const first = spawnSync(process.execPath, args, { env: { ...f.env, PACK_REAL_GROUPS: '1' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(first.status, 1, first.stdout + first.stderr); assert.equal(JSON.parse(first.stdout).outcome, 'stopped');
  const holder = read(path.join(f.tmp, 'products/pack-install.lock')); assert.equal(holder.processGroup, holder.pid, 'actual kernel process group is isolated from this still-live test caller');
  assert.equal(read(path.join(f.root, 'control.json')).halt ?? false, false);
  const second = spawnSync(process.execPath, args, { env: { ...f.env, PACK_REAL_GROUPS: '1' }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(second.status, 0, second.stdout + second.stderr); assert.equal(JSON.parse(second.stdout).outcome, 'installed');
  assert.equal(second.stdout.trim().split('\n').length, 1);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('the final restart inventory includes a session opened during installation', async t => {
  const f = fixture(t); let sessions = [];
  f.host.processes = () => sessions; f.host.cwdOf = () => '/product';
  const result = await installPack({
    ...f.options,
    onAfterSwitch: () => { sessions = [{ pid: 5432, command: 'claude --continue', state: 'S', procStartEpoch: Date.now() }]; },
  }, f.host);
  assert.equal(result.outcome, 'installed'); assert.equal(result.restart[0].pid, 5432); assert.equal(result.restart[0].cwd, '/product');
});

test('same-version no-op update cannot repair missing files, extra directories or changed symlinks; rollback is verified', async t => {
  for (const change of ['missing', 'extra', 'symlink']) await t.test(change, async t => {
    const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
    const folder = path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.1.0');
    if (change === 'missing') fs.rmSync(path.join(folder, 'executable'));
    if (change === 'extra') fs.mkdirSync(path.join(folder, 'unexpected'));
    if (change === 'symlink') { fs.unlinkSync(path.join(folder, 'version-link')); fs.symlinkSync('elsewhere', path.join(folder, 'version-link')); }
    const offset = f.calls().length, result = await f.run();
    assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
    assert.ok(result.places.every(place => place.actual === '1.0.0' && place.verified));
    assert.equal(f.calls().slice(offset).filter(row => row.profile === f.profiles[0] && row.args[1] === 'update').length, 3);
    assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  });
});

test('an unrelated products root cannot exclude the installing product from holder checks and locks', async t => {
  const f = fixture(t), productsRoot = path.join(f.tmp, 'unrelated-products'); fs.mkdirSync(productsRoot);
  const result = await f.run({ productsRoot });
  assert.equal(result.outcome, 'stopped'); assert.match(result.reason, /--root must be a product/);
  assert.equal(f.calls().length, 0); assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});


test('the public CLI bootstraps absent own state, including a missing products directory', t => {
  for (const missing of ['control', 'workers', 'products']) {
    const f = fixture(t);
    if (missing === 'products') fs.rmSync(path.dirname(f.root), { recursive: true });
    else fs.rmSync(path.join(f.root, missing + '.json'));
    const result = spawnSync(process.execPath, [path.resolve('scripts/pack-install.mjs'), '--root', f.root, '--repo', f.repo, '--tag', 'v1.1.0', '--config', f.options.config, '--breaking'], { env: f.env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(JSON.parse(result.stdout).outcome, 'installed');
    assert.deepEqual(read(path.join(f.root, 'workers.json')), {});
    assert.deepEqual(read(path.join(f.root, 'control.json')), missing === 'workers' ? { state: 'idle', custom: 'preserve' } : { state: 'idle' });
  }
});

test('bootstrap never repairs missing or corrupt state in another product', async t => {
  for (const missing of ['control', 'workers', 'corrupt']) await t.test(missing, async t => {
    const f = fixture(t), other = path.join(f.tmp, 'products/other');
    atomicJson(path.join(other, 'control.json'), { state: 'idle' }); atomicJson(path.join(other, 'workers.json'), {});
    if (missing === 'corrupt') fs.writeFileSync(path.join(other, 'workers.json'), '{');
    else fs.rmSync(path.join(other, missing + '.json'));
    const result = await f.run();
    assert.equal(result.outcome, 'stopped');
    if (missing === 'control') {
      assert.ok(result.reason.includes(other));
      assert.match(result.reason, /remove the directory.*restore control\.json/);
    }
    if (missing === 'corrupt') assert.equal(fs.readFileSync(path.join(other, 'workers.json'), 'utf8'), '{');
    else assert.equal(fs.existsSync(path.join(other, missing + '.json')), false);
    assert.equal(f.calls().length, 0);
  });
});

test('completed same-tag installation extends explicit, discovered and Codex places without overwriting recovery', async t => {
  for (const kind of ['explicit', 'discovered', 'codex']) await t.test(kind, async t => {
    const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
    const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), snapshot = path.join(f.root, 'control.json.pre-update-1.1.0');
    const bytes = [fs.readFileSync(baseline), fs.readFileSync(snapshot)];
    const place = path.join(f.home, kind === 'codex' ? '.codex-other' : '.claude-extra');
    if (kind === 'discovered') addClaudeProfile(f, place);
    const extra = kind === 'codex' ? { env: { ...f.env, CODEX_HOME: place } } : kind === 'explicit' ? { profiles: [place] } : {};
    const offset = f.calls().length, result = await f.run(extra);
    assert.equal(result.outcome, 'installed', JSON.stringify(result));
    assert.equal(result.places.length, 4); assert.ok(result.places.every(row => row.verified));
    assert.deepEqual(fs.readFileSync(baseline), bytes[0]); assert.deepEqual(fs.readFileSync(snapshot), bytes[1]);
    assert.ok(!f.calls().slice(offset).some(row => row.profile !== place && ['add', 'update', 'install'].includes(row.args[1])), 'matching existing places are not replaced');
    const retry = await f.run(); assert.equal(retry.outcome, 'installed', JSON.stringify(retry));
    assert.ok(retry.places.some(row => row.place === place), 'added place is remembered without flag or env');
  });
});

test('same-version no-op corruption without a preceding release stops and restores control', async t => {
  const f = fixture(t); fs.rmSync(f.home, { recursive: true }); fs.mkdirSync(f.home);
  assert.equal((await f.run()).outcome, 'installed');
  fs.writeFileSync(path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.1.0/executable'), 'corrupt');
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /no previous release/);
  assert.ok(result.places.some(row => row.place === f.profiles[0] && !row.verified));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});


test('added-place recovery survives an interrupted extension and rolls every place back using its first record', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const baseline = path.join(f.root, 'landing/install/v1.1.0.json'), snapshot = path.join(f.root, 'control.json.pre-update-1.1.0');
  const bytes = [fs.readFileSync(baseline), fs.readFileSync(snapshot)];
  const place = path.join(f.home, '.claude-extra'); addClaudeProfile(f, place);
  f.fault({ crash: true });
  const first = spawnSync(process.execPath, [f.runner], { env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(first.signal, 'SIGKILL', first.stdout + first.stderr);
  const extensionFile = path.join(f.root, 'landing/install/v1.1.0.places/000001.json'), extension = fs.readFileSync(extensionFile);
  assert.equal(read(extensionFile).places[0].previous.tag, 'v1.0.0');
  assert.equal(read(path.join(f.root, 'control.json')).halt ?? false, false);
  const another = path.join(f.home, '.claude-another'); addClaudeProfile(f, another);
  const rejection = spawnSync(process.execPath, [f.runner], { env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(rejection.status, 1, rejection.stdout + rejection.stderr);
  const rejected = JSON.parse(rejection.stdout); assert.equal(rejected.outcome, 'stopped'); assert.match(rejected.reason, /incomplete installation/);
  fs.rmSync(another, { recursive: true });
  f.fault({ skill: true });
  const resumed = await f.run({ skipFresh: false }); assert.equal(resumed.outcome, 'rolled-back', JSON.stringify(resumed));
  assert.equal(resumed.places.length, 4); assert.ok(resumed.places.every(row => row.actual === '1.0.0' && row.verified));
  assert.deepEqual(fs.readFileSync(baseline), bytes[0]); assert.deepEqual(fs.readFileSync(snapshot), bytes[1]); assert.deepEqual(fs.readFileSync(extensionFile), extension);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  f.fault({}); assert.equal((await f.run()).outcome, 'installed'); assert.deepEqual(fs.readFileSync(extensionFile), extension);
  fs.rmSync(place, { recursive: true }); assert.match((await f.run()).reason, /remembered place disappeared/);
  assert.equal((await f.run({ removePlaces: [place] })).outcome, 'installed');
});

test('completed wave permits a new profile without re-verifying an already archived wave', async t => {
  const f = fixture(t); let verifies = 0, closes = 0;
  const archive = path.join(f.root, 'landing/installed', `${f.releases['v1.1.0'].sha}.json`);
  f.host.verifyDrain = () => { verifies++; return { code: 0 }; };
  f.host.closeDrain = () => { closes++; atomicJson(archive, { closed: true }); return { code: 0 }; };
  assert.equal((await f.run({ wave: true })).outcome, 'installed');
  const place = path.join(f.home, '.claude-extra'); addClaudeProfile(f, place);
  const result = await f.run({ wave: true });
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(result.places.length, 4);
  assert.equal(verifies, 1); assert.equal(closes, 2);
});

test('review regression: compatible installs reject structurally invalid own and foreign controls', async t => {
  for (const own of [true, false]) for (const value of [null, [], {}, { state: 'broken' }, { state: 'idle', halt: 'yes' }]) {
    const f = fixture(t), dir = own ? f.root : path.join(f.tmp, 'products/other');
    atomicJson(path.join(dir, 'workers.json'), {}); atomicJson(path.join(dir, 'control.json'), value);
    const bytes = fs.readFileSync(path.join(dir, 'control.json')), result = await f.run();
    assert.equal(result.outcome, 'stopped', JSON.stringify({ value, result }));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'control.json')), bytes);
    assert.equal(f.calls().length, 0);
  }
});

test('review regression: canonical profile aliases create one immutable added-place record', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const place = path.join(f.home, '.claude-extra'); addClaudeProfile(f, place);
  const result = await f.run({ profiles: [place + '/', place + '/.'] });
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.equal(result.places.length, 4);
  const extension = read(path.join(f.root, 'landing/install/v1.1.0.places/000001.json'));
  assert.equal(extension.places.length, 1); assert.equal((await f.run()).outcome, 'installed');
});

test('review regression: clean added place resumes before its directory exists but completed disappearance stops', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  const place = path.join(f.tmp, 'external-profile'); assert.equal((await f.run({ profiles: [place] })).outcome, 'installed');
  const extensionFile = path.join(f.root, 'landing/install/v1.1.0.places/000001.json'), bytes = fs.readFileSync(extensionFile);
  fs.rmSync(place, { recursive: true });
  fs.rmSync(path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.0.0'), { recursive: true });
  addClaudeProfile(f, f.profiles[0]);
  const file = path.join(f.root, 'landing/install/v1.1.0.progress.json'), progress = read(file);
  delete progress.outcome; progress.places = progress.places.filter(row => row.place !== place);
  progress.intents = progress.intents.filter(row => row.place !== place); // interrupted before the first create
  atomicJson(file, progress);
  const result = await f.run(); assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.equal(result.places.length, 4); assert.deepEqual(fs.readFileSync(extensionFile), bytes);
  fs.rmSync(place, { recursive: true }); assert.match((await f.run()).reason, /remembered place disappeared/);
});

function addRelease(f, version) {
  const git = (...args) => execFileSync('git', [...NO_AUTO_MAINT, '-C', f.repo, ...args], { env: f.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  fs.writeFileSync(path.join(f.repo, 'VERSION'), version + '\n'); git('add', '.'); git('commit', '-qm', version); git('tag', '-f', 'v' + version);
  const folder = path.join(f.tmp, version + '-extra');
  cloneTree(f.repo, folder, { skip: ['.git'] });
  f.releases['v' + version] = { version, folder, sha: git('rev-parse', 'HEAD') }; atomicJson(path.join(f.tmp, 'releases.json'), f.releases);
}

test('MONO-650 a release with the tester enabled stops before replacement when its release key is missing', async t => {
  const f = fixture(t);
  const pass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-1', head: 'a'.repeat(40),
    base: 'b'.repeat(40), kind: 'no-behavior' });
  atomicJson(f.options.config, pass.config);
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', JSON.stringify(result));
  assert.match(result.reason, /нужен ключ задачи выпуска/);
  assert.deepEqual(result.places.map(row => row.actual), ['1.0.0', '1.0.0', '1.0.0']);
  assert.ok(!fs.existsSync(path.join(f.root, 'landing/install/v1.1.0.progress.json')));
});

async function releaseQa(t, { legacy = false } = {}) {
  const f = fixture(t, { tagInstaller: true });
  const issue = 'TEST-650', merge = f.releases['v1.1.0'].sha;
  const head = 'a'.repeat(40), base = f.releases['v1.0.0'].sha;
  const config = path.join(f.tmp, '.agents/mono-workflow.config.json');
  const pass = writeQaFixtureInputs({ root: f.root, issue, head, base, ...(legacy ? { kind: 'no-behavior' } : {}) });
  atomicJson(config, { ...pass.config, deploy: { targets: [{ kind: 'pack' }] } });
  const record = { issue, head, merge, targets: [{ recipe: { kind: 'pack' } }],
    qaAdmission: { shipCertificate: pass.shipCertificate, state: read(path.join(f.root, 'qa/state.json')) } };
  const recordFile = path.join(f.root, 'landing/deploy', `${head}.json`);
  atomicJson(recordFile, record);
  const script = path.join(f.repo, 'scripts/pack-install.mjs');
  const { installPack: fromTag } = await import(pathToFileURL(script).href);
  const runRelease = (extra, host) => fromTag({ ...f.options, config, issue, ...extra }, { ...f.host, ...host });
  let publication;
  if (legacy) publishPassFile({ ...pass, part: 'report', value: fixtureReport(pass) });
  else {
    const opened = openQaPass({ ...pass, family: 'claude', model: 'fixture-model', effort: 'high', mainVideo: pass.mainVideo });
    writeFixtureVideo(pass.mainVideo);
    recordStep({ ...pass, pass: opened.progress.pass, item: pass.item.id, result: 'passed' });
    publishPassFile({ ...pass, part: 'report', value: fixtureReport(pass, opened) });
    assert.equal(settlePass(pass).action, 'closed');
    const bodyFile = path.join(f.tmp, 'readback.md'), downloadedFile = path.join(f.tmp, 'download.cast');
    fs.writeFileSync(bodyFile, formatQaPublication({ ...pass, launchId: opened.launch.id }));
    fs.copyFileSync(pass.mainVideo, downloadedFile);
    publication = { ...pass, launchId: opened.launch.id, commentId: 'readback-comment', bodyFile, downloadedFile };
  }
  return { ...f, pass, issue, config, record, recordFile, runRelease, publication,
    snapshotFile: path.join(f.root, LEGACY_PUBLICATIONS),
    installProgress: path.join(f.root, 'landing/install/v1.1.0.progress.json'),
    confirm: () => confirmQaPublication({ ...publication, attachmentId: 'readback-attachment' }),
    revoke: () => assert.throws(() => confirmQaPublication(publication), /attachment is missing/),
    manual: (...extra) => {
      const run = spawnSync(process.execPath, [script, '--check-admission', '--root', f.root, '--repo', f.repo,
        '--tag', 'v1.1.0', '--config', config, '--issue', issue, ...extra], { env: f.env, encoding: 'utf8', timeout: 30_000 });
      assert.ifError(run.error);
      const result = JSON.parse(run.stdout);
      assert.equal(run.status, result.code);
      return result;
    },
  };
}

function stoppedBeforeReplacing(result, reason, versions = ['1.0.0', '1.0.0', '1.0.0']) {
  assert.equal(result.outcome, 'stopped', JSON.stringify(result));
  assert.match(result.reason, reason);
  assert.deepEqual(result.places.map(row => row.actual), versions);
}

test('MONO-650 manual and automatic installs read the current publication on every run, including no-op installs', async t => {
  const f = await releaseQa(t);
  f.confirm();
  f.revoke();
  stoppedBeforeReplacing(f.manual(), /не опубликовано/);
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/);
  assert.ok(!fs.existsSync(f.installProgress) && !fs.existsSync(f.snapshotFile));
  assert.deepEqual(read(f.recordFile), f.record);
  f.confirm();
  assert.equal(f.manual().outcome, 'admitted');
  assert.ok(!fs.existsSync(f.installProgress) && !fs.existsSync(f.snapshotFile));
  const result = await f.runRelease();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.ok(!fs.existsSync(f.snapshotFile), 'MONO-1090 never writes legacy QA snapshot');
  f.revoke();
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/, ['1.1.0', '1.1.0', '1.1.0']);
  assert.equal(read(f.installProgress).outcome, 'installed', 'a refused retry does not overwrite previous success');
});

test('MONO-650 wave verification and replay require admission before closing or replacing places', async t => {
  const f = await releaseQa(t);
  const archive = path.join(f.root, 'landing/installed', `${f.record.merge}.json`);
  const host = { verifyDrain: async () => ({ code: 0 }), closeDrain: async args => {
    atomicJson(archive, { evidence: args.evidence });
    return { code: 0 };
  } };
  f.confirm();
  stoppedBeforeReplacing(await f.runRelease({ wave: true }, { ...host, verifyDrain: async () => {
    f.revoke(); return { code: 0 };
  } }), /не опубликовано/);
  assert.ok(!fs.existsSync(archive));
  assert.equal(read(f.installProgress).phase, 'install');
  assert.equal(read(f.installProgress).outcome, undefined);
  f.confirm();
  assert.equal((await f.runRelease({ wave: true }, host)).outcome, 'installed');
  assert.ok(fs.existsSync(archive));
  f.revoke();
  stoppedBeforeReplacing(await f.runRelease({ wave: true }, { ...host, closeDrain: () => assert.fail('replayed a closed wave without admission') }),
    /не опубликовано/, ['1.1.0', '1.1.0', '1.1.0']);
});

test('MONO-650 a partial installation rechecks publication before resuming', async t => {
  const f = await releaseQa(t);
  f.confirm();
  // Interrupt right after the first Claude profile updates, before the second profile is replaced.
  let interrupted = false;
  const first = await f.runRelease({
    onBeforeInspect: ({ place }) => {
      if (!interrupted && place.place === f.profiles[1] && f.calls().some(row => row.profile === f.profiles[0] && row.args[1] === 'update')) {
        interrupted = true;
        throw Object.assign(new Error('interrupted between profiles'), { waiting: true });
      }
    },
  });
  assert.equal(first.outcome, 'waiting', JSON.stringify(first));
  assert.deepEqual(first.places.map(row => row.actual), ['1.1.0', '1.0.0', '1.0.0']);
  f.revoke();
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/, ['1.1.0', '1.0.0', '1.0.0']);
  assert.equal(read(f.installProgress).phase, 'install');
  assert.equal(read(f.installProgress).outcome, undefined);
  f.confirm();
  assert.equal((await f.runRelease()).outcome, 'installed');
});

test('MONO-650 revoking publication waits for replacement under the QA and settings locks', async t => {
  const f = await releaseQa(t);
  f.confirm();
  const revokeScript = path.join(f.tmp, 'revoke.mjs'), resultFile = path.join(f.tmp, 'revocation-result.json');
  // The replacement probe must still notice the very start of a result
  // write under its locks. The reader needs the later, closed file.
  const written = resultFile + '.done';
  const settingsLock = path.join(path.dirname(f.config), 'mono-workflow.settings.lock');
  fs.writeFileSync(revokeScript, `import fs from 'node:fs';
import { confirmQaPublication } from ${JSON.stringify(new URL('./qa-publication.mjs', import.meta.url).href)};
fs.writeFileSync(${JSON.stringify(path.join(f.tmp, 'revocation-started'))}, '');
try { confirmQaPublication(${JSON.stringify(f.publication)}); }
catch (error) {
  fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(error.message));
  fs.writeFileSync(${JSON.stringify(written)}, '');
}`);
  f.fault({ revokeScript, settingsLock });
  const installed = await f.runRelease();
  assert.equal(installed.outcome, 'installed', JSON.stringify(installed));
  assert.deepEqual(read(path.join(f.tmp, 'replacement-observed.json')), { started: true, settled: false, settingsLocked: true });
  await waitForFileState(written, file => fs.existsSync(file), {
    timeoutMs: DEFAULT_CHILD_EMERGENCY_MS,
    label: 'revocation result done marker',
  });
  assert.ok(fs.existsSync(written), 'revocation result was not fully written');
  assert.match(read(resultFile), /attachment is missing/);
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/, ['1.1.0', '1.1.0', '1.1.0']);
});

test('MONO-650 installs from the merged Deploy run after an unmerged run was superseded', async t => {
  const f = await releaseQa(t);
  const head = 'b'.repeat(40), file = path.join(path.dirname(f.recordFile), `${head}.json`);
  const pr = 465, superseded = { issue: f.issue, head, pr, supersededBy: f.record.head, closedAt: Date.now() };
  atomicJson(file, superseded);
  fs.unlinkSync(f.recordFile);
  stoppedBeforeReplacing(await f.runRelease(), /найдено 0/);
  const shipCert465 = f.record.qaAdmission.shipCertificate.replace(/PR: #1\b/, `PR: #${pr}`);
  const expectedFile = path.join(f.root, 'qa', f.record.issue, f.record.head, 'task-expected.json');
  atomicJson(expectedFile, { ...read(expectedFile), shipCertificate: shipCert465 });
  atomicJson(f.recordFile, { ...f.record, pr, qaAdmission: { ...f.record.qaAdmission, shipCertificate: shipCert465 } });
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/);
  f.confirm();
  const result = await f.runRelease();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.ok(result.places.every(place => place.actual === '1.1.0' && place.verified));
  assert.deepEqual(read(file), superseded);
});

test('MONO-650 release lookup binds the unique deploy run to the last first-parent VERSION change', async t => {
  const f = await releaseQa(t);
  f.confirm();
  stoppedBeforeReplacing(await f.run({ config: f.config, issue: f.issue }), /из проверенной копии/);
  fs.unlinkSync(f.recordFile);
  stoppedBeforeReplacing(await f.runRelease(), /найдено 0/);
  atomicJson(f.recordFile, f.record);
  const another = 'b'.repeat(40), otherFile = path.join(path.dirname(f.recordFile), `${another}.json`);
  atomicJson(otherFile, { ...f.record, head: another });
  stoppedBeforeReplacing(await f.runRelease(), /найдено 2/);
  atomicJson(otherFile, { ...f.record, head: another, merge: f.releases['v1.0.0'].sha });
  stoppedBeforeReplacing(await f.runRelease(), /не является последним изменением VERSION/);
  fs.unlinkSync(otherFile);
  atomicJson(f.recordFile, { ...f.record, merge: another });
  stoppedBeforeReplacing(await f.runRelease(), /не является последним изменением VERSION/);
  atomicJson(f.recordFile, f.record);

  // The old merge stays an ancestor and wrote the very same version string.
  fs.writeFileSync(path.join(f.repo, 'VERSION'), '1.0.0\n');
  f.git('commit', '-qam', 'revert release version');
  fs.writeFileSync(path.join(f.repo, 'VERSION'), '1.1.0\n');
  f.git('commit', '-qam', 'release again');
  f.git('tag', '-f', 'v1.1.0');
  stoppedBeforeReplacing(await f.runRelease(), /не является последним изменением VERSION/);
});

test('MONO-650 verified tag checkout can also hold the tracked product settings', async t => {
  const f = await releaseQa(t);
  f.confirm();
  const config = path.join(f.repo, '.agents/mono-workflow.config.json');
  atomicJson(config, read(f.config));
  f.git('add', '.agents/mono-workflow.config.json');
  f.git('commit', '--amend', '--no-edit');
  f.git('tag', '-f', 'v1.1.0');
  atomicJson(f.recordFile, { ...f.record, merge: f.git('rev-parse', 'HEAD') });
  assert.equal(f.manual('--config', config).outcome, 'admitted');
  fs.appendFileSync(path.join(f.repo, 'scripts/qa-gate.mjs'), '\n// A local change\n');
  stoppedBeforeReplacing(f.manual('--config', config), /qa-gate\.mjs: content differs/);
});

test('MONO-650 retry recovers a dead installer settings lock and rechecks publication', async t => {
  const f = await releaseQa(t);
  const lock = path.join(path.dirname(f.config), 'mono-workflow.settings.lock');
  atomicJson(lock, { packInstall: true, pid: 1_900_000_000, processGroup: 1_900_000_000,
    procStart: 'Mon Jan  1 00:00:00 2024', lockId: 'interrupted-installer' });
  stoppedBeforeReplacing(f.manual(), /не опубликовано/);
  assert.ok(!fs.existsSync(lock));
  f.confirm();
  assert.equal(f.manual().outcome, 'admitted');
});

for (const mode of ['earlier', 'pending']) test(`MONO-650 ${mode} still requires a release key, but installs without QA admission`, async t => {
  const f = await releaseQa(t);
  const green = [{ issue: f.issue, head: f.record.head }];
  if (mode === 'earlier') atomicJson(path.join(f.root, 'qa/tester-default.json'), { since: new Date().toISOString(), connected: false, green });
  else atomicJson(path.join(f.root, 'qa/setup.json'), { attempts: [{ id: 'setup', outcome: 'written', green }] });
  stoppedBeforeReplacing(await f.runRelease({ issue: undefined }), /нужен ключ задачи выпуска/);
  assert.equal((await f.runRelease()).outcome, 'installed');
});

test('MONO-650 pack installs without a release key when beforeMerge is off, and true downgrades also skip admission', async t => {
  const f = await releaseQa(t);
  const config = read(f.config);
  atomicJson(f.config, { ...config, qa: { ...config.qa, beforeMerge: false } });
  assert.equal((await f.runRelease({ issue: undefined })).outcome, 'installed');
  atomicJson(f.config, config);
  const result = await f.runRelease({ issue: undefined, tag: 'v1.0.0' });
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  assert.ok(result.places.every(place => place.actual === '1.0.0'));
});

test('MONO-650 recovery of an interrupted rollback remains available after publication is withdrawn', async t => {
  const f = await releaseQa(t);
  f.confirm();
  assert.equal((await f.runRelease()).outcome, 'installed');
  f.revoke();
  const { outcome, ...progress } = read(f.installProgress);
  atomicJson(f.installProgress, { ...progress, phase: 'rollback' });
  const result = await f.runRelease({ issue: undefined });
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.ok(result.places.every(place => place.actual === '1.0.0'));
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/);
});

test('MONO-650 mixed upgrade and downgrade still requires admission before any replacement', async t => {
  const f = await releaseQa(t);
  addRelease(f, '1.2.0');
  addClaudeProfile(f, f.profiles[0], 'v1.2.0');
  f.git('checkout', '--detach', 'v1.1.0');
  stoppedBeforeReplacing(await f.runRelease(), /не опубликовано/, ['1.2.0', '1.0.0', '1.0.0']);
});

test('review regression: older-tag extensions survive newer records and absent historical places stop', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.2.0'); assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');
  const place = path.join(f.tmp, 'external-profile'); assert.equal((await f.run({ profiles: [place] })).outcome, 'installed');
  addRelease(f, '1.3.0'); const result = await f.run({ tag: 'v1.3.0' });
  assert.equal(result.outcome, 'installed', JSON.stringify(result)); assert.ok(result.places.some(row => row.place === place && row.actual === '1.3.0'));
  fs.rmSync(place, { recursive: true });
  const missing = await f.run(); assert.equal(missing.outcome, 'stopped'); assert.match(missing.reason, /remembered place disappeared/);
  assert.equal((await f.run({ removePlaces: [place] })).outcome, 'installed');
  assert.equal((await f.run({ tag: 'v1.3.0' })).outcome, 'installed', 'retirement survives changing tags');
});

test('review regression: a moved previous tag is refused before rollback installs different recorded bytes', async t => {
  const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.0.0'); f.fault({ skill: true });
  const offset = f.calls().length, result = await f.run({ skipFresh: false });
  assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /previous.*commit|rollback.*commit/);
  assert.ok(!f.calls().slice(offset).some(row => row.args[1] === 'update'), 'no rollback from the moved tag');
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('review regression: matching bytes cannot prove an installation from a fork marketplace', async t => {
  for (const tool of ['claude', 'codex']) await t.test(tool, async t => {
    const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
    if (tool === 'claude') {
      for (const name of ['settings.json', 'plugins/known_marketplaces.json']) {
        const file = path.join(f.profiles[0], name), doc = read(file), entries = name === 'settings.json' ? doc.extraKnownMarketplaces : doc;
        entries['mono-marketplace'].source.repo = 'elsewhere/mono'; atomicJson(file, doc);
      }
    } else {
      const file = path.join(f.env.CODEX_HOME, 'config.toml'); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('darkdepot/mono', 'elsewhere/mono'));
    }
    const offset = f.calls().length, result = await f.run();
    assert.ok(result.outcome !== 'installed' || f.calls().slice(offset).some(row => row.tool === 'codex' && row.args[1] === 'marketplace'), JSON.stringify(result));
    if (tool === 'claude') assert.equal(result.outcome, 'stopped');
    else assert.match(fs.readFileSync(path.join(f.env.CODEX_HOME, 'config.toml'), 'utf8'), /darkdepot\/mono/);
  });
});

test('S8: historical places cannot change between Claude and Codex', async t => {
  for (const direction of ['claude-to-codex', 'codex-to-claude']) await t.test(direction, async t => {
    const f = fixture(t), place = direction === 'claude-to-codex' ? path.join(f.tmp, 'external-profile') : f.env.CODEX_HOME;
    if (direction === 'claude-to-codex') addClaudeProfile(f, place);
    assert.equal((await f.run({ profiles: direction === 'claude-to-codex' ? [place] : [] })).outcome, 'installed');
    const registry = path.join(place, 'plugins/installed_plugins.json');
    const bytes = fs.existsSync(registry) ? fs.readFileSync(registry) : null;
    const cache = path.join(place, 'plugins/cache/mono-marketplace/mono/1.1.0/VERSION'), cached = fs.readFileSync(cache);
    addRelease(f, '1.2.0');
    if (direction === 'claude-to-codex') f.env.CODEX_HOME = place;
    else f.env.CODEX_HOME = path.join(f.tmp, 'new-codex');
    const offset = f.calls().length;
    const result = await f.run({ tag: 'v1.2.0', profiles: direction === 'codex-to-claude' ? [place] : [] });
    assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /separate directories/);
    assert.ok(f.calls().slice(offset).every(row => row.tool === 'codex' && row.args[1] === 'list'));
    assert.deepEqual(fs.readFileSync(cache), cached);
    if (bytes) assert.deepEqual(fs.readFileSync(registry), bytes);
    assert.ok(!fs.existsSync(path.join(f.root, 'landing/install/v1.2.0.json')));
    assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  });
});

test('S8: created partial place disappearance requires explicit removal even after failed inspection', async t => {
  for (const verified of [true, false]) await t.test(String(verified), async t => {
    const f = fixture(t); assert.equal((await f.run()).outcome, 'installed');
    const place = path.join(f.tmp, 'external-profile'); assert.equal((await f.run({ profiles: [place] })).outcome, 'installed');
    const extension = path.join(f.root, 'landing/install/v1.1.0.places/000001.json'), bytes = fs.readFileSync(extension);
    const file = path.join(f.root, 'landing/install/v1.1.0.progress.json'), progress = read(file);
    const intent = progress.intents.find(row => row.place === place && row.result?.verified);
    assert.ok(intent);
    if (!verified) intent.result = { place, expected: '1.1.0', actual: '1.1.0', verified: false, error: 'tree differs' };
    delete progress.outcome; progress.places = progress.places.filter(row => row.place !== place);
    atomicJson(file, progress); fs.rmSync(place, { recursive: true });
    const offset = f.calls().length, result = await f.run();
    assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /remembered place disappeared/);
    assert.ok(f.calls().slice(offset).every(row => row.tool === 'codex' && row.args[1] === 'list'));
    assert.ok(!fs.existsSync(place));
    assert.deepEqual(fs.readFileSync(extension), bytes);
    const removed = await f.run({ removePlaces: [place] });
    assert.equal(removed.outcome, 'installed', JSON.stringify(removed)); assert.equal(removed.places.length, 3);
    assert.deepEqual(fs.readFileSync(extension), bytes); assert.ok(!fs.existsSync(place));
  });
});


test('pins v1: physical aliases cannot mix current or historical Claude and Codex places', async t => {
  for (const historical of [false, true]) for (const kind of ['claude', 'codex']) await t.test(`${historical}-${kind}`, async t => {
    const f = fixture(t), original = kind === 'claude' ? f.profiles[0] : f.env.CODEX_HOME;
    if (historical) { assert.equal((await f.run()).outcome, 'installed'); addRelease(f, '1.2.0'); }
    const alias = path.join(f.tmp, 'profile-alias'); fs.symlinkSync(original, alias);
    const cache = path.join(original, 'plugins/cache/mono-marketplace/mono', historical ? '1.1.0' : '1.0.0', 'VERSION'), bytes = fs.readFileSync(cache);
    const args = { tag: historical ? 'v1.2.0' : 'v1.1.0' };
    if (kind === 'claude') f.env.CODEX_HOME = alias;
    else { args.profiles = [alias]; if (historical) f.env.CODEX_HOME = path.join(f.tmp, 'new-codex'); }
    const offset = f.calls().length, result = await f.run(args);
    assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /separate directories/);
    assert.ok(!f.calls().slice(offset).some(row => ['update', 'install', 'add'].includes(row.args[1])));
    assert.deepEqual(fs.readFileSync(cache), bytes);
    assert.ok(!fs.existsSync(path.join(f.root, 'landing/install', `${args.tag}.json`)));
  });
});

test('pins v1: resumed wave rollback skips outgoing verification', async t => {
  const f = fixture(t); let verifies = 0;
  f.host.verifyDrain = async () => { verifies++; return { code: 0 }; };
  f.host.closeDrain = async () => ({ code: 0 });
  assert.equal((await f.run({ wave: true })).outcome, 'installed');
  const progressFile = path.join(f.root, 'landing/install/v1.1.0.progress.json');
  const progress = read(progressFile);
  delete progress.outcome;
  progress.phase = 'rollback';
  progress.reason = 'interrupted rollback';
  atomicJson(progressFile, progress);
  f.host.verifyDrain = async () => { verifies++; return { code: 1 }; };
  const result = await f.run({ wave: true });
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result)); assert.equal(verifies, 1);
  assert.ok(result.places.every(row => row.actual === '1.0.0' && row.verified));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('pins v1: failed clean installation reports actual versions without rollback targets', async t => {
  const f = fixture(t); fs.rmSync(f.home, { recursive: true }); fs.mkdirSync(f.home); f.fault({ skill: true });
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', JSON.stringify(result)); assert.match(result.reason, /no previous release/);
  assert.equal(result.places.length, 2);
  assert.ok(result.places.every(row => row.actual === '1.1.0' && row.folders.length === 1 && !row.verified), JSON.stringify(result.places));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

test('round 3: archived outgoing wave does not block a partly completed rollback', async t => {
  const f = fixture(t); let verifies = 0;
  f.host.verifyDrain = async () => { verifies++; return { code: 0 }; };
  f.host.closeDrain = async args => { atomicJson(path.join(f.root, 'landing/installed', args['install-sha'] + '.json'), { evidence: args.evidence }); return { code: 0 }; };
  assert.equal((await f.run({ wave: true })).outcome, 'installed');
  // Seed a partly completed rollback where profile 0 already returned to 1.0.0 while profile 1 & Codex remain on 1.1.0.
  fs.rmSync(path.join(f.profiles[0], 'plugins/cache/mono-marketplace/mono/1.0.0'), { recursive: true, force: true });
  addClaudeProfile(f, f.profiles[0], 'v1.0.0');
  const progressFile = path.join(f.root, 'landing/install/v1.1.0.progress.json');
  const progress = read(progressFile);
  delete progress.outcome;
  progress.phase = 'rollback';
  progress.reason = 'interrupted partial rollback';
  atomicJson(progressFile, progress);
  f.host.verifyDrain = async () => { verifies++; return { code: 1 }; };
  const result = await f.run({ wave: true });
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result)); assert.equal(verifies, 1);
  assert.ok(result.places.every(row => row.actual === '1.0.0' && row.verified));
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
});

function workbenchFixture(t) {
  const f = fixture(t, { tagInstaller: true, workbench: true });
  const home = fs.realpathSync(f.home);
  for (const key of ['MONO_HOST', 'MONO_WORKBENCH_CLIENT', 'ANTIGRAVITY_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'CLAUDE_SESSION_ID']) {
    delete f.env[key];
  }
  Object.assign(f.env, { HOME: home, CODEX_HOME: path.join(home, '.codex') });
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  const product = path.join(home, 'Mono');
  const config = path.join(product, '.agents/mono-workflow.config.json');
  atomicJson(config, { projectName: 'Mono Agent Workflow', linearTeam: 'Mono', qa: { beforeMerge: false } });
  const profiles = ['.claude', '.claude-depot'].map(name => path.join(home, name));
  fs.rmSync(f.profiles[1], { recursive: true });
  addClaudeProfile(f, profiles[1]);
  atomicJson(registryPath(root), [fixtureProduct(product, 'mono-agent-workflow', 0, 'Mono')]);
  const ready = path.join(root, 'workbench/ready.json');
  const progress = version => path.join(root, 'landing/install/v' + version + '.progress.json');
  Object.assign(f.options, { root, config, home, tag: 'v1.2.0' });
  return { ...f, root, home, product, profiles, ready, progress };
}

test('Workbench clean install discovers Claude and Depot, admission alone leaves roles absent and a repeat preserves them', async t => {
  const f = workbenchFixture(t);
  for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true });
  // On a clean HOME only ~/.claude is implied; a second profile is named explicitly.
  f.options.profiles = [f.profiles[1]];
  const check = await f.run({ checkAdmission: true });
  assert.equal(check.outcome, 'admitted', check.reason ?? JSON.stringify(check));
  assert.ok(!fs.existsSync(f.ready) && !fs.existsSync(f.progress('1.2.0')));
  assert.ok(f.profiles.every(dir => !fs.existsSync(path.join(dir, 'agents'))));
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason ?? JSON.stringify(result));
  assert.equal(fs.existsSync(f.ready), true, 'a verified plugin alone cannot start Workbench');
  assert.equal(result.places.length, 3);
  const ready = read(f.ready);
  assert.equal(ready.mode, 'work');
  assert.equal(ready.version, '1.2.0');
  assert.equal(ready.productRoot, f.product);
  assert.notEqual(ready.products[0].profiles.claude, ready.products[0].profiles['claude-depot']);
  const files = f.profiles.flatMap(dir => fs.readdirSync(path.join(dir, 'agents')).map(name => path.join(dir, 'agents', name)));
  assert.equal(files.length, 72);
  const journal = read(f.progress('1.2.0')).workbench;
  const outside = path.join(f.home, 'unrelated.md');
  fs.linkSync(journal.created[0].file, outside);
  const moved = { ...journal.created[0], file: outside, temp: outside + journal.created[0].temp.slice(journal.created[0].file.length) };
  assert.throws(() => restoreWorkbench(workbenchLocation(f.options), {
    ...journal, previous: fs.readFileSync(f.ready, 'utf8'), created: [moved],
  }), /неизвестный файл/);
  assert.ok(fs.existsSync(outside));
  fs.unlinkSync(outside);
  const ids = files.map(file => fs.statSync(file).ino);
  assert.equal((await f.run()).outcome, 'installed');
  assert.deepEqual(read(f.ready), ready);
  assert.deepEqual(files.map(file => fs.statSync(file).ino), ids);
});

test('Workbench installs ten profiles: any names, ~/.claude-work with agents linked to ~/.claude, own connectors each, repeat changes nothing', async t => {
  const f = workbenchFixture(t);
  fs.rmSync(f.profiles[1], { recursive: true });
  const work = path.join(f.home, '.claude-work');
  addClaudeProfile(f, work);
  fs.mkdirSync(path.join(f.profiles[0], 'agents'), { recursive: true });
  fs.symlinkSync(path.join(f.profiles[0], 'agents'), path.join(work, 'agents'));
  atomicJson(path.join(work, '.claude.json'), { mcpServers: { exa: {}, wonder: {} } });
  // Eight more profiles, each with its own mix of servers and connectors.
  const kinds = ['paper', 'figma', 'wonder', 'exa'];
  const extra = Array.from({ length: 8 }, (_, i) => {
    const name = 'claude-team' + 'abcdefgh'[i];
    const dir = path.join(f.home, '.' + name);
    addClaudeProfile(f, dir);
    const own = kinds.filter((_, k) => (i >> k) & 1);
    atomicJson(path.join(dir, '.claude.json'), { mcpServers: Object.fromEntries(own.map(kind => [kind, {}])),
      claudeAiMcpEverConnected: i % 2 ? ['claude.ai Wonder'] : [] });
    return { name, own };
  });
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason ?? JSON.stringify(result));
  const ready = read(f.ready);
  assert.deepEqual(Object.keys(ready.packRoots).sort(), ['claude', 'claude-teama', 'claude-teamb', 'claude-teamc', 'claude-teamd',
    'claude-teame', 'claude-teamf', 'claude-teamg', 'claude-teamh', 'claude-work']);
  assert.equal(ready.connectors['claude-work'].exa, 'exa');
  assert.equal(ready.connectors['claude-work'].wonder, 'wonder');
  assert.equal(ready.connectors.claude.wonder, 'claude_ai_Wonder');
  const fallback = { paper: 'claude_ai_Paper', figma: 'claude_ai_Figma', wonder: 'claude_ai_Wonder', exa: 'claude_ai_Exa' };
  for (const { name, own } of extra) {
    assert.deepEqual(ready.connectors[name], Object.fromEntries(kinds.map(kind => [kind, own.includes(kind) ? kind : fallback[kind]])));
    // Each profile has its own role set under its own fingerprint.
    assert.equal(fs.readdirSync(path.join(f.home, '.' + name, 'agents')).length, 36);
  }
  assert.equal(new Set(Object.values(ready.products[0].profiles)).size, 10);
  // Both linked profiles write into the one physical folder under their own names.
  assert.equal(fs.readdirSync(path.join(f.profiles[0], 'agents')).length, 72);
  const selected = execFileSync(process.execPath, [path.join(ready.packRoots['claude-work'], 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: work, NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' }).trim();
  assert.equal(selected, ready.packRoots['claude-work']);
  assert.equal((await f.run()).outcome, 'installed');
  assert.deepEqual(read(f.ready), ready);
});

test('Workbench installs only the installer profile when the default is excluded', async t => {
  const f = workbenchFixture(t);
  for (const dir of f.profiles) fs.rmSync(dir, { recursive: true });
  const work = path.join(f.home, '.claude-work');
  f.env.CLAUDE_CONFIG_DIR = work;
  f.options.removePlaces = [f.profiles[0]];
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const ready = read(f.ready);
  assert.deepEqual(Object.keys(ready.packRoots), ['claude-work']);
  assert.equal(ready.packRoot, ready.packRoots['claude-work']);
  assert.equal(fs.existsSync(f.profiles[0]), false);
  const reader = path.join(ready.packRoot, 'scripts/workbench-install.mjs');
  assert.equal(execFileSync(process.execPath, [reader], { cwd: f.product, env: { ...f.env, NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' }).trim(), ready.packRoot);
  const sessionId = 'only-work';
  const cwd = f.product;
  const { binding } = ready.products[0];
  const target = { project: 'P-Q-23', projectId: '00000000-0000-4000-b000-000000000001' };
  const project = { entities: [{ id: target.projectId, type: 'Project', entityName: 'Project', identifier: target.project,
    teams: [{ id: binding.teamId }], url: 'https://linear.app/test-space/project/demo', trashed: false }] };
  const role = releaseBundle(f, 'claude-work', ready.version).roles.handoff;
  atomicJson(path.join(work, 'sessions/98765001.json'), {
    pid: 98765001, procStart: 'Sun Dec 13 10:00:00 2026', cwd, sessionId });
  const dir = path.join(work, 'projects', cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const events = [
    { type: 'agent_listing_delta', addedTypes: [role.name], removedTypes: [] },
    { type: 'deferred_tools_delta', addedNames: ['mcp__linear__RetrieveEntities'], removedNames: [] },
    { type: 'assistant', message: { model: 'parent', content: [{ type: 'tool_use', id: 'read',
      name: 'mcp__linear__RetrieveEntities', input: { entities: [{ type: 'Project', id: target.project }],
        selectByType: { Project: { identifier: true, url: true, teams: true } } } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: JSON.stringify(project) }] } },
  ];
  fs.writeFileSync(path.join(dir, sessionId + '.jsonl'), events.map(row => JSON.stringify({ ...row, sessionId, cwd, timestamp })).join('\n'));
  const env = { ...f.env, CLAUDE_SESSION_ID: sessionId, CLAUDE_CODE_EFFORT_LEVEL: '', CLAUDE_CODE_SUBAGENT_MODEL: '',
    NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href };
  const run = (...args) => execFileSync(process.execPath, [path.join(ready.packRoot, 'scripts/workbench.mjs'), ...args],
    { cwd, env, encoding: 'utf8' }).trim();
  assert.equal(run('host'), 'workbench');
  assert.equal(JSON.parse(run('product')).product, binding.product);
  assert.equal(JSON.parse(run('before', '--role', 'handoff', '--target', JSON.stringify(target))).name, role.name);
});

for (const move of ['link', 'directory']) test('Workbench stops before publication when a shared agents ' + move + ' moves after bundle verification', async t => {
  const f = workbenchFixture(t);
  const link = path.join(f.profiles[1], 'agents');
  const other = path.join(f.home, '.claude-other/agents');
  const original = path.join(f.profiles[0], 'agents');
  for (const dir of [original, other]) fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(f.tmp, link);
  assert.match((await f.run()).reason, /другого профиля/);
  assert.equal(fs.existsSync(f.ready), false);
  fs.unlinkSync(link);
  fs.symlinkSync(original, link);
  const rename = fs.renameSync;
  let moved = false, published = false;
  try {
    fs.renameSync = (src, dst) => {
      rename(src, dst);
      if (dst === f.ready) published = true;
      if (dst === path.join(f.root, 'workbench/owners.json') && !moved) {
        if (move === 'link') {
          fs.unlinkSync(link);
          fs.symlinkSync(other, link);
        } else {
          rename(original, original + '-saved');
          fs.mkdirSync(original);
        }
        moved = true;
      }
    };
    const result = await f.run();
    assert.equal(moved, true);
    assert.equal(published, false);
    assert.equal(result.outcome, 'rolled-back', result.reason);
    assert.match(result.reason, /изменилась папка агентов/);
    assert.equal(fs.existsSync(f.ready), false);
    assert.deepEqual(fs.readdirSync(other), []);
  } finally { fs.renameSync = rename; }
});

test('Workbench excluded profile stays untouched and release uses the published list', async t => {
  const f = workbenchFixture(t);
  const registry = path.join(f.profiles[1], 'plugins/installed_plugins.json');
  fs.writeFileSync(registry, 'broken');
  fs.symlinkSync(f.tmp, path.join(f.profiles[1], 'agents'));
  const installed = await f.run({ removePlaces: [f.profiles[1]] });
  assert.equal(installed.outcome, 'installed', installed.reason);
  const proof = releaseCheck(f, installed);
  assert.equal(proof.status, 0, proof.stderr);
  assert.equal(fs.readFileSync(registry, 'utf8'), 'broken');
});

test('Workbench excluded profile participates in rollback', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  const prior = fs.readFileSync(f.ready);
  addRelease(f, '1.3.0');
  const alias = path.join(f.tmp, 'other-home');
  fs.symlinkSync(f.home, alias);
  const offset = f.calls().length;
  const restored = await f.run({
    tag: 'v1.3.0',
    skipFresh: false,
    removePlaces: [path.join(alias, '.claude-depot')],
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('stop after switch'); },
  });
  // T7 (MONO-994 Stand Row 9): retained profile has zero mutation calls on rollback,
  // and passes exactly one read-only fresh-session check (`claude -p`) before lifting pause.
  const retainedCalls = f.calls().slice(offset).filter(call => call.profile === f.profiles[1]);
  assert.deepEqual(retainedCalls.filter(call => call.args[0] !== '-p'), []);
  assert.equal(retainedCalls.length, 1);
  assert.equal(restored.outcome, 'rolled-back', restored.reason);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  checkInstalled(f, '1.2.0');
});

test('Workbench remembered profiles survive a missing registry', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  fs.unlinkSync(path.join(f.profiles[1], 'plugins/installed_plugins.json'));
  const agents = path.join(f.profiles[0], 'agents');
  const other = path.join(f.home, '.claude-other/agents');
  fs.mkdirSync(other, { recursive: true });
  const originalRead = fs.readFileSync;
  let moved = false;
  try {
    fs.readFileSync = (file, ...args) => {
      if (!moved && file === f.progress('1.2.0')) {
        fs.renameSync(agents, agents + '-saved');
        fs.symlinkSync(other, agents);
        moved = true;
      }
      return originalRead(file, ...args);
    };
    assert.match((await f.run()).reason, /изменилась папка агентов/);
    assert.deepEqual(fs.readdirSync(other), []);
  } finally {
    fs.readFileSync = originalRead;
    if (moved) {
      fs.unlinkSync(agents);
      fs.renameSync(agents + '-saved', agents);
    }
  }
  const updated = await f.run();
  assert.equal(updated.outcome, 'installed', updated.reason);
  checkInstalled(f, '1.2.0');
});

test('Workbench 0.74.0 restores both profiles without connectors and refuses an unknown profile before changes', async t => {
  const f = workbenchFixture(t);
  fs.unlinkSync(path.join(f.repo, 'scripts/workbench-profiles.mjs'));
  // Simulate the tagged renderer: supports binding, rejects --connectors.
  fs.writeFileSync(path.join(f.repo, 'scripts/workbench-roles.mjs'), `
import path from 'node:path';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: { product: {type:'string'}, profile: {type:'string'}, hooks: {type:'string'}, binding: {type:'string'} } });
const fingerprint = (values.profile === 'claude' ? 'a' : 'b').repeat(64);
const name = 'mono-mono-agent-workflow-wb-' + fingerprint.slice(0, 20) + '-handoff';
const hook = { path: path.join(values.hooks, fingerprint, 'stage-helper-hook.mjs'), bytes: 'legacy ' + values.profile };
console.log(JSON.stringify({ productRoot: values.product, version: '0.74.0', mode: 'work', profile: values.profile,
  binding: JSON.parse(values.binding), fingerprint, hook, roles: { handoff: { name, bytes: 'legacy ' + name } } }));
`);
  addRelease(f, '0.74.0');
  const old = { tag: 'v0.74.0' };
  const initial = await f.run(old);
  assert.equal(initial.outcome, 'installed', initial.reason);
  const prior = fs.readFileSync(f.ready);
  interruptLegacyUpgrade(f, prior);
  assert.equal(read(f.ready).connectors, undefined);
  assert.deepEqual(read(f.ready).products[0].profiles, { claude: 'a'.repeat(64), 'claude-depot': 'b'.repeat(64) });
  const restored = await f.run({
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw new Error('stop after switch'); },
  });
  assert.equal(restored.outcome, 'rolled-back', restored.reason);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  assert.equal((await f.run()).outcome, 'installed');
  assert.equal((await f.run(old)).outcome, 'installed');
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  const agents = path.join(f.profiles[1], 'agents');
  fs.renameSync(agents, agents + '-saved');
  fs.symlinkSync(path.join(f.profiles[0], 'agents'), agents);
  assert.match((await f.run(old)).reason, /неверная папка/);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  fs.unlinkSync(agents);
  fs.renameSync(agents + '-saved', agents);
  const work = path.join(f.home, '.claude-work');
  addClaudeProfile(f, work);
  const before = fs.readFileSync(path.join(work, 'settings.json'));
  const offset = f.calls().length;
  const refused = await f.run(old);
  assert.match(refused.reason, /неизвестный профиль.*claude-work/);
  assert.deepEqual(f.calls().slice(offset).filter(call => call.profile === work), []);
  assert.deepEqual(fs.readFileSync(path.join(work, 'settings.json')), before);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
});

function releaseBundle(f, profile, version) {
  return JSON.parse(execFileSync(process.execPath, [path.join(f.releases['v' + version].folder, 'scripts/workbench-roles.mjs'),
    '--binding', JSON.stringify(registrations(registryPath(f.root))[0]), '--product', f.product, '--profile', profile, '--hooks', path.join(f.root, 'hooks')], { env: f.env, encoding: 'utf8' }));
}

function checkInstalled(f, version) {
  const ready = read(f.ready);
  assert.equal(ready.version, version);
  const labels = [];
  for (const [index, profile] of ['claude', 'claude-depot'].entries()) {
    const bundle = releaseBundle(f, profile, version);
    const folder = path.join(f.profiles[index], 'plugins/cache/mono-marketplace/mono', version);
    assert.equal(ready.packRoots[profile], folder);
    const selected = execFileSync(process.execPath, [path.join(folder, 'scripts/workbench-install.mjs')],
      { cwd: f.product, env: { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: f.profiles[index], NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' }).trim();
    assert.equal(selected, ready.packRoots[profile]);
    assert.equal(ready.products[0].profiles[profile], bundle.fingerprint);
    assert.equal(fs.readFileSync(bundle.hook.path, 'utf8'), bundle.hook.bytes);
    for (const role of Object.values(bundle.roles)) {
      const file = path.join(f.profiles[index], 'agents', role.name + '.md');
      assert.equal(fs.readFileSync(file, 'utf8'), role.bytes);
    }
    const defaults = read(path.join(folder, 'scripts/settings-defaults.json')).models.roles;
    for (const id of ['handoff', 'handoff-linear-scout']) {
      const role = bundle.roles[id];
      assert.equal(role.model, defaults[role.role].claude.model);
      assert.equal(role.effort, defaults[role.role].claude.effort);
      labels.push(role.name);
    }
  }
  return labels;
}

// Use the tagged reader, just as Deploy does. No runner has to trust
// a newly installed script to read its own proof.
function releaseCheck(f, result, version = '1.2.0') {
  const { root, home, config } = f.options;
  const release = f.releases['v' + version];
  const module = pathToFileURL(path.join(release.folder, 'scripts/workbench-install.mjs')).href;
  return spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {verifyWorkbenchRelease} from ${JSON.stringify(module)};
     import fs from 'node:fs';
     verifyWorkbenchRelease(...JSON.parse(fs.readFileSync(0, 'utf8')))`],
  { env: f.env, encoding: 'utf8', input: JSON.stringify([{ root, home, config }, result, version, release.sha]) });
}

test('Workbench Plugin Updates already at tag still needs full install, new labels on upgrade and revocation on legacy downgrade', async t => {
  const f = workbenchFixture(t);
  // Pre-existing manual plugin updates: no previous installer record or roles.
  for (const dir of f.profiles) addClaudeProfile(f, dir, 'v1.2.0');
  const codex = (...args) => execFileSync('codex', args, { env: f.env });
  codex('plugin', 'marketplace', 'add', 'darkdepot/mono', '--ref', 'v1.2.0');
  codex('plugin', 'add', 'mono@mono-marketplace', '--json');
  assert.equal((await f.run({ checkAdmission: true })).outcome, 'admitted');
  assert.equal(fs.existsSync(f.ready), false);
  const offset = f.calls().length;
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason ?? JSON.stringify(initial));
  assert.ok(!f.calls().slice(offset).some(c => ['install', 'update', 'add'].includes(c.args[1])));
  const proof = releaseCheck(f, initial);
  assert.equal(proof.status, 0, proof.stderr);
  assert.match(releaseCheck(f, { ...initial, places: initial.places.slice(1) }).stderr, /не совпадают/);
  const registry = path.join(f.profiles[1], 'plugins/installed_plugins.json');
  const saved = read(registry);
  const changed = structuredClone(saved);
  changed.plugins['mono@mono-marketplace'][0].version = '1.0.0';
  atomicJson(registry, changed);
  assert.match(releaseCheck(f, initial).stderr, /claude-depot/);
  atomicJson(registry, saved);
  const old = checkInstalled(f, '1.2.0');
  const prior = fs.readFileSync(f.ready);
  addRelease(f, '1.3.0');
  const updated = await f.run({ tag: 'v1.3.0' });
  assert.equal(updated.outcome, 'installed', updated.reason ?? JSON.stringify(updated));
  assert.equal(read(f.progress('1.3.0')).workbench.previous, prior.toString());
  assert.match(releaseCheck(f, initial).stderr, /не совпадают/);
  const second = releaseCheck(f, updated, '1.3.0');
  assert.equal(second.status, 0, second.stderr);
  assert.ok(checkInstalled(f, '1.3.0').every((label, i) => label !== old[i]));
  assert.equal((await f.run()).outcome, 'installed');
  assert.deepEqual(checkInstalled(f, '1.2.0'), old);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  const legacy = await f.run({ tag: 'v1.0.0' });
  assert.equal(legacy.outcome, 'installed', legacy.reason ?? JSON.stringify(legacy));
  assert.equal(legacy.workbench, null);
  assert.ok(!fs.existsSync(f.ready));
  assert.ok(legacy.places.every(place => place.verified && place.actual === '1.0.0'));
  assert.equal((await f.run()).outcome, 'installed');
  assert.deepEqual(checkInstalled(f, '1.2.0'), old);
});

test('Workbench refuses a conflicting definition or symlink in Depot, rolls back the first profile, preserves Desktop and other products', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.profiles[0], 'agents/my-helper.md');
  fs.mkdirSync(path.dirname(personal), { recursive: true });
  fs.writeFileSync(personal, 'personal');
  const other = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, other);
  const foreign = path.join(path.dirname(f.root), 'foreign');
  atomicJson(path.join(foreign, 'control.json'), { state: 'idle' });
  atomicJson(path.join(foreign, 'workers.json'), {});
  f.options.watcherConfigs = { [foreign]: f.options.config };
  const cls = releaseBundle(f, 'claude', '1.2.0'), depot = releaseBundle(f, 'claude-depot', '1.2.0');
  const target = path.join(f.profiles[1], 'agents', depot.roles.qa.name + '.md');
  const alias = path.join(path.dirname(target), 'personal.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const use = async (file, effect) => {
    effect();
    const res = await f.run();
    assert.equal(res.outcome, 'rolled-back', res.reason ?? JSON.stringify(res));
    assert.ok(res.places.every(place => place.actual === '1.0.0'));
    assert.ok(!fs.existsSync(f.ready));
    assert.deepEqual(fs.readdirSync(path.dirname(personal)), ['my-helper.md']);
    assert.equal(fs.readFileSync(personal, 'utf8'), 'personal');
    assert.ok(!fs.existsSync(cls.hook.path));
    if (file !== depot.hook.path) assert.ok(!fs.existsSync(depot.hook.path));
    // Every profile of the machine gets roles now; rollback leaves none behind.
    assert.ok(!fs.existsSync(path.join(other, 'agents')) || !fs.readdirSync(path.join(other, 'agents')).length);
    assert.ok(!fs.existsSync(path.join(foreign, 'workbench')));
    assert.ok(!fs.existsSync(path.join(foreign, 'hooks')));
    assert.ok(fs.lstatSync(file));
    return res;
  };
  const conflict = await use(target, () => fs.writeFileSync(target, 'user bytes'));
  assert.ok(conflict.reason.includes(target), 'identify the changed file for recovery');
  assert.equal(fs.readFileSync(target, 'utf8'), 'user bytes');
  fs.unlinkSync(target);
  await use(target, () => fs.symlinkSync(personal, target));
  assert.equal(fs.readlinkSync(target), personal);
  fs.unlinkSync(target);
  await use(alias, () => fs.writeFileSync(alias, '---\nname: "' + depot.roles.handoff.name + '"\n---\n'));
  fs.unlinkSync(alias);
  await use(depot.hook.path, () => fs.symlinkSync(path.join(f.tmp, 'absent'), depot.hook.path));
});

function interruptUpgrade(f, files, prior, version) {
  const runner = path.join(f.tmp, 'interrupt.mjs');
  fs.writeFileSync(runner, `import fs from 'node:fs';
import {installPack} from ${JSON.stringify(pathToFileURL(path.resolve('scripts/pack-install.mjs')).href)};
const options = ${JSON.stringify({ ...f.options, tag: 'v' + version, env: undefined })};
const point = process.argv[2], stop = () => process.kill(process.pid, 'SIGKILL');
const {linkSync, renameSync, unlinkSync} = fs;
fs.linkSync = (src, dst) => {
  linkSync(src, dst);
  if(point === 'between' && dst === ${JSON.stringify(files.at(-1))}) stop();
};
fs.renameSync = (src, dst) => {
  renameSync(src, dst);
  if (point === 'switch' && dst === ${JSON.stringify(f.ready)}) stop();
};
fs.unlinkSync = file => {
  unlinkSync(file);
  if (point === 'undo' && file === ${JSON.stringify(files[4])}) stop();
};
const result = await installPack({
  ...options,
  onAfterSwitch: ({ expected }) => {
    if (point === 'undo' && expected.version === ${JSON.stringify(version)}) throw Error('stop after switch');
  },
}, { processes: () => [] });
console.log(JSON.stringify(result));process.exitCode=result.code;`);
  const interrupt = point => {
    const stopped = spawnSync(process.execPath, [runner, point], { env: f.env, encoding: 'utf8' });
    if (point === 'resume') {
      assert.equal(stopped.signal, null, stopped.stderr);
      return JSON.parse(stopped.stdout);
    }
    assert.equal(stopped.signal, 'SIGKILL', stopped.stdout + stopped.stderr);
    const progress = read(f.progress(version));
    assert.equal(progress.workbench.previous, prior);
    assert.equal(progress.outcome, undefined);
    // MONO-1090: an unfinished update journal never locks Workbench entry or writes installer halt.
    assert.equal(read(path.join(f.root, 'control.json')).halt ?? false, false);
  };
  return interrupt;
}

function interruptLegacyUpgrade(f, prior) {
  const next = releaseBundle(f, 'claude', '1.2.0');
  const files = Object.values(next.roles).map(role => path.join(f.profiles[0], 'agents', role.name + '.md'));
  const interrupt = interruptUpgrade(f, files, prior.toString(), '1.2.0');
  interrupt('between');
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  interrupt('switch');
  assert.equal(read(f.ready).version, '1.2.0');
  interrupt('undo');
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  const restored = interrupt('resume');
  assert.equal(restored.outcome, 'rolled-back', restored.reason);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
}

test('Workbench resumes across link and pointer crashes and an interrupted rollback removes only unedited creations', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  const prior = fs.readFileSync(f.ready, 'utf8');
  addRelease(f, '1.3.0');
  const next = releaseBundle(f, 'claude', '1.3.0');
  const files = Object.values(next.roles).map(role => path.join(f.profiles[0], 'agents', role.name + '.md'));
  const shared = files[0], removed = files[1];
  fs.writeFileSync(shared, Object.values(next.roles)[0].bytes);
  const interrupt = interruptUpgrade(f, files, prior, '1.3.0');
  interrupt('between');
  assert.equal(fs.readFileSync(f.ready, 'utf8'), prior);
  assert.ok(!fs.existsSync(releaseBundle(f, 'claude-depot', '1.3.0').hook.path));
  const second = path.join(f.profiles[1], 'agents');
  fs.renameSync(second, second + '-saved');
  fs.symlinkSync(path.join(f.profiles[0], 'agents'), second);
  assert.match(interrupt('resume').reason, /изменилась папка агентов/);
  assert.equal(fs.readFileSync(f.ready, 'utf8'), prior);
  fs.unlinkSync(second);
  fs.renameSync(second + '-saved', second);
  interrupt('switch');
  assert.equal(read(f.ready).version, '1.3.0');
  interrupt('undo');
  assert.equal(read(f.progress('1.3.0')).phase, 'rollback');
  assert.equal(fs.readFileSync(f.ready, 'utf8'), prior);
  const pending = files.slice(5);
  fs.appendFileSync(pending[0], 'private');
  const replaced = path.join(f.tmp, 'user-copy');
  fs.renameSync(pending[1], replaced);
  fs.copyFileSync(replaced, pending[1]);
  const result = interrupt('resume');
  assert.equal(result.outcome, 'rolled-back', result.reason);
  assert.ok(read(f.progress('1.3.0')).pauseActive === false);
  assert.ok(fs.existsSync(shared));
  assert.ok(!fs.existsSync(removed));
  assert.ok(fs.existsSync(pending[0]), 'keep the user edit');
  assert.ok(fs.readFileSync(pending[0], 'utf8').endsWith('private'));
  assert.ok(fs.existsSync(pending[1]));
  assert.ok(pending.slice(2).every(file => !fs.existsSync(file)));
  assert.ok(!fs.existsSync(next.hook.path));
  checkInstalled(f, '1.2.0');
});

test('Workbench first failure with no rollback tag keeps readiness absent and a full retry can finish', async t => {
  const f = workbenchFixture(t);
  for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true });
  f.options.profiles = [f.profiles[1]];
  const failed = await f.run({ onAfterSwitch: () => { throw Error('post-switch offline'); } });
  assert.equal(failed.outcome, 'stopped');
  assert.equal(fs.existsSync(f.ready), false);
  for (const profile of f.profiles) {
    const agents = path.join(profile, 'agents');
    assert.deepEqual(fs.readdirSync(agents), []);
    fs.rmdirSync(agents);
  }
  const fixed = await f.run();
  assert.equal(fixed.outcome, 'installed', fixed.reason ?? JSON.stringify(fixed));
  checkInstalled(f, '1.2.0');
});

test('MONO-903: repeat full install before publication keeps original agents targets across repairReset and rollback', async t => {
  // 1. Shared symlink profile + pre-existing agents dir: repairReset preserves original targets and identities.
  {
    const f = workbenchFixture(t);
    for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true });
    const sharedAgents = path.join(f.profiles[0], 'agents');
    const depotLink = path.join(f.profiles[1], 'agents');
    const otherAgents = path.join(f.home, '.claude-other/agents');
    fs.mkdirSync(sharedAgents, { recursive: true });
    fs.mkdirSync(f.profiles[1], { recursive: true });
    fs.mkdirSync(otherAgents, { recursive: true });
    fs.symlinkSync(sharedAgents, depotLink);
    f.options.profiles = [f.profiles[1]];

    const first = await f.run({ onAfterSwitch: () => { throw new Error('post-switch offline'); } });
    assert.equal(first.outcome, 'stopped');
    assert.match(first.reason, /Повторите полную установку/);
    assert.equal(fs.existsSync(f.ready), false);
    const savedProgress = read(f.progress('1.2.0'));
    assert.equal(savedProgress.workbench.agents.find(r => r.dir === f.profiles[1])?.agents, sharedAgents);
    assert.equal(savedProgress.workbench.initialAgents.find(r => r.dir === f.profiles[1])?.agents, sharedAgents);

    // 1a. Retargeting the symlink to another profile's agents folder must refuse before any write.
    fs.unlinkSync(depotLink);
    fs.symlinkSync(otherAgents, depotLink);
    const retargeted = await f.run();
    assert.equal(retargeted.outcome, 'stopped');
    assert.match(retargeted.reason, /изменилась папка агентов/);
    assert.deepEqual(fs.readdirSync(otherAgents), []);

    // 1b. Replacing the symlink with a local agents directory must also refuse.
    fs.unlinkSync(depotLink);
    fs.mkdirSync(depotLink);
    const localReplaced = await f.run();
    assert.equal(localReplaced.outcome, 'stopped');
    assert.match(localReplaced.reason, /изменилась папка агентов/);
    assert.deepEqual(fs.readdirSync(depotLink), []);
    fs.rmdirSync(depotLink);
    fs.symlinkSync(sharedAgents, depotLink);

    // 1c. Swapping the pre-existing physical agents directory at the same path must refuse (different [dev, ino]).
    fs.renameSync(sharedAgents, sharedAgents + '-saved');
    fs.mkdirSync(sharedAgents);
    const swappedDir = await f.run();
    assert.equal(swappedDir.outcome, 'stopped');
    assert.match(swappedDir.reason, /изменилась папка агентов/);
    assert.deepEqual(fs.readdirSync(sharedAgents), []);
    fs.rmdirSync(sharedAgents);
    fs.renameSync(sharedAgents + '-saved', sharedAgents);

    // 1d. A second failure still preserves original targets for rollback and the third attempt succeeds.
    const secondFail = await f.run({ onAfterSwitch: () => { throw new Error('post-switch offline twice'); } });
    assert.equal(secondFail.outcome, 'stopped');
    assert.deepEqual(fs.readdirSync(sharedAgents), []);
    assert.equal(read(f.progress('1.2.0')).workbench.agents.find(r => r.dir === f.profiles[1])?.agents, sharedAgents);

    const finished = await f.run();
    assert.equal(finished.outcome, 'installed', finished.reason ?? JSON.stringify(finished));
    checkInstalled(f, '1.2.0');
  }

  // 2. Initially absent agents dir removed after repairReset: changing it to a symlink refuses, restoring path succeeds.
  {
    const f = workbenchFixture(t);
    for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true });
    f.options.profiles = [f.profiles[1]];
    const failed = await f.run({ onAfterSwitch: () => { throw new Error('post-switch offline'); } });
    assert.equal(failed.outcome, 'stopped');
    const mainAgents = path.join(f.profiles[0], 'agents');
    const depotAgents = path.join(f.profiles[1], 'agents');
    assert.deepEqual(fs.readdirSync(depotAgents), []);
    fs.rmdirSync(depotAgents);

    // Pointing the originally-local profile to the other profile's agents folder must be refused.
    fs.symlinkSync(mainAgents, depotAgents);
    const switched = await f.run();
    assert.equal(switched.outcome, 'stopped');
    assert.match(switched.reason, /изменилась папка агентов/);

    // Removing the symlink restores the original path target and lets full retry recreate the directory.
    fs.unlinkSync(depotAgents);
    const okRetry = await f.run();
    assert.equal(okRetry.outcome, 'installed', okRetry.reason ?? JSON.stringify(okRetry));
    checkInstalled(f, '1.2.0');
  }

  // 3. --remove-place on retry after repairReset prunes both agents and initialAgents cleanly.
  {
    const f = workbenchFixture(t);
    for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true });
    f.options.profiles = [f.profiles[1]];
    const failed = await f.run({ onAfterSwitch: () => { throw new Error('post-switch offline'); } });
    assert.equal(failed.outcome, 'stopped');
    const trimmed = await f.run({ removePlaces: [f.profiles[1]] });
    assert.equal(trimmed.outcome, 'installed', trimmed.reason ?? JSON.stringify(trimmed));
    const finalProgress = read(f.progress('1.2.0'));
    assert.deepEqual(finalProgress.workbench.agents.map(r => r.dir), [f.profiles[0]]);
    assert.deepEqual(finalProgress.workbench.initialAgents.map(r => r.dir), [f.profiles[0]]);
  }
});

test('Workbench rollback on a same-tag repeat refreshes the proof of both recovered caches', async t => {
  const f = workbenchFixture(t);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const ready = read(f.ready);
  const restored = await f.run({ onAfterSwitch: () => { throw new Error('stop the repeat'); } });
  assert.equal(restored.outcome, 'rolled-back', restored.reason);
  assert.deepEqual(read(f.ready), ready);
  const { stamps } = read(f.progress('1.2.0')).workbench.release;
  assert.deepEqual(Object.keys(stamps).sort(), Object.values(ready.packRoots).sort());
});

test('Workbench rollback to another tag replaces stale file stamps in the active journal', async t => {
  const f = workbenchFixture(t);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const ready = read(f.ready);
  const active = f.progress('1.2.0');
  const prior = read(active);
  prior.workbench.release.stamps = {};
  atomicJson(active, prior);
  addRelease(f, '1.3.0');
  const restored = await f.run({
    tag: 'v1.3.0',
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('restore both caches'); },
  });
  assert.equal(restored.outcome, 'rolled-back', restored.reason);
  assert.deepEqual(read(f.ready), ready);
  const refreshed = read(active);
  const { tree, algorithm, stamps } = refreshed.workbench.release;
  for (const folder of Object.values(ready.packRoots)) {
    const capture = {};
    verifyTree(folder, { tree: new Map(tree), algorithm }, 'claude', undefined, { capture });
    assert.deepEqual(stamps[folder], capture);
  }
  refreshed.workbench.release.stamps = {};
  assert.deepEqual(refreshed, prior);
});

test('Workbench repeat with a late personal edit fails the final read-back and never goes back to an older plugin', async t => {
  const f = workbenchFixture(t);
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason ?? JSON.stringify(initial));
  const prior = fs.readFileSync(f.ready);
  const role = releaseBundle(f, 'claude-depot', '1.2.0').roles['design-paper'];
  const changed = path.join(f.profiles[1], 'agents', role.name + '.md');
  const failed = await f.run({
    onAfterSwitch: () => {
      assert.match(releaseCheck(f, initial).stderr, /публикация рабочего корня ещё не готова|установка ещё не завершена/);
      fs.writeFileSync(changed, 'my edit');
    },
  });
  assert.equal(failed.outcome, 'stopped', failed.reason ?? JSON.stringify(failed));
  assert.equal(read(f.progress('1.2.0')).outcome, undefined);
  assert.match(releaseCheck(f, initial).stderr, /публикация рабочего корня ещё не готова|установка ещё не завершена/);
  assert.ok(failed.places.every(p => p.actual === '1.2.0'));
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  assert.equal(fs.readFileSync(changed, 'utf8'), 'my edit');
  assert.equal((await f.run()).outcome, 'stopped');
  assert.equal(fs.readFileSync(changed, 'utf8'), 'my edit');
  fs.renameSync(changed, path.join(f.tmp, 'personal'));
  assert.equal((await f.run()).outcome, 'installed');
  checkInstalled(f, '1.2.0');
});

test('Workbench settings changed during publication cannot close a stale installation', async t => {
  const f = workbenchFixture(t);
  const old = read(f.options.config);
  const result = await f.run({
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.2.0') atomicJson(f.options.config, { ...old, models: { roles: { scout: { effort: 'low' } } } });
    },
  });
  assert.equal(result.outcome, 'rolled-back', result.reason ?? JSON.stringify(result));
  assert.equal(fs.existsSync(f.ready), false);
  assert.equal(read(f.options.config).models.roles.scout.effort, 'low');
});

test('Workbench does not overwrite a personal file created during publication or follow a linked profile', async t => {
  const f = workbenchFixture(t);
  const role = releaseBundle(f, 'claude', '1.2.0').roles['idea-linear-scout'];
  const target = path.join(f.profiles[0], 'agents', role.name + '.md');
  const rename = fs.renameSync;
  let injected = false;
  try {
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (!injected && to === f.progress('1.2.0') && read(to).workbench.created.some(row => row.file === target)) {
        fs.writeFileSync(target, 'concurrent creation', { flag: 'wx' });
        injected = true;
      }
    };
    const conflict = await f.run();
    assert.equal(conflict.outcome, 'rolled-back');
  } finally { fs.renameSync = rename; }
  assert.equal(injected, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent creation');
  // Regression in verify 10/12 (and therefore validate) on 0a66c1d7:
  // precreating every agents directory touched the next profile even
  // before the test replaced that profile with a link. Failures in
  // darkdepot/mono/actions/runs/49527370296 were fixed by lazy creation
  // in 3913fe73 (both checks passed in run 49532678737).
  assert.equal(fs.existsSync(path.join(f.profiles[1], 'agents')), false);
  const linked = path.join(f.home, 'foreign-profile');
  fs.renameSync(f.profiles[1], linked);
  fs.symlinkSync(linked, f.profiles[1]);
  const stop = await f.run();
  assert.equal(stop.outcome, 'stopped');
  assert.match(stop.reason, /Workbench/);
  assert.ok(!fs.existsSync(path.join(linked, 'agents')));
  assert.equal(read(path.join(linked, 'plugins/installed_plugins.json')).plugins['mono@mono-marketplace'][0].version, '1.0.0');
});

test('Workbench Depot updates and verifies both scopes of Mono without changing a foreign project', async t => {
  const f = workbenchFixture(t);
  const file = path.join(f.profiles[1], 'plugins/installed_plugins.json');
  const data = read(file), entries = data.plugins['mono@mono-marketplace'];
  const foreign = { scope: 'project', projectPath: '/elsewhere', version: '0.0.0', installPath: '/foreign' };
  entries.push({ ...entries[0], scope: 'project', projectPath: f.product }, foreign);
  atomicJson(file, data);
  f.fault({ ignoreProject: true });
  const failed = await f.run();
  assert.equal(failed.outcome, 'rolled-back');
  assert.ok(!fs.existsSync(f.ready));
  assert.deepEqual(read(file).plugins['mono@mono-marketplace'].map(row => row.version), ['1.0.0', '1.0.0', '0.0.0']);
  f.fault({});
  const result = await f.run();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  const [user, project, other] = read(file).plugins['mono@mono-marketplace'];
  assert.equal(project.version, '1.2.0');
  assert.equal(project.installPath, user.installPath);
  assert.equal(project.gitCommitSha, user.gitCommitSha);
  assert.deepEqual(other, foreign);
  const proof = releaseCheck(f, result);
  assert.equal(proof.status, 0, proof.stderr);
  const altered = read(file);
  altered.plugins['mono@mono-marketplace'][1].version = '1.0.0';
  atomicJson(file, altered);
  assert.match(releaseCheck(f, result).stderr, /claude-depot/);
});

test('Workbench role preparation after Plugin Updates leaves a live Codex and neighboring product alone', async t => {
  const f = workbenchFixture(t);
  for (const dir of f.profiles) addClaudeProfile(f, dir, 'v1.2.0');
  const codex = (...args) => execFileSync('codex', args, { env: f.env });
  codex('plugin', 'marketplace', 'add', 'darkdepot/mono', '--ref', 'v1.2.0');
  codex('plugin', 'add', 'mono@mono-marketplace', '--json');
  // Plugin Updates permits removing the marketplace ref from both files.
  for (const profile of f.profiles) for (const name of ['settings.json', 'plugins/known_marketplaces.json']) {
    const file = path.join(profile, name), doc = read(file);
    delete (doc.extraKnownMarketplaces ?? doc)['mono-marketplace'].source.ref;
    atomicJson(file, doc);
  }
  const foreign = path.join(path.dirname(f.root), 'elsewhere');
  atomicJson(path.join(foreign, 'workers.json'), {});
  atomicJson(path.join(foreign, 'control.json'), { state: 'active' });
  f.host.processes = () => [{ pid: 321, command: 'codex', state: 'S' }];
  f.host.cwdOf = () => f.product;
  const offset = f.calls().length;
  const result = await f.run();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
  checkInstalled(f, '1.2.0');
  assert.deepEqual(fs.readdirSync(foreign).sort(), ['control.json', 'workers.json']);
  assert.ok(!f.calls().slice(offset).some(c => ['install', 'update', 'add'].includes(c.args[1])));
});

test('Workbench mixed project upgrade needs admission even when every user installation is newer', async t => {
  const f = workbenchFixture(t);
  addRelease(f, '1.3.0');
  assert.equal((await f.run({ tag: 'v1.3.0' })).outcome, 'installed');
  const file = path.join(f.profiles[1], 'plugins/installed_plugins.json');
  const data = read(file);
  data.plugins['mono@mono-marketplace'].push({ scope: 'project', projectPath: f.product, version: '1.0.0',
    installPath: path.join(f.profiles[1], 'plugins/cache/mono-marketplace/mono/1.0.0'), gitCommitSha: f.releases['v1.0.0'].sha });
  atomicJson(file, data);
  const pass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-650', head: 'a'.repeat(40), base: f.releases['v1.0.0'].sha });
  atomicJson(f.options.config, { ...read(f.options.config), qa: pass.config.qa });
  const result = await f.run({ checkAdmission: true });
  assert.match(result.reason ?? result.outcome, /нужен ключ задачи выпуска/);
  assert.deepEqual(read(file), data);
});

test('Workbench rollback restores project and user versions separately and preserves unpinned sources', async t => {
  const f = workbenchFixture(t);
  const depot = f.profiles[1], file = path.join(depot, 'plugins/installed_plugins.json');
  const data = read(file), project = { ...data.plugins['mono@mono-marketplace'][0], scope: 'project', projectPath: f.product };
  addClaudeProfile(f, depot, 'v1.1.0');
  const mixed = read(file);
  mixed.plugins['mono@mono-marketplace'].push(project);
  atomicJson(file, mixed);
  const sources = ['settings.json', 'plugins/known_marketplaces.json'].map(name => path.join(depot, name));
  for (const source of sources) {
    const doc = read(source);
    delete (doc.extraKnownMarketplaces ?? doc)['mono-marketplace'].source.ref;
    atomicJson(source, doc);
  }
  const saved = sources.map(read);
  const result = await f.run({
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw Error('post-switch failed'); },
  });
  assert.equal(result.outcome, 'rolled-back', JSON.stringify(result));
  assert.deepEqual(read(file).plugins, mixed.plugins);
  assert.deepEqual(sources.map(read), saved);
});

test('Workbench manual upgrade cannot roll back to an incompatible pointer and a full retry repairs it', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  for (const dir of f.profiles) addClaudeProfile(f, dir, 'v1.3.0');
  const conflict = path.join(f.profiles[1], 'agents', releaseBundle(f, 'claude-depot', '1.3.0').roles.handoff.name + '.md');
  fs.writeFileSync(conflict, 'mine');
  const result = await f.run({ tag: 'v1.3.0' });
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.equal(read(f.progress('1.3.0')).outcome, undefined);
  assert.equal(fs.readFileSync(conflict, 'utf8'), 'mine');
  fs.renameSync(conflict, path.join(f.tmp, 'edited'));
  assert.equal((await f.run({ tag: 'v1.3.0' })).outcome, 'installed');
  checkInstalled(f, '1.3.0');
});

test('Workbench reuses a full tree check only for unchanged files and the same expected hash', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-tree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample');
  const entry = { mode: '100644', hash: createHash('sha1').update('blob 3\0one').digest('hex') };
  const expected = { algorithm: 'sha1', tree: new Map([['sample', entry]]) };
  const check = options => verifyTree(dir, expected, 'claude', undefined, options);
  const verified = Object.create(null);
  fs.writeFileSync(file, 'one', { mode: 0o644 });
  fs.utimesSync(file, 123456, 123456);
  check({ capture: verified });
  const read = fs.readFileSync;
  let reads = 0;
  try {
    fs.readFileSync = (name, ...args) => {
      if (name === file) reads++;
      return read(name, ...args);
    };
    check({ verified });
    assert.equal(reads, verified.sample ? 0 : 1);
    const before = reads;
    check();
    assert.equal(reads, before + 1);
    const good = entry.hash;
    entry.hash = '0'.repeat(40);
    assert.throws(() => check({ verified }), /content differs/);
    entry.hash = good;
    fs.writeFileSync(file, 'two');
    fs.utimesSync(file, 123456, 123456);
    assert.throws(() => check({ verified }), /content differs/);
    fs.renameSync(file, path.join(dir, 'unexpected'));
    assert.throws(() => check({ verified }), /extra object.*missing/);
  } finally { fs.readFileSync = read; }
});

test('Workbench release rereads all installed trees and the active Codex place', async t => {
  const f = workbenchFixture(t);
  const result = await f.run();
  assert.equal(result.outcome, 'installed');
  for (const folder of result.places.flatMap(p => p.folders)) {
    const file = path.join(folder, 'scripts/workbench.mjs'), original = fs.readFileSync(file);
    fs.appendFileSync(file, '// changed');
    assert.match(releaseCheck(f, result).stderr, /workbench.mjs/);
    fs.writeFileSync(file, original);
  }
  const file = f.progress('1.2.0'), original = read(file);
  const partial = { ...result, places: result.places.filter(p => p.kind !== 'codex') };
  atomicJson(file, { ...original, places: partial.places });
  assert.match(releaseCheck(f, partial).stderr, /Codex|состав/);
  atomicJson(file, original);
  const config = read(f.options.config);
  atomicJson(f.options.config, { ...config, projectName: 'Other' });
  assert.match(releaseCheck(f, result).stderr, /продукт/);
  atomicJson(f.options.config, config);
  assert.equal(releaseCheck(f, result).status, 0);
  assert.notEqual((await f.run({ removePlaces: [f.env.CODEX_HOME] })).outcome, 'installed');
});

for (const part of ['config', 'plugins', 'landing/install']) test('Workbench linked destination blocks before writing ' + part, async t => {
  const f = workbenchFixture(t);
  const source = part === 'config' ? f.options.config : path.join(part === 'plugins' ? f.profiles[1] : f.root, part);
  const outside = path.join(f.tmp, 'outside');
  if (part === 'landing/install') fs.mkdirSync(source, { recursive: true });
  fs.renameSync(source, outside);
  fs.symlinkSync(outside, source);
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.equal(f.calls().length, 0);
  assert.ok(!fs.existsSync(f.progress('1.2.0')));
});

test('Workbench restores required places after retirement and repairs missing Codex metadata on repeat', async t => {
  const f = workbenchFixture(t);
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed');
  const prior = read(f.progress('1.2.0'));
  prior.removedPlaces = [f.profiles[1], f.env.CODEX_HOME];
  atomicJson(f.progress('1.2.0'), prior);
  const metadata = path.join(initial.places.find(p => p.kind === 'codex').folders[0], '.codex-marketplace-install.json');
  fs.writeFileSync(metadata, '{');
  const repaired = await f.run();
  assert.equal(repaired.outcome, 'installed', repaired.reason ?? repaired.outcome);
  assert.equal(repaired.places.length, 3);
  assert.equal(read(metadata).revision, f.releases['v1.2.0'].sha);
  fs.unlinkSync(metadata);
  assert.equal((await f.run()).outcome, 'installed');
  assert.equal(read(metadata).revision, f.releases['v1.2.0'].sha);
});

test('Workbench previous Deploy with a trailing separator rejects a different product', t => {
  const f = workbenchFixture(t);
  atomicJson(f.options.config, { projectName: 'Other' });
  assert.throws(() => workbenchLocation({ ...f.options, root: f.root + '/' }), /продукт/);
});

test('Workbench active Codex and the marketplace must still select the installed release', async t => {
  const f = workbenchFixture(t);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason ?? result.outcome);
  const dir = f.env.CODEX_HOME;
  f.env.CODEX_HOME = path.join(f.home, 'other-codex');
  assert.match(releaseCheck(f, result).stderr, /Codex/);
  f.env.CODEX_HOME = dir;
  const file = path.join(dir, 'config.toml'), saved = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, saved.replace('v1.2.0', 'v1.0.0'));
  assert.match(releaseCheck(f, result).stderr, /Codex/);
  fs.writeFileSync(file, saved);
  const state = read(f.progress('1.2.0'));
  state.workbench.places.reverse();
  atomicJson(f.progress('1.2.0'), state);
  const same = releaseCheck(f, result);
  assert.equal(same.status, 0, same.stderr);
});

test('Workbench downgrade cannot close rollback with Codex on another version', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  const codex = (...args) => execFileSync('codex', args, { env: f.env });
  codex('plugin', 'marketplace', 'add', 'darkdepot/mono', '--ref', 'v1.3.0');
  codex('plugin', 'add', 'mono@mono-marketplace', '--json');
  const result = await f.run({
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw Error('post-switch failed'); },
  });
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.equal(read(f.progress('1.2.0')).outcome, undefined);
  assert.equal((await f.run()).outcome, 'installed');
});

test('Workbench rollback keeps original update options for every discovered Claude profile', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);
  const files = [];
  for (const dir of [personal, ...f.profiles]) for (const name of ['settings.json', 'plugins/known_marketplaces.json']) {
    const file = path.join(dir, name), doc = read(file), entry = (doc.extraKnownMarketplaces ?? doc)['mono-marketplace'];
    if (dir === personal) delete entry.source.ref;
    else if (dir === f.profiles[0]) entry.source.ref = 'v1.2.0';
    else entry.autoUpdate = true;
    atomicJson(file, doc);
    files.push(file);
  }
  const saved = files.map(read);
  const result = await f.run({
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw Error('post-switch failed'); },
  });
  assert.equal(result.outcome, 'rolled-back', result.reason ?? result.outcome);
  assert.deepEqual(files.map(read), saved);
  const fixed = await f.run();
  assert.equal(fixed.outcome, 'installed', fixed.reason);
  for (const doc of files.map(read))
    assert.equal((doc.extraKnownMarketplaces ?? doc)['mono-marketplace'].autoUpdate, false);
});

for (const variant of ['no-container', 'other-marketplace', 'no-settings-file', 'no-settings-owner-added']) {
  test(`MONO-874: Workbench rollback removes installer-created Claude marketplace entry (${variant})`, async t => {
    const f = workbenchFixture(t);
    const personal = path.join(f.home, '.claude-personal');
    addClaudeProfile(f, personal);
    const settingsFile = path.join(personal, 'settings.json');
    const knownFile = path.join(personal, 'plugins/known_marketplaces.json');
    const otherMarket = { source: { source: 'github', repo: 'other/repo', ref: 'v2.0.0' } };
    if (variant === 'no-container') atomicJson(settingsFile, { custom: 'keep' });
    else if (variant === 'other-marketplace') atomicJson(settingsFile, { custom: 'keep', extraKnownMarketplaces: { other: otherMarket } });
    else fs.rmSync(settingsFile, { force: true });
    // Keep a pinned tag on profiles[0] to verify pinned rollback alongside absent entry rollback.
    const pinnedSettings = path.join(f.profiles[0], 'settings.json');
    const pinnedKnown = path.join(f.profiles[0], 'plugins/known_marketplaces.json');
    for (const file of [pinnedSettings, pinnedKnown]) {
      const doc = read(file);
      (doc.extraKnownMarketplaces ?? doc)['mono-marketplace'].source.ref = 'v1.1.0';
      atomicJson(file, doc);
    }
    const savedBefore = {
      personalSettings: fs.existsSync(settingsFile) ? read(settingsFile) : null,
      personalKnown: read(knownFile),
      pinnedSettings: read(pinnedSettings),
      pinnedKnown: read(pinnedKnown),
    };
    const result = await f.run({
      onAfterSwitch: ({ expected }) => {
        if (expected.version === '1.2.0') {
          if (variant === 'no-settings-owner-added' || variant === 'no-container') {
            atomicJson(settingsFile, { ...read(settingsFile), ownerAdded: true });
          }
          throw Error('post-switch failed');
        }
      },
    });
    assert.equal(result.outcome, 'rolled-back', `${variant}: ${result.reason ?? result.outcome}`);
    if (variant === 'no-settings-file') {
      assert.equal(fs.existsSync(settingsFile), false, 'absent settings.json must be removed on rollback');
    } else if (variant === 'no-settings-owner-added') {
      assert.deepEqual(read(settingsFile), { ownerAdded: true });
    } else if (variant === 'no-container') {
      assert.deepEqual(read(settingsFile), { custom: 'keep', ownerAdded: true });
    } else {
      assert.deepEqual(read(settingsFile), savedBefore.personalSettings);
    }
    assert.deepEqual(read(knownFile), savedBefore.personalKnown);
    assert.deepEqual(read(pinnedSettings), savedBefore.pinnedSettings);
    assert.deepEqual(read(pinnedKnown), savedBefore.pinnedKnown);
  });
}

test('MONO-874: Workbench rollback preserves non-conflicting owner edits on pinned Claude profile', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);
  const settingsFile = path.join(personal, 'settings.json');
  const doc = read(settingsFile);
  doc.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.0.0';
  atomicJson(settingsFile, doc);
  const result = await f.run({
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.2.0') {
        const live = read(settingsFile);
        live.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true;
        live.extraKnownMarketplaces['mono-marketplace'].note = 'owner';
        live.ownerCustom = 1;
        atomicJson(settingsFile, live);
        throw Error('post-switch failed');
      }
    },
  });
  assert.equal(result.outcome, 'rolled-back', result.reason ?? result.outcome);
  assert.deepEqual(read(settingsFile), {
    ownerCustom: 1,
    extraKnownMarketplaces: {
      'mono-marketplace': {
        source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.0.0' },
        autoUpdate: true,
        note: 'owner',
      },
    },
  });
});

for (const mode of ['absent-edited-ref', 'absent-edited-to-previous-ref', 'absent-edited-autoUpdate', 'absent-extra-key', 'pinned-edited-ref', 'pinned-deleted-entry']) {
  test(`MONO-874: Workbench rollback stops on irreconcilable owner edit without clobbering (${mode})`, async t => {
    const f = workbenchFixture(t);
    const personal = path.join(f.home, '.claude-personal');
    addClaudeProfile(f, personal);
    const settingsFile = path.join(personal, 'settings.json');
    const initiallyAbsent = mode.startsWith('absent-');
    if (initiallyAbsent) atomicJson(settingsFile, { custom: 'keep' });
    let ownerSnapshot;
    const stopped = await f.run({
      onAfterSwitch: ({ expected }) => {
        if (expected.version === '1.2.0') {
          const live = read(settingsFile);
          if (mode === 'absent-edited-ref') live.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v9.9.9';
          else if (mode === 'absent-edited-to-previous-ref') live.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.0.0';
          else if (mode === 'absent-edited-autoUpdate') live.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true;
          else if (mode === 'absent-extra-key') live.extraKnownMarketplaces['mono-marketplace'].customFlag = true;
          else if (mode === 'pinned-edited-ref') live.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v9.9.9';
          else if (mode === 'pinned-deleted-entry') delete live.extraKnownMarketplaces['mono-marketplace'];
          ownerSnapshot = structuredClone(live);
          atomicJson(settingsFile, live);
          throw Error('post-switch failed');
        }
      },
    });
    assert.equal(stopped.outcome, 'stopped', `${mode}: expected stopped, got ${stopped.outcome}`);
    assert.deepEqual(read(settingsFile), ownerSnapshot, `${mode}: owner edit must not be overwritten`);
    assert.match(stopped.reason, /settings\.json/, `${mode}: reason must name the conflicting file`);
    assert.match(stopped.reason, /mono-marketplace/, `${mode}: reason must name the entry`);
    assert.match(stopped.reason, /повторите/i, `${mode}: reason must give a recovery step`);

    // After the owner restores the conflicting entry, resuming rollback finishes cleanly as rolled-back.
    if (initiallyAbsent) atomicJson(settingsFile, { custom: 'keep' });
    else atomicJson(settingsFile, { extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.0.0' }, autoUpdate: false } } });
    const resumed = await f.run();
    assert.equal(resumed.outcome, 'rolled-back', `${mode} resume: ${resumed.reason ?? resumed.outcome}`);
    if (initiallyAbsent) assert.deepEqual(read(settingsFile), { custom: 'keep' });
    else assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.0.0');
  });
}

test('MONO-874: Workbench rollback resume retains owner autoUpdate edit after marketplace update failure', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);
  const settingsFile = path.join(personal, 'settings.json');
  const doc = read(settingsFile);
  doc.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.0.0';
  doc.extraKnownMarketplaces['mono-marketplace'].autoUpdate = false;
  atomicJson(settingsFile, doc);
  const stopped = await f.run({
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.2.0') {
        const live = read(settingsFile);
        live.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true;
        atomicJson(settingsFile, live);
        f.fault({ marketplaceUpdate: 'v1.0.0' });
        throw Error('post-switch failed');
      }
    },
  });
  assert.equal(stopped.outcome, 'stopped', stopped.reason ?? stopped.outcome);
  // pinClaude overwrote autoUpdate to false before marketplace update failed; the journal keeps the owner's edit.
  assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].autoUpdate, false);
  f.fault({});
  const resumed = await f.run();
  assert.equal(resumed.outcome, 'rolled-back', resumed.reason ?? resumed.outcome);
  assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].autoUpdate, true);
  assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.0.0');
});

test('MONO-874: Workbench split rollback does not treat unexecuted project tag as installer-written', async t => {
  const f = workbenchFixture(t);
  const depot = f.profiles[1], file = path.join(depot, 'plugins/installed_plugins.json');
  const settingsFile = path.join(depot, 'settings.json');
  const data = read(file), project = { ...data.plugins['mono@mono-marketplace'][0], scope: 'project', projectPath: f.product };
  addClaudeProfile(f, depot, 'v1.1.0');
  const mixed = read(file);
  mixed.plugins['mono@mono-marketplace'].push(project);
  atomicJson(file, mixed);
  atomicJson(settingsFile, { custom: 'keep' });
  const firstStop = await f.run({
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.2.0') {
        f.fault({ replace: true });
        throw Error('post-switch failed');
      }
    },
  });
  assert.equal(firstStop.outcome, 'stopped', firstStop.reason ?? firstStop.outcome);
  // User-scope rollback failed on v1.1.0 before select(v1.0.0) ever ran; a manual ref: v1.0.0 must stop instead of being deleted.
  assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.1.0');
  const edited = read(settingsFile);
  edited.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.0.0';
  atomicJson(settingsFile, edited);
  f.fault({});
  const secondStop = await f.run();
  assert.equal(secondStop.outcome, 'stopped', `expected stopped, got ${secondStop.outcome}`);
  assert.deepEqual(read(settingsFile), edited, 'manual project-tag edit must not be deleted');
  assert.match(secondStop.reason, /settings\.json/);
  // Once the owner restores the installer-written ref and project-scope rollback fails after pinning v1.0.0, resume succeeds cleanly.
  const back = read(settingsFile);
  back.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.1.0';
  atomicJson(settingsFile, back);
  f.fault({ marketplaceUpdate: 'v1.0.0' });
  const thirdStop = await f.run();
  assert.equal(thirdStop.outcome, 'stopped', thirdStop.reason ?? thirdStop.outcome);
  assert.equal(read(settingsFile).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.0.0');
  f.fault({});
  const resumed = await f.run();
  assert.equal(resumed.outcome, 'rolled-back', resumed.reason ?? resumed.outcome);
  assert.deepEqual(read(settingsFile), { custom: 'keep' });
  assert.deepEqual(read(file).plugins, mixed.plugins);
});

test('Workbench additional profile must not redirect plugin writes', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal'), outside = path.join(f.tmp, 'other');
  addClaudeProfile(f, personal);
  fs.renameSync(path.join(personal, 'plugins'), outside);
  fs.symlinkSync(outside, path.join(personal, 'plugins'));
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.equal(read(path.join(outside, 'installed_plugins.json')).plugins['mono@mono-marketplace'][0].version, '1.0.0');
  assert.ok(!f.calls().some(row => row.args.includes('update')));
});

test('Workbench project-only profile gains a verified user installation on the same tag', async t => {
  const f = workbenchFixture(t);
  const dir = f.profiles[1];
  addClaudeProfile(f, dir, 'v1.2.0');
  const file = path.join(dir, 'plugins/installed_plugins.json'), data = read(file);
  Object.assign(data.plugins['mono@mono-marketplace'][0], { scope: 'project', projectPath: f.product });
  atomicJson(file, data);
  assert.equal((await f.run({ checkAdmission: true })).outcome, 'admitted');
  assert.deepEqual(read(file), data);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason ?? result.outcome);
  assert.deepEqual(read(file).plugins['mono@mono-marketplace'].map(row => row.scope), ['user', 'project']);
  assert.equal(releaseCheck(f, result).status, 0);
});

test('Workbench downgrade accepts a settled user scope while only its project remains newer', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  const dir = f.profiles[1], file = path.join(dir, 'plugins/installed_plugins.json'), data = read(file);
  const folder = path.join(dir, 'plugins/cache/mono-marketplace/mono/1.3.0');
  cloneTree(f.releases['v1.3.0'].folder, folder);
  data.plugins['mono@mono-marketplace'].push({ scope: 'project', projectPath: f.product,
    installPath: folder, version: '1.3.0', gitCommitSha: f.releases['v1.3.0'].sha });
  atomicJson(file, data);
  const pass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-650', head: 'a'.repeat(40), base: f.releases['v1.0.0'].sha });
  atomicJson(f.options.config, { ...read(f.options.config), qa: pass.config.qa });
  const check = await f.run({ checkAdmission: true });
  assert.equal(check.outcome, 'admitted', check.reason ?? check.outcome);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason ?? result.outcome);
  assert.equal(read(file).plugins['mono@mono-marketplace'][1].version, '1.2.0');
  assert.equal((await f.run({ checkAdmission: true })).outcome, 'stopped');
});

test('Workbench project-only rollback restores the original project before retrying a new user install', async t => {
  const f = workbenchFixture(t), dir = f.profiles[1];
  const file = path.join(dir, 'plugins/installed_plugins.json'), data = read(file);
  const project = Object.assign(data.plugins['mono@mono-marketplace'][0], { scope: 'project', projectPath: f.product });
  atomicJson(file, data);
  assert.equal((await f.run({
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw Error('post-switch failed'); },
  })).outcome, 'stopped');
  assert.deepEqual(read(file).plugins['mono@mono-marketplace'].find(row => row.scope === 'project'), project);
  assert.ok(!fs.existsSync(f.ready));
  assert.equal((await f.run()).outcome, 'installed');
});

for (const [scenario, buildFault] of [
  ['marketplace update failure', depot => ({ marketplaceUpdate: 'v1.2.0', marketplaceProfile: depot })],
  ['user-scope install failure', depot => ({ installUser: true, installProfile: depot })],
]) {
  test(`MONO-834: Workbench project-only profile restores Claude settings on ${scenario}`, async t => {
    const f = workbenchFixture(t), neighbor = f.profiles[0], depot = f.profiles[1];
    const depotInstalled = path.join(depot, 'plugins/installed_plugins.json'), data = read(depotInstalled);
    const project = Object.assign(data.plugins['mono@mono-marketplace'][0], { scope: 'project', projectPath: f.product });
    atomicJson(depotInstalled, data);
    const depotFiles = ['settings.json', 'plugins/known_marketplaces.json'].map(name => path.join(depot, name));
    const neighborFiles = ['settings.json', 'plugins/known_marketplaces.json'].map(name => path.join(neighbor, name));
    for (const file of depotFiles) {
      const doc = read(file);
      const entry = (doc.extraKnownMarketplaces ?? doc)['mono-marketplace'];
      delete entry.source.ref;
      entry.autoUpdate = true;
      atomicJson(file, doc);
    }
    const neighborBefore = neighborFiles.map(read);
    const neighborInstalledBefore = read(path.join(neighbor, 'plugins/installed_plugins.json'));
    const depotBefore = depotFiles.map(read);
    f.fault(buildFault(depot));
    const failed = await f.run();
    assert.equal(failed.outcome, 'stopped', failed.reason ?? failed.outcome);
    assert.deepEqual(depotFiles.map(read), depotBefore, 'project-only depot ref and autoUpdate must be restored');
    assert.deepEqual(read(depotInstalled).plugins['mono@mono-marketplace'], [project]);
    assert.deepEqual(neighborFiles.map(read), neighborBefore, 'neighbor profile settings must be restored');
    assert.deepEqual(read(path.join(neighbor, 'plugins/installed_plugins.json')), neighborInstalledBefore);
    // Subsequent owner edit before full-repair retry becomes the new baseline if retry fails again.
    const edited = read(depotFiles[0]);
    edited.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.1.0';
    edited.extraKnownMarketplaces['mono-marketplace'].autoUpdate = false;
    atomicJson(depotFiles[0], edited);
    const failedAgain = await f.run();
    assert.equal(failedAgain.outcome, 'stopped', failedAgain.reason ?? failedAgain.outcome);
    assert.deepEqual(read(depotFiles[0]), edited, 'full-repair rollback must preserve owner edit made before retry');
    // Clearing the fault lets full installation succeed cleanly.
    f.fault({});
    const repaired = await f.run();
    assert.equal(repaired.outcome, 'installed', repaired.reason ?? repaired.outcome);
  });
}

test('MONO-834: Workbench project-only rollback respects ownership, absent entries and later manual edits', async t => {
  const f = workbenchFixture(t), neighbor = f.profiles[0], depot = f.profiles[1];
  const depotInstalled = path.join(depot, 'plugins/installed_plugins.json'), data = read(depotInstalled);
  Object.assign(data.plugins['mono@mono-marketplace'][0], { scope: 'project', projectPath: f.product });
  atomicJson(depotInstalled, data);
  const depotSettings = path.join(depot, 'settings.json');
  const depotKnown = path.join(depot, 'plugins/known_marketplaces.json');
  // 1) Initially absent settings entry is removed again when user-scope install fails.
  atomicJson(depotSettings, { custom: 'keep' });
  const origKnown = read(depotKnown);
  origKnown['mono-marketplace'].source.ref = 'v1.0.0';
  origKnown['mono-marketplace'].autoUpdate = true;
  atomicJson(depotKnown, origKnown);
  // Interrupt rollback on neighbor while depot fails user-scope install; rollback restores depot and stops on neighbor.
  f.fault({ installUser: true, installProfile: depot, marketplaceUpdate: 'v1.0.0', marketplaceProfile: neighbor });
  const firstStop = await f.run();
  assert.equal(firstStop.outcome, 'stopped', firstStop.reason ?? firstStop.outcome);
  assert.deepEqual(read(depotSettings), { custom: 'keep' });
  assert.deepEqual(read(depotKnown), origKnown);
  // 2) After depot was already restored on attempt 1, owner edits depot; rollback retry for neighbor leaves depot untouched.
  const ownerAfterRestore = read(depotKnown);
  ownerAfterRestore['mono-marketplace'].autoUpdate = false;
  ownerAfterRestore['mono-marketplace'].source.ref = 'v1.1.0';
  atomicJson(depotKnown, ownerAfterRestore);
  f.fault({});
  const secondStop = await f.run();
  assert.equal(secondStop.outcome, 'stopped', secondStop.reason ?? secondStop.outcome);
  assert.deepEqual(read(depotKnown), ownerAfterRestore, 'post-restore manual edit on depot must survive rollback retry');
  // 3) Install fails on neighbor before depot is ever touched: manual edit on untouched depot stays intact.
  const untouchedSettings = { extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v9.9.9' }, autoUpdate: false } } };
  atomicJson(depotSettings, untouchedSettings);
  f.fault({ marketplaceUpdate: 'v1.2.0', marketplaceProfile: neighbor });
  const neighborFailed = await f.run();
  assert.equal(neighborFailed.outcome, 'stopped', neighborFailed.reason ?? neighborFailed.outcome);
  assert.deepEqual(read(depotSettings), untouchedSettings, 'untouched project-only depot must not be modified or rejected');
  // 4) Third-tag owner edit after depot was pinned during install stops without clobbering; non-conflicting autoUpdate edit is preserved.
  const pinnedBaseline = { extraKnownMarketplaces: { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.0.0' }, autoUpdate: false } } };
  atomicJson(depotSettings, pinnedBaseline);
  f.fault({ installUser: true, installProfile: depot, marketplaceUpdate: 'v1.0.0', marketplaceProfile: neighbor });
  const beforeConflict = await f.run();
  assert.equal(beforeConflict.outcome, 'stopped', beforeConflict.reason ?? beforeConflict.outcome);
  const progFile = f.progress('1.2.0'), prog = read(progFile);
  delete prog.workbench.restoredPins;
  atomicJson(progFile, prog);
  const conflictDoc = structuredClone(pinnedBaseline);
  conflictDoc.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v9.9.9';
  atomicJson(depotSettings, conflictDoc);
  f.fault({});
  const conflictStop = await f.run();
  assert.equal(conflictStop.outcome, 'stopped', conflictStop.reason ?? conflictStop.outcome);
  assert.match(conflictStop.reason, /settings\.json/);
  assert.deepEqual(read(depotSettings), conflictDoc, 'irreconcilable owner tag change on depot must not be clobbered');
  const autoDoc = structuredClone(pinnedBaseline);
  autoDoc.extraKnownMarketplaces['mono-marketplace'].source.ref = 'v1.2.0';
  autoDoc.extraKnownMarketplaces['mono-marketplace'].autoUpdate = true;
  atomicJson(depotSettings, autoDoc);
  const autoResumed = await f.run();
  assert.equal(autoResumed.outcome, 'stopped', autoResumed.reason ?? autoResumed.outcome);
  assert.equal(read(depotSettings).extraKnownMarketplaces['mono-marketplace'].source.ref, 'v1.0.0');
  assert.equal(read(depotSettings).extraKnownMarketplaces['mono-marketplace'].autoUpdate, true);
});

test('MONO-834: clean Claude profile rollback accepts Claude installLocation and lastUpdated metadata and allows reinstall', async t => {
  const f = workbenchFixture(t), clean = path.join(f.home, '.claude-clean');
  fs.mkdirSync(path.join(clean, 'plugins'), { recursive: true });
  atomicJson(path.join(clean, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
  const cleanSettings = path.join(clean, 'settings.json');
  const cleanKnown = path.join(clean, 'plugins/known_marketplaces.json');
  assert.equal(fs.existsSync(cleanSettings), false);
  assert.equal(fs.existsSync(cleanKnown), false);
  f.fault({ claudeMetadata: true, installUser: true, installProfile: clean });
  const failed = await f.run({ profiles: [clean] });
  assert.equal(failed.outcome, 'stopped', failed.reason ?? failed.outcome);
  assert.equal(fs.existsSync(cleanSettings), false, 'clean settings.json must be removed on rollback');
  assert.equal(fs.existsSync(cleanKnown), false, 'clean known_marketplaces.json with installLocation/lastUpdated must be removed on rollback');
  assert.equal(read(f.progress('1.2.0')).phase, 'install', 'clean profile rollback must return to install phase for full repair');
  // Clearing the install fault lets full installation succeed cleanly instead of getting stuck in rollback.
  f.fault({ claudeMetadata: true });
  const repaired = await f.run({ profiles: [clean] });
  assert.equal(repaired.outcome, 'installed', repaired.reason ?? repaired.outcome);
  assert.equal(read(cleanKnown)['mono-marketplace'].installLocation, path.join(clean, 'plugins/marketplaces/mono-marketplace'));
  // A foreign installLocation on a newly created known_marketplaces.json entry is still rejected as a manual edit.
  const f2 = workbenchFixture(t), clean2 = path.join(f2.home, '.claude-clean');
  fs.mkdirSync(path.join(clean2, 'plugins'), { recursive: true });
  atomicJson(path.join(clean2, 'plugins/installed_plugins.json'), { version: 2, plugins: {} });
  f2.fault({ claudeMetadata: true, installUser: true, installProfile: clean2, marketplaceUpdate: 'v1.0.0', marketplaceProfile: f2.profiles[0] });
  assert.equal((await f2.run({ profiles: [clean2] })).outcome, 'stopped');
  const progFile = f2.progress('1.2.0'), prog = read(progFile);
  delete prog.workbench.restoredPins;
  atomicJson(progFile, prog);
  const foreignKnown = { 'mono-marketplace': { source: { source: 'github', repo: 'darkdepot/mono', ref: 'v1.2.0' }, autoUpdate: false, installLocation: '/tmp/foreign-marketplace', lastUpdated: '2026-12-21T04:00:00.000Z' } };
  atomicJson(path.join(clean2, 'plugins/known_marketplaces.json'), foreignKnown);
  f2.fault({});
  const rejected = await f2.run({ profiles: [clean2] });
  assert.equal(rejected.outcome, 'stopped');
  assert.match(rejected.reason, /known_marketplaces\.json/);
  assert.deepEqual(read(path.join(clean2, 'plugins/known_marketplaces.json')), foreignKnown);
});

test('Workbench installs three products together, adds a fourth on repeat and checks only the selected pair at launch', async t => {
  const f = workbenchFixture(t);
  const registry = registryPath(f.root);
  const products = read(registry);
  for (const index of [1, 2, 3]) {
    const checkout = path.join(f.home, 'owner' + index, 'app');
    const product = 'demo-' + index;
    atomicJson(path.join(checkout, '.agents/mono-workflow.config.json'), { projectName: product, linearTeam: 'Cloud House' });
    products.push(fixtureProduct(checkout, product, index, 'Cloud House', index === 2 ? 'AB' : 'Q'));
  }
  Object.assign(products[3], { workspace: products[1].workspace, teamId: products[1].teamId });
  products[3].probe.project = 'P-Q-24';
  for (const row of [products[1], products[3]])
    row.targets = { projectIds: [row.probe.projectId], standaloneIssueIds: [], initiativeIds: [] };
  const clone = path.join(f.home, '.linear/local-coding-worker/worktrees/app');
  execFileSync('git', ['clone', '-q', products[1].productRoot, clone], { env: fixtureGitEnv });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:sample-1/app.git'], { env: fixtureGitEnv });
  products[1].copies.push(clone);
  // This branch's settings must never become the source of permissions.
  atomicJson(path.join(clone, '.agents/mono-workflow.config.json'), { projectName: 'demo-2', linearTeam: 'Other' });
  const paused = path.join(path.dirname(f.root), 'demo-2', 'control.json');
  atomicJson(paused, { state: 'idle', halt: true, reason: 'build' });
  atomicJson(path.join(path.dirname(paused), 'workers.json'), {});
  f.options.watcherConfigs = { [path.dirname(paused)]: path.join(products[2].productRoot, '.agents/mono-workflow.config.json') };
  atomicJson(registry, products.slice(0, 3));
  const first = await f.run();
  assert.equal(first.outcome, 'installed', first.reason);
  const initial = read(f.ready);
  assert.equal(initial.products.length, 3);
  atomicJson(registry, products);
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const ready = read(f.ready);
  assert.deepEqual(ready.products.slice(0, 3), initial.products);
  assert.equal(ready.products.length, 4);
  assert.equal(releaseCheck(f, result).status, 0);
  assert.deepEqual(read(paused), { state: 'idle', halt: true, reason: 'build' });
  for (const dir of f.profiles) {
    const names = fs.readdirSync(path.join(dir, 'agents'));
    assert.equal(names.length, 144);
    for (const { product } of products)
      assert.equal(names.filter(n => n.startsWith('mono-' + product + '-wb-')).length, 36);
  }
  const select = cwd => spawnSync(process.execPath, [path.join(ready.packRoot, 'scripts/workbench-install.mjs')],
    { cwd, env: { ...f.env, NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' });
  const child = path.join(f.home, 'new-chat');
  execFileSync('git', ['-C', clone, 'worktree', 'add', '-q', '--detach', child, 'HEAD'], { env: fixtureGitEnv });
  for (const dir of [clone, ...products.map(row => row.productRoot), child, clone]) {
    const run = select(dir);
    assert.equal(run.status, 0, run.stderr);
  }
  const { stamps } = read(f.progress('1.2.0')).workbench.release;
  assert.deepEqual(Object.keys(stamps).sort(), Object.values(ready.packRoots).sort());
  const installed = path.join(ready.packRoots['claude-depot'], 'scripts/workbench.mjs');
  const priorStat = fs.statSync(installed), bytes = fs.readFileSync(installed);
  const altered = Buffer.from(bytes);
  altered[0] ^= 1;
  fs.writeFileSync(installed, altered);
  fs.utimesSync(installed, priorStat.atime, priorStat.mtime);
  assert.match(select(clone).stderr, /content differs/);
  fs.writeFileSync(installed, bytes);
  assert.equal(select(clone).status, 0);
  const depotName = fs.readdirSync(path.join(f.profiles[1], 'agents'))
    .find(name => name.startsWith('mono-demo-1-wb-') && name.endsWith('-handoff.md')).slice(0, -3);
  for (const dir of [child, clone]) {
    const shadow = path.join(dir, '.claude/agents/override.md');
    fs.mkdirSync(path.dirname(shadow), { recursive: true });
    fs.writeFileSync(shadow, '---\nname: ' + depotName + '\n---\n');
    assert.equal(select(dir).status, 1);
    if (dir === clone) assert.equal(releaseCheck(f, result).status, 1);
    assert.equal(select(products[2].productRoot).status, 0);
    fs.unlinkSync(shadow);
  }
  const otherRegistry = path.join(f.profiles[1], 'plugins/installed_plugins.json');
  const current = read(otherRegistry);
  const shadowed = structuredClone(current);
  shadowed.plugins['mono@mono-marketplace'].push({ scope: 'project', projectPath: child, version: '0.0.0' });
  atomicJson(otherRegistry, shadowed);
  assert.equal(select(child).status, 1);
  assert.equal(select(clone).status, 0);
  atomicJson(otherRegistry, current);
  const changed = path.join(products[2].productRoot, '.agents/mono-workflow.config.json');
  atomicJson(registry, products.filter(row => row !== products[2]));
  const misdirected = await f.run({ watcherConfigs: { [path.dirname(paused)]: f.options.config } });
  assert.match(misdirected.reason, /watcher config does not match/);
  assert.deepEqual(read(paused), { state: 'idle', halt: true, reason: 'build' });
  atomicJson(registry, products.map(row => row !== products[2] ? row : { ...row, workspace: 'new-space' }));
  assert.match((await f.run()).reason, /другой владелец/);
  atomicJson(registry, products);
  assert.deepEqual(read(f.ready), ready);
  const original = read(changed);
  atomicJson(changed, { ...original, linearTeam: 'renamed' });
  assert.equal(select(products[2].productRoot).status, 1);
  assert.equal(select(products[1].productRoot).status, 0);
  assert.equal(select(clone).status, 0);
  assert.equal(select(products[3].productRoot).status, 0);
  assert.equal(releaseCheck(f, result).status, 1);
  atomicJson(changed, original);
  const missing = path.join(f.profiles[1], 'agents', fs.readdirSync(path.join(f.profiles[1], 'agents'))
    .find(n => n.startsWith('mono-demo-1-wb-') && n.endsWith('-qa.md')));
  fs.unlinkSync(missing);
  assert.equal(select(clone).status, 1);
  assert.equal(select(products[2].productRoot).status, 0);
  assert.equal((await f.run()).outcome, 'installed');
  assert.equal(select(clone).status, 0);
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:sample-2/app.git'], { env: fixtureGitEnv });
  assert.equal(select(clone).status, 1);
  assert.equal(select(products[2].productRoot).status, 0);
  assert.equal(select(path.dirname(clone)).status, 1);
});

test('Workbench restores the single-product 0.73.0 pointer, both caches and legacy files after a failed upgrade', async t => {
  const f = workbenchFixture(t);
  // The old tagged CLI had no binding argument and returned a single bundle.
  // Keep this fixture independent of git tags and private release constants.
  fs.unlinkSync(path.join(f.repo, 'scripts/workbench-products.mjs'));
  fs.unlinkSync(path.join(f.repo, 'scripts/workbench-profiles.mjs'));
  fs.writeFileSync(path.join(f.repo, 'scripts/workbench-roles.mjs'), `
import path from 'node:path';
import { parseArgs } from 'node:util';
const { values } = parseArgs({ options: { product: {type:'string'}, profile: {type:'string'}, hooks: {type:'string'} } });
const fingerprint = (values.profile === 'claude' ? 'a' : 'b').repeat(64);
const name = 'mono-mono-wb-' + fingerprint.slice(0, 20) + '-handoff';
const hook = { path: path.join(values.hooks, fingerprint, 'stage-helper-hook.mjs'), bytes: 'legacy ' + values.profile };
console.log(JSON.stringify({ productRoot: values.product, version: '0.73.0', mode: 'work', profile: values.profile,
  fingerprint, hook, roles: { handoff: { name, bytes: 'legacy ' + name } } }));
`);
  addRelease(f, '0.73.0');
  const legacy = await f.run({ tag: 'v0.73.0' });
  assert.equal(legacy.outcome, 'installed', legacy.reason);
  const prior = fs.readFileSync(f.ready);
  interruptLegacyUpgrade(f, prior);
  const { profiles, products } = read(f.ready);
  assert.equal(products, undefined);
  assert.deepEqual(profiles, { claude: 'a'.repeat(64), 'claude-depot': 'b'.repeat(64) });
  for (let retry = 0; retry < 2; retry++) {
    const restored = await f.run({
      onAfterSwitch: ({ expected }) => {
        if (expected.version === '1.2.0') {
          assert.ok(read(f.ready).products.length);
          throw new Error('stop after switch');
        }
      },
    });
    assert.equal(restored.outcome, 'rolled-back', restored.reason);
    assert.match(restored.reason, /stop after switch/);
    assert.deepEqual(fs.readFileSync(f.ready), prior);
    assert.ok(restored.places.every(place => place.verified && place.actual === '0.73.0'));
    for (const [i, key] of ['claude', 'claude-depot'].entries()) {
      const name = 'mono-mono-wb-' + profiles[key].slice(0, 20) + '-handoff';
      const agents = path.join(f.profiles[i], 'agents');
      assert.deepEqual(fs.readdirSync(agents), [name + '.md']);
      assert.equal(fs.readFileSync(path.join(agents, name + '.md'), 'utf8'), 'legacy ' + name);
    }
  }
  const registry = registryPath(f.root);
  const original = read(registry);
  const dir = path.join(f.home, 'second');
  atomicJson(path.join(dir, '.agents/mono-workflow.config.json'), { projectName: 'second', linearTeam: 'Cloud House' });
  const second = fixtureProduct(dir, 'second', 2);
  atomicJson(registry, [...original, second]);
  const updated = await f.run();
  assert.equal(updated.outcome, 'installed', updated.reason);
  checkInstalled(f, '1.2.0');
  const watcher = path.join(path.dirname(f.root), second.product);
  atomicJson(path.join(watcher, 'workers.json'), {});
  atomicJson(path.join(watcher, 'control.json'), { state: 'idle', halt: true });
  execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', 'git@github.com:other/app.git'], { env: fixtureGitEnv });
  assert.match((await f.run({ tag: 'v0.73.0' })).reason, /не подтверждена копия/);
  execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', 'git@github.com:' + second.repository + '.git'], { env: fixtureGitEnv });
  const downgrade = await f.run({ tag: 'v0.73.0' });
  assert.equal(downgrade.outcome, 'installed', downgrade.reason);
  assert.equal(read(path.join(watcher, 'control.json')).halt, true);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  atomicJson(registry, [...original, { ...second, workspace: 'other-space' }]);
  assert.match((await f.run()).reason, /другой владелец/);
  atomicJson(path.join(dir, '.agents/mono-workflow.config.json'), { projectName: 'replacement', linearTeam: 'Cloud House' });
  atomicJson(registry, [...original, { ...second, product: 'replacement' }]);
  assert.match((await f.run()).reason, /занят другим продуктом/);
  fs.renameSync(dir, dir + '-old');
  execFileSync('git', ['clone', '-q', original[0].productRoot, dir], { env: fixtureGitEnv });
  execFileSync('git', ['-C', dir, 'remote', 'set-url', 'origin', 'git@github.com:' + original[0].repository + '.git'], { env: fixtureGitEnv });
  atomicJson(registry, [{ ...original[0], copies: [dir] }]);
  assert.match((await f.run()).reason, /копия занимает постоянный корень/);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
});

test('Workbench reserves installer state and refuses rollback until the old independent copy is restored', async t => {
  const f = workbenchFixture(t);
  const registry = registryPath(f.root);
  const [owner] = read(registry);
  const impostor = path.join(f.home, 'other-owner');
  atomicJson(path.join(impostor, '.agents/mono-workflow.config.json'), { projectName: owner.product, linearTeam: owner.teamName });
  atomicJson(registry, [fixtureProduct(impostor, owner.product, 5, owner.teamName)]);
  const refused = await f.run();
  assert.match(refused.reason, /владельца состояния/);
  assert.equal(fs.existsSync(f.ready), false);

  const clone = path.join(f.home, 'independent');
  execFileSync('git', ['clone', '-q', owner.productRoot, clone], { env: fixtureGitEnv });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:' + owner.repository + '.git'], { env: fixtureGitEnv });
  atomicJson(registry, [{ ...owner, copies: [clone] }]);
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason);
  addRelease(f, '1.3.0');
  const upgrade = (extra = {}) => f.run({ tag: 'v1.3.0', ...extra });
  const failed = await upgrade({
    onAfterSwitch: ({ expected }) => {
      if (expected.version === '1.3.0') {
        fs.renameSync(clone, clone + '-moved');
        throw new Error('after switch');
      }
    },
  });
  assert.equal(failed.outcome, 'stopped', failed.reason);
  assert.match(failed.reason, /after switch.*возврат не завершён/);
  assert.equal(read(f.progress('1.3.0')).outcome, undefined);
  fs.renameSync(clone + '-moved', clone);
  // T4 contract: next launch finishes the incomplete rollback first, then a new install succeeds.
  const finishedRollback = await upgrade();
  assert.equal(finishedRollback.outcome, 'rolled-back', finishedRollback.reason);
  const repaired = await upgrade();
  assert.equal(repaired.outcome, 'installed', repaired.reason);
  assert.equal(releaseCheck(f, repaired, '1.3.0').status, 0);
});

test('Codex proof agrees in installer and Deploy across metadata states and repeated mode changes', async t => {
  const f = workbenchFixture(t), progress = f.progress('1.2.0');
  const baseline = progress.replace('.progress.json', '.json');
  f.host.verifyDrain = f.host.closeDrain = async () => ({ code: 0 });
  let result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const original = fs.readFileSync(baseline);
  const folder = result.places.find(p => p.kind === 'codex').folders[0];
  const file = path.join(folder, '.codex-marketplace-install.json');
  const git = (...args) => execFileSync('git', ['-C', folder, ...args], { env: f.env });
  git('clone', '-q', '--no-checkout', f.repo, '.git-copy');
  fs.renameSync(path.join(folder, '.git-copy/.git'), path.join(folder, '.git'));
  fs.rmdirSync(path.join(folder, '.git-copy'));
  const check = async (wave, accepted) => {
    const admission = await f.run({ wave, checkAdmission: true });
    assert.equal(admission.outcome, 'admitted', admission.reason);
    const inspected = admission.places.find(p => p.kind === 'codex');
    const release = releaseCheck(f, result);
    assert.deepEqual([inspected.verified, release.status === 0], [accepted, accepted],
      [inspected.error, release.stderr].join('\n'));
    if (!accepted) for (const message of [inspected.error, release.stderr]) {
      assert.ok(message.includes(f.env.CODEX_HOME), message);
      assert.match(message, /1\.2\.0.*1\.2\.0/);
    }
  };
  const sha = f.releases['v1.2.0'].sha;
  for (const [name, revision, head, accepted] of [
    ['valid revision overrides Git', sha, 'v1.1.0', true],
    ['absent with another HEAD', null, 'v1.1.0', false],
    ['absent with matching HEAD', null, 'v1.2.0', true],
    ['truncated', '{', 'v1.2.0', false],
    ['missing revision', undefined, 'v1.2.0', false],
    ['foreign revision', 'b'.repeat(40), 'v1.2.0', false],
  ]) await t.test(name, async () => {
    git('update-ref', 'HEAD', head);
    if (revision === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, revision === '{' ? revision : JSON.stringify({ revision }));
    await check(false, accepted);
  });
  await t.test('a broken Git directory cannot borrow the matching HEAD of a parent', async () => {
    fs.unlinkSync(file);
    const local = path.join(folder, '.git'), parent = path.join(folder, '..', '.git');
    fs.renameSync(local, parent);
    fs.mkdirSync(local);
    try {
      assert.equal(git('rev-parse', 'HEAD').toString().trim(), sha);
      await check(false, false);
    } finally {
      fs.rmdirSync(local);
      fs.renameSync(parent, local);
    }
  });
  for (const wave of [true, false]) await t.test('repeat with wave=' + wave, async () => {
    atomicJson(file, { revision: sha });
    result = await f.run({ wave });
    assert.equal(result.outcome, 'installed', result.reason);
    assert.deepEqual(fs.readFileSync(baseline), original);
    assert.ok(!Object.hasOwn(read(baseline), 'wave'));
    fs.unlinkSync(file);
    await check(wave, !wave);
    assert.equal(read(progress).wave, wave);
  });
  await t.test('legacy progress defaults to wave', () => {
    const journal = read(progress);
    delete journal.wave;
    atomicJson(progress, journal);
    fs.rmSync(file, { force: true });
    const release = releaseCheck(f, result);
    assert.notEqual(release.status, 0);
    assert.ok(release.stderr.includes(f.env.CODEX_HOME), release.stderr);
  });
  await t.test('a closed wave reports the place and versions on missing proof', async () => {
    atomicJson(path.join(f.root, 'landing/installed', sha + '.json'), { closed: true });
    const refused = await f.run({ wave: true });
    assert.equal(refused.outcome, 'stopped');
    assert.match(refused.reason, /closed wave differs/);
    assert.ok(refused.reason.includes(f.env.CODEX_HOME), refused.reason);
    assert.match(refused.reason, /1\.2\.0.*1\.2\.0/);
  });
});

for (const pinOnly of [false, true]) test('Codex replaces its source before adding each tag, pinOnly=' + pinOnly, async t => {
  const f = fixture(t);
  for (const tag of ['v1.1.0', 'v1.0.0']) await t.test(tag, async () => {
    if (pinOnly) {
      // The requested plugin is already present but registered to a different source.
      const codex = (...args) => execFileSync('codex', ['plugin', ...args], { env: f.env });
      codex('marketplace', 'add', 'darkdepot/mono', '--ref', tag);
      codex('add', 'mono@mono-marketplace', '--json');
      const file = path.join(f.env.CODEX_HOME, 'config.toml');
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('darkdepot/mono', 'elsewhere/mono'));
    }
    const config = path.join(f.env.CODEX_HOME, 'config.toml');
    const header = pinOnly ? "  [marketplaces.'mono-marketplace']" : '[marketplaces.mono-marketplace] # Mono';
    const original = fs.readFileSync(config, 'utf8');
    const fields = original.trim().split('\n').slice(1).join(', ');
    fs.writeFileSync(config, tag === 'v1.0.0' && pinOnly
      ? '[marketplaces]\nmono-marketplace = { ' + fields + ' }\n'
      : original.replace('[marketplaces.mono-marketplace]', tag === 'v1.0.0' ? '["marketplaces"."mono-marketplace"]' : header));
    const offset = f.calls().length;
    const result = await f.run({ tag });
    assert.equal(result.outcome, 'installed', result.reason);
    const calls = f.calls().slice(offset).filter(c => c.tool === 'codex' && c.args[0] === 'plugin' && c.args[1] !== 'list');
    assert.ok(calls.every(c => c.profile === f.env.CODEX_HOME));
    assert.deepEqual(calls.map(c => c.args), [
      ['plugin', 'marketplace', 'remove', 'mono-marketplace'],
      ['plugin', 'marketplace', 'add', 'darkdepot/mono', '--ref', tag],
      ...(pinOnly ? [] : [['plugin', 'add', 'mono@mono-marketplace', '--json']]),
    ]);
  });
});

test('a refused Codex removal reports the place and both versions even after rollback', async t => {
  const f = fixture(t), config = path.join(f.env.CODEX_HOME, 'config.toml');
  fs.writeFileSync(config, '[marketplaces.mono-marketplace]\nsource_type = "git"\nsource = "https://github.com/darkdepot/mono.git"\nref = "v1.0.0"\n');
  f.fault({ refuseRemove: true });
  const result = await f.run();
  assert.equal(result.outcome, 'rolled-back', result.reason);
  assert.match(result.reason, /remove refused/);
  assert.ok(result.reason.includes(f.env.CODEX_HOME), result.reason);
  assert.match(result.reason, /1\.1\.0.*1\.0\.0/);
});

for (const fault of ['unverified', 'actual', 'folders', 'baseline alone', 'other release', 'second revision', 'second tree',
  'string verified', 'string folders', 'unreadable revision']) {
  test('Codex lost proof refuses recovery with ' + fault, async t => {
    const f = workbenchFixture(t), file = f.progress('1.2.0');
    const initial = await f.run();
    assert.equal(initial.outcome, 'installed', initial.reason);
    const journal = read(file), known = journal.places.find(p => p.kind === 'codex');
    const metadata = '.codex-marketplace-install.json';
    if (fault === 'unverified') known.verified = false;
    if (fault === 'actual') known.actual = '1.1.0';
    if (fault === 'baseline alone') {
      assert.ok(fs.existsSync(file.replace('.progress.json', '.json')));
      journal.places = journal.places.filter(p => p !== known);
    }
    if (fault === 'other release') {
      // Change the actual copy and match its history. Only the target commit differs.
      const codex = (...args) => execFileSync('codex', ['plugin', ...args], { env: f.env });
      codex('marketplace', 'add', 'darkdepot/mono', '--ref', 'v1.1.0');
      const copy = JSON.parse(codex('add', 'mono@mono-marketplace', '--json'));
      known.folders = [copy.plugin.installPath];
      known.actual = '1.1.0';
    }
    const folder = known.folders[0];
    fs.unlinkSync(path.join(folder, metadata));
    if (fault === 'string verified') known.verified = 'false';
    if (fault === 'string folders') known.folders = folder + '-other';
    if (fault === 'unreadable revision') {
      const record = path.join(folder, metadata);
      atomicJson(record, { revision: '0'.repeat(40) });
      const readFile = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (file, ...args) => {
        if (file === record) throw Object.assign(new Error('access denied'), { code: 'EACCES' });
        return readFile(file, ...args);
      });
    }
    if (fault === 'folders') known.folders = [path.join(f.tmp, 'different')];
    if (fault.startsWith('second')) {
      const extra = path.join(f.tmp, 'second');
      cloneTree(folder, extra);
      known.folders.push(extra);
      f.fault({ extraCodex: extra });
      if (fault === 'second revision') atomicJson(path.join(extra, metadata), { revision: f.releases['v1.2.0'].sha });
      else fs.appendFileSync(path.join(extra, 'executable'), 'changed');
    }
    atomicJson(file, journal);
    const offset = f.calls().length, refused = await f.run();
    assert.equal(refused.outcome, 'stopped', refused.reason ?? refused.outcome);
    assert.match(refused.reason, fault === 'second tree' ? /tree differs.*executable/ : /previous commit differs/);
    assert.ok(refused.reason.includes(f.env.CODEX_HOME), refused.reason);
    assert.match(refused.reason, fault === 'other release' ? /1\.2\.0.*1\.1\.0/ : /1\.2\.0.*1\.2\.0/);
    assert.ok(!f.calls().slice(offset).some(c => c.args[1] === 'marketplace'));
  });
}

test('Codex recovery rechecks every place before fresh sessions', async t => {
  const f = workbenchFixture(t);
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason);
  const loseProof = () => fs.unlinkSync(path.join(initial.places.find(p => p.kind === 'codex').folders[0], '.codex-marketplace-install.json'));
  loseProof();
  const offset = f.calls().length, repaired = await f.run({ skipFresh: false });
  assert.equal(repaired.outcome, 'installed', repaired.reason);
  assert.deepEqual(f.calls().slice(offset).filter(c => ['exec', '-p'].includes(c.args[0])).map(c => c.profile).sort(),
    initial.places.map(p => p.place).sort());
  loseProof();
  const other = initial.places.find(p => p.kind === 'claude');
  f.fault({ editDuringCodex: path.join(other.folders[0], 'executable') });
  const failed = await f.run({ skipFresh: false });
  assert.notEqual(failed.outcome, 'installed');
  // Rollback can fail on the edited tree too. The journal retains the original failure.
  const original = read(f.progress('1.2.0')).reason;
  assert.match(original, /final all-place verification differs/);
  assert.ok(original.includes(other.place), original);
});

test('Deploy names the Codex home and both versions when the active version changes', async t => {
  const f = workbenchFixture(t), result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const codex = (...args) => execFileSync('codex', ['plugin', ...args], { env: f.env });
  codex('marketplace', 'add', 'darkdepot/mono', '--ref', 'v1.1.0');
  codex('add', 'mono@mono-marketplace', '--json');
  const release = releaseCheck(f, result);
  assert.notEqual(release.status, 0);
  assert.ok(release.stderr.includes(f.env.CODEX_HOME), release.stderr);
  assert.match(release.stderr, /1\.2\.0.*1\.1\.0/);
});

test('Deploy preserves the place and versions when Codex reports a different marketplace source', async t => {
  const f = workbenchFixture(t), result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const file = path.join(f.env.CODEX_HOME, 'config.toml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('darkdepot/mono', 'elsewhere/mono'));
  const release = releaseCheck(f, result);
  assert.notEqual(release.status, 0);
  assert.match(release.stderr, /marketplace source differs/);
  assert.ok(release.stderr.includes(f.env.CODEX_HOME), release.stderr);
  assert.match(release.stderr, /1\.2\.0.*1\.2\.0/);
});

test('Workbench rechecks the old Codex proof when resuming before the first replacement', async t => {
  const f = workbenchFixture(t);
  f.host.verifyDrain = async () => ({ code: 1 });
  const paused = await f.run({ wave: true });
  assert.match(paused.reason, /landing-drain verify refused/);
  const journal = read(f.progress('1.2.0'));
  assert.ok(journal.workbench);
  assert.equal(journal.places, undefined);
  assert.deepEqual(journal.intents, []);
  const previous = journal.workbench.places.find(p => p.kind === 'codex').previous;
  const proof = path.join(previous.folders[0], '.codex-marketplace-install.json');
  f.host.verifyDrain = f.host.closeDrain = async () => ({ code: 0 });
  const offset = f.calls().length;
  fs.unlinkSync(proof);
  for (const revision of [null, '0'.repeat(40)]) {
    if (revision) atomicJson(proof, { revision });
    const refused = await f.run({ wave: true });
    assert.equal(refused.outcome, 'stopped', refused.reason ?? refused.outcome);
    assert.match(refused.reason, /previous commit differs/);
    assert.ok(!f.calls().slice(offset).some(c => c.args[1] === 'marketplace'));
  }
  atomicJson(proof, { revision: previous.sha });
  f.host.verifyDrain = async () => { fs.unlinkSync(proof); return { code: 0 }; };
  const changed = await f.run({ wave: true });
  assert.equal(changed.outcome, 'stopped', changed.reason ?? changed.outcome);
  assert.match(changed.reason, /previous commit differs/);
  assert.deepEqual(read(f.progress('1.2.0')).intents, []);
  atomicJson(proof, { revision: previous.sha });
  f.host.verifyDrain = async () => ({ code: 0 });
  assert.equal((await f.run({ wave: true })).outcome, 'installed');
});

test('a resumed wave outside Workbench rejects a missing Codex proof', async t => {
  const f = fixture(t);
  f.host.verifyDrain = async () => ({ code: 1 });
  assert.match((await f.run({ wave: true })).reason, /landing-drain verify refused/);
  fs.unlinkSync(path.join(f.env.CODEX_HOME, 'plugins/cache/mono-marketplace/mono/1.0.0/.codex-marketplace-install.json'));
  f.host.verifyDrain = f.host.closeDrain = async () => ({ code: 0 });
  const result = await f.run({ wave: true });
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.match(result.reason, /previous commit differs/);
  assert.ok(!f.calls().some(c => c.args[1] === 'marketplace'));
});

test('Workbench checks the Codex proof again after replacing Claude', async t => {
  const f = workbenchFixture(t);
  const file = path.join(f.env.CODEX_HOME, 'plugins/cache/mono-marketplace/mono/1.0.0/.codex-marketplace-install.json');
  const original = read(file);
  f.fault({ changeProofDuringClaude: file });
  const result = await f.run();
  assert.equal(result.outcome, 'stopped', result.reason ?? result.outcome);
  assert.match(result.reason, /previous commit differs/);
  assert.ok(!f.calls().some(c => c.tool === 'codex' && c.args[1] === 'marketplace'));
  f.fault({});
  atomicJson(file, original);
  assert.equal((await f.run()).outcome, 'installed');
});

test('a stopped wave reports a changed Codex proof as unverified', async t => {
  const f = workbenchFixture(t), installed = await f.run();
  const folder = installed.places.find(p => p.kind === 'codex').folders[0];
  f.host.verifyDrain = async () => {
    atomicJson(path.join(folder, '.codex-marketplace-install.json'), { revision: '0'.repeat(40) });
    return { code: 0 };
  };
  const stopped = await f.run({ wave: true });
  assert.equal(stopped.outcome, 'stopped', stopped.reason);
  const copy = stopped.places.find(p => p.kind === 'codex');
  assert.equal(copy.verified, false);
  assert.match(copy.error, /commit differs/);
});

test('Workbench cannot publish a release with two active Codex copies', async t => {
  const f = workbenchFixture(t), result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const folder = result.places.find(p => p.kind === 'codex').folders[0];
  const extra = path.join(f.tmp, 'extra-copy');
  cloneTree(folder, extra);
  f.fault({ extraCodex: extra });
  const repeat = await f.run();
  assert.equal(repeat.outcome, 'stopped', repeat.reason);
  assert.equal(read(f.progress('1.2.0')).outcome, undefined);
  assert.ok(repeat.reason.includes(f.env.CODEX_HOME), repeat.reason);
});

test('Workbench rejects a disabled registration in a remembered Codex home', async t => {
  const f = workbenchFixture(t), old = f.env.CODEX_HOME;
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason);
  const extra = path.join(f.tmp, 'disabled-copy');
  cloneTree(initial.places.find(p => p.place === old).folders[0], extra);
  f.env.CODEX_HOME = path.join(f.home, '.codex-other');
  f.fault({ extraCodex: extra, extraHome: old, disabled: true });
  const repeat = await f.run();
  assert.equal(repeat.outcome, 'stopped', repeat.reason ?? repeat.outcome);
  assert.ok(repeat.reason.includes(old), repeat.reason);
});

test('Deploy checks the live registration of a remembered Codex home even if its cache is intact', async t => {
  const f = workbenchFixture(t), old = f.env.CODEX_HOME;
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason);
  f.env.CODEX_HOME = path.join(f.home, '.codex-other');
  const result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  assert.equal(result.places.filter(p => p.kind === 'codex').length, 2);
  const valid = releaseCheck(f, result);
  assert.equal(valid.status, 0, valid.stderr);
  const file = path.join(old, 'config.toml');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('darkdepot/mono', 'elsewhere/mono'));
  const refused = releaseCheck(f, result);
  assert.notEqual(refused.status, 0);
  assert.ok(refused.stderr.includes(old), refused.stderr);
});

test('Deploy reports the Codex home and versions when the proof is a directory', async t => {
  const f = workbenchFixture(t), result = await f.run();
  assert.equal(result.outcome, 'installed', result.reason);
  const place = result.places.find(p => p.kind === 'codex');
  const file = path.join(place.folders[0], '.codex-marketplace-install.json');
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const release = releaseCheck(f, result);
  assert.notEqual(release.status, 0);
  assert.match(release.stderr, /tree differs/);
  assert.ok(release.stderr.includes(place.place), release.stderr);
  assert.match(release.stderr, /1\.2\.0.*1\.2\.0/);
});

// Installing into some Claude profiles only (MONO-913).
// Real Mac on 20.12.2026: ~/.claude is out of its weekly limit until 22.12 17:00,
// so 0.75.1 goes to ~/.claude-depot and ~/.codex only with --remove-place ~/.claude.

function snapshotTree(root) {
  const out = {};
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), info = fs.lstatSync(file), key = path.relative(root, file);
      if (info.isSymbolicLink()) out[key] = 'link:' + fs.readlinkSync(file);
      else if (info.isDirectory()) { out[key] = 'dir:' + (info.mode & 0o7777) + ':' + info.mtimeMs; walk(file); }
      else out[key] = 'file:' + (info.mode & 0o7777) + ':' + info.ino + ':' + info.mtimeMs + ':' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  out['.'] = 'dir:' + fs.lstatSync(root).mtimeMs;
  walk(root);
  return out;
}
function snapshotMain(f) {
  const main = f.profiles[0], json = path.join(f.home, '.claude.json');
  return { tree: snapshotTree(main), json: fs.existsSync(json) ? fs.readFileSync(json, 'utf8') : null };
}
function mainProfileTouched(f, offset) {
  return f.calls().slice(offset).filter(call => call.profile === f.profiles[0]);
}

test('0751 depot+Codex only: --remove-place ~/.claude installs depot and Codex, ~/.claude byte-identical, depot roles generated', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  checkInstalled(f, '1.2.0');
  // Real ~/.claude/agents has its own role files from 0.75.0; keep a user file too.
  fs.writeFileSync(path.join(f.profiles[0], 'agents/user-own.md'), '# mine\n');
  addRelease(f, '1.3.0');
  const before = snapshotMain(f), offset = f.calls().length;
  // The installer runs from a depot session.
  f.env.CLAUDE_CONFIG_DIR = f.profiles[1];
  const result = await f.run({ tag: 'v1.3.0', skipFresh: false, removePlaces: [f.profiles[0]] });
  assert.equal(result.outcome, 'installed', result.reason ?? JSON.stringify(result));
  assert.deepEqual(snapshotMain(f), before, '~/.claude must stay byte-identical');
  assert.deepEqual(mainProfileTouched(f, offset), [], 'no CLI call may target ~/.claude');
  assert.deepEqual(result.removedPlaces, [f.profiles[0]]);
  assert.deepEqual(result.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[1], '1.3.0', true], [f.env.CODEX_HOME, '1.3.0', true]]);
  const fresh = f.calls().slice(offset).filter(c => c.args[0] === '-p' || c.args[0] === 'exec').map(c => c.profile);
  assert.deepEqual(fresh, [f.profiles[1], f.env.CODEX_HOME]);
  const ready = read(f.ready);
  assert.equal(ready.version, '1.3.0');
  assert.deepEqual(Object.keys(ready.packRoots), ['claude-depot']);
  const bundle = releaseBundle(f, 'claude-depot', '1.3.0');
  assert.equal(ready.products[0].profiles['claude-depot'], bundle.fingerprint);
  for (const role of Object.values(bundle.roles))
    assert.equal(fs.readFileSync(path.join(f.profiles[1], 'agents', role.name + '.md'), 'utf8'), role.bytes);
  const proof = releaseCheck(f, result, '1.3.0');
  assert.equal(proof.status, 0, proof.stderr);
  // The 0.75.0-equivalent hook of ~/.claude stays in place (only rollback removes journal-created files).
  const mainOld = releaseBundle(f, 'claude', '1.2.0');
  assert.equal(fs.readFileSync(mainOld.hook.path, 'utf8'), mainOld.hook.bytes);
  // A depot chat selects the new pack.
  const selected = execFileSync(process.execPath, [path.join(ready.packRoots['claude-depot'], 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: { ...f.env, CLAUDE_CONFIG_DIR: f.profiles[1], NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' }).trim();
  assert.equal(selected, ready.packRoots['claude-depot']);
  // A repeat with the same flags is a no-op for ~/.claude too.
  assert.equal((await f.run({ tag: 'v1.3.0', removePlaces: [f.profiles[0]] })).outcome, 'installed');
  assert.deepEqual(snapshotMain(f), before);
  assert.deepEqual(mainProfileTouched(f, offset), []);
});

test('0751 depot+Codex only: installer started with CLAUDE_CONFIG_DIR=~/.claude still leaves it untouched', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  const before = snapshotMain(f), offset = f.calls().length;
  f.env.CLAUDE_CONFIG_DIR = f.profiles[0];
  const result = await f.run({ tag: 'v1.3.0', skipFresh: false, removePlaces: [f.profiles[0]] });
  assert.equal(result.outcome, 'installed', result.reason ?? JSON.stringify(result));
  assert.deepEqual(snapshotMain(f), before);
  assert.deepEqual(mainProfileTouched(f, offset), []);
  assert.deepEqual(Object.keys(read(f.ready).packRoots), ['claude-depot']);
});

test('0751 depot+Codex only: a failure after the switch rolls depot and Codex back, ready.json restored, ~/.claude byte-identical', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  const prior = fs.readFileSync(f.ready);
  addRelease(f, '1.3.0');
  const before = snapshotMain(f), offset = f.calls().length;
  const result = await f.run({
    tag: 'v1.3.0',
    skipFresh: false,
    removePlaces: [f.profiles[0]],
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('stop after switch'); },
  });
  assert.equal(result.outcome, 'rolled-back', result.reason ?? JSON.stringify(result));
  assert.deepEqual(snapshotMain(f), before);
  // T7 (MONO-994 Stand Row 9): rollback leaves ~/.claude byte-identical with zero mutation calls,
  // and runs exactly one read-only fresh-session check (`claude -p`) before restoring prior ready.json.
  const mainRbCalls = mainProfileTouched(f, offset);
  assert.deepEqual(mainRbCalls.filter(call => call.args[0] !== '-p'), []);
  assert.equal(mainRbCalls.length, 1);
  assert.deepEqual(fs.readFileSync(f.ready), prior);
  checkInstalled(f, '1.2.0');
});

test('0751 depot+Codex only: later run without --remove-place adds ~/.claude to the same release', async t => {
  const f = workbenchFixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  const first = await f.run({ tag: 'v1.3.0', removePlaces: [f.profiles[0]] });
  assert.equal(first.outcome, 'installed', first.reason ?? JSON.stringify(first));
  f.options.removePlaces = [];
  const offset = f.calls().length;
  const later = await f.run({ tag: 'v1.3.0', skipFresh: false, removePlaces: [] });
  assert.equal(later.outcome, 'installed', later.reason ?? JSON.stringify(later));
  assert.ok(later.places.every(p => p.actual === '1.3.0' && p.verified), JSON.stringify(later.places));
  assert.equal(later.places.length, 3);
  checkInstalled(f, '1.3.0');
  assert.deepEqual(Object.keys(read(f.ready).packRoots).sort(), ['claude', 'claude-depot']);
  const fresh = f.calls().slice(offset).filter(c => c.args[0] === '-p').map(c => c.profile);
  assert.ok(fresh.includes(f.profiles[0]), 'the fresh check now runs for ~/.claude');
  const proof = releaseCheck(f, later, '1.3.0');
  assert.equal(proof.status, 0, proof.stderr);
});

function addFakeAgy(f, { tag = null } = {}) {
  const agyPlace = path.join(f.home, '.gemini/config');
  const script = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const tmp = process.env.PACK_FIXTURE, args = process.argv.slice(2);
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const write = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\\n'); };
const profile = path.join(process.env.HOME, '.gemini/config');
const dest = path.join(profile, 'plugins/mono');
const fault = read(path.join(tmp, 'fault.json'));
fs.appendFileSync(path.join(tmp, 'calls.jsonl'), JSON.stringify({ tool: 'agy', args, profile }) + '\\n');
if (args[0] === 'login' && args[1] === '--status') {
  const installedVersion = fs.existsSync(path.join(dest, 'VERSION')) ? fs.readFileSync(path.join(dest, 'VERSION'), 'utf8').trim() : null;
  if (fault.agyLoggedOut || (fault.agyLoggedOutOnVersion && installedVersion === fault.agyLoggedOutOnVersion)) {
    console.error("Error: not signed in; run 'agy login' to sign in");
    process.exit(1);
  }
  console.log('Signed in as fixture@example.invalid (Google OAuth).');
  process.exit(0);
}
if (args[0] === '-p') {
  if (!args.includes('--no-server') || args[args.indexOf('--output-format') + 1] !== 'json') process.exit(21);
  if (fault.agyFreshError) {
    console.log(JSON.stringify({ conversation_id: 'fixture-agy', status: 'ERROR', error: 'fixture agy session failed' }));
    process.exit(0);
  }
  const installedVersion = fs.existsSync(path.join(dest, 'VERSION')) ? fs.readFileSync(path.join(dest, 'VERSION'), 'utf8').trim() : null;
  const trigger = !fault.agyFreshVersion || installedVersion === fault.agyFreshVersion;
  let structured = { skill: 'ship', path: path.join(dest, 'skills/ship/SKILL.md') };
  if (trigger && fault.agyFreshUnavailable) structured = { skill: null, path: null };
  else if (trigger && fault.agyFreshPath) structured = { skill: 'ship', path: fault.agyFreshPath };
  console.log(JSON.stringify({ conversation_id: 'fixture-agy', status: 'SUCCESS', response: JSON.stringify(structured) + '\\n', structured_output: structured }));
  process.exit(0);
}
if (args[0] !== 'plugin') process.exit(11);
if (args[1] === 'list') {
  const listFault = process.env.PACK_AGY_LIST_FAULT;
  if (listFault === 'invalid-json') { console.log('{'); process.exit(0); }
  if (listFault === 'refused') { console.error('fixture agy refusal'); process.exit(19); }
  const manifestPath = path.join(dest, 'plugin.json');
  const list = [];
  if (fs.existsSync(manifestPath)) {
    const manifest = read(manifestPath);
    const configPath = path.join(profile, 'config.json');
    const cfg = fs.existsSync(configPath) ? read(configPath) : {};
    const enabled = fault.agyDisabled ? false : cfg.plugins?.mono?.enabled !== false;
    list.push({ name: manifest.name || 'mono', enabled, version: manifest.version, source: 'claude-code', path: dest, skills: ['ship'], agents: ['code-scout', 'linear-scout', 'web-scout'] });
    if (fault.extraAgy) list.push({ ...list[0], path: fault.extraAgy });
  }
  console.log(JSON.stringify(list));
  process.exit(0);
}
if (args[1] === 'install') {
  const stage = args[2];
  const version = fs.readFileSync(path.join(stage, 'VERSION'), 'utf8').trim();
  if (fault.agyReplace && version === (fault.agyReplaceVersion || '1.1.0')) process.exit(17);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(stage, dest, { recursive: true, verbatimSymlinks: true });
  write(path.join(dest, 'plugin.json'), { name: 'mono', version: fault.agyWrongVersion && version === '1.1.0' ? '1.0.0' : version, description: 'Mono', skills: ['./skills'] });
  if (fault.agyTree && version === '1.1.0') fs.writeFileSync(path.join(dest, 'VERSION'), 'broken\\n');
  if (fault.agyCrashAfterInstall && version === '1.1.0') { write(path.join(tmp, 'fault.json'), {}); process.kill(process.ppid, 'SIGKILL'); }
  console.log('Installed to ' + dest);
  process.exit(0);
}
if (args[1] === 'uninstall') {
  fs.rmSync(dest, { recursive: true, force: true });
  process.exit(0);
}
process.exit(12);
`;
  fs.writeFileSync(path.join(f.bin, 'agy'), script);
  fs.chmodSync(path.join(f.bin, 'agy'), 0o755);
  if (tag) {
    const prior = f.releases[tag], dest = path.join(agyPlace, 'plugins/mono');
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    cloneTree(prior.folder, dest);
    atomicJson(path.join(dest, 'plugin.json'), { name: 'mono', version: prior.version, description: 'Mono', skills: ['./skills'] });
    const digest = agyTreeDigest(dest);
    atomicJson(path.join(dest, '.mono-agy-install.json'), {
      source: 'darkdepot/mono', tag, version: prior.version, revision: prior.sha, digest, installedAt: '2026-12-01T00:00:00.000Z',
    });
  }
  return agyPlace;
}

test('Antigravity: opt-in only by default and skips cleanly when agy is absent', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f);
  // Default installPack (without antigravity: true) never touches Antigravity.
  const defaultRun = await f.run({ tag: 'v1.0.0' });
  assert.equal(defaultRun.outcome, 'installed', JSON.stringify(defaultRun));
  assert.equal(defaultRun.code, 0);
  assert.equal(defaultRun.places.length, 3);
  assert.equal(defaultRun.antigravity, undefined);
  assert.deepEqual(f.calls().filter(c => c.tool === 'agy'), []);
  assert.equal(fs.existsSync(path.join(agyPlace, 'plugins/mono')), false);

  // Separate fixture without agy binary: opt-in --antigravity skips cleanly with a clear message.
  const fNoAgy = fixture(t);
  const skipped = await fNoAgy.run({ tag: 'v1.0.0', antigravity: true });
  assert.equal(skipped.outcome, 'installed', JSON.stringify(skipped));
  assert.equal(skipped.code, 0);
  assert.equal(skipped.places.length, 3);
  assert.equal(skipped.antigravity?.outcome, 'skipped');
  assert.equal(skipped.antigravity?.code, 0);
  assert.equal(skipped.antigravity?.place, path.join(fNoAgy.home, '.gemini/config'));
  assert.match(skipped.antigravity?.reason, /Antigravity CLI \(agy\) not found/i);
  assert.equal(skipped.skipped?.length, 1);
  assert.equal(skipped.skipped[0].kind, 'agy');

  // Standalone installAntigravity without agy also skips cleanly.
  const standalone = await installAntigravity({ ...fNoAgy.options, tag: 'v1.0.0' }, fNoAgy.host);
  assert.equal(standalone.code, 0);
  assert.equal(standalone.outcome, 'skipped');
  assert.match(standalone.reason, /Antigravity CLI \(agy\) not found/i);
});

test('Antigravity: clean opt-in install, update to newer tag, digest metadata, fresh session, and --remove-place', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f);
  const pluginDir = path.join(agyPlace, 'plugins/mono');
  const stateFile = path.join(f.root, 'landing/install/antigravity.state.json');

  const first = await f.run({ tag: 'v1.0.0', antigravity: true, skipFresh: false });
  assert.equal(first.outcome, 'installed', JSON.stringify(first));
  assert.equal(first.code, 0);
  assert.equal(first.places.length, 3, 'Antigravity stays outside Claude/Codex multi-place transaction');
  assert.ok(!first.places.some(p => p.kind === 'agy'));
  assert.ok(!read(path.join(f.root, 'landing/install/v1.0.0.json')).places.some(p => p.kind === 'agy'));
  assert.equal(first.antigravity?.outcome, 'installed');
  assert.equal(first.antigravity?.actual, '1.0.0');
  assert.equal(first.antigravity?.verified, true);
  assert.deepEqual(first.antigravity?.folders, [pluginDir]);
  const meta1 = read(path.join(pluginDir, '.mono-agy-install.json'));
  assert.equal(meta1.tag, 'v1.0.0');
  assert.equal(meta1.revision, f.releases['v1.0.0'].sha);
  assert.equal(meta1.digest, agyTreeDigest(pluginDir));
  assert.equal(read(stateFile).status, 'completed');
  assert.equal(read(stateFile).intent, undefined);
  assert.equal(f.calls().filter(c => c.tool === 'agy' && c.args[0] === '-p').length, 1);

  // --remove-place excludes Antigravity untouched without sticking to later releases.
  const beforeExcluded = snapshotTree(agyPlace);
  const offsetExcl = f.calls().length;
  const excluded = await f.run({ tag: 'v1.1.0', antigravity: true, skipFresh: false, removePlaces: [agyPlace] });
  assert.equal(excluded.outcome, 'installed', JSON.stringify(excluded));
  assert.equal(excluded.antigravity?.outcome, 'skipped');
  assert.match(excluded.antigravity?.reason, /--remove-place/);
  assert.deepEqual(snapshotTree(agyPlace), beforeExcluded, 'excluded Antigravity place stays byte-identical');
  assert.deepEqual(f.calls().slice(offsetExcl).filter(c => c.tool === 'agy'), []);

  // Omitting --remove-place on the next run brings Antigravity back and updates cleanly.
  const offsetUpdate = f.calls().length;
  const updated = await f.run({ tag: 'v1.1.0', antigravity: true, skipFresh: false, removePlaces: [] });
  assert.equal(updated.outcome, 'installed', JSON.stringify(updated));
  assert.equal(updated.antigravity?.outcome, 'installed');
  assert.equal(updated.antigravity?.actual, '1.1.0');
  assert.equal(updated.antigravity?.verified, true);
  const meta2 = read(path.join(pluginDir, '.mono-agy-install.json'));
  assert.equal(meta2.tag, 'v1.1.0');
  assert.equal(meta2.revision, f.releases['v1.1.0'].sha);
  assert.equal(meta2.digest, agyTreeDigest(pluginDir));
  assert.equal(fs.readFileSync(path.join(pluginDir, 'VERSION'), 'utf8').trim(), '1.1.0');
  assert.equal(f.calls().slice(offsetUpdate).filter(c => c.tool === 'agy' && c.args[1] === 'install').length, 1);
  assert.equal(f.calls().slice(offsetUpdate).filter(c => c.tool === 'agy' && c.args[0] === '-p').length, 1);
});

test('Antigravity: login precheck, fresh-session mismatch, own-copy rollback (update and first-time), and live session wait', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f, { tag: 'v1.0.0' });
  const pluginDir = path.join(agyPlace, 'plugins/mono');

  // Signed-out login precheck fails fast BEFORE installing or running agy -p; Claude/Codex still succeeds.
  const offsetAuth = f.calls().length;
  f.fault({ agyLoggedOut: true });
  const loggedOut = await f.run({ tag: 'v1.1.0', antigravity: true });
  assert.equal(loggedOut.outcome, 'installed', 'Claude/Codex succeeds even when agy login precheck fails');
  assert.equal(loggedOut.code, 0);
  assert.equal(loggedOut.antigravity?.outcome, 'stopped');
  assert.match(loggedOut.antigravity?.reason, /not signed in/);
  assert.ok(!f.calls().slice(offsetAuth).some(c => c.tool === 'agy' && c.args[1] === 'install'), 'must not install when login precheck fails');
  assert.ok(!f.calls().slice(offsetAuth).some(c => c.tool === 'agy' && c.args[0] === '-p'), 'must not invoke agy -p when signed out');
  assert.equal(read(path.join(pluginDir, '.mono-agy-install.json')).tag, 'v1.0.0');

  // Fresh-session mismatch on update names place, both versions and both commits, and rolls back ONLY Antigravity.
  const stale = path.join(f.tmp, 'stale-1.0.0');
  cloneTree(f.releases['v1.0.0'].folder, stale);
  atomicJson(path.join(stale, '.mono-agy-install.json'), {
    source: 'darkdepot/mono', tag: 'v1.0.0', version: '1.0.0', revision: f.releases['v1.0.0'].sha, digest: 'sha256:' + 'a'.repeat(64),
  });
  f.fault({ agyFreshVersion: '1.1.0', agyFreshPath: path.join(stale, 'skills/ship/SKILL.md') });
  const mismatch = await installAntigravity({ ...f.options, tag: 'v1.1.0', skipFresh: false }, f.host);
  assert.equal(mismatch.outcome, 'rolled-back', JSON.stringify(mismatch));
  assert.equal(mismatch.code, 1);
  assert.equal(mismatch.actual, '1.0.0');
  assert.equal(mismatch.verified, true);
  assert.ok(mismatch.reason.includes(agyPlace), mismatch.reason);
  assert.ok(mismatch.reason.includes('1.1.0'), mismatch.reason);
  assert.ok(mismatch.reason.includes('1.0.0'), mismatch.reason);
  assert.ok(mismatch.reason.includes(f.releases['v1.1.0'].sha), mismatch.reason);
  assert.ok(mismatch.reason.includes(f.releases['v1.0.0'].sha), mismatch.reason);
  assert.equal(read(path.join(pluginDir, '.mono-agy-install.json')).tag, 'v1.0.0');
  assert.equal(read(path.join(pluginDir, '.mono-agy-install.json')).digest, agyTreeDigest(pluginDir));

  // Tree corruption during update also rolls back ONLY Antigravity to v1.0.0.
  f.fault({ agyTree: true });
  const badTree = await installAntigravity({ ...f.options, tag: 'v1.1.0', skipFresh: false }, f.host);
  assert.equal(badTree.outcome, 'rolled-back', JSON.stringify(badTree));
  assert.equal(badTree.actual, '1.0.0');
  assert.equal(badTree.verified, true);
  assert.equal(fs.readFileSync(path.join(pluginDir, 'VERSION'), 'utf8').trim(), '1.0.0');

  // First-time Antigravity install whose fresh session fails uninstalls ONLY its own verified copy, and retry installs cleanly.
  const fFresh = fixture(t);
  const agyFresh = addFakeAgy(fFresh);
  const freshDir = path.join(agyFresh, 'plugins/mono');
  fFresh.fault({ agyFreshUnavailable: true });
  const firstFail = await fFresh.run({ tag: 'v1.1.0', antigravity: true, skipFresh: false });
  assert.equal(firstFail.outcome, 'installed', 'Claude/Codex stays installed at v1.1.0');
  assert.equal(firstFail.antigravity?.outcome, 'rolled-back', JSON.stringify(firstFail.antigravity));
  assert.equal(firstFail.antigravity?.actual, null);
  assert.equal(firstFail.antigravity?.verified, true);
  assert.equal(fs.existsSync(freshDir), false, 'own newly written copy is uninstalled cleanly');
  fFresh.fault({});
  const retry = await installAntigravity({ ...fFresh.options, tag: 'v1.1.0', skipFresh: false }, fFresh.host);
  assert.equal(retry.outcome, 'installed', JSON.stringify(retry));
  assert.equal(retry.actual, '1.1.0');
  assert.equal(retry.verified, true);

  // Live agy session causes Antigravity step to wait (code 2) without blocking Claude/Codex.
  f.fault({});
  const liveHost = {
    ...f.host,
    processes: () => [{ pid: 4321, command: '/Users/sasha/.local/bin/agy -p work', procStartEpoch: 200, state: 'S' }],
    cwdOf: () => '/product',
  };
  const waiting = await installAntigravity({ ...f.options, tag: 'v1.1.0' }, liveHost);
  assert.equal(waiting.outcome, 'waiting', JSON.stringify(waiting));
  assert.equal(waiting.code, 2);
  assert.equal(waiting.holders[0].pid, 4321);
  assert.deepEqual(waiting.restart, [{ pid: 4321, command: 'agy', cwd: '/product', startedAt: 200 }]);
  // Claude/Codex itself does NOT wait on agy processes.
  const claudeRun = await installPack({ ...f.options, tag: 'v1.1.0' }, liveHost);
  assert.equal(claudeRun.outcome, 'installed', JSON.stringify(claudeRun));
});

test('Antigravity: interrupted install with active in-progress state recovers on retry and refuses if modified', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f, { tag: 'v1.0.0' });
  const pluginDir = path.join(agyPlace, 'plugins/mono');
  const stateFile = path.join(f.root, 'landing/install/antigravity.state.json');
  const agyRunner = path.join(f.tmp, 'agy-runner.mjs');
  fs.writeFileSync(agyRunner, `import {installAntigravity} from ${JSON.stringify(path.resolve('scripts/pack-install.mjs'))};
const options=${JSON.stringify({ root: f.root, repo: f.repo, home: f.home, tag: 'v1.1.0' })};
const result=await installAntigravity({...options,env:process.env},{processes:()=>[]});
console.log(JSON.stringify(result));process.exitCode=result.code;`);

  f.fault({ agyCrashAfterInstall: true });
  const killed = spawnSync(process.execPath, [agyRunner], { env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
  assert.equal(fs.readFileSync(path.join(pluginDir, 'VERSION'), 'utf8').trim(), '1.1.0');
  assert.equal(fs.existsSync(path.join(pluginDir, '.mono-agy-install.json')), false);
  assert.equal(read(stateFile).status, 'in-progress');
  assert.equal(read(stateFile).intent?.tag, 'v1.1.0');

  // If the user manually modifies a file after interruption, recovery refuses instead of overwriting.
  const skillFile = path.join(pluginDir, 'skills/ship/SKILL.md');
  const originalSkill = fs.readFileSync(skillFile, 'utf8');
  fs.writeFileSync(skillFile, originalSkill + '\n# user edit\n');
  const refusedModified = await installAntigravity({ ...f.options, tag: 'v1.1.0' }, f.host);
  assert.equal(refusedModified.outcome, 'refused', JSON.stringify(refusedModified));
  assert.equal(fs.readFileSync(skillFile, 'utf8'), originalSkill + '\n# user edit\n');

  // Restore exact unmodified interrupted tree: retry finalizes metadata and clears intent.
  fs.writeFileSync(skillFile, originalSkill);
  const recovered = spawnSync(process.execPath, [agyRunner], { env: f.env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  const res = JSON.parse(recovered.stdout);
  assert.equal(res.outcome, 'installed', JSON.stringify(res));
  assert.equal(res.actual, '1.1.0');
  assert.equal(res.verified, true);
  const meta = read(path.join(pluginDir, '.mono-agy-install.json'));
  assert.equal(meta.tag, 'v1.1.0');
  assert.equal(meta.revision, f.releases['v1.1.0'].sha);
  assert.equal(meta.digest, agyTreeDigest(pluginDir));
  assert.equal(read(stateFile).status, 'completed');
  assert.equal(read(stateFile).intent, undefined);
});

test('Antigravity Astra scenario 1: manual copy without plugin.json or metadata is refused and never uninstalled on rollback', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f);
  const manualDir = path.join(agyPlace, 'plugins/mono');
  fs.mkdirSync(path.join(manualDir, 'skills/custom'), { recursive: true });
  fs.writeFileSync(path.join(manualDir, 'user-notes.txt'), 'do not delete\n');
  fs.writeFileSync(path.join(manualDir, 'skills/custom/SKILL.md'), '# hand-written skill\n');
  const snap = snapshotTree(manualDir);

  // (a) Opt-in installPack refuses the manual Antigravity copy without installing or uninstalling it,
  // while Claude/Codex installs cleanly.
  const installed = await f.run({ tag: 'v1.1.0', antigravity: true });
  assert.equal(installed.outcome, 'installed', JSON.stringify(installed));
  assert.equal(installed.code, 0);
  assert.equal(installed.antigravity?.outcome, 'refused', JSON.stringify(installed.antigravity));
  assert.match(installed.antigravity?.reason, /ownership metadata|refusing to overwrite or uninstall/i);
  assert.deepEqual(snapshotTree(manualDir), snap, 'manual user files must stay byte-identical');
  assert.ok(!f.calls().some(c => c.tool === 'agy' && ['install', 'uninstall'].includes(c.args[1])));

  // (b) Claude/Codex rollback on a subsequent release never touches or uninstalls the manual copy.
  addRelease(f, '1.2.0');
  const rolledBack = await f.run({
    tag: 'v1.2.0',
    antigravity: true,
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw new Error('post-switch boom'); },
  });
  assert.equal(rolledBack.outcome, 'rolled-back', JSON.stringify(rolledBack));
  assert.equal(rolledBack.antigravity?.outcome, 'skipped');
  assert.deepEqual(snapshotTree(manualDir), snap, 'rollback must never delete manual user files');
  assert.ok(!f.calls().some(c => c.tool === 'agy' && c.args[1] === 'uninstall'));

  // (c) Standalone installAntigravity also refuses without touching user files, including metadata missing digest.
  const standalone = await installAntigravity({ ...f.options, tag: 'v1.1.0' }, f.host);
  assert.equal(standalone.outcome, 'refused', JSON.stringify(standalone));
  assert.equal(standalone.code, 1);
  assert.deepEqual(snapshotTree(manualDir), snap);

  atomicJson(path.join(manualDir, '.mono-agy-install.json'), {
    source: 'darkdepot/mono', tag: 'v1.0.0', version: '1.0.0', revision: f.releases['v1.0.0'].sha,
  });
  const missingDigest = await installAntigravity({ ...f.options, tag: 'v1.1.0' }, f.host);
  assert.equal(missingDigest.outcome, 'refused', JSON.stringify(missingDigest));
  assert.match(missingDigest.reason, /digest/i);
  assert.ok(!f.calls().some(c => c.tool === 'agy' && ['install', 'uninstall'].includes(c.args[1])));
});

test('Antigravity Astra scenario 2: completed install clears intent and stale intent never overwrites a manually modified same-tag copy', async t => {
  const f = fixture(t);
  const agyPlace = addFakeAgy(f);
  const pluginDir = path.join(agyPlace, 'plugins/mono');
  const stateFile = path.join(f.root, 'landing/install/antigravity.state.json');

  // Complete a clean install of v1.1.0; verify intent is cleared on completion.
  const first = await f.run({ tag: 'v1.1.0', antigravity: true });
  assert.equal(first.outcome, 'installed', JSON.stringify(first));
  assert.equal(first.antigravity?.outcome, 'installed');
  const completedState = read(stateFile);
  assert.equal(completedState.status, 'completed');
  assert.equal(completedState.intent, undefined, 'intent must be cleared on completion');

  // (a) User manually edits a file in the same-tag copy -> digest mismatch refuses without overwriting.
  const editedSkill = path.join(pluginDir, 'skills/ship/SKILL.md');
  fs.appendFileSync(editedSkill, '\n# local owner customization\n');
  const editedSnap = snapshotTree(pluginDir);
  const offsetA = f.calls().length;
  const retryA = await f.run({ tag: 'v1.1.0', antigravity: true });
  assert.equal(retryA.outcome, 'installed', 'Claude/Codex remains unaffected');
  assert.equal(retryA.antigravity?.outcome, 'refused', JSON.stringify(retryA.antigravity));
  assert.match(retryA.antigravity?.reason, /modified|digest/i);
  assert.deepEqual(snapshotTree(pluginDir), editedSnap, 'manually modified same-tag copy must not be overwritten');
  assert.ok(!f.calls().slice(offsetA).some(c => c.tool === 'agy' && ['install', 'uninstall'].includes(c.args[1])));

  // (b) Plant a stale intent into the completed state file AND remove metadata:
  // an intent without status === 'in-progress' must be ignored, never acted on.
  atomicJson(stateFile, {
    ...completedState,
    status: 'completed',
    intent: { action: 'install', tag: 'v1.1.0', sha: f.releases['v1.1.0'].sha, at: '2026-12-01T00:00:00.000Z' },
  });
  fs.unlinkSync(path.join(pluginDir, '.mono-agy-install.json'));
  const snapNoMeta = snapshotTree(pluginDir);
  const offsetB = f.calls().length;
  const retryB = await installAntigravity({ ...f.options, tag: 'v1.1.0' }, f.host);
  assert.equal(retryB.outcome, 'refused', JSON.stringify(retryB));
  assert.equal(retryB.code, 1);
  assert.deepEqual(snapshotTree(pluginDir), snapNoMeta, 'stale intent must never overwrite modified same-tag copy');
  assert.ok(!f.calls().slice(offsetB).some(c => c.tool === 'agy' && ['install', 'uninstall'].includes(c.args[1])));
});

test('Antigravity Astra scenario 3: Workbench rollback and launch check succeed cleanly without demanding Antigravity', async t => {
  const f = workbenchFixture(t);
  const agyPlace = addFakeAgy(f);

  const installed = await f.run({ tag: 'v1.2.0', antigravity: true });
  assert.equal(installed.outcome, 'installed', installed.reason ?? JSON.stringify(installed));
  assert.equal(installed.places.length, 3, 'Antigravity never enters Workbench places');
  assert.equal(installed.antigravity?.outcome, 'installed');
  assert.equal(read(f.progress('1.2.0')).workbench.agy, undefined, 'Workbench journal must not track Antigravity');
  assert.equal(releaseCheck(f, installed, '1.2.0').status, 0);

  // Trigger Workbench rollback on v1.3.0; remove Antigravity entirely before verifying launch check.
  addRelease(f, '1.3.0');
  const priorReady = fs.readFileSync(f.ready);
  const rolledBack = await f.run({
    tag: 'v1.3.0',
    antigravity: true,
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('stop after switch'); },
  });
  assert.equal(rolledBack.outcome, 'rolled-back', rolledBack.reason ?? JSON.stringify(rolledBack));
  assert.equal(rolledBack.places.length, 3);
  assert.ok(rolledBack.places.every(p => p.actual === '1.2.0' && p.verified));
  assert.equal(read(f.progress('1.3.0')).outcome, 'rolled-back');
  assert.deepEqual(fs.readFileSync(f.ready), priorReady);

  // Remove Antigravity copy completely: Workbench launch check and releaseCheck must still pass cleanly.
  fs.rmSync(agyPlace, { recursive: true, force: true });
  const check = releaseCheck(f, installed, '1.2.0');
  assert.equal(check.status, 0, check.stderr);
  const ready = read(f.ready);
  const launchScript = path.join(ready.packRoot, 'scripts/workbench-install.mjs');
  const launch = spawnSync(process.execPath, [launchScript], { cwd: f.product,
    env: { ...f.env, NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' });
  assert.equal(launch.status, 0, launch.stderr);
  assert.equal(launch.stdout.trim(), ready.packRoot);
});

test('Antigravity Astra scenario 4: Workbench rollback after a skipped release finishes cleanly without demanding Antigravity at intermediate version', async t => {
  const f = workbenchFixture(t);
  const agyPlace = addFakeAgy(f);
  const pluginDir = path.join(agyPlace, 'plugins/mono');

  // Release 1.1.0 installs with Antigravity opted in -> Antigravity at 1.1.0.
  addRelease(f, '1.1.0');
  const r110 = await f.run({ tag: 'v1.1.0', antigravity: true });
  assert.equal(r110.outcome, 'installed', r110.reason ?? JSON.stringify(r110));
  assert.equal(r110.antigravity?.actual, '1.1.0');

  // Release 1.2.0 skips Antigravity -> Claude/Codex at 1.2.0, Antigravity remains at 1.1.0.
  const r120 = await f.run({ tag: 'v1.2.0' });
  assert.equal(r120.outcome, 'installed', r120.reason ?? JSON.stringify(r120));
  assert.equal(r120.antigravity, undefined);
  assert.equal(read(path.join(pluginDir, '.mono-agy-install.json')).tag, 'v1.1.0');
  const ready120 = fs.readFileSync(f.ready);

  // Release 1.3.0 runs with --antigravity and hits a Workbench rollback failure:
  // journal must finish cleanly as rolled-back at 1.2.0 without demanding Antigravity at 1.2.0.
  addRelease(f, '1.3.0');
  const rolledBack = await f.run({
    tag: 'v1.3.0',
    antigravity: true,
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('post-switch boom on 1.3.0'); },
  });
  assert.equal(rolledBack.outcome, 'rolled-back', rolledBack.reason ?? JSON.stringify(rolledBack));
  assert.equal(rolledBack.places.length, 3);
  assert.ok(rolledBack.places.every(p => p.actual === '1.2.0' && p.verified));
  assert.equal(read(f.progress('1.3.0')).outcome, 'rolled-back', 'journal must finish cleanly');
  assert.deepEqual(fs.readFileSync(f.ready), ready120);
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle' });
  assert.equal(read(path.join(pluginDir, '.mono-agy-install.json')).tag, 'v1.1.0', 'Antigravity stays untouched at 1.1.0');
  assert.equal(releaseCheck(f, r120, '1.2.0').status, 0);
});

test('Antigravity Astra scenario 5: agy plugin list failure never blocks Claude/Codex rollback or install', async t => {
  const f = fixture(t);
  addFakeAgy(f, { tag: 'v1.0.0' });

  // (a) Claude/Codex rollback completes cleanly even while `agy plugin list` fails.
  const rolledBack = await f.run({
    tag: 'v1.1.0',
    antigravity: true,
    env: { ...f.env, PACK_AGY_LIST_FAULT: 'refused' },
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.1.0') throw new Error('post-switch boom'); },
  });
  assert.equal(rolledBack.outcome, 'rolled-back', JSON.stringify(rolledBack));
  assert.equal(rolledBack.code, 1);
  assert.equal(rolledBack.places.length, 3);
  assert.ok(rolledBack.places.every(p => p.expected === '1.0.0' && p.actual === '1.0.0' && p.verified), JSON.stringify(rolledBack.places));
  assert.equal(read(path.join(f.root, 'landing/install/v1.1.0.progress.json')).outcome, 'rolled-back');
  assert.deepEqual(read(path.join(f.root, 'control.json')), { state: 'idle', custom: 'preserve' });
  assert.equal(rolledBack.antigravity?.outcome, 'skipped');

  // (b) When Claude/Codex succeeds while `agy plugin list` fails, Claude/Codex still finishes installed
  // and the agy error is reported cleanly in result.antigravity (never thrown into Claude/Codex).
  const installed = await f.run({
    tag: 'v1.1.0',
    antigravity: true,
    env: { ...f.env, PACK_AGY_LIST_FAULT: 'refused' },
  });
  assert.equal(installed.outcome, 'installed', JSON.stringify(installed));
  assert.equal(installed.code, 0);
  assert.equal(installed.places.length, 3);
  assert.ok(installed.places.every(p => p.actual === '1.1.0' && p.verified));
  assert.equal(installed.antigravity?.outcome, 'stopped');
  assert.equal(installed.antigravity?.verified, false);
  assert.match(installed.antigravity?.reason, /Command failed|agy|refusal/i);
});

test('Antigravity Workbench install: --antigravity and --antigravity-only register packRoots.antigravity, stubbed agy session resolves pack/product without ~/.claude, missing metadata fails closed', async t => {
  const f = workbenchFixture(t);
  fs.rmSync(f.profiles[0], { recursive: true, force: true });
  const agyPlace = addFakeAgy(f);
  const pluginDir = path.join(agyPlace, 'plugins/mono');

  // 1. Install Claude depot + Codex without Antigravity: ready.json has no antigravity key.
  const first = await f.run({ tag: 'v1.2.0', removePlaces: [f.profiles[0]] });
  assert.equal(first.outcome, 'installed', first.reason ?? JSON.stringify(first));
  assert.deepEqual(Object.keys(read(f.ready).packRoots), ['claude-depot']);
  assert.equal(fs.existsSync(f.profiles[0]), false, '~/.claude must remain absent');

  const agyStub = agyWorkerProcessStub(f.home);
  const agyEnv = { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: '', ANTIGRAVITY_AGENT: '1',
    ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-b000-000000000099',
    NODE_OPTIONS: '--import=' + pathToFileURL(agyStub).href };

  // 2. Standalone --antigravity-only registers packRoots.antigravity into ready.json WITHOUT mutating progress.workbench.active,
  // keeping Deploy's releaseCheck with the original pre-antigravity packResult green and leaving zero two-file crash window.
  const progressBefore = fs.readFileSync(f.progress('1.2.0'), 'utf8');
  const agyOnly = await installAntigravity({ ...f.options, tag: 'v1.2.0' }, f.host);
  assert.equal(agyOnly.outcome, 'installed', JSON.stringify(agyOnly));
  const readyAfterOnly = read(f.ready);
  assert.equal(readyAfterOnly.packRoots.antigravity, pluginDir);
  assert.equal(read(f.progress('1.2.0')).workbench.active.packRoots.antigravity, undefined, 'progress.workbench.active must stay immutable');
  assert.equal(fs.readFileSync(f.progress('1.2.0'), 'utf8'), progressBefore, '--antigravity-only must not rewrite v1.2.0.progress.json');
  assert.equal(releaseCheck(f, first, '1.2.0').status, 0, 'Deploy releaseCheck with original packResult must stay green after --antigravity-only');
  // Re-running --antigravity-only is idempotent and leaves both Claude and Antigravity green.
  const agyRepeat = await installAntigravity({ ...f.options, tag: 'v1.2.0' }, f.host);
  assert.equal(agyRepeat.outcome, 'installed', JSON.stringify(agyRepeat));
  assert.equal(fs.readFileSync(f.progress('1.2.0'), 'utf8'), progressBefore);
  assert.equal(fs.existsSync(f.profiles[0]), false, '~/.claude must remain untouched');

  // Tampered packRoots.antigravity in ready.json fails closed for both Claude Workbench and Deploy releaseCheck.
  const savedReadyBytes = fs.readFileSync(f.ready, 'utf8');
  atomicJson(f.ready, { ...readyAfterOnly, packRoots: { ...readyAfterOnly.packRoots, antigravity: path.join(f.home, 'evil') } });
  assert.match(releaseCheck(f, first, '1.2.0').stderr, /неверный путь пакета Antigravity/);
  fs.writeFileSync(f.ready, savedReadyBytes);

  // Make timestamps precede the stubbed session start (which is 60s ago).
  fs.utimesSync(f.ready, 1, 1);
  fs.utimesSync(path.join(pluginDir, '.mono-agy-install.json'), 1, 1);

  // 3. Stubbed Antigravity Workbench session passes workbench-install.mjs and workbench.mjs product.
  const resolved = spawnSync(process.execPath, [path.join(pluginDir, 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: agyEnv, encoding: 'utf8' });
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.equal(resolved.stdout.trim(), pluginDir);
  const product = spawnSync(process.execPath, [path.join(pluginDir, 'scripts/workbench.mjs'), 'product'],
    { cwd: f.product, env: agyEnv, encoding: 'utf8' });
  assert.equal(product.status, 0, product.stderr);
  assert.equal(JSON.parse(product.stdout).product, 'mono-agent-workflow');

  // 4. Missing .mono-agy-install.json fails closed for Antigravity, while Claude depot stays green.
  const metaFile = path.join(pluginDir, '.mono-agy-install.json');
  const savedMeta = fs.readFileSync(metaFile, 'utf8');
  fs.unlinkSync(metaFile);
  const missingMetaInstall = spawnSync(process.execPath, [path.join(pluginDir, 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: agyEnv, encoding: 'utf8' });
  assert.equal(missingMetaInstall.status, 1);
  assert.match(missingMetaInstall.stderr, /метаданных установки Antigravity/);
  const missingMetaProduct = spawnSync(process.execPath, [path.join(pluginDir, 'scripts/workbench.mjs'), 'product'],
    { cwd: f.product, env: agyEnv, encoding: 'utf8' });
  assert.equal(missingMetaProduct.status, 1);
  assert.match(missingMetaProduct.stderr, /метаданных установки Antigravity/);
  const depotCheck = spawnSync(process.execPath, [path.join(readyAfterOnly.packRoots['claude-depot'], 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: f.profiles[1],
      NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' });
  assert.equal(depotCheck.status, 0, depotCheck.stderr);
  assert.equal(depotCheck.stdout.trim(), readyAfterOnly.packRoots['claude-depot']);

  // 5. Restore metadata and run combined --antigravity install: releaseCheck passes and packRoots.antigravity is registered.
  fs.writeFileSync(metaFile, savedMeta);
  const combined = await f.run({ tag: 'v1.2.0', removePlaces: [f.profiles[0]], antigravity: true });
  assert.equal(combined.outcome, 'installed', combined.reason ?? JSON.stringify(combined));
  assert.equal(combined.antigravity?.outcome, 'installed', JSON.stringify(combined.antigravity));
  assert.equal(combined.workbench.packRoots.antigravity, pluginDir);
  assert.equal(read(f.ready).packRoots.antigravity, pluginDir);
  assert.equal(read(f.progress('1.2.0')).workbench.active.packRoots.antigravity, undefined);
  assert.equal(releaseCheck(f, combined, '1.2.0').status, 0);
  assert.equal(releaseCheck(f, first, '1.2.0').status, 0);
  assert.equal(fs.existsSync(f.profiles[0]), false, '~/.claude must remain absent after --antigravity install');
});

test('Antigravity Workbench downgrade to 0.75.4-like release never adds packRoots.antigravity so legacy Claude Workbench keeps launching', async t => {
  const f = workbenchFixture(t);
  const agyPlace = addFakeAgy(f);
  const pluginDir = path.join(agyPlace, 'plugins/mono');

  // Install current release 1.2.0 with Antigravity -> packRoots.antigravity is registered.
  const current = await f.run({ tag: 'v1.2.0', antigravity: true });
  assert.equal(current.outcome, 'installed', current.reason ?? JSON.stringify(current));
  assert.equal(read(f.ready).packRoots.antigravity, pluginDir);

  // Build a 0.75.4-style release whose workbench-profiles.mjs rejects "antigravity" in readyProfiles()
  // and whose workbench-install.mjs has no ANTIGRAVITY_PROFILE support.
  const profilesFile = path.join(f.repo, 'scripts/workbench-profiles.mjs');
  const installFile = path.join(f.repo, 'scripts/workbench-install.mjs');
  const profiles0754 = fs.readFileSync(profilesFile, 'utf8')
    .replace("export const ANTIGRAVITY_PROFILE = 'antigravity';\n", '')
    .replace(/\.filter\(name => name !== ANTIGRAVITY_PROFILE\)/, '')
    .replace(/export const validProfile = [\s\S]*?;/, "export const validProfile = name => typeof name === 'string' && /^claude(?:-[^/\\0\\r\\n]+)?$/u.test(name);");
  const install0754 = fs.readFileSync(installFile, 'utf8')
    .replace(/\bANTIGRAVITY_PROFILE\b/g, 'LEGACY_UNUSED_TOKEN')
    .replace(
      /(import \{[^}]*?),\s*LEGACY_UNUSED_TOKEN([^}]*\} from '\.\/workbench-profiles\.mjs';)/,
      "$1$2\nconst LEGACY_UNUSED_TOKEN = '__legacy_disabled__';",
    );
  fs.writeFileSync(profilesFile, profiles0754);
  fs.writeFileSync(installFile, install0754);
  addRelease(f, '0.75.4');

  // Confirm the 0.75.4 release fixture indeed fails with "неверное имя профиля" if "antigravity" were in packRoots.
  const legacyProfilesUrl = pathToFileURL(path.join(f.releases['v0.75.4'].folder, 'scripts/workbench-profiles.mjs')).href;
  const legacyCheck = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { readyProfiles } from ${JSON.stringify(legacyProfilesUrl)}; readyProfiles({ packRoots: { claude: '/x', antigravity: '/y' } }, ${JSON.stringify(f.home)});`],
  { encoding: 'utf8' });
  assert.equal(legacyCheck.status, 1);
  assert.match(legacyCheck.stderr, /неверное имя профиля/);

  // Roll back to v0.75.4 with --antigravity: ready.json must NOT gain packRoots.antigravity.
  const downgraded = await f.run({ tag: 'v0.75.4', antigravity: true });
  assert.equal(downgraded.outcome, 'installed', downgraded.reason ?? JSON.stringify(downgraded));
  assert.equal(downgraded.antigravity?.outcome, 'installed', JSON.stringify(downgraded.antigravity));
  assert.equal(Object.hasOwn(read(f.ready).packRoots, 'antigravity'), false, '0.75.4 ready.json must not include packRoots.antigravity');
  assert.equal(releaseCheck(f, downgraded, '0.75.4').status, 0, '0.75.4 releaseCheck must pass');

  // Legacy 0.75.4 Claude Workbench launches cleanly.
  const legacyReady = read(f.ready);
  const legacyLaunch = spawnSync(process.execPath, [path.join(legacyReady.packRoots.claude, 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: f.profiles[0],
      NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' });
  assert.equal(legacyLaunch.status, 0, legacyLaunch.stderr);
  assert.equal(legacyLaunch.stdout.trim(), legacyReady.packRoots.claude);

  // Standalone --antigravity-only on v0.75.4 also leaves ready.json without packRoots.antigravity.
  const agyOnly0754 = await installAntigravity({ ...f.options, tag: 'v0.75.4' }, f.host);
  assert.equal(agyOnly0754.outcome, 'installed', JSON.stringify(agyOnly0754));
  assert.equal(Object.hasOwn(read(f.ready).packRoots, 'antigravity'), false);
  const legacyLaunchAfterOnly = spawnSync(process.execPath, [path.join(legacyReady.packRoots.claude, 'scripts/workbench-install.mjs')],
    { cwd: f.product, env: { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: f.profiles[0],
      NODE_OPTIONS: '--import=' + pathToFileURL(workerProcessStub(f.home)).href }, encoding: 'utf8' });
  assert.equal(legacyLaunchAfterOnly.status, 0, legacyLaunchAfterOnly.stderr);
});

test('MONO-904 excluded historical Claude profile aliasing an active profile never displaces it (Workbench)', async t => {
  const f = workbenchFixture(t);
  const claudeOld = path.join(f.home, '.claude-old');
  addClaudeProfile(f, claudeOld);
  assert.equal((await f.run()).outcome, 'installed');
  addRelease(f, '1.3.0');
  // Replace the retired ~/.claude-old directory with a symlink pointing to active ~/.claude-depot.
  fs.rmSync(claudeOld, { recursive: true, force: true });
  fs.symlinkSync(f.profiles[1], claudeOld);
  f.env.CLAUDE_CONFIG_DIR = f.profiles[1];
  const result = await f.run({ tag: 'v1.3.0', removePlaces: [claudeOld] });
  assert.equal(result.outcome, 'installed', result.reason ?? JSON.stringify(result));
  assert.deepEqual(result.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.3.0', true], [f.profiles[1], '1.3.0', true], [f.env.CODEX_HOME, '1.3.0', true]]);
  assert.deepEqual(Object.keys(read(f.ready).packRoots), ['claude', 'claude-depot']);
  assert.equal(releaseCheck(f, result, '1.3.0').status, 0);

  // Even when retired profiles live outside ~/.claude* (including via a leaf symlink,
  // a parent symlink to HOME, or a cross-kind symlink to active Codex) and no --remove-place
  // is passed for them on the next release, history retirement keeps them from displacing
  // or colliding with active Workbench places.
  const externalAlias = path.join(f.tmp, 'legacy-claude-alias');
  fs.symlinkSync(f.profiles[1], externalAlias);
  const oldHomeLink = path.join(f.tmp, 'old-home-link');
  fs.symlinkSync(f.home, oldHomeLink);
  const parentAliased = path.join(oldHomeLink, path.basename(f.profiles[1]));
  const codexCrossAlias = path.join(f.tmp, 'legacy-claude-to-codex');
  fs.symlinkSync(f.env.CODEX_HOME, codexCrossAlias);
  const v120 = read(path.join(f.root, 'landing/install/v1.2.0.json'));
  for (const place of [externalAlias, parentAliased, codexCrossAlias])
    v120.places.push({ kind: 'claude', place, existed: true, previous: null });
  atomicJson(path.join(f.root, 'landing/install/v1.2.0.json'), v120);
  const v130Progress = read(f.progress('1.3.0'));
  v130Progress.removedPlaces = [...new Set([...(v130Progress.removedPlaces ?? []), externalAlias, parentAliased, codexCrossAlias])];
  atomicJson(f.progress('1.3.0'), v130Progress);
  addRelease(f, '1.4.0');
  const next = await f.run({ tag: 'v1.4.0', removePlaces: [path.join(oldHomeLink, path.basename(claudeOld))] });
  assert.equal(next.outcome, 'installed', next.reason ?? JSON.stringify(next));
  assert.deepEqual(next.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.4.0', true], [f.profiles[1], '1.4.0', true], [f.env.CODEX_HOME, '1.4.0', true]]);

  // Excluding a required Codex place via a parent symlink alias is still refused.
  const refused = await f.run({ tag: 'v1.4.0', removePlaces: [claudeOld, path.join(oldHomeLink, path.basename(f.env.CODEX_HOME))] });
  assert.equal(refused.outcome, 'stopped', JSON.stringify(refused));
  assert.match(refused.reason, /обязательный профиль или Codex/);
});

test('MONO-904 retired historical Claude or Codex alias never displaces active non-Workbench places', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).outcome, 'installed');

  // Retire profiles[1], then point it via symlink at active profiles[0] and install v1.2.0.
  fs.rmSync(f.profiles[1], { recursive: true, force: true });
  assert.equal((await f.run({ removePlaces: [f.profiles[1]] })).outcome, 'installed');
  fs.symlinkSync(f.profiles[0], f.profiles[1]);
  addRelease(f, '1.2.0');
  const updated = await f.run({ tag: 'v1.2.0' });
  assert.equal(updated.outcome, 'installed', updated.reason ?? JSON.stringify(updated));
  assert.deepEqual(updated.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.2.0', true], [f.env.CODEX_HOME, '1.2.0', true]]);

  // Retire an old Codex symlinked to active Codex AND a retired profile whose parent
  // later becomes a symlink to HOME — neither displaces nor drops active places.
  const oldCodex = f.env.CODEX_HOME;
  const newCodex = path.join(f.home, '.codex-new');
  fs.mkdirSync(newCodex, { recursive: true });
  f.env.CODEX_HOME = newCodex;
  const oldHomeLink = path.join(f.tmp, 'old-home-link');
  fs.symlinkSync(f.home, oldHomeLink);
  const retiredParentAlias = path.join(oldHomeLink, path.basename(f.profiles[0]));
  const v110 = read(path.join(f.root, 'landing/install/v1.1.0.json'));
  v110.places.push({ kind: 'claude', place: retiredParentAlias, existed: true, previous: null });
  atomicJson(path.join(f.root, 'landing/install/v1.1.0.json'), v110);
  const v120ProgressFile = path.join(f.root, 'landing/install/v1.2.0.progress.json');
  const v120Progress = read(v120ProgressFile);
  v120Progress.removedPlaces = [...new Set([...(v120Progress.removedPlaces ?? []), retiredParentAlias])];
  atomicJson(v120ProgressFile, v120Progress);
  addRelease(f, '1.3.0');
  fs.rmSync(oldCodex, { recursive: true, force: true });
  fs.symlinkSync(newCodex, oldCodex);
  const codexMoved = await f.run({ tag: 'v1.3.0', removePlaces: [oldCodex] });
  assert.equal(codexMoved.outcome, 'installed', codexMoved.reason ?? JSON.stringify(codexMoved));
  assert.deepEqual(codexMoved.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.3.0', true], [newCodex, '1.3.0', true]]);
});

test('MONO-904 symlink pointing at an excluded non-Workbench profile never updates it', async t => {
  const f = fixture(t);
  assert.equal((await f.run()).outcome, 'installed');
  const beforeSecond = read(path.join(f.profiles[1], 'plugins/installed_plugins.json'));
  const claudeLink = path.join(f.home, '.claude-link');
  fs.symlinkSync(f.profiles[1], claudeLink);
  const homeLink = path.join(f.tmp, 'home-alias');
  fs.symlinkSync(f.home, homeLink);

  // Exclude .claude-second while .claude-link -> .claude-second and a parent-symlinked
  // --profile alias both point to it; .claude-second must stay untouched at v1.1.0.
  addRelease(f, '1.2.0');
  const updated = await f.run({
    tag: 'v1.2.0',
    profiles: [path.join(homeLink, path.basename(f.profiles[1]))],
    removePlaces: [f.profiles[1]],
  });
  assert.equal(updated.outcome, 'installed', updated.reason ?? JSON.stringify(updated));
  assert.deepEqual(updated.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.2.0', true], [f.env.CODEX_HOME, '1.2.0', true]]);
  assert.deepEqual(read(path.join(f.profiles[1], 'plugins/installed_plugins.json')), beforeSecond);

  // Subsequent release without --remove-place still keeps .claude-second untouched through .claude-link.
  addRelease(f, '1.3.0');
  const next = await f.run({ tag: 'v1.3.0' });
  assert.equal(next.outcome, 'installed', next.reason ?? JSON.stringify(next));
  assert.deepEqual(next.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.3.0', true], [f.env.CODEX_HOME, '1.3.0', true]]);
  assert.deepEqual(read(path.join(f.profiles[1], 'plugins/installed_plugins.json')), beforeSecond);
});

test('MONO-904 chained symlinks exclude only downstream aliases, never upstream active targets', async t => {
  const f = fixture(t);
  const storage = path.join(f.tmp, 'claude-second-storage');
  fs.renameSync(f.profiles[1], storage);
  fs.symlinkSync(storage, f.profiles[1]);
  assert.equal((await f.run()).outcome, 'installed');

  // .claude-link -> .claude-second -> storage: excluding .claude-link keeps .claude-second active.
  const claudeLink = path.join(f.home, '.claude-link');
  fs.symlinkSync(f.profiles[1], claudeLink);
  addRelease(f, '1.2.0');
  const keepSecond = await f.run({ tag: 'v1.2.0', removePlaces: [claudeLink] });
  assert.equal(keepSecond.outcome, 'installed', keepSecond.reason ?? JSON.stringify(keepSecond));
  assert.deepEqual(keepSecond.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.2.0', true], [f.profiles[1], '1.2.0', true], [f.env.CODEX_HOME, '1.2.0', true]]);

  // Excluding .claude-second blocks updates through .claude-link as well.
  const secondAt120 = read(path.join(storage, 'plugins/installed_plugins.json'));
  addRelease(f, '1.3.0');
  const excludeSecond = await f.run({ tag: 'v1.3.0', removePlaces: [f.profiles[1]] });
  assert.equal(excludeSecond.outcome, 'installed', excludeSecond.reason ?? JSON.stringify(excludeSecond));
  assert.deepEqual(excludeSecond.places.map(p => [p.place, p.actual, p.verified]),
    [[f.profiles[0], '1.3.0', true], [f.env.CODEX_HOME, '1.3.0', true]]);
  assert.deepEqual(read(path.join(storage, 'plugins/installed_plugins.json')), secondAt120);

  // On a case-insensitive filesystem, a mixed-case symlink hop (.claude-link -> .claude-SECOND -> storage)
  // still honors the retired .claude-second exclusion.
  const upperSecond = path.join(f.home, '.claude-SECOND');
  if (fs.existsSync(upperSecond)) {
    fs.unlinkSync(claudeLink);
    fs.symlinkSync(upperSecond, claudeLink);
    addRelease(f, '1.4.0');
    const excludeMixed = await f.run({ tag: 'v1.4.0', removePlaces: [f.profiles[1]] });
    assert.equal(excludeMixed.outcome, 'installed', excludeMixed.reason ?? JSON.stringify(excludeMixed));
    assert.deepEqual(excludeMixed.places.map(p => [p.place, p.actual, p.verified]),
      [[f.profiles[0], '1.4.0', true], [f.env.CODEX_HOME, '1.4.0', true]]);
    assert.deepEqual(read(path.join(storage, 'plugins/installed_plugins.json')), secondAt120);
  }
});

test('MONO-905: probe cleanup removes files from original physical agents dir after symlink redirect or replacement', t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-905-probe-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const productRoot = path.join(home, 'demo-app');
  const binding = fixtureProduct(productRoot, 'demo', 0);
  atomicJson(path.join(productRoot, '.agents/mono-workflow.config.json'), { projectName: 'Demo', linearTeam: binding.teamName });

  const claudeDir = path.join(home, '.claude');
  const workDir = path.join(home, '.claude-work');
  const otherDir = path.join(home, '.claude-other');
  const claudeAgents = path.join(claudeDir, 'agents');
  const otherAgents = path.join(otherDir, 'agents');
  fs.mkdirSync(claudeAgents, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(otherAgents, { recursive: true });
  // Keep a preexisting user file that cleanup must never remove.
  const preExisting = path.join(claudeAgents, 'custom-user-role.md');
  fs.writeFileSync(preExisting, '# user role\n');

  const root = path.join(home, '.mono-agent-workflow/workbench-probes/mono-905-test');
  const location = { home, root, file: path.join(root, 'workbench/ready.json') };
  const packRoot = path.resolve(import.meta.dirname, '..');

  const prepareProbe = () => {
    const profiles = [
      { name: 'claude', dir: claudeDir },
      { name: 'claude-work', dir: workDir },
    ];
    const products = [{ binding, profiles: {} }];
    const bundles = [];
    const packRoots = {};
    for (const profile of profiles) {
      pinAgents(profile);
      packRoots[profile.name] = packRoot;
      const bundle = buildWorkbenchRoles({
        productRoot, binding, profile: profile.name, mode: 'probe', hookRoot: path.join(root, 'hooks'),
      });
      bundles.push({ bundle, configDir: profile.dir, cwd: productRoot, agents: profile.agents, pinned: profile });
      products[0].profiles[profile.name] = bundle.fingerprint;
    }
    publishProbe(location, bundles, { mode: 'probe', products, packRoot, packRoots, connectors: {}, version: bundles[0].bundle.version });
    return products[0].profiles;
  };

  // Case 1: ~/.claude-work/agents -> ~/.claude/agents, then retargeted to ~/.claude-other/agents before cleanup.
  fs.symlinkSync(claudeAgents, path.join(workDir, 'agents'));
  const fps1 = prepareProbe();
  assert.notEqual(fps1.claude, fps1['claude-work']);
  assert.ok(fs.readdirSync(claudeAgents).some(n => n.includes(fps1['claude-work'].slice(0, 20))), 'claude-work probe files live in ~/.claude/agents');
  const probeJournal1 = read(path.join(root, 'workbench/probe.json'));
  assert.ok(Array.isArray(probeJournal1.agents), 'probe journal records pinned physical agents dirs');

  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.symlinkSync(otherAgents, path.join(workDir, 'agents'));
  publishProbe(location);
  assert.equal(fs.existsSync(location.file), false, 'ready.json removed');
  assert.equal(fs.existsSync(path.join(root, 'workbench/probe.json')), false, 'probe.json removed');
  assert.deepEqual(fs.readdirSync(claudeAgents), ['custom-user-role.md'], 'all probe role files removed from original physical dir');
  assert.deepEqual(fs.readdirSync(otherAgents), []);

  // Case 2: ~/.claude-work/agents -> ~/.claude/agents, then replaced by a real directory (or broken symlink) before cleanup.
  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.symlinkSync(claudeAgents, path.join(workDir, 'agents'));
  prepareProbe();
  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.mkdirSync(path.join(workDir, 'agents'));
  publishProbe(location);
  assert.deepEqual(fs.readdirSync(claudeAgents), ['custom-user-role.md'], 'cleanup succeeds after symlink replaced with real dir');

  // Case 3: ~/.claude-work/agents -> ~/.claude/agents, then repointed to an invalid/dangling outside path before cleanup.
  fs.rmSync(path.join(workDir, 'agents'), { recursive: true });
  fs.symlinkSync(claudeAgents, path.join(workDir, 'agents'));
  prepareProbe();
  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.symlinkSync(path.join(home, 'outside-nowhere'), path.join(workDir, 'agents'));
  publishProbe(location);
  assert.deepEqual(fs.readdirSync(claudeAgents), ['custom-user-role.md'], 'cleanup succeeds even when symlink now points outside');

  // Case 4 (security): tampered journal.agents pointing outside valid Claude profiles must refuse,
  // leave ready.json untouched, and never delete unrelated files.
  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.symlinkSync(claudeAgents, path.join(workDir, 'agents'));
  prepareProbe();
  const journalFile = path.join(root, 'workbench/probe.json');
  const journal = read(journalFile);
  const workRole = journal.created.find(row => row.file.startsWith(claudeAgents + path.sep) && !row.file.endsWith('stage-helper-hook.mjs'));
  const outsideAgents = path.join(home, 'unrelated/agents');
  fs.mkdirSync(outsideAgents, { recursive: true });
  const victim = path.join(outsideAgents, path.basename(workRole.file));
  fs.linkSync(workRole.file, victim);
  const tampered = structuredClone(journal);
  tampered.agents = tampered.agents.map(row => ({ ...row, agents: outsideAgents }));
  tampered.created = [{ ...workRole, file: victim, temp: victim + workRole.temp.slice(workRole.file.length) }];
  atomicJson(journalFile, tampered);
  assert.throws(() => publishProbe(location), /неизвестный файл/);
  assert.ok(fs.existsSync(victim), 'unrelated file outside Claude profiles must never be deleted');
  assert.ok(fs.existsSync(location.file), 'tampered probe journal must fail before removing ready.json');

  // Also refuse when a saved physical agents dir itself is replaced by a symlink before cleanup.
  const movedAgents = path.join(home, 'moved-claude-agents');
  atomicJson(journalFile, journal);
  fs.renameSync(claudeAgents, movedAgents);
  fs.symlinkSync(movedAgents, claudeAgents);
  assert.throws(() => publishProbe(location), /неизвестный файл/);
  fs.unlinkSync(claudeAgents);
  fs.renameSync(movedAgents, claudeAgents);

  // Restore valid probe.json and finish cleanup cleanly.
  publishProbe(location);
  assert.deepEqual(fs.readdirSync(claudeAgents), ['custom-user-role.md']);

  // Case 5: when a profile's agents folder did not exist before prepare, writeBundles creates it
  // and persists its pinned identity inside probe.json.
  fs.unlinkSync(path.join(workDir, 'agents'));
  prepareProbe();
  const createdJournal = read(journalFile);
  const workEntry = createdJournal.agents.find(row => row.name === 'claude-work');
  assert.equal(workEntry?.agents, path.join(workDir, 'agents'));
  assert.ok(Array.isArray(workEntry?.identity) && workEntry.identity.length === 2, 'newly created agents dir identity is persisted');
  publishProbe(location);
  assert.deepEqual(fs.readdirSync(path.join(workDir, 'agents')), []);

  // Case 6 (round-1 regression): if the physical agents directory itself is moved away
  // (e.g. rm ~/.claude-work/agents && mv ~/.claude-other/agents ~/.claude-work/agents),
  // cleanup must refuse and preserve probe.json instead of silently leaving probe roles behind.
  fs.rmSync(path.join(workDir, 'agents'), { recursive: true });
  fs.symlinkSync(otherAgents, path.join(workDir, 'agents'));
  prepareProbe();
  assert.ok(fs.readdirSync(otherAgents).length >= 34);
  fs.unlinkSync(path.join(workDir, 'agents'));
  fs.renameSync(otherAgents, path.join(workDir, 'agents'));
  assert.throws(() => publishProbe(location), /неизвестный файл/, 'missing moved physical agents dir must fail cleanup');
  assert.ok(fs.existsSync(journalFile), 'probe.json must stay preserved for recovery');
  assert.ok(fs.existsSync(location.file), 'ready.json must stay preserved on refusal');
  assert.ok(fs.readdirSync(path.join(workDir, 'agents')).length >= 34);

  // Even recreating a new empty dir at the old path must fail because [dev, ino] identity changed.
  fs.mkdirSync(otherAgents);
  assert.throws(() => publishProbe(location), /неизвестный файл/, 'recreated dir with different inode must fail cleanup');
  assert.ok(fs.existsSync(journalFile));
  fs.rmdirSync(otherAgents);

  // Moving the original physical directory back restores [dev, ino] and allows full cleanup.
  fs.renameSync(path.join(workDir, 'agents'), otherAgents);
  publishProbe(location);
  assert.equal(fs.existsSync(journalFile), false);
  assert.equal(fs.existsSync(location.file), false);
  assert.deepEqual(fs.readdirSync(otherAgents), []);
  assert.deepEqual(fs.readdirSync(claudeAgents), ['custom-user-role.md']);
});

test('MONO-831 repeat Workbench install rejects symlinked CODEX_HOME before any write and succeeds with the real path', async t => {
  const f = workbenchFixture(t);
  const initial = await f.run();
  assert.equal(initial.outcome, 'installed', initial.reason ?? JSON.stringify(initial));
  assert.equal(releaseCheck(f, initial, '1.2.0').status, 0);

  const realCodex = f.env.CODEX_HOME;
  const tracked = [
    f.ready,
    path.join(f.root, 'control.json'),
    path.join(f.root, 'landing/install/v1.2.0.json'),
    f.progress('1.2.0'),
    path.join(realCodex, 'config.toml'),
    path.join(f.profiles[0], 'plugins/installed_plugins.json'),
    path.join(f.profiles[1], 'plugins/installed_plugins.json'),
  ];
  const snapshot = () => Object.fromEntries(tracked.map(file => [file, fs.readFileSync(file, 'utf8')]));
  const before = snapshot();

  // Direct leaf symlink and parent-symlinked CODEX_HOME pointing to the same directory.
  const codexLink = path.join(f.tmp, 'codex-link');
  fs.symlinkSync(realCodex, codexLink);
  const homeLink = path.join(f.tmp, 'home-alias');
  fs.symlinkSync(f.home, homeLink);
  const parentAliasedCodex = path.join(homeLink, path.basename(realCodex));
  addRelease(f, '1.3.0');

  for (const [aliasCodex, tag] of [
    [codexLink, 'v1.2.0'],
    [codexLink, 'v1.3.0'],
    [parentAliasedCodex, 'v1.2.0'],
    [parentAliasedCodex, 'v1.3.0'],
  ]) {
    f.env.CODEX_HOME = aliasCodex;
    const refused = await f.run({ tag });
    assert.equal(refused.outcome, 'stopped', JSON.stringify({ aliasCodex, tag, refused }));
    assert.match(refused.reason, /неверная папка/);
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(path.join(f.root, 'landing/install/v1.3.0.json')), false);
    assert.equal(fs.existsSync(f.progress('1.3.0')), false);
  }

  // On a case-insensitive filesystem, a case-mismatched CODEX_HOME is also refused before writing.
  const upperCodex = path.join(f.home, '.CODEX');
  if (fs.existsSync(upperCodex) && upperCodex !== realCodex) {
    f.env.CODEX_HOME = upperCodex;
    const refusedCase = await f.run({ tag: 'v1.2.0' });
    assert.equal(refusedCase.outcome, 'stopped', JSON.stringify(refusedCase));
    assert.match(refusedCase.reason, /active Codex directory/);
    assert.deepEqual(snapshot(), before);
  }

  // Repeating with the canonical path succeeds and passes release verification.
  f.env.CODEX_HOME = realCodex;
  const repeated = await f.run({ tag: 'v1.2.0' });
  assert.equal(repeated.outcome, 'installed', repeated.reason ?? JSON.stringify(repeated));
  assert.equal(releaseCheck(f, repeated, '1.2.0').status, 0);
  const upgraded = await f.run({ tag: 'v1.3.0' });
  assert.equal(upgraded.outcome, 'installed', upgraded.reason ?? JSON.stringify(upgraded));
  assert.equal(releaseCheck(f, upgraded, '1.3.0').status, 0);
});

test('MONO-832 interrupted downgrade completes under QA gate while upgrades still require admission', async t => {
  const f = workbenchFixture(t);
  addRelease(f, '1.3.0');
  // Install 1.2.0 first (creating an older v1.2.0.json baseline), then upgrade to 1.3.0.
  assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');
  const on130 = await f.run({ tag: 'v1.3.0' });
  assert.equal(on130.outcome, 'installed', on130.reason ?? JSON.stringify(on130));
  assert.equal(releaseCheck(f, on130, '1.3.0').status, 0);

  // Enable QA gate in the product config without providing a release issue key.
  const qaPass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-832', head: 'a'.repeat(40), base: 'b'.repeat(40), kind: 'no-behavior' });
  const baseConfig = read(f.options.config);
  const qaConfig = { ...baseConfig, qa: qaPass.config.qa };
  const disableQa = () => atomicJson(f.options.config, baseConfig);
  const enableQa = () => atomicJson(f.options.config, qaConfig);

  // Interrupt downgrade 1.3.0 -> 1.2.0 both between the two role publications and right after ready.json switch.
  for (const point of ['between', 'switch']) {
    enableQa();
    const cls120 = releaseBundle(f, 'claude', '1.2.0');
    const depot120 = releaseBundle(f, 'claude-depot', '1.2.0');
    const betweenFiles = [
      path.join(f.profiles[0], 'agents', cls120.roles.handoff.name + '.md'),
      path.join(f.profiles[1], 'agents', depot120.roles.handoff.name + '.md'),
    ];
    const stopAt = interruptUpgrade(f, betweenFiles, fs.readFileSync(f.ready, 'utf8'), '1.2.0');
    stopAt(point);
    const unfinished = read(f.progress('1.2.0'));
    assert.equal(unfinished.outcome, undefined, `expected unfinished journal at ${point}`);
    assert.equal(unfinished.phase, 'install');
    if (point === 'switch') assert.equal(read(f.ready).version, '1.2.0');
    else assert.equal(read(f.ready).version, '1.3.0');

    // Resume downgrade without --issue while QA gate is enabled: must complete both profiles and close the journal.
    const resumed = await f.run({ tag: 'v1.2.0' });
    assert.equal(resumed.outcome, 'installed', `${point}: ${resumed.reason ?? JSON.stringify(resumed)}`);
    assert.equal(read(f.progress('1.2.0')).outcome, 'installed');
    assert.equal(read(f.progress('1.2.0')).pauseActive, false);
    assert.equal(releaseCheck(f, resumed, '1.2.0').status, 0);

    // Repeating an already-completed install without --issue, or upgrading to 1.3.0 without --issue, stays refused.
    const repeatDone = await f.run({ tag: 'v1.2.0' });
    assert.equal(repeatDone.outcome, 'stopped', JSON.stringify(repeatDone));
    assert.match(repeatDone.reason, /нужен ключ задачи выпуска/);
    const upgradeDenied = await f.run({ tag: 'v1.3.0' });
    assert.equal(upgradeDenied.outcome, 'stopped', JSON.stringify(upgradeDenied));
    assert.match(upgradeDenied.reason, /нужен ключ задачи выпуска/);

    // Restore to 1.3.0 with QA off for the second interruption point (and interrupted-upgrade check).
    disableQa();
    if (point === 'between') assert.equal((await f.run({ tag: 'v1.3.0' })).outcome, 'installed');
  }

  // An interrupted UPGRADE (1.2.0 -> 1.4.0) after all plugins reach 1.4.0 must NOT bypass QA admission on resume.
  addRelease(f, '1.4.0');
  const cls140 = releaseBundle(f, 'claude', '1.4.0');
  const depot140 = releaseBundle(f, 'claude-depot', '1.4.0');
  const upgradeFiles = [
    path.join(f.profiles[0], 'agents', cls140.roles.handoff.name + '.md'),
    path.join(f.profiles[1], 'agents', depot140.roles.handoff.name + '.md'),
  ];
  const stopUpgrade = interruptUpgrade(f, upgradeFiles, fs.readFileSync(f.ready, 'utf8'), '1.4.0');
  stopUpgrade('between');
  assert.equal(read(f.progress('1.4.0')).outcome, undefined);
  enableQa();
  const resumeUpgradeDenied = await f.run({ tag: 'v1.4.0' });
  assert.equal(resumeUpgradeDenied.outcome, 'stopped', JSON.stringify(resumeUpgradeDenied));
  assert.match(resumeUpgradeDenied.reason, /нужен ключ задачи выпуска/);
});

test('MONO-832 Workbench partial downgrade resumes after ready.json switch when one profile was already on target', async t => {
  const f = workbenchFixture(t);
  addRelease(f, '1.3.0');
  assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');
  const profile0Files = [
    path.join(f.profiles[0], 'settings.json'),
    path.join(f.profiles[0], 'plugins/known_marketplaces.json'),
    path.join(f.profiles[0], 'plugins/installed_plugins.json'),
  ];
  const profile0At120 = profile0Files.map(file => [file, fs.readFileSync(file, 'utf8')]);

  assert.equal((await f.run({ tag: 'v1.3.0' })).outcome, 'installed');
  // Leave profiles[0] already verified at 1.2.0 while profiles[1], Codex and ready.json remain on 1.3.0.
  for (const [file, text] of profile0At120) fs.writeFileSync(file, text);

  const qaPass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-833', head: 'a'.repeat(40), base: 'b'.repeat(40), kind: 'no-behavior' });
  const baseConfig = read(f.options.config);
  atomicJson(f.options.config, { ...baseConfig, qa: qaPass.config.qa });

  const check = await f.run({ tag: 'v1.2.0', checkAdmission: true });
  assert.equal(check.outcome, 'admitted', JSON.stringify(check));

  const cls120 = releaseBundle(f, 'claude', '1.2.0');
  const depot120 = releaseBundle(f, 'claude-depot', '1.2.0');
  const betweenFiles = [
    path.join(f.profiles[0], 'agents', cls120.roles.handoff.name + '.md'),
    path.join(f.profiles[1], 'agents', depot120.roles.handoff.name + '.md'),
  ];
  const stopAt = interruptUpgrade(f, betweenFiles, fs.readFileSync(f.ready, 'utf8'), '1.2.0');
  stopAt('switch');
  assert.equal(read(f.ready).version, '1.2.0');

  const resumed = await f.run({ tag: 'v1.2.0' });
  assert.equal(resumed.outcome, 'installed', resumed.reason ?? JSON.stringify(resumed));
  assert.equal(read(f.progress('1.2.0')).outcome, 'installed');
  assert.equal(releaseCheck(f, resumed, '1.2.0').status, 0);
});

test('MONO-832 non-Workbench legacy interrupted downgrade completes while reused legacy upgrade stays blocked', async t => {
  const f = fixture(t);
  addRelease(f, '1.2.0');
  const qaPass = writeQaFixtureInputs({ root: f.root, issue: 'TEST-834', head: 'a'.repeat(40), base: 'b'.repeat(40), kind: 'no-behavior' });
  const baseConfig = read(f.options.config);
  const qaConfig = { ...baseConfig, qa: qaPass.config.qa };
  const disableQa = () => atomicJson(f.options.config, baseConfig);
  const enableQa = () => atomicJson(f.options.config, qaConfig);

  // Start on 1.2.0 (v1.1.0 has never been installed yet).
  assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');

  // Simulate an older installer interrupting first-time downgrade 1.2.0 -> 1.1.0
  // after replacing all plugins (baseline has previous=1.2.0, progress has no startedPlaces/places/outcome).
  assert.equal((await f.run({ tag: 'v1.1.0' })).outcome, 'installed');
  const p110 = path.join(f.root, 'landing/install/v1.1.0.progress.json');
  const firstRun = read(p110);
  delete firstRun.outcome;
  delete firstRun.places;
  delete firstRun.startedPlaces;
  atomicJson(p110, firstRun);

  enableQa();
  const checkLegacy = await f.run({ tag: 'v1.1.0', checkAdmission: true });
  assert.equal(checkLegacy.outcome, 'admitted', JSON.stringify(checkLegacy));
  const resumedLegacy = await f.run({ tag: 'v1.1.0' });
  assert.equal(resumedLegacy.outcome, 'installed', resumedLegacy.reason ?? JSON.stringify(resumedLegacy));
  assert.equal(read(p110).outcome, 'installed');
  assert.equal(read(p110).startedPlaces, undefined);

  // Now complete 1.1.0 -> 1.0.0 -> 1.1.0 where the final 1.0.0 -> 1.1.0 upgrade is interrupted
  // by an older installer (no startedPlaces, prior completed places still in progress.json).
  disableQa();
  assert.equal((await f.run({ tag: 'v1.0.0' })).outcome, 'installed');
  assert.equal((await f.run({ tag: 'v1.1.0' })).outcome, 'installed');
  const reused = read(p110);
  delete reused.outcome;
  delete reused.startedPlaces;
  assert.ok(Array.isArray(reused.places) && reused.places.length > 0);
  atomicJson(p110, reused);

  enableQa();
  const checkUpgrade = await f.run({ tag: 'v1.1.0', checkAdmission: true });
  assert.equal(checkUpgrade.outcome, 'stopped', JSON.stringify(checkUpgrade));
  assert.match(checkUpgrade.reason, /нужен ключ задачи выпуска/);
  const resumeUpgrade = await f.run({ tag: 'v1.1.0' });
  assert.equal(resumeUpgrade.outcome, 'stopped', JSON.stringify(resumeUpgrade));
  assert.match(resumeUpgrade.reason, /нужен ключ задачи выпуска/);

  // Complete the interrupted upgrade with QA disabled, go back to 1.2.0, then verify
  // a repeat downgrade 1.2.0 -> 1.1.0 by the new installer persists startedPlaces across an interruption.
  disableQa();
  assert.equal((await f.run({ tag: 'v1.1.0' })).outcome, 'installed');
  assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');

  enableQa();
  const interrupted = await f.run({
    tag: 'v1.1.0',
    onAfterSwitch: () => { throw Object.assign(new Error('interrupted after replacement'), { waiting: true }); },
  });
  assert.equal(interrupted.outcome, 'waiting', JSON.stringify(interrupted));
  assert.equal(read(p110).outcome, undefined);
  assert.ok(Array.isArray(read(p110).startedPlaces) && read(p110).startedPlaces.every(row => row.previous?.version === '1.2.0'));

  const checkRepeat = await f.run({ tag: 'v1.1.0', checkAdmission: true });
  assert.equal(checkRepeat.outcome, 'admitted', JSON.stringify(checkRepeat));
  const resumedRepeat = await f.run({ tag: 'v1.1.0' });
  assert.equal(resumedRepeat.outcome, 'installed', resumedRepeat.reason ?? JSON.stringify(resumedRepeat));
  assert.equal(read(p110).outcome, 'installed');
  assert.equal(read(p110).startedPlaces, undefined);

  // Installer-switch regression: if an older installer completed an earlier 1.2 -> 1.1 run
  // without clearing startedPlaces (leaving stale startedPlaces alongside completed progress.places)
  // and later interrupted 1.0 -> 1.1 after replacing plugins, admission must still refuse.
  disableQa();
  assert.equal((await f.run({ tag: 'v1.0.0' })).outcome, 'installed');
  assert.equal((await f.run({ tag: 'v1.1.0' })).outcome, 'installed');
  const staleSwitch = read(p110);
  delete staleSwitch.outcome;
  staleSwitch.startedPlaces = read(path.join(f.root, 'landing/install/v1.1.0.json')).places.map(({ kind, place, previous }) => ({ kind, place, previous }));
  staleSwitch.startedAt = read(path.join(f.root, 'landing/install/v1.1.0.json')).createdAt;
  assert.ok(Array.isArray(staleSwitch.places) && staleSwitch.places.length > 0);
  atomicJson(p110, staleSwitch);

  enableQa();
  const checkSwitch = await f.run({ tag: 'v1.1.0', checkAdmission: true });
  assert.equal(checkSwitch.outcome, 'stopped', JSON.stringify(checkSwitch));
  assert.match(checkSwitch.reason, /нужен ключ задачи выпуска/);
  const resumeSwitch = await f.run({ tag: 'v1.1.0' });
  assert.equal(resumeSwitch.outcome, 'stopped', JSON.stringify(resumeSwitch));
  assert.match(resumeSwitch.reason, /нужен ключ задачи выпуска/);
});

test('MONO-836 resuming interrupted Workbench install with --remove-place aligns places and Workbench manifest, while refusing silent or mandatory removal', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);

  // Interrupt right after progress.json is created, before plugin replacement.
  let interrupted = false;
  const paused = await f.run({
    onBeforeInspect: () => {
      if (!interrupted && fs.existsSync(f.progress('1.2.0'))) {
        interrupted = true;
        throw Object.assign(new Error('interrupted before replacement'), { waiting: true });
      }
    },
  });
  assert.equal(paused.outcome, 'waiting', paused.reason ?? JSON.stringify(paused));
  const beforeProgress = read(f.progress('1.2.0'));
  assert.equal(beforeProgress.outcome, undefined);
  assert.ok(beforeProgress.workbench.places.some(p => p.place === personal));

  // Optional profile disappears before resume.
  fs.rmSync(personal, { recursive: true, force: true });

  // Without --remove-place: must refuse (no silent exclusion).
  const withoutFlag = await f.run();
  assert.equal(withoutFlag.outcome, 'stopped', JSON.stringify(withoutFlag));
  assert.match(withoutFlag.reason, /remembered place disappeared|изменилась папка агентов/);

  // Mandatory places: excluding active Codex or all Claude profiles must refuse.
  const removeCodex = await f.run({ removePlaces: [personal, f.env.CODEX_HOME] });
  assert.equal(removeCodex.outcome, 'stopped', JSON.stringify(removeCodex));
  assert.match(removeCodex.reason, /обязательный профиль или Codex/);

  const removeAllClaude = await f.run({ removePlaces: [personal, f.profiles[0], f.profiles[1]] });
  assert.equal(removeAllClaude.outcome, 'stopped', JSON.stringify(removeAllClaude));
  assert.match(removeAllClaude.reason, /нет ни одного профиля Claude/);

  // Explicit --remove-place for the disappeared optional profile aligns both lists and passes release check.
  const resumed = await f.run({ removePlaces: [personal] });
  assert.equal(resumed.outcome, 'installed', resumed.reason ?? JSON.stringify(resumed));
  const afterProgress = read(f.progress('1.2.0'));
  const expectedPlaces = [f.profiles[0], f.profiles[1], f.env.CODEX_HOME].sort();
  assert.deepEqual(resumed.places.map(p => p.place).sort(), expectedPlaces);
  assert.deepEqual(afterProgress.places.map(p => p.place).sort(), expectedPlaces);
  assert.deepEqual(afterProgress.workbench.places.map(p => p.place).sort(), expectedPlaces);
  assert.deepEqual(Object.keys(read(f.ready).packRoots).sort(), ['claude', 'claude-depot']);
  const check = releaseCheck(f, resumed, '1.2.0');
  assert.equal(check.status, 0, check.stderr);
});

test('MONO-836 resuming Workbench install interrupted after publishing roles cleans dropped profile artifacts and passes release check', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);

  const personalBundle = releaseBundle(f, 'claude-personal', '1.2.0');
  const personalRole = path.join(personal, 'agents', personalBundle.roles.handoff.name + '.md');
  const stopAt = interruptUpgrade(f, [personalRole], null, '1.2.0');
  stopAt('switch');
  assert.ok(fs.existsSync(f.ready));
  assert.ok(fs.existsSync(personalBundle.hook.path));
  assert.equal(read(f.progress('1.2.0')).outcome, undefined);

  // Disappear the optional profile after ready.json and hook were already published.
  fs.rmSync(personal, { recursive: true, force: true });

  // Without --remove-place: still refuses.
  const refused = await f.run();
  assert.equal(refused.outcome, 'stopped', JSON.stringify(refused));

  // With --remove-place: cleans dropped hook, rebuilds ready.json without dropped profile, aligns lists, passes release check.
  const resumed = await f.run({ removePlaces: [personal] });
  assert.equal(resumed.outcome, 'installed', resumed.reason ?? JSON.stringify(resumed));
  assert.equal(fs.existsSync(personalBundle.hook.path), false, 'orphaned hook for dropped profile must be cleaned up');
  const afterProgress = read(f.progress('1.2.0'));
  const expectedPlaces = [f.profiles[0], f.profiles[1], f.env.CODEX_HOME].sort();
  assert.deepEqual(afterProgress.places.map(p => p.place).sort(), expectedPlaces);
  assert.deepEqual(afterProgress.workbench.places.map(p => p.place).sort(), expectedPlaces);
  assert.deepEqual(Object.keys(read(f.ready).packRoots).sort(), ['claude', 'claude-depot']);
  const check = releaseCheck(f, resumed, '1.2.0');
  assert.equal(check.status, 0, check.stderr);
});

test('MONO-836 prior tag retirement does not silently exclude a profile active in an interrupted later release', async t => {
  const f = workbenchFixture(t);
  const personal = path.join(f.home, '.claude-personal');
  addClaudeProfile(f, personal);
  // First release explicitly excluded personal.
  assert.equal((await f.run({ removePlaces: [personal] })).outcome, 'installed');

  // Next release includes personal and is interrupted mid-install.
  addRelease(f, '1.3.0');
  const personalBundle = releaseBundle(f, 'claude-personal', '1.3.0');
  const personalRole = path.join(personal, 'agents', personalBundle.roles.handoff.name + '.md');
  const stopAt = interruptUpgrade(f, [personalRole], fs.readFileSync(f.ready, 'utf8'), '1.3.0');
  stopAt('between');
  assert.equal(read(f.progress('1.3.0')).outcome, undefined);

  // Personal disappears before resume.
  fs.rmSync(personal, { recursive: true, force: true });

  // Without --remove-place: must NOT silently exclude personal using v1.2.0's retired list.
  const refused = await f.run({ tag: 'v1.3.0' });
  assert.equal(refused.outcome, 'stopped', JSON.stringify(refused));

  // With explicit --remove-place: completes and passes release check.
  const resumed = await f.run({ tag: 'v1.3.0', removePlaces: [personal] });
  assert.equal(resumed.outcome, 'installed', resumed.reason ?? JSON.stringify(resumed));
  const check = releaseCheck(f, resumed, '1.3.0');
  assert.equal(check.status, 0, check.stderr);
});

test('MONO-901 standalone Workbench install without Mono copy and with custom profiles outside ~/.claude*', async t => {
  const f = workbenchFixture(t);
  // Remove Mono checkout and all ~/.claude* profiles so this machine has NO Mono copy and NO ~/.claude.
  fs.rmSync(f.product, { recursive: true, force: true });
  for (const dir of [...f.profiles, f.env.CODEX_HOME]) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(registryPath(f.root), { force: true });

  // Register only an independent user product (never mono-agent-workflow).
  const appRoot = path.join(f.home, 'projects/app');
  atomicJson(path.join(appRoot, '.agents/mono-workflow.config.json'), { projectName: 'App', linearTeam: 'Cloud House' });
  atomicJson(registryPath(f.root), [fixtureProduct(appRoot, 'app', 0, 'Cloud House', 'Q')]);

  // Two custom Claude profiles outside HOME with identical basenames:
  // team-a listed in workbench/profiles.json, team-b passed via --profile, with team-b/agents linked to team-a/agents.
  const externalRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono901-ext-')));
  t.after(() => fs.rmSync(externalRoot, { recursive: true, force: true }));
  const teamA = path.join(externalRoot, 'team-a/claude-profile');
  const teamB = path.join(externalRoot, 'team-b/claude-profile');
  fs.mkdirSync(path.join(teamA, 'agents'), { recursive: true });
  fs.mkdirSync(teamB, { recursive: true });
  fs.symlinkSync(path.join(teamA, 'agents'), path.join(teamB, 'agents'));

  // Configure all three connector tiers on teamA: own server (wonder), enabled plugin (paper), cloud (figma), default (exa).
  atomicJson(path.join(teamA, '.claude.json'), { mcpServers: { wonder: {} }, claudeAiMcpEverConnected: ['claude.ai Figma'] });
  const paperPlugin = path.join(teamA, 'plugins/cache/paper/paper-desktop/0.2.1');
  fs.mkdirSync(path.join(paperPlugin, '.claude-plugin'), { recursive: true });
  atomicJson(path.join(paperPlugin, '.claude-plugin/plugin.json'), { name: 'paper-desktop', mcpServers: './mcp.json' });
  atomicJson(path.join(paperPlugin, 'mcp.json'), { mcpServers: { paper: { type: 'http' } } });
  atomicJson(path.join(teamA, 'plugins/installed_plugins.json'), { version: 2, plugins: {
    'paper-desktop@paper': [{ scope: 'user', installPath: paperPlugin, version: '0.2.1' }] } });
  atomicJson(path.join(teamA, 'settings.json'), { enabledPlugins: { 'paper-desktop@paper': true } });

  const profilesFile = path.join(f.root, 'workbench/profiles.json');
  atomicJson(profilesFile, [teamA]);

  // Run without --config, without --root and without --repo (fetching verified tag from source into temp bare repo).
  const standaloneRun = (overrides = {}) => installPack({
    home: f.home, env: f.env, tag: 'v1.2.0', source: f.repo,
    profiles: [teamB], removePlaces: [path.join(f.home, '.claude')], ...overrides,
  }, f.host);

  const installed = await standaloneRun();
  assert.equal(installed.outcome, 'installed', installed.reason ?? JSON.stringify(installed));
  assert.equal(fs.existsSync(path.join(f.home, '.claude')), false, 'excluded ~/.claude must never be created');

  const nameA = customProfileName(teamA), nameB = customProfileName(teamB);
  assert.notEqual(nameA, nameB);
  const ready = read(f.ready);
  assert.equal(ready.mode, 'work');
  assert.equal(ready.version, '1.2.0');
  assert.equal(ready.productRoot, null);
  assert.deepEqual(Object.keys(ready.packRoots).sort(), [nameA, nameB].sort());
  assert.deepEqual(ready.profileDirs, { [nameA]: teamA, [nameB]: teamB });
  assert.deepEqual(ready.connectors[nameA], { paper: 'plugin_paper-desktop_paper', figma: 'claude_ai_Figma', wonder: 'wonder', exa: 'claude_ai_Exa' });
  assert.equal(ready.products.length, 1);
  assert.equal(ready.products[0].binding.product, 'app');

  // Release verification passes without any Mono checkout config.
  const verify = spawnSync(process.execPath, ['-e',
    `import fs from 'node:fs'; import { verifyWorkbenchRelease } from ${JSON.stringify(pathToFileURL(path.join(ready.packRoots[nameA], 'scripts/workbench-install.mjs')).href)};
     verifyWorkbenchRelease(...JSON.parse(fs.readFileSync(0, 'utf8')));`],
    { env: f.env, input: JSON.stringify([{ home: f.home, root: f.root, config: null, required: true }, installed, '1.2.0', f.releases['v1.2.0'].sha]), encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);

  // Live host / workbench-install / product checks pass for both custom profiles from the installed pack.
  const stub = workerProcessStub(f.home);
  for (const [name, dir] of [[nameA, teamA], [nameB, teamB]]) {
    const packDir = ready.packRoots[name];
    const sessEnv = { ...f.env, HOME: f.home, CLAUDE_CONFIG_DIR: dir, NODE_OPTIONS: '--import=' + pathToFileURL(stub).href };
    const selected = spawnSync(process.execPath, [path.join(packDir, 'scripts/workbench-install.mjs')], { cwd: appRoot, env: sessEnv, encoding: 'utf8' });
    assert.equal(selected.status, 0, selected.stderr);
    assert.equal(selected.stdout.trim(), packDir);
    const hostOut = spawnSync(process.execPath, [path.join(packDir, 'scripts/workbench.mjs'), 'host'], { cwd: appRoot, env: sessEnv, encoding: 'utf8' });
    assert.equal(hostOut.status, 0, hostOut.stderr);
    assert.equal(hostOut.stdout.trim(), 'workbench');
  }

  // Repeat standalone install preserves ready.json and role file inodes.
  const roleFiles = fs.readdirSync(path.join(teamA, 'agents')).map(file => path.join(teamA, 'agents', file));
  const inodes = roleFiles.map(file => fs.statSync(file).ino);
  const repeated = await standaloneRun();
  assert.equal(repeated.outcome, 'installed', repeated.reason ?? JSON.stringify(repeated));
  assert.deepEqual(read(f.ready), ready);
  assert.deepEqual(roleFiles.map(file => fs.statSync(file).ino), inodes);

  // Upgrade 1.2.0 -> 1.3.0 without Mono copy or --repo, failing after switch, rolls back cleanly to 1.2.0.
  addRelease(f, '1.3.0');
  const priorBytes = fs.readFileSync(f.ready);
  const appState = path.join(path.dirname(f.root), 'app');
  atomicJson(path.join(appState, 'control.json'), { state: 'idle' });
  atomicJson(path.join(appState, 'workers.json'), {});
  const rolledBack = await standaloneRun({
    tag: 'v1.3.0',
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.3.0') throw new Error('stop after switch'); },
  });
  assert.equal(rolledBack.outcome, 'rolled-back', rolledBack.reason ?? JSON.stringify(rolledBack));
  assert.deepEqual(fs.readFileSync(f.ready), priorBytes);
  const upgraded = await standaloneRun({ tag: 'v1.3.0' });
  assert.equal(upgraded.outcome, 'installed', upgraded.reason ?? JSON.stringify(upgraded));
  assert.equal(read(f.ready).version, '1.3.0');
});

test('MONO-901 rollback and downgrade to 0.75.x and 0.74.0 preserve legacy format without false readiness', async t => {
  const f = workbenchFixture(t);
  // Create a v0.75.6 tag that has workbench-profiles.mjs WITHOUT WORKBENCH_PROFILES_V2 (pre-MONO-901).
  const profilesFile = path.join(f.repo, 'scripts/workbench-profiles.mjs');
  const currentProfilesSrc = fs.readFileSync(profilesFile, 'utf8');
  fs.writeFileSync(profilesFile, currentProfilesSrc.replace(/export const WORKBENCH_PROFILES_V2 = true;\n/u, ''));
  addRelease(f, '0.75.6');
  fs.writeFileSync(profilesFile, currentProfilesSrc);

  // 1. Machine WITH permanent Mono copy and standard ~/.claude* profiles installs 0.75.6 without profileDirs.
  const on0756 = await f.run({ tag: 'v0.75.6' });
  assert.equal(on0756.outcome, 'installed', on0756.reason ?? JSON.stringify(on0756));
  const prior0756 = fs.readFileSync(f.ready);
  assert.equal(read(f.ready).profileDirs, undefined);
  assert.equal(read(f.ready).productRoot, f.product);
  assert.ok(read(f.ready).connectors);

  // Failed upgrade 0.75.6 -> 1.2.0 rolls back cleanly to exact 0.75.6 format.
  const failedUp = await f.run({
    tag: 'v1.2.0',
    onAfterSwitch: ({ expected }) => { if (expected.version === '1.2.0') throw new Error('stop after switch'); },
  });
  assert.equal(failedUp.outcome, 'rolled-back', failedUp.reason ?? JSON.stringify(failedUp));
  assert.deepEqual(fs.readFileSync(f.ready), prior0756);

  // Successful upgrade 0.75.6 -> 1.2.0 followed by deliberate downgrade 1.2.0 -> 0.75.6 restores exact 0.75.6 format.
  assert.equal((await f.run({ tag: 'v1.2.0' })).outcome, 'installed');
  assert.equal((await f.run({ tag: 'v0.75.6' })).outcome, 'installed');
  assert.deepEqual(fs.readFileSync(f.ready), prior0756);

  // 2. Adding a custom profile outside ~/.claude* on 1.2.0 blocks downgrade to 0.75.6 before any write.
  const extDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono901-downgrade-')));
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
  const custom = path.join(extDir, 'custom-claude');
  fs.mkdirSync(custom, { recursive: true });
  const withCustom = await f.run({ tag: 'v1.2.0', profiles: [custom] });
  assert.equal(withCustom.outcome, 'installed', withCustom.reason ?? JSON.stringify(withCustom));
  const readyWithCustom = fs.readFileSync(f.ready);
  const offset = f.calls().length;
  const refusedCustom = await f.run({ tag: 'v0.75.6' });
  assert.equal(refusedCustom.outcome, 'stopped', JSON.stringify(refusedCustom));
  assert.match(refusedCustom.reason, /не поддерживает профиль вне ~\/\.claude\*/);
  assert.deepEqual(fs.readFileSync(f.ready), readyWithCustom);
  assert.ok(!f.calls().slice(offset).some(row => ['add', 'update', 'install', 'remove'].includes(row.args[1]) || row.args[1] === 'marketplace'),
    'downgrade refusal must happen before any plugin write');

  // Downgrade to 0.74.0 (no workbench-profiles.mjs) also refuses custom profile or missing Mono copy before any write.
  fs.unlinkSync(profilesFile);
  addRelease(f, '0.74.0');
  fs.writeFileSync(profilesFile, currentProfilesSrc);
  const offset074 = f.calls().length;
  const refused074 = await f.run({ tag: 'v0.74.0' });
  assert.equal(refused074.outcome, 'stopped', JSON.stringify(refused074));
  assert.match(refused074.reason, /неизвестный профиль/);
  assert.deepEqual(fs.readFileSync(f.ready), readyWithCustom);
  assert.ok(!f.calls().slice(offset074).some(row => ['add', 'update', 'install', 'remove'].includes(row.args[1]) || row.args[1] === 'marketplace'));

  // Excluding the custom profile allows downgrading the standard profiles cleanly to 0.75.6.
  const downgraded = await f.run({ tag: 'v0.75.6', removePlaces: [custom] });
  assert.equal(downgraded.outcome, 'installed', downgraded.reason ?? JSON.stringify(downgraded));
  assert.equal(read(f.ready).profileDirs, undefined);

  // 3. Machine WITHOUT permanent Mono copy refuses downgrade to 0.75.6 and 0.74.0 before any write.
  for (const tag of ['v0.75.6', 'v0.74.0']) {
    const refusedNoMono = await installPack({
      home: f.home, env: f.env, tag, source: f.repo,
      removePlaces: [custom],
    }, f.host);
    assert.equal(refusedNoMono.outcome, 'stopped', JSON.stringify(refusedNoMono));
    assert.match(refusedNoMono.reason, /для прежнего выпуска нужна постоянная копия Mono/);
  }
});

test('MONO-1107: Darwin process table with batch readSystemArgv restarts running watchers with preserved argv and ignores --once/--help and stopped products', async t => {
  await t.test('restarts running watchers via primary node scan and watcher.json fallback in one batch readArgv call while skipping --once, --help, zombie, and stopped products', async t => {
    const f = fixture(t);
    const products = path.dirname(f.root);
    const whisprRoot = path.join(products, 'whispr');
    const fallbackRoot = path.join(products, 'fallback-prod');
    const onceRoot = path.join(products, 'once-prod');
    const stoppedRoot = path.join(products, 'stopped-prod');
    const whisprCfg = path.join(f.tmp, 'whispr.json');
    const fallbackCfg = path.join(f.tmp, 'fallback.json');
    const onceCfg = path.join(f.tmp, 'once.json');
    const stoppedCfg = path.join(f.tmp, 'stopped.json');
    for (const [dir, cfg] of [[whisprRoot, whisprCfg], [fallbackRoot, fallbackCfg], [onceRoot, onceCfg], [stoppedRoot, stoppedCfg]]) {
      fs.mkdirSync(dir, { recursive: true });
      atomicJson(path.join(dir, 'control.json'), { state: 'active' });
      atomicJson(path.join(dir, 'workers.json'), {});
      atomicJson(cfg, {});
    }
    const uid = process.getuid();
    const fallbackPid = 70102;
    const fallbackStart = 'Mon Dec 22 01:01:00 2026';
    atomicJson(path.join(fallbackRoot, 'watcher.json'), { pid: fallbackPid, procStart: fallbackStart, packVersion: '1.0.0' });
    atomicJson(path.join(stoppedRoot, 'watcher.json'), { pid: 79999, procStart: 'DEAD-PROC-START', packVersion: '1.0.0' });

    const monoArgs = ['--root', f.root, '--config', f.options.config, '--interval-sec', '25', '--stall-sec', '180'];
    const whisprArgs = ['--root', whisprRoot, '--config', whisprCfg, '--idle-sec', '90'];
    const fallbackArgs = ['--root', fallbackRoot, '--config', fallbackCfg];

    // Darwin processTable() puts ONLY the executable path in `command` (no argv).
    const darwinRows = [
      { pid: 70101, ppid: 1, group: 70101, uid, state: 'S', procStart: 'Mon Dec 22 01:00:00 2026', procStartEpoch: 1700000000, command: '/opt/homebrew/bin/node' },
      { pid: fallbackPid, ppid: 1, group: fallbackPid, uid, state: 'S', procStart: fallbackStart, procStartEpoch: 1700000001, command: '/opt/custom/bin/mono-runtime' },
      { pid: 70103, ppid: 1, group: 70103, uid, state: 'S', procStart: 'Mon Dec 22 01:02:00 2026', procStartEpoch: 1700000002, command: '/usr/local/bin/node' },
      { pid: 70104, ppid: 1, group: 70104, uid, state: 'S', procStart: 'Mon Dec 22 01:03:00 2026', procStartEpoch: 1700000003, command: '/opt/homebrew/bin/node' },
      { pid: 70105, ppid: 1, group: 70105, uid, state: 'S', procStart: 'Mon Dec 22 01:04:00 2026', procStartEpoch: 1700000004, command: '/opt/homebrew/bin/node' },
      { pid: 70106, ppid: 1, group: 70106, uid, state: 'Z', procStart: 'Mon Dec 22 01:05:00 2026', procStartEpoch: 1700000005, command: '/opt/homebrew/bin/node' },
      { pid: 70107, ppid: 1, group: 70107, uid, state: 'S', procStart: 'Mon Dec 22 01:06:00 2026', procStartEpoch: 1700000006, command: '/opt/homebrew/bin/node' },
      { pid: 70108, ppid: 1, group: 70108, uid, state: 'S', procStart: 'Mon Dec 22 01:07:00 2026', procStartEpoch: 1700000007, command: '/bin/zsh' },
    ];
    const argvTable = new Map([
      [70101, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', ...monoArgs]],
      [fallbackPid, ['/opt/custom/bin/mono-runtime', '/old/pack/scripts/watch-workers.mjs', ...fallbackArgs]],
      [70103, ['/usr/local/bin/node', '/old/pack/scripts/watch-workers.mjs', ...whisprArgs]],
      [70104, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', '--root', onceRoot, '--config', onceCfg, '--once']],
      [70105, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', '--root', onceRoot, '--config', onceCfg, '--help']],
      [70106, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', '--root', onceRoot, '--config', onceCfg]],
      [70107, ['/opt/homebrew/bin/node', '/app/server.mjs', '--port', '3000']],
    ]);

    const readArgvCalls = [];
    // Matches readSystemArgv(rows): requires an array of process rows and returns Map<pid, string[]>.
    const darwinReadArgv = rows => {
      if (!Array.isArray(rows)) throw new TypeError('rows.filter is not a function');
      readArgvCalls.push(rows.map(row => row?.pid));
      const map = new Map();
      for (const row of rows) {
        if (Number.isSafeInteger(row?.pid) && !row.state?.startsWith('Z') && argvTable.has(row.pid)) {
          map.set(row.pid, argvTable.get(row.pid));
        }
      }
      return map;
    };

    const restarted = [];
    const res = await installPack({
      ...f.options,
      watcherConfigs: { [whisprRoot]: whisprCfg, [fallbackRoot]: fallbackCfg, [onceRoot]: onceCfg, [stoppedRoot]: stoppedCfg },
    }, {
      processes: () => darwinRows,
      readArgv: darwinReadArgv,
      cwdOf: () => f.tmp,
      restartWatcher: async (folder, opts, exp) => {
        restarted.push({ root: opts.root, config: opts.config, argv: opts.argv, version: exp.version, folder });
      },
      checkLogin: false,
    });

    assert.equal(res.code, 0, JSON.stringify(res));
    assert.equal(res.outcome, 'installed', JSON.stringify(res));
    assert.equal(readArgvCalls.length, 1, `expected single batch readArgv call, got ${readArgvCalls.length}: ${JSON.stringify(readArgvCalls)}`);
    assert.deepEqual(
      restarted.map(({ root, config, argv, version }) => ({ root, config, argv, version })),
      [
        { root: fallbackRoot, config: fallbackCfg, argv: fallbackArgs, version: '1.1.0' },
        { root: f.root, config: f.options.config, argv: monoArgs, version: '1.1.0' },
        { root: whisprRoot, config: whisprCfg, argv: whisprArgs, version: '1.1.0' },
      ],
      'must restart only running long-lived watchers with exact preserved argv (skipping --once, --help, zombie, and stopped products)',
    );
    assert.equal(res.watchers.length, 3);
    for (const item of restarted) {
      assert.equal(fs.existsSync(path.join(item.folder, 'scripts/watch-workers.mjs')), true);
    }
  });

  await t.test('does not start any watcher when only --once, --help, non-watcher node, and stopped products exist on Darwin', async t => {
    const f = fixture(t);
    const products = path.dirname(f.root);
    const stoppedRoot = path.join(products, 'stopped-prod');
    const stoppedCfg = path.join(f.tmp, 'stopped.json');
    fs.mkdirSync(stoppedRoot, { recursive: true });
    atomicJson(path.join(stoppedRoot, 'control.json'), { state: 'active' });
    atomicJson(path.join(stoppedRoot, 'workers.json'), {});
    atomicJson(path.join(stoppedRoot, 'watcher.json'), { pid: 79998, procStart: 'DEAD-PROC', packVersion: '1.0.0' });
    atomicJson(stoppedCfg, {});
    const uid = process.getuid();

    const darwinRows = [
      { pid: 70201, ppid: 1, group: 70201, uid, state: 'S', procStart: 'Mon Dec 22 02:00:00 2026', procStartEpoch: 1700000100, command: '/opt/homebrew/bin/node' },
      { pid: 70202, ppid: 1, group: 70202, uid, state: 'S', procStart: 'Mon Dec 22 02:01:00 2026', procStartEpoch: 1700000101, command: '/opt/homebrew/bin/node' },
      { pid: 70203, ppid: 1, group: 70203, uid, state: 'S', procStart: 'Mon Dec 22 02:02:00 2026', procStartEpoch: 1700000102, command: '/opt/homebrew/bin/node' },
    ];
    const argvTable = new Map([
      [70201, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', '--root', f.root, '--config', f.options.config, '--once']],
      [70202, ['/opt/homebrew/bin/node', '/old/pack/scripts/watch-workers.mjs', '--root', stoppedRoot, '--config', stoppedCfg, '--help']],
      [70203, ['/opt/homebrew/bin/node', '/app/worker.mjs']],
    ]);
    const readArgvCalls = [];
    const darwinReadArgv = rows => {
      if (!Array.isArray(rows)) throw new TypeError('rows.filter is not a function');
      readArgvCalls.push(rows.map(row => row?.pid));
      return new Map(rows.filter(row => argvTable.has(row.pid)).map(row => [row.pid, argvTable.get(row.pid)]));
    };

    const restarted = [];
    const res = await installPack({
      ...f.options,
      watcherConfigs: { [stoppedRoot]: stoppedCfg },
    }, {
      processes: () => darwinRows,
      readArgv: darwinReadArgv,
      cwdOf: () => f.tmp,
      restartWatcher: async (folder, opts, exp) => { restarted.push({ root: opts.root, argv: opts.argv, version: exp.version }); },
      checkLogin: false,
    });

    assert.equal(res.code, 0, JSON.stringify(res));
    assert.equal(res.outcome, 'installed', JSON.stringify(res));
    assert.equal(readArgvCalls.length, 1);
    assert.deepEqual(restarted, [], 'must not start watchers when none were running');
    assert.deepEqual(res.watchers, []);
  });

  await t.test('falls back per-row when batch readArgv throws on one unreadable process', async t => {
    const f = fixture(t);
    const uid = process.getuid();
    const monoArgs = ['--root', f.root, '--config', f.options.config, '--interval-sec', '40'];
    const rows = [
      { pid: 70301, ppid: 1, group: 70301, uid, state: 'S', procStart: 'Mon Dec 22 03:00:00 2026', procStartEpoch: 1700000200, command: '/usr/bin/node' },
      { pid: 70302, ppid: 1, group: 70302, uid, state: 'S', procStart: 'Mon Dec 22 03:01:00 2026', procStartEpoch: 1700000201, command: '/usr/bin/node' },
    ];
    const readArgvWithOneEacces = batch => {
      if (!Array.isArray(batch)) throw new TypeError('rows.filter is not a function');
      if (batch.some(row => row.pid === 70301)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return new Map([[70302, ['/usr/bin/node', '/old/pack/scripts/watch-workers.mjs', ...monoArgs]]]);
    };

    const restarted = [];
    const res = await installPack(f.options, {
      processes: () => rows,
      readArgv: readArgvWithOneEacces,
      cwdOf: () => f.tmp,
      restartWatcher: async (folder, opts, exp) => { restarted.push({ root: opts.root, argv: opts.argv, version: exp.version }); },
      checkLogin: false,
    });

    assert.equal(res.code, 0, JSON.stringify(res));
    assert.deepEqual(restarted, [{ root: f.root, argv: monoArgs, version: '1.1.0' }]);
  });
});

test('MONO-1131: pack-install CLI after handover, --mode rollback, and --background exit 0 without unsettled top-level await when workbench/updates/requests exists', async t => {
  const f = workbenchFixture(t);
  addRelease(f, '1.3.0');
  const packInstallScript = path.resolve('scripts/pack-install.mjs');
  const cliEnv = {
    ...f.env,
    PACK_REAL_GROUPS: '1',
    MONO_DISABLE_TEMP_AGENT: '1',
    MONO_CLAUDE_LOGIN_CHECK: 'off',
  };
  // Pre-create workbench/updates/requests — the exact on-disk condition that caused
  // `await import('./pack-update.mjs')` inside top-level await to deadlock with exit code 13!
  fs.mkdirSync(path.join(f.root, 'workbench/updates/requests'), { recursive: true });

  // 1. Direct CLI install through isolated() + handover completes with exit code 0 (never code 13),
  //    AND isolated() writes redacted child stderr to the operation log (never drops stderr or leaks secrets).
  const leakedEnvSecret = 'mono1131-env-secret-value-xyz987';
  const leakedGhToken = 'ghp_Mono1131IsolatedToken1234567890';
  const leakedBearer = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJtb25vIn0.sig1131';
  const stderrHookFile = path.join(f.tmp, 'emit-child-stderr-1131.mjs');
  fs.writeFileSync(stderrHookFile, [
    'if (Number(process.env.MONO_PACK_INSTALL_PARENT) === process.ppid) {',
    `  process.stderr.write(${JSON.stringify(`mono-1131-isolated-stderr env=${leakedEnvSecret} gh=${leakedGhToken} auth=${leakedBearer}\n`)});`,
    '}',
  ].join('\n'));
  const installRun = spawnSync(process.execPath, [
    packInstallScript,
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.options.config,
    '--tag', 'v1.2.0',
    '--codex-outside-workbench',
    '--skip-fresh',
  ], {
    env: {
      ...cliEnv,
      ANTHROPIC_API_KEY: leakedEnvSecret,
      NODE_OPTIONS: `--import=${pathToFileURL(stderrHookFile).href}`,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(installRun.status, 0, `expected exit 0 after handover, got ${installRun.status}\nstdout: ${installRun.stdout}\nstderr: ${installRun.stderr}`);
  assert.doesNotMatch(installRun.stderr, /unsettled top-level await/i);
  const installOut = JSON.parse(installRun.stdout.trim());
  assert.equal(installOut.code, 0);
  assert.equal(installOut.outcome, 'installed');
  assert.ok(installOut.operationId);
  const archivedInstall = readOperationById(f.root, installOut.operationId);
  assert.equal(archivedInstall?.open, false);
  assert.equal(archivedInstall?.exitKind, 'handedOver');
  assert.equal(archivedInstall?.outcome, 'installed');
  const opLogPath = agentLogPath(f.root, installOut.operationId);
  assert.equal(fs.existsSync(opLogPath), true, 'isolated() must write child stderr to operation log');
  const opLogText = fs.readFileSync(opLogPath, 'utf8');
  assert.match(opLogText, /mono-1131-isolated-stderr/u);
  assert.match(opLogText, /\[REDACTED\]/u);
  assert.equal(opLogText.includes(leakedEnvSecret), false, 'env secret must be redacted in operation log');
  assert.equal(opLogText.includes(leakedGhToken), false, 'GitHub token must be redacted in operation log');
  assert.equal(opLogText.includes('eyJhbGciOiJIUzI1NiJ9'), false, 'Bearer JWT must be redacted in operation log');

  // 2. Rollback CLI (`--mode rollback --operation-id ...`) exits with code 0 and valid JSON, no code 13.
  const mkPins = dir => ['settings.json', 'plugins/known_marketplaces.json'].map(name => {
    const file = path.join(dir, name);
    const doc = fs.existsSync(file) ? read(file) : {};
    const isSettings = name === 'settings.json';
    const cont = isSettings ? (doc.extraKnownMarketplaces ?? {}) : doc;
    return {
      file, exists: fs.existsSync(file), settings: isSettings,
      hadContainer: isSettings && Object.hasOwn(doc, 'extraKnownMarketplaces'),
      hadEntry: Object.hasOwn(cont, 'mono-marketplace'),
      entry: cont['mono-marketplace'] ?? null,
    };
  });
  const basePlaces = [
    ...f.profiles.map(dir => ({
      kind: 'claude', place: dir, existed: true, profileRecords: mkPins(dir),
      previous: { tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha, folders: [path.join(dir, 'plugins/cache/mono-marketplace/mono/1.2.0')] },
    })),
    {
      kind: 'codex', place: f.env.CODEX_HOME, existed: true,
      previous: { tag: 'v1.2.0', version: '1.2.0', sha: f.releases['v1.2.0'].sha, folders: [path.join(f.env.CODEX_HOME, 'plugins/cache/mono-marketplace/mono/1.2.0')] },
    },
  ];
  atomicJson(path.join(f.root, 'landing/install/v1.3.0.json'), {
    tag: 'v1.3.0', sha: f.releases['v1.3.0'].sha, version: '1.3.0', createdAt: new Date().toISOString(),
    snapshot: path.join(f.root, 'control.json.pre-update-1.3.0'),
    places: basePlaces,
  });
  atomicJson(path.join(f.root, 'control.json.pre-update-1.3.0'), { state: 'idle' });
  const readyPrevRaw = fs.readFileSync(f.ready, 'utf8');
  atomicJson(f.progress('1.3.0'), {
    phase: 'install', intents: [], pauseActive: false,
    workbench: {
      productRoot: f.product, rolesOnly: false, codex: f.env.CODEX_HOME,
      codexOutsideWorkbench: true,
      previous: readyPrevRaw,
      active: JSON.parse(readyPrevRaw),
      created: [],
      places: basePlaces,
    },
  });
  const opRb = createOperation(f.root, {
    id: 'op-1131-cli-rb', tag: 'v1.3.0', version: '1.3.0', sha: f.releases['v1.3.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), home: f.home,
    installer: { pid: 999133, procStart: 'Wed Dec 23 16:05:00 2026', processGroup: 999133 },
  }).operation;
  updateOperation(f.root, opRb.id, d => {
    d.phase = 'rollback';
    d.startedReplacement = true;
    d.locksTaken = true;
    d.codexOutsideWorkbench = true;
    d.stepDeadline = { step: 'pointer', startedClock: null, limitSeconds: INSTALLER_STEP_LIMITS_S.pointer };
    d.rollbackIntent = { reason: 'исходная причина отката pointer MONO-1131', publicationNumber: 2, attempt: 1, recordedAt: new Date().toISOString() };
  });

  const rbRun = spawnSync(process.execPath, [
    packInstallScript,
    '--root', f.root,
    '--products-root', path.dirname(f.root),
    '--repo', f.repo,
    '--config', f.options.config,
    '--operation-id', opRb.id,
    '--mode', 'rollback',
    '--tag', 'v1.3.0',
    '--codex-outside-workbench',
    '--skip-fresh',
  ], { env: cliEnv, encoding: 'utf8', timeout: 60_000 });
  assert.equal(rbRun.status, 0, `expected rollback CLI exit 0, got ${rbRun.status}\nstdout: ${rbRun.stdout}\nstderr: ${rbRun.stderr}`);
  assert.doesNotMatch(rbRun.stderr, /unsettled top-level await/i);
  const rbOut = JSON.parse(rbRun.stdout.trim());
  assert.equal(rbOut.code, 0);
  assert.equal(rbOut.outcome, 'rolled-back');
  assert.equal(readOperation(f.root), null);
  const archivedRb = readOperationById(f.root, opRb.id);
  assert.equal(archivedRb?.outcome, 'rolled-back');
  assert.equal(archivedRb?.rollbackOrigin?.reason, 'исходная причина отката pointer MONO-1131');
  assert.equal(archivedRb?.rollbackOrigin?.step, 'pointer');
  assert.equal(archivedRb?.rollbackIntent?.originalReason, 'исходная причина отката pointer MONO-1131');
  assert.equal(archivedRb?.rollbackIntent?.originalStep, 'pointer');
  assert.equal(read(f.ready).version, '1.2.0');

  // 3. `pointer` step deadline recorded during installPack uses the shared 10-minute constant (never 10 s).
  let observedPointerLimit = null;
  const pointerCheck = await f.run({
    tag: 'v1.3.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
    onAfterSwitch: () => {
      observedPointerLimit = readOperation(f.root)?.stepDeadline?.limitSeconds ?? null;
    },
  });
  assert.equal(pointerCheck.outcome, 'installed', JSON.stringify(pointerCheck));
  assert.equal(observedPointerLimit, INSTALLER_STEP_LIMITS_S.pointer);
  assert.ok(observedPointerLimit >= 600, `pointer step limit must be >= 600 s, got ${observedPointerLimit}`);

  // 4. `--background --detached` CLI also exits cleanly with code 0 (no top-level await deadlock).
  const bgRun = spawnSync(process.execPath, [
    packInstallScript,
    '--background',
    '--detached',
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.options.config,
    '--tag', 'v1.3.0',
  ], { env: cliEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(bgRun.status, 0, `expected --background exit 0, got ${bgRun.status}\nstdout: ${bgRun.stdout}\nstderr: ${bgRun.stderr}`);
  assert.doesNotMatch(bgRun.stderr, /unsettled top-level await/i);
  const bgOut = JSON.parse(bgRun.stdout.trim());
  assert.equal(bgOut.code, 0);
  assert.equal(bgOut.started, true);
  if (Number.isSafeInteger(bgOut.pid) && bgOut.pid > 0) {
    try { process.kill(-bgOut.pid, 'SIGTERM'); } catch {}
    try { await waitForPidExit(bgOut.pid, { signal: 'SIGTERM', graceMs: 5_000, timeoutMs: DEFAULT_CHILD_EMERGENCY_MS }); } catch {}
  }

  // 5. Astra r1 Blocker #2: `--mode rollback` WITHOUT `--operation-id` on a new tag (no open rollback op,
  //    no unfinished rollback in progress.json) installs NOTHING and returns exit 0 with «откатывать нечего».
  addRelease(f, '1.4.0');
  const readyBeforeNoopRb = read(f.ready);
  const noopRbRun = spawnSync(process.execPath, [
    packInstallScript,
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.options.config,
    '--mode', 'rollback',
    '--tag', 'v1.4.0',
    '--codex-outside-workbench',
    '--skip-fresh',
  ], { env: cliEnv, encoding: 'utf8', timeout: 60_000 });
  assert.equal(noopRbRun.status, 0, `expected exit 0 for nothing-to-rollback, got ${noopRbRun.status}\nstdout: ${noopRbRun.stdout}\nstderr: ${noopRbRun.stderr}`);
  const noopRbOut = JSON.parse(noopRbRun.stdout.trim());
  assert.equal(noopRbOut.code, 0);
  assert.equal(noopRbOut.outcome, 'nothing-to-rollback');
  assert.match(noopRbOut.reason ?? '', /откатывать нечего/u);
  assert.equal(read(f.ready).version, readyBeforeNoopRb.version, '--mode rollback with nothing to roll back must NOT install the new tag');
  assert.equal(readOperation(f.root), null, '--mode rollback with nothing to roll back must NOT create an open operation');

  // 6. Astra r1 Important #3: Standalone install via MONO_PACK_SOURCE records both `tempRepo` and `packSource` on operation.json.
  let observedTempRepo = null;
  let observedPackSource = null;
  const srcInstall = await installPack({
    root: f.root,
    config: f.options.config,
    home: f.home,
    env: { ...cliEnv, MONO_PACK_SOURCE: f.repo },
    tag: 'v1.4.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
    onAfterSwitch: () => {
      const cur = readOperation(f.root);
      observedTempRepo = cur?.tempRepo ?? null;
      observedPackSource = cur?.packSource ?? null;
    },
  }, f.host);
  assert.equal(srcInstall.outcome, 'installed', JSON.stringify(srcInstall));
  assert.equal(observedPackSource, f.repo, 'MONO_PACK_SOURCE must be persisted in operation.json.packSource');
  assert.ok(observedTempRepo && path.basename(observedTempRepo).startsWith('mono-pack-repo-'), `expected tempRepo path recorded on operation.json, got ${observedTempRepo}`);

  // 7. Astra r2 #2: `--detach --mode rollback` checks «откатывать нечего» BEFORE creating an operation
  //    AND never marks foreign unfinished progress journals `superseded`; pre-opened rollback op closes as
  //    `nothing-to-rollback` and also leaves foreign journals untouched.
  const foreignProgressFile = path.join(f.root, 'landing/install/v0.99.0.progress.json');
  atomicJson(foreignProgressFile, { phase: 'install', intents: [] });

  const detachNoopRb = spawnSync(process.execPath, [
    packInstallScript,
    '--detach',
    '--mode', 'rollback',
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.options.config,
    '--tag', 'v1.4.0',
    '--codex-outside-workbench',
    '--skip-fresh',
  ], { env: cliEnv, encoding: 'utf8', timeout: 30_000 });
  assert.equal(detachNoopRb.status, 0, `expected --detach --mode rollback exit 0, got ${detachNoopRb.status}\nstdout: ${detachNoopRb.stdout}\nstderr: ${detachNoopRb.stderr}`);
  const detachNoopOut = JSON.parse(detachNoopRb.stdout.trim());
  assert.equal(detachNoopOut.code, 0);
  assert.equal(detachNoopOut.started, false);
  assert.equal(detachNoopOut.outcome, 'nothing-to-rollback');
  assert.match(detachNoopOut.reason ?? '', /откатывать нечего/u);
  assert.equal(readOperation(f.root), null, '--detach --mode rollback must NOT create an operation when nothing is to roll back');
  assert.equal(read(foreignProgressFile).outcome, undefined, '--detach --mode rollback must NOT mark foreign progress journals superseded');

  // Pre-opened operation with no rollback state -> `--mode rollback --operation-id` closes it with `nothing-to-rollback`
  // and still does NOT mark foreign journals superseded.
  const preOpenNoop = createOperation(f.root, {
    id: 'op-1131-r2-preopen-noop', tag: 'v1.4.0', version: '1.4.0', sha: f.releases['v1.4.0'].sha,
    publicationNumber: null, productsRoot: path.dirname(f.root), home: f.home,
    installer: { pid: process.pid, procStart: null, processGroup: process.pid },
  }).operation;
  const preOpenRbRun = spawnSync(process.execPath, [
    packInstallScript,
    '--root', f.root,
    '--repo', f.repo,
    '--config', f.options.config,
    '--operation-id', preOpenNoop.id,
    '--mode', 'rollback',
    '--tag', 'v1.4.0',
    '--codex-outside-workbench',
    '--skip-fresh',
  ], { env: cliEnv, encoding: 'utf8', timeout: 60_000 });
  assert.equal(preOpenRbRun.status, 0, `expected pre-opened rollback exit 0, got ${preOpenRbRun.status}\nstdout: ${preOpenRbRun.stdout}\nstderr: ${preOpenRbRun.stderr}`);
  const preOpenRbOut = JSON.parse(preOpenRbRun.stdout.trim());
  assert.equal(preOpenRbOut.code, 0);
  assert.equal(preOpenRbOut.outcome, 'nothing-to-rollback');
  assert.equal(readOperation(f.root), null, 'pre-opened operation with nothing to roll back must be closed and removed');
  const closedPreOpen = readOperationById(f.root, preOpenNoop.id);
  assert.equal(closedPreOpen?.open, false);
  assert.equal(closedPreOpen?.outcome, 'nothing-to-rollback');
  assert.equal(read(foreignProgressFile).outcome, undefined, 'nothing-to-rollback must NOT mark foreign progress journals superseded');
  fs.rmSync(foreignProgressFile, { force: true });

  // 8. Astra r2 #3: `--repo` install NEVER saves MONO_PACK_SOURCE into operation.json, and rollback fetches
  //    take GitHub auth tokens strictly from runtime env (never from persisted files).
  addRelease(f, '1.5.0');
  let observedPackSourceWithRepo = 'sentinel';
  const dirtyEnvSource = 'https://user:leakedPass1131@github.com/darkdepot/mono.git?token=leakedTok1131&X-Amz-Signature=leakedSig1131';
  const repoInstall = await installPack({
    root: f.root,
    repo: f.repo,
    config: f.options.config,
    home: f.home,
    env: { ...cliEnv, MONO_PACK_SOURCE: dirtyEnvSource },
    tag: 'v1.5.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
    onAfterSwitch: () => {
      observedPackSourceWithRepo = readOperation(f.root)?.packSource ?? null;
    },
  }, f.host);
  assert.equal(repoInstall.outcome, 'installed', JSON.stringify(repoInstall));
  assert.equal(observedPackSourceWithRepo, null, '--repo install must NOT persist MONO_PACK_SOURCE into operation.json');
  const archivedRepoOpRaw = fs.readFileSync(path.join(f.root, 'workbench/operations', `${repoInstall.operationId}.json`), 'utf8');
  assert.equal(archivedRepoOpRaw.includes('leakedPass1131'), false);
  assert.equal(archivedRepoOpRaw.includes('leakedTok1131'), false);
  assert.equal(archivedRepoOpRaw.includes('leakedSig1131'), false);

  const rtToken = 'ghp_Mono1131RuntimeRollbackToken12345';
  const ghFetchEnv = buildGitFetchEnv('https://github.com/darkdepot/mono.git', { GH_TOKEN: rtToken });
  assert.equal(ghFetchEnv.GIT_CONFIG_COUNT, '1');
  assert.equal(ghFetchEnv.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader');
  assert.equal(ghFetchEnv.GIT_CONFIG_VALUE_0, `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${rtToken}`).toString('base64')}`);
  assert.equal(buildGitFetchEnv('https://github.com/darkdepot/mono.git', {}).GIT_CONFIG_COUNT, undefined);
  assert.equal(buildGitFetchEnv('file:///tmp/local-repo', { GH_TOKEN: rtToken }).GIT_CONFIG_COUNT, undefined);
});

test('MONO-1122: install removes legacy mono-workbench-u3 and PreCompact hooks from Claude profiles with backup, neutralizes released compaction scripts without touching product settings.json, preserves foreign hooks/settings, handles excluded symlinks and missing files, and is idempotent on repeat', async t => {
  const f = workbenchFixture(t);
  addRelease(f, '1.3.0');
  const [claudeProfile, depotProfile] = f.profiles;
  const foreignOnlyProfile = path.join(f.home, '.claude-foreign');
  const emptyProfile = path.join(f.home, '.claude-no-settings');
  const retiredRealProfile = path.join(f.home, '.claude-retired');
  const excludedSymlinkToActive = path.join(f.home, '.claude-old-alias');
  fs.mkdirSync(foreignOnlyProfile, { recursive: true });
  fs.mkdirSync(emptyProfile, { recursive: true });
  fs.mkdirSync(retiredRealProfile, { recursive: true });
  fs.symlinkSync(claudeProfile, excludedSymlinkToActive);

  const q = v => `'${String(v).replaceAll("'", "'\\''")}'`;
  const makeMonoU3Cmd = ({ tag, profile, configDir, ids = [], mode = 'work' }) => {
    const lines = [
      `# mono-workbench-u3:${tag}`,
      'input=$(cat) || exit 2',
      '[ -n "$input" ] || exit 2',
      `sid=$(printf '%s' "$input" | ${q('/usr/bin/jq')} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
      ...(ids.length ? ['case "$sid" in', `  ${ids.map(q).join('|')}) ;;`, '  *) exit 0 ;;', 'esac'] : ['exit 0']),
      `printf '%s' "$input" | ${q(process.execPath)} ${q(path.join(f.root, 'hooks/workbench-boundary.mjs'))} --root ${q(f.root)} --mono-root ${q(f.root)} --profile ${q(profile)} --config-dir ${q(configDir)} --mode ${q(mode)} --expected-sid "$sid" || exit 2`,
    ];
    return `/bin/sh -c ${q(lines.join('\n'))}`;
  };

  const claudeU3Command = makeMonoU3Cmd({ tag: 'work', profile: 'claude', configDir: claudeProfile, ids: ['01b7f6d3-91f7-4445-a269-0e95cb52a46c'] });
  const depotU3Command = makeMonoU3Cmd({ tag: 'work', profile: 'claude-depot', configDir: depotProfile, ids: ['01b7f6d3-91f7-4445-a269-0e95cb52a46c'] });
  const depotProbeCommand = makeMonoU3Cmd({ tag: 'probe:old', profile: 'claude-depot', configDir: depotProfile, ids: [], mode: 'probe' });
  const retiredU3Command = makeMonoU3Cmd({ tag: 'work', profile: 'claude-retired', configDir: retiredRealProfile, ids: [] });
  const foreignPreHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-foreign-pre', timeout: 5 }] };
  const foreignLookalikeHook = { matcher: '.*', hooks: [{ type: 'command', command: "echo '# mono-workbench-u3:work'" }] };
  const foreignStopHook = { hooks: [{ type: 'command', command: 'echo keep-foreign-stop', timeout: 5 }] };
  const foreignPreCompact = { matcher: 'auto', hooks: [{ type: 'command', command: 'bash /usr/local/bin/custom-compact.sh' }] };
  const monoPreCompact = {
    matcher: 'auto',
    hooks: [{ type: 'command', command: `bash ${f.root}/hooks/defer-auto-compaction.sh ${f.root}`, timeout: 10 }],
  };

  // Seed ~/.claude/settings.json with foreign Stop + foreign PreToolUse + lookalike + genuine Mono U3 + Mono/foreign PreCompact.
  const claudeSettingsFile = path.join(claudeProfile, 'settings.json');
  atomicJson(claudeSettingsFile, {
    ...read(claudeSettingsFile),
    language: 'russian',
    hooks: {
      Stop: [foreignStopHook],
      PreToolUse: [
        foreignPreHook,
        foreignLookalikeHook,
        { matcher: '.*', hooks: [{ type: 'command', command: claudeU3Command, timeout: 15, onFailure: 'block' }] },
      ],
      PreCompact: [monoPreCompact, foreignPreCompact],
    },
  });

  // Seed ~/.claude-depot/settings.json with foreign Stop + Mono U3 + mixed wildcard matcher.
  const depotSettingsFile = path.join(depotProfile, 'settings.json');
  atomicJson(depotSettingsFile, {
    ...read(depotSettingsFile),
    theme: 'auto',
    hooks: {
      Stop: [foreignStopHook],
      PreToolUse: [
        { matcher: '.*', hooks: [{ type: 'command', command: depotU3Command, timeout: 15, onFailure: 'block' }] },
        { matcher: '.*', hooks: [{ type: 'command', command: 'echo keep-mixed-wildcard' }, { type: 'command', command: depotProbeCommand, timeout: 15, onFailure: 'block' }] },
      ],
    },
  });

  // Seed retired real profile (must stay excluded when listed in removePlaces).
  const retiredSettingsFile = path.join(retiredRealProfile, 'settings.json');
  atomicJson(retiredSettingsFile, {
    hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: retiredU3Command, timeout: 15, onFailure: 'block' }] }] },
  });
  const retiredRawBefore = fs.readFileSync(retiredSettingsFile, 'utf8');

  // Seed a sibling ~/.claude-foreign/settings.json with ONLY foreign hooks (no Mono hook).
  const foreignSettingsFile = path.join(foreignOnlyProfile, 'settings.json');
  atomicJson(foreignSettingsFile, { customFlag: true, hooks: { PreToolUse: [foreignPreHook, foreignLookalikeHook] } });
  const foreignRawBefore = fs.readFileSync(foreignSettingsFile, 'utf8');

  // Seed product-local .claude/settings.json with exact Mono PreCompact + foreign PreCompact.
  // Installer MUST NOT modify files inside product repositories; neutralization happens in orchestrator hooks/.
  const productSettingsFile = path.join(f.product, '.claude/settings.json');
  atomicJson(productSettingsFile, {
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75' },
    hooks: {
      PreCompact: [monoPreCompact, foreignPreCompact],
    },
  });
  const productRawBefore = fs.readFileSync(productSettingsFile);

  // Seed released defer-auto-compaction.sh (exact SHA-256) in both active and unregistered orchestrator roots,
  // plus a customized copy in another orchestrator root that must never be overwritten.
  const releasedCompactionScript = RELEASED_COMPACTION_HOOK_SOURCE;
  const rootHookFile = path.join(f.root, 'hooks/defer-auto-compaction.sh');
  fs.mkdirSync(path.dirname(rootHookFile), { recursive: true });
  fs.writeFileSync(rootHookFile, releasedCompactionScript);
  fs.chmodSync(rootHookFile, 0o755);

  const unregRoot = path.join(f.home, '.mono-agent-workflow/orchestrator/unregistered-prod');
  const unregHookFile = path.join(unregRoot, 'hooks/defer-auto-compaction.sh');
  fs.mkdirSync(path.dirname(unregHookFile), { recursive: true });
  fs.writeFileSync(unregHookFile, releasedCompactionScript);
  fs.chmodSync(unregHookFile, 0o755);

  const customOrchRoot = path.join(f.home, '.mono-agent-workflow/orchestrator/custom-prod');
  const customHookFile = path.join(customOrchRoot, 'hooks/defer-auto-compaction.sh');
  const customHookBody = releasedCompactionScript + '\n# custom edit\n';
  fs.mkdirSync(path.dirname(customHookFile), { recursive: true });
  fs.writeFileSync(customHookFile, customHookBody);
  fs.chmodSync(customHookFile, 0o755);

  // Test #4 via production excludePlaces: an excluded symlink pointing to active claudeProfile
  // must NOT exclude claudeProfile, while genuine retiredRealProfile IS excluded.
  const drySymlinkCheck = cleanupLegacyClaudeU3Hooks({
    home: f.home,
    profileDirs: [claudeProfile],
    excludePlaces: [retiredRealProfile, excludedSymlinkToActive],
  });
  assert.equal(drySymlinkCheck.cleaned.some(r => fs.realpathSync(r.file) === fs.realpathSync(claudeSettingsFile)), true,
    'excluded symlink pointing to active profile must NOT exclude active profile');
  assert.equal(fs.readFileSync(retiredSettingsFile, 'utf8'), retiredRawBefore, 'excluded retired real profile stays untouched');
  assert.equal(fs.readFileSync(productSettingsFile).equals(productRawBefore), true, 'product settings.json stays untouched');
  fs.unlinkSync(excludedSymlinkToActive);

  // Re-seed claudeSettingsFile, depotSettingsFile, and orchestrator hooks for end-to-end installPack verification.
  fs.rmSync(path.join(claudeProfile, 'settings.json.pre-u3-cleanup.bak'), { force: true });
  atomicJson(claudeSettingsFile, {
    ...read(claudeSettingsFile),
    hooks: {
      Stop: [foreignStopHook],
      PreToolUse: [
        foreignPreHook,
        foreignLookalikeHook,
        { matcher: '.*', hooks: [{ type: 'command', command: claudeU3Command, timeout: 15, onFailure: 'block' }] },
      ],
      PreCompact: [monoPreCompact, foreignPreCompact],
    },
  });
  fs.rmSync(path.join(depotProfile, 'settings.json.pre-u3-cleanup.bak'), { force: true });
  atomicJson(depotSettingsFile, {
    ...read(depotSettingsFile),
    hooks: {
      Stop: [foreignStopHook],
      PreToolUse: [
        { matcher: '.*', hooks: [{ type: 'command', command: depotU3Command, timeout: 15, onFailure: 'block' }] },
        { matcher: '.*', hooks: [{ type: 'command', command: 'echo keep-mixed-wildcard' }, { type: 'command', command: depotProbeCommand, timeout: 15, onFailure: 'block' }] },
      ],
    },
  });
  fs.writeFileSync(rootHookFile, releasedCompactionScript);
  fs.chmodSync(rootHookFile, 0o755);
  fs.writeFileSync(unregHookFile, releasedCompactionScript);
  fs.chmodSync(unregHookFile, 0o755);

  // First install: cleans active Claude profiles and neutralizes exact released scripts, without touching product repo settings.json.
  const first = await f.run({
    tag: 'v1.2.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
    removePlaces: [retiredRealProfile],
  });
  assert.equal(first.code, 0, JSON.stringify(first));
  assert.equal(first.outcome, 'installed');
  assert.equal(first.removedLegacyU3Hooks?.length, 2, JSON.stringify(first.removedLegacyU3Hooks));
  assert.equal(first.neutralizedCompactionHooks?.length, 2, JSON.stringify(first.neutralizedCompactionHooks));

  const claudeAfter = read(claudeSettingsFile);
  assert.equal(claudeAfter.language, 'russian');
  assert.deepEqual(claudeAfter.hooks.Stop, [foreignStopHook]);
  assert.deepEqual(claudeAfter.hooks.PreToolUse, [foreignPreHook, foreignLookalikeHook]);
  assert.deepEqual(claudeAfter.hooks.PreCompact, [foreignPreCompact]);
  assert.equal(fs.existsSync(path.join(claudeProfile, 'settings.json.pre-u3-cleanup.bak')), true);

  const depotAfter = read(depotSettingsFile);
  assert.equal(depotAfter.theme, 'auto');
  assert.deepEqual(depotAfter.hooks.Stop, [foreignStopHook]);
  assert.deepEqual(depotAfter.hooks.PreToolUse, [{ matcher: '.*', hooks: [{ type: 'command', command: 'echo keep-mixed-wildcard' }] }]);
  assert.equal(fs.existsSync(path.join(depotProfile, 'settings.json.pre-u3-cleanup.bak')), true);

  // Product-local .claude/settings.json is byte-for-byte unchanged and gets no backup file.
  assert.equal(fs.readFileSync(productSettingsFile).equals(productRawBefore), true,
    'installer must not modify product repo .claude/settings.json');
  assert.equal(fs.existsSync(path.join(f.product, '.claude/settings.json.pre-u3-cleanup.bak')), false);

  // Neutralized compaction hooks exit 0 and output nothing that defers compaction; custom script untouched.
  for (const [hookFile, orchRoot] of [[rootHookFile, f.root], [unregHookFile, unregRoot]]) {
    const run = spawnSync('bash', [hookFile, orchRoot], { input: '{"trigger":"auto"}\n', encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout.trim());
    assert.deepEqual(parsed, {});
    assert.equal(parsed.decision, undefined);
    assert.equal(run.stdout.includes('block'), false);
  }
  assert.equal(fs.readFileSync(customHookFile, 'utf8'), customHookBody);

  // Retired profile, foreign-only profile, and missing settings.json stayed untouched with no errors.
  assert.equal(fs.readFileSync(retiredSettingsFile, 'utf8'), retiredRawBefore);
  assert.equal(fs.readFileSync(foreignSettingsFile, 'utf8'), foreignRawBefore);
  assert.equal(fs.existsSync(path.join(foreignOnlyProfile, 'settings.json.pre-u3-cleanup.bak')), false);
  assert.equal(fs.existsSync(path.join(emptyProfile, 'settings.json')), false);

  // Second install (repeat run): nothing changes and no new backups are created.
  const claudeBackupsBefore = fs.readdirSync(claudeProfile).filter(n => n.includes('pre-u3-cleanup')).sort();
  const depotBackupsBefore = fs.readdirSync(depotProfile).filter(n => n.includes('pre-u3-cleanup')).sort();
  const rootMtimeBefore = fs.statSync(rootHookFile).mtimeMs;
  const unregMtimeBefore = fs.statSync(unregHookFile).mtimeMs;
  const second = await f.run({
    tag: 'v1.3.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
    removePlaces: [retiredRealProfile],
  });
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.equal(second.outcome, 'installed');
  assert.equal(second.removedLegacyU3Hooks, undefined);
  assert.equal(second.neutralizedCompactionHooks, undefined);
  assert.deepEqual(fs.readdirSync(claudeProfile).filter(n => n.includes('pre-u3-cleanup')).sort(), claudeBackupsBefore);
  assert.deepEqual(fs.readdirSync(depotProfile).filter(n => n.includes('pre-u3-cleanup')).sort(), depotBackupsBefore);
  assert.equal(fs.readFileSync(productSettingsFile).equals(productRawBefore), true);
  assert.equal(fs.statSync(rootHookFile).mtimeMs, rootMtimeBefore);
  assert.equal(fs.statSync(unregHookFile).mtimeMs, unregMtimeBefore);
});

test('MONO-1122: product .claude registered in workbench/profiles.json is never modified by legacy hook cleanup', async t => {
  const f = workbenchFixture(t);
  const [claudeProfile] = f.profiles;
  const productClaudeDir = path.join(f.product, '.claude');
  addClaudeProfile(f, productClaudeDir, 'v1.2.0');

  const q = v => `'${String(v).replaceAll("'", "'\\''")}'`;
  const makeMonoU3Cmd = ({ profile, configDir }) => {
    const lines = [
      '# mono-workbench-u3:work',
      'input=$(cat) || exit 2',
      '[ -n "$input" ] || exit 2',
      `sid=$(printf '%s' "$input" | ${q('/usr/bin/jq')} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
      'exit 0',
      `printf '%s' "$input" | ${q(process.execPath)} ${q(path.join(f.root, 'hooks/workbench-boundary.mjs'))} --root ${q(f.root)} --mono-root ${q(f.root)} --profile ${q(profile)} --config-dir ${q(configDir)} --mode 'work' --expected-sid "$sid" || exit 2`,
    ];
    return `/bin/sh -c ${q(lines.join('\n'))}`;
  };
  const monoPreCompact = {
    matcher: 'auto',
    hooks: [{ type: 'command', command: `bash ${f.root}/hooks/defer-auto-compaction.sh ${f.root}`, timeout: 10 }],
  };
  const foreignPreCompact = {
    matcher: 'auto',
    hooks: [{ type: 'command', command: 'bash /usr/local/bin/custom-compact.sh' }],
  };

  // Seed direct home ~/.claude/settings.json with Mono U3 + Mono PreCompact (must be cleaned).
  const homeSettingsFile = path.join(claudeProfile, 'settings.json');
  atomicJson(homeSettingsFile, {
    ...read(homeSettingsFile),
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: makeMonoU3Cmd({ profile: 'claude', configDir: claudeProfile }), timeout: 15, onFailure: 'block' }] }],
      PreCompact: [monoPreCompact, foreignPreCompact],
    },
  });

  // Seed product-local <product>/.claude/settings.json with exact Mono U3 + Mono PreCompact,
  // and register <product>/.claude as a Workbench profile in workbench/profiles.json.
  const productSettingsFile = path.join(productClaudeDir, 'settings.json');
  atomicJson(productSettingsFile, {
    ...read(productSettingsFile),
    env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75' },
    hooks: {
      PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: makeMonoU3Cmd({ profile: 'product', configDir: productClaudeDir }), timeout: 15, onFailure: 'block' }] }],
      PreCompact: [monoPreCompact, foreignPreCompact],
    },
  });
  const productRawBefore = fs.readFileSync(productSettingsFile);
  atomicJson(path.join(f.root, 'workbench/profiles.json'), [productClaudeDir]);

  const installed = await f.run({
    tag: 'v1.2.0',
    codexOutsideWorkbench: true,
    skipFresh: true,
  });
  assert.equal(installed.code, 0, JSON.stringify(installed));
  assert.equal(installed.outcome, 'installed');
  assert.equal(
    (installed.places ?? []).some(p => p.kind === 'claude' && fs.realpathSync(p.place) === fs.realpathSync(productClaudeDir)),
    true,
    'product .claude must actually be registered as a Claude profile via workbench/profiles.json',
  );
  assert.equal(
    Object.values(read(f.ready).profileDirs ?? {}).some(p => fs.realpathSync(p) === fs.realpathSync(productClaudeDir)),
    true,
    'ready.json must record the registered product .claude profile',
  );

  // Only direct home ~/.claude/settings.json was cleaned.
  assert.equal(installed.removedLegacyU3Hooks?.length, 1, JSON.stringify(installed.removedLegacyU3Hooks));
  assert.equal(fs.realpathSync(installed.removedLegacyU3Hooks[0].file), fs.realpathSync(homeSettingsFile));
  assert.deepEqual(read(homeSettingsFile).hooks.PreCompact, [foreignPreCompact]);
  assert.equal(read(homeSettingsFile).hooks.PreToolUse, undefined);

  // Product <product>/.claude/settings.json is byte-for-byte unchanged and has no backup file beside it.
  assert.equal(fs.readFileSync(productSettingsFile).equals(productRawBefore), true,
    'registered product .claude/settings.json must remain byte-for-byte unchanged');
  assert.deepEqual(
    fs.readdirSync(productClaudeDir).filter(name => name.includes('pre-u3-cleanup')),
    [],
    'no backup file may be created inside product .claude directory',
  );

  // Even a direct cleanupLegacyClaudeU3Hooks call passing product .claude in profileDirs must ignore it.
  const customFormatted = JSON.stringify(read(productSettingsFile), null, 4) + '\n';
  fs.writeFileSync(productSettingsFile, customFormatted);
  const customBytesBefore = fs.readFileSync(productSettingsFile);
  const direct = cleanupLegacyClaudeU3Hooks({ home: f.home, profileDirs: [productClaudeDir] });
  assert.equal(direct.cleaned.length, 0, JSON.stringify(direct));
  assert.equal(fs.readFileSync(productSettingsFile).equals(customBytesBefore), true);
  assert.deepEqual(fs.readdirSync(productClaudeDir).filter(name => name.includes('pre-u3-cleanup')), []);
});

test('MONO-1122: symlinked settings.json never shadows regular target file in either name order', t => {
  const q = v => `'${String(v).replaceAll("'", "'\\''")}'`;
  const makeMonoU3Cmd = (root, profile, configDir) => {
    const lines = [
      '# mono-workbench-u3:work',
      'input=$(cat) || exit 2',
      '[ -n "$input" ] || exit 2',
      `sid=$(printf '%s' "$input" | ${q('/usr/bin/jq')} -er '.session_id | strings | select(length > 0)' 2>/dev/null) || exit 2`,
      'exit 0',
      `printf '%s' "$input" | ${q(process.execPath)} ${q(path.join(root, 'hooks/workbench-boundary.mjs'))} --root ${q(root)} --mono-root ${q(root)} --profile ${q(profile)} --config-dir ${q(configDir)} --mode 'work' --expected-sid "$sid" || exit 2`,
    ];
    return `/bin/sh -c ${q(lines.join('\n'))}`;
  };

  const cases = [
    { label: 'home scan: symlink .claude-aaa -> regular .claude-zzz (relative link)', linkName: '.claude-aaa', targetName: '.claude-zzz', relative: true, passProfileDirs: false },
    { label: 'home scan: regular .claude-aaa <- symlink .claude-zzz (absolute link)', linkName: '.claude-zzz', targetName: '.claude-aaa', relative: false, passProfileDirs: false },
    { label: 'explicit link-first order: symlink .claude-aaa -> regular .claude-zzz', linkName: '.claude-aaa', targetName: '.claude-zzz', relative: true, passProfileDirs: true },
  ];

  for (const scenario of cases) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono1122-symlink-settings-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const orchRoot = path.join(home, '.mono-agent-workflow/orchestrator/sample');
    const linkDir = path.join(home, scenario.linkName);
    const targetDir = path.join(home, scenario.targetName);
    fs.mkdirSync(linkDir, { recursive: true });
    fs.mkdirSync(targetDir, { recursive: true });

    const targetFile = path.join(targetDir, 'settings.json');
    const linkFile = path.join(linkDir, 'settings.json');
    const foreignPreHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-foreign' }] };
    const foreignPreCompact = { matcher: 'auto', hooks: [{ type: 'command', command: 'bash /usr/local/bin/custom-compact.sh' }] };
    const monoPreCompact = {
      matcher: 'auto',
      hooks: [{ type: 'command', command: `bash ${orchRoot}/hooks/defer-auto-compaction.sh ${orchRoot}`, timeout: 10 }],
    };

    atomicJson(targetFile, {
      theme: 'auto',
      hooks: {
        PreToolUse: [
          foreignPreHook,
          { matcher: '.*', hooks: [{ type: 'command', command: makeMonoU3Cmd(orchRoot, scenario.targetName.slice(1), targetDir), timeout: 15, onFailure: 'block' }] },
        ],
        PreCompact: [monoPreCompact, foreignPreCompact],
      },
    });
    const linkTargetSpec = scenario.relative ? path.join('..', scenario.targetName, 'settings.json') : targetFile;
    fs.symlinkSync(linkTargetSpec, linkFile);

    const first = cleanupLegacyClaudeU3Hooks(scenario.passProfileDirs ? { home, profileDirs: [linkDir, targetDir] } : { home });
    assert.equal(first.errors.length, 0, `${scenario.label}: ${JSON.stringify(first.errors)}`);
    assert.equal(first.cleaned.length, 1, `${scenario.label}: ${JSON.stringify(first)}`);
    assert.equal(fs.realpathSync(first.cleaned[0].file), fs.realpathSync(targetFile), scenario.label);

    // Real target file was cleaned and backed up in its own directory.
    const after = read(targetFile);
    assert.equal(after.theme, 'auto', scenario.label);
    assert.deepEqual(after.hooks.PreToolUse, [foreignPreHook], scenario.label);
    assert.deepEqual(after.hooks.PreCompact, [foreignPreCompact], scenario.label);
    assert.equal(fs.existsSync(path.join(targetDir, 'settings.json.pre-u3-cleanup.bak')), true, scenario.label);

    // Symlink itself was never replaced or backed up.
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true, `${scenario.label}: symlink must remain a symlink`);
    assert.equal(fs.readlinkSync(linkFile), linkTargetSpec, `${scenario.label}: symlink target must stay unchanged`);
    assert.deepEqual(fs.readdirSync(linkDir).filter(name => name.includes('pre-u3-cleanup')), [], scenario.label);

    // Repeat run (via pure home scan, no profileDirs) is a no-op.
    const repeat = cleanupLegacyClaudeU3Hooks({ home });
    assert.equal(repeat.cleaned.length, 0, `${scenario.label}: repeat must be a no-op`);
    assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true, scenario.label);
  }
});

test('MONO-1132 pack-install QA admission accepts matching Ship binding without legacy certificate and rejects foreign repo/PR', async t => {
  const f = await releaseQa(t);
  f.confirm();
  const expectedFile = path.join(f.root, 'qa', f.record.issue, f.record.head, 'task-expected.json');
  const savedExpected = read(expectedFile);
  delete savedExpected.shipCertificate;
  const goodShip = { issue: f.record.issue, head: f.record.head, pr: 42, repo: 'acme/app' };
  savedExpected.ship = goodShip;
  atomicJson(expectedFile, savedExpected);
  const baseRecord = {
    ...f.record,
    repo: 'acme/app',
    pr: 42,
    qaAdmission: { ship: goodShip, state: f.record.qaAdmission.state },
  };
  // Foreign repo in qaAdmission is rejected by --check-admission.
  atomicJson(f.recordFile, { ...baseRecord, qaAdmission: { ship: { ...goodShip, repo: 'other/repo' }, state: f.record.qaAdmission.state } });
  const badRepo = f.manual();
  assert.equal(badRepo.outcome, 'stopped');
  assert.match(badRepo.reason, /repository mismatch/);
  // Foreign PR in qaAdmission is rejected by --check-admission.
  atomicJson(f.recordFile, { ...baseRecord, qaAdmission: { ship: { ...goodShip, pr: 99 }, state: f.record.qaAdmission.state } });
  const badPr = f.manual();
  assert.equal(badPr.outcome, 'stopped');
  assert.match(badPr.reason, /PR number mismatch/);
  // Foreign PR inside saved task-expected.json is rejected even when qaAdmission matches record.
  atomicJson(expectedFile, { ...savedExpected, ship: { ...goodShip, pr: 99 } });
  atomicJson(f.recordFile, baseRecord);
  const badSavedPr = f.manual();
  assert.equal(badSavedPr.outcome, 'stopped');
  assert.match(badSavedPr.reason, /PR number mismatch/);
  // Foreign repo inside saved task-expected.json is rejected even when qaAdmission matches record.
  atomicJson(expectedFile, { ...savedExpected, ship: { ...goodShip, repo: 'other/repo' } });
  const badSavedRepo = f.manual();
  assert.equal(badSavedRepo.outcome, 'stopped');
  assert.match(badSavedRepo.reason, /repository mismatch/);
  // Matching binding passes admission and full install.
  atomicJson(expectedFile, savedExpected);
  assert.equal(f.manual().outcome, 'admitted');
  const result = await f.runRelease();
  assert.equal(result.outcome, 'installed', JSON.stringify(result));
});

test('MONO-1132 round 2: pack-install --check-admission accepts mixed-case/.git/URL repo and rejects foreign PR URL', async t => {
  const f = await releaseQa(t);
  f.confirm();
  const expectedFile = path.join(f.root, 'qa', f.record.issue, f.record.head, 'task-expected.json');
  const baseExpected = read(expectedFile);
  delete baseExpected.shipCertificate;
  const record = { ...f.record, repo: 'ACME/App', pr: 42 };

  // 1. Mixed-case repo, .git suffix, GitHub repo URL, and PR URL are admitted.
  atomicJson(expectedFile, { ...baseExpected, ship: { issue: record.issue, head: record.head, pr: '#42', repo: 'https://github.com/acme/app.git' } });
  atomicJson(f.recordFile, { ...record, qaAdmission: { ship: { issue: record.issue, head: record.head, pr: 42, repo: 'acme/app' }, state: f.record.qaAdmission.state } });
  assert.equal(f.manual().outcome, 'admitted');

  // 2. 0.80.0 shipCertificate with lowercase PR URL and PR URL in ship.pr both pass against mixed-case record.repo.
  const legacyCert = `mono-ship green certificate\nShip: green\nIssue(s): ${record.issue}\nHead SHA: ${record.head}\nPR: https://github.com/acme/app/pull/42`;
  atomicJson(expectedFile, { ...baseExpected, shipCertificate: legacyCert });
  atomicJson(f.recordFile, { ...record, qaAdmission: { shipCertificate: legacyCert, state: f.record.qaAdmission.state } });
  assert.equal(f.manual().outcome, 'admitted');

  atomicJson(expectedFile, { ...baseExpected, ship: { issue: record.issue, head: record.head, pr: 'https://github.com/acme/app/pull/42' } });
  atomicJson(f.recordFile, { ...record, qaAdmission: { ship: { issue: record.issue, head: record.head, pr: 'https://github.com/Acme/App/pull/42' }, state: f.record.qaAdmission.state } });
  assert.equal(f.manual().outcome, 'admitted');

  // 3. Foreign repo or foreign PR specified as PR URL is rejected.
  atomicJson(f.recordFile, { ...record, qaAdmission: { ship: { issue: record.issue, head: record.head, pr: 'https://github.com/other/app/pull/42' }, state: f.record.qaAdmission.state } });
  const badUrlRepo = f.manual();
  assert.equal(badUrlRepo.outcome, 'stopped');
  assert.match(badUrlRepo.reason, /repository mismatch/);

  atomicJson(f.recordFile, { ...record, qaAdmission: { ship: { issue: record.issue, head: record.head, pr: 'https://github.com/acme/app/pull/99' }, state: f.record.qaAdmission.state } });
  const badUrlPr = f.manual();
  assert.equal(badUrlPr.outcome, 'stopped');
  assert.match(badUrlPr.reason, /PR number mismatch/);

  atomicJson(expectedFile, { ...baseExpected, ship: { issue: record.issue, head: record.head, pr: 'https://github.com/other/app/pull/42' } });
  atomicJson(f.recordFile, { ...record, qaAdmission: { ship: { issue: record.issue, head: record.head, pr: 42, repo: 'acme/app' }, state: f.record.qaAdmission.state } });
  const badSavedUrlRepo = f.manual();
  assert.equal(badSavedUrlRepo.outcome, 'stopped');
  assert.match(badSavedUrlRepo.reason, /repository mismatch/);
});

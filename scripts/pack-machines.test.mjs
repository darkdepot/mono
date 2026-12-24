import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureGitEnv } from './fixtures/workbench.mjs';
import { machinesFile } from './pack-machines.mjs';
import { parsePackCliArgs } from './pack-install.mjs';
import { enqueueUpdateEverywhere, normalizeUpdateRequest, readUpdateStatusEverywhere } from './pack-update.mjs';
import { atomicJson, readJson } from './runtime.mjs';

const TAG = 'v1.2.0';

// Two temporary homes and a fake `ssh` that runs the remote command locally with the other home.
// The released pack-update.mjs is a stub: it records its arguments and answers like the real one.
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-machines-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const [home, remoteHome, repo, bin, nodeBin] = ['home', "other home's", 'repo', 'bin', 'node-bin'].map(name => path.join(tmp, name));
  const root = path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow');
  for (const dir of [root, remoteHome, path.join(repo, 'scripts'), bin, nodeBin]) fs.mkdirSync(dir, { recursive: true });
  const calls = path.join(tmp, 'calls.jsonl'), answer = path.join(tmp, 'status.json');
  fs.writeFileSync(path.join(repo, 'scripts/pack-update.mjs'), `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, localOnly: process.env.MONO_UPDATE_THIS_MACHINE_ONLY }) + '\\n');
console.log(args[0] === 'enqueue' ? JSON.stringify({ code: 0, requestId: 'upd-7-remote' }) : fs.readFileSync(${JSON.stringify(answer)}, 'utf8'));
`);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: fixtureGitEnv, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test');
  git('remote', 'add', 'origin', 'https://github.com/example/pack.git');
  git('add', '.'); git('commit', '-qm', TAG); git('tag', TAG);
  fs.writeFileSync(path.join(remoteHome, '.gitconfig'), `[url "file://${repo}"]\n\tinsteadOf = https://github.com/example/pack.git\n`);
  fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh
for last; do :; done
case "$*" in *offline*) echo 'connect: host is down' >&2; exit 255;; esac
export HOME=${JSON.stringify(remoteHome)} SHELL=/bin/sh PATH=/usr/bin:/bin
exec /bin/sh -c "$last"
`, { mode: 0o755 });
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
  const input = { root, repo, tag: TAG, home, env, issue: 'MONO-1', antigravity: true };
  return {
    remoteHome, root, commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), nodeBin,
    list: value => atomicJson(machinesFile(home), value),
    answer: value => fs.writeFileSync(answer, JSON.stringify(value)),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []),
    enqueue: (extra = {}) => enqueueUpdateEverywhere({ ...input, ...extra }, { launchMode: 'none' }),
    status: requestId => readUpdateStatusEverywhere(root, requestId, { home, env }),
  };
}

test('MONO-1123: without a machine list an update stays on this machine', async t => {
  const f = fixture(t);
  const queued = await f.enqueue();
  assert.equal(queued.code, 0);
  assert.equal(queued.machines, undefined);
  assert.equal((await f.status(queued.requestId)).machines, undefined);
  assert.deepEqual(f.calls(), []);
});

test('MONO-1123: a release reaches every listed machine with its verification record, and status covers them all', async t => {
  const f = fixture(t);
  const remoteState = path.join(f.remoteHome, 'state');
  f.list([{ ssh: 'second', path: f.nodeBin, args: ['--root', remoteState, '--config', "/srv/it's/config.json"] }]);
  const record = { tree: f.tree, result: 'green', log: "it's fine" };
  const recordPath = root => path.join(root, 'landing/release-verification', `${f.tree}.json`);
  atomicJson(recordPath(f.root), record);
  const [stale, recent] = ['stale', 'recent'].map(name => path.join(f.remoteHome, '.mono-agent-workflow/release-copies', name));
  for (const dir of [stale, recent]) fs.mkdirSync(dir, { recursive: true });
  fs.utimesSync(stale, new Date(0), new Date(0));

  const queued = await f.enqueue();
  assert.equal(queued.code, 0, JSON.stringify(queued));
  assert.deepEqual(queued.machines.map(({ machine, ok, requestId }) => [machine, ok, requestId]), [['second', true, 'upd-7-remote']]);
  assert.deepEqual(readJson(recordPath(remoteState)), record);
  assert.equal(fs.statSync(recordPath(remoteState)).mode & 0o777, 0o600);
  const copy = path.join(f.remoteHome, '.mono-agent-workflow/release-copies', f.commit);
  assert.deepEqual(f.calls(), [{
    args: ['enqueue', '--repo', copy, '--tag', TAG, '--commit', f.commit, '--issue', 'MONO-1', '--antigravity',
      '--root', remoteState, '--config', "/srv/it's/config.json"],
    localOnly: '1',
  }]);
  assert.deepEqual([stale, recent].map(dir => fs.existsSync(dir)), [false, true], 'an update may still run from a recent copy');

  atomicJson(path.join(f.root, 'workbench/updates/requests', queued.requestId, 'status.json'), { requestId: queued.requestId, state: 'active', version: '1.2.0' });
  f.answer({ code: 0, state: 'waiting', summary: 'ждёт' });
  const waiting = await f.status(queued.requestId);
  assert.equal(waiting.installedEverywhere, false);
  assert.equal(waiting.summary, 'Mono обновлён до 1.2.0; second: ждёт');
  assert.deepEqual(f.calls().at(-1).args, ['status', '--root', remoteState, '--request-id', 'upd-7-remote']);
  f.answer({ code: 0, state: 'active', summary: 'Mono обновлён до 1.2.0' });
  assert.equal((await f.status(queued.requestId)).installedEverywhere, true);
});

test('MONO-1123: an unreachable machine or a broken list is named and does not stop the others', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'offline' }, { ssh: 'second', path: f.nodeBin }]);
  const queued = await f.enqueue();
  assert.equal(queued.started, true, 'this machine is updated anyway');
  assert.equal(queued.code, 1);
  assert.deepEqual(queued.machines.map(row => row.ok), [false, true]);
  assert.match(queued.machines[0].reason, /host is down/);
  f.answer({ code: 0, state: 'active', summary: 'готово' });
  const status = await f.status(queued.requestId);
  assert.equal(status.installedEverywhere, false);
  assert.match(status.summary, /offline: не обновлена: connect: host is down; second: готово/);

  f.list({ ssh: 'second' });
  const broken = await f.enqueue({ issue: 'MONO-2' });
  assert.equal(broken.started, true);
  assert.match(broken.machines[0].reason, /machines\.json: нужен список/);
  const brokenStatus = await f.status(broken.requestId);
  assert.equal(brokenStatus.state, 'queued', 'the state of this machine stays visible');
  assert.match(brokenStatus.summary, /другие машины: не обновлена: .*нужен список/);
});

test('MONO-1123: the real updater accepts the command sent to a machine and looks for the record in the same place', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'second', path: f.nodeBin }]);
  atomicJson(path.join(f.root, 'landing/release-verification', `${f.tree}.json`), { result: 'green' });
  const queued = await f.enqueue({ breaking: true, wave: true, codexOutsideWorkbench: false });
  assert.equal(queued.code, 0, JSON.stringify(queued));
  const [{ args: [command, ...rest] }] = f.calls();
  assert.equal(command, 'enqueue');
  const request = normalizeUpdateRequest(parsePackCliArgs(rest), { home: f.remoteHome });
  assert.deepEqual(
    [request.tag, request.commit, request.issue, request.antigravity, request.breaking, request.wave, request.codexOutsideWorkbench],
    [TAG, f.commit, 'MONO-1', true, true, true, false]);
  assert.deepEqual(readJson(path.join(request.root, 'landing/release-verification', `${f.tree}.json`)), { result: 'green' });
});

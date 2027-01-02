import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureGitEnv } from './fixtures/workbench.mjs';
import { defaultReleasesRoot } from './pack-releases.mjs';
import { machinesFile } from './pack-machines.mjs';
import { MISSING_GIT_MESSAGE, resolveDarwinDeveloperGit } from './os-tools.mjs';
import { parsePackCliArgs } from './pack-install.mjs';
import { enqueueUpdateEverywhere, normalizeUpdateRequest, readUpdateStatusEverywhere, runBackgroundUpdate, updateStatusPath } from './pack-update.mjs';
import { atomicJson, readJson } from './runtime.mjs';
import { writeGitWrapper } from './test-fixtures/git-wrapper.mjs';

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
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, localOnly: process.env.MONO_UPDATE_THIS_MACHINE_ONLY, ownCopy: process.env.MONO_UPDATE_OWN_COPY }) + '\\n');
console.log(args[0] === 'enqueue' ? JSON.stringify({ code: 0, requestId: 'upd-7-remote' }) : fs.readFileSync(${JSON.stringify(answer)}, 'utf8'));
`);
  const verification = { command: 'node', args: ['check.mjs'] };
  atomicJson(path.join(repo, '.agents/mono-workflow.config.json'), { orchestration: { dispatch: { verification } } });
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
  const commit = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}'), selected = { tag: TAG, commit };
  const at = '2026-01-01T00:00:00Z';
  return {
    remoteHome, root, commit, tree, nodeBin, selected,
    record: { tree, commit, ...verification, result: 'green', failed: [], startedAt: at, finishedAt: at, history: [] },
    select: (value = selected) => atomicJson(path.join(defaultReleasesRoot(home), 'current.json'), { schema: 1, sequence: 1, packRoot: repo, ...value }),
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
  const record = { ...f.record, log: "it's fine" };
  const recordPath = root => path.join(root, 'landing/release-verification', `${f.tree}.json`);
  atomicJson(recordPath(f.root), record);
  const other = path.join(f.remoteHome, '.mono-agent-workflow/release-copies/other');
  fs.mkdirSync(other, { recursive: true });
  fs.utimesSync(other, new Date(0), new Date(0));

  const queued = await f.enqueue();
  assert.equal(queued.code, 0, JSON.stringify(queued));
  assert.deepEqual(queued.machines.map(({ machine, ok, requestId }) => [machine, ok, requestId]), [['second', true, 'upd-7-remote']]);
  assert.deepEqual(readJson(recordPath(remoteState)), record);
  assert.equal(fs.statSync(recordPath(remoteState)).mode & 0o777, 0o600);
  const copies = path.dirname(other), copy = path.join(copies, queued.machines[0].copy);
  assert.ok(path.basename(copy).startsWith(`${f.commit}-`));
  assert.deepEqual(f.calls(), [{
    args: ['enqueue', '--repo', copy, '--tag', TAG, '--commit', f.commit, '--issue', 'MONO-1', '--antigravity',
      '--root', remoteState, '--config', "/srv/it's/config.json"],
    localOnly: '1', ownCopy: copy,
  }]);
  assert.ok(fs.existsSync(other), 'other copies are left alone');

  atomicJson(path.join(f.root, 'workbench/updates/requests', queued.requestId, 'status.json'), { requestId: queued.requestId, state: 'active', version: '1.2.0', tag: TAG, commit: f.commit });
  f.select();
  f.answer({ code: 0, state: 'waiting', summary: 'ждёт' });
  const waiting = await f.status(queued.requestId);
  assert.equal(waiting.installedEverywhere, false);
  assert.equal(waiting.summary, 'Mono обновлён до 1.2.0; second: ждёт');
  assert.deepEqual(f.calls().at(-1).args, ['status', '--root', remoteState, '--request-id', 'upd-7-remote']);
  const done = { code: 0, state: 'active', summary: 'Mono обновлён до 1.2.0' };
  f.answer({ ...done, selected: f.selected });
  assert.equal((await f.status(queued.requestId)).installedEverywhere, true);

  // MONO-1195: the finished update removed its copy, so the installed version answers; the release can be sent again.
  const installed = path.join(f.remoteHome, '.mono-agent-workflow/releases', f.commit);
  atomicJson(path.join(path.dirname(installed), 'current.json'), { packRoot: installed });
  fs.renameSync(copy, installed);
  assert.equal((await f.status(queued.requestId)).installedEverywhere, true);
  const again = await f.enqueue();
  assert.equal(again.code, 0, JSON.stringify(again));
  assert.notEqual(again.machines[0].copy, queued.machines[0].copy, 'copies are never shared');
  assert.deepEqual(fs.readdirSync(copies).sort(), [again.machines[0].copy, 'other'].sort());

  // An old "active" request proves nothing once another version is selected on any machine.
  const another = { tag: 'v1.1.0', commit: 'a'.repeat(40) };
  f.answer({ ...done, selected: another });
  const rolledBack = await f.status(queued.requestId);
  assert.equal(rolledBack.installedEverywhere, false);
  assert.match(rolledBack.summary, /second: сейчас выбрана v1\.1\.0/);
  f.answer(done);
  assert.equal((await f.status(queued.requestId)).installedEverywhere, false, 'an unknown version is not a confirmed one');
  f.answer({ ...done, selected: { ...f.selected, tag: 'v1.1.0' } });
  assert.equal((await f.status(queued.requestId)).installedEverywhere, false);
  f.answer({ ...done, selected: f.selected });
  f.select(another);
  assert.equal((await f.status(queued.requestId)).installedEverywhere, false);

  // A failed Antigravity step leaves the new version selected but the request failed.
  f.select();
  f.answer({ code: 0, state: 'failed', summary: 'Antigravity не обновлён', selected: f.selected });
  assert.equal((await f.status(queued.requestId)).installedEverywhere, false);
});

test('another machine keeps its old folder and gets no second one; a clean machine gets only ~/.mono', async t => {
  for (const [installer, name, other] of [['.mono-agent-workflow/orchestrator/mono-agent-workflow', '.mono-agent-workflow', '.mono'], ['.mono/orchestrator/mono', '.mono', '.mono-agent-workflow']]) {
    const f = fixture(t), at = (...names) => path.join(f.remoteHome, ...names);
    if (name !== '.mono') fs.mkdirSync(at(installer), { recursive: true });
    f.list([{ ssh: 'second', path: f.nodeBin }]);
    atomicJson(path.join(f.root, 'landing/release-verification', `${f.tree}.json`), f.record);
    const queued = await f.enqueue();
    assert.equal(queued.code, 0, JSON.stringify(queued));
    assert.deepEqual(fs.readdirSync(at(name, 'release-copies')), [queued.machines[0].copy]);
    assert.deepEqual(readJson(at(installer, 'landing/release-verification', `${f.tree}.json`)), f.record);
    f.answer({ code: 0, state: 'active', summary: 'готово' });
    await f.status(queued.requestId);
    assert.deepEqual(f.calls().at(-1).args.slice(0, 3), ['status', '--root', at(installer)]);
    assert.equal(fs.lstatSync(at(other), { throwIfNoEntry: false }), undefined);
  }
});

test('MONO-1195: a delivery that fails before the request exists leaves no copy behind', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'second', path: f.nodeBin }]);
  fs.rmSync(path.join(f.remoteHome, '.gitconfig'));
  fs.writeFileSync(path.join(f.remoteHome, '.gitconfig'), '[url "file:///nowhere/"]\n\tinsteadOf = https://github.com/\n');
  const other = path.join(f.remoteHome, '.mono-agent-workflow/release-copies/other');
  fs.mkdirSync(other, { recursive: true });
  assert.equal((await f.enqueue()).machines[0].ok, false);
  assert.deepEqual(fs.readdirSync(path.dirname(other)), ['other']);
});

test('MONO-1123: a damaged verification record is not sent over a good one', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'second', path: f.nodeBin }]);
  const file = home => path.join(home, '.mono-agent-workflow/orchestrator/mono-agent-workflow/landing/release-verification', `${f.tree}.json`);
  atomicJson(file(f.remoteHome), f.record);
  fs.mkdirSync(path.dirname(file(path.join(f.root, '../../..'))), { recursive: true });
  for (const damaged of [JSON.stringify(f.record).slice(0, 80), JSON.stringify({ ...f.record, history: undefined })]) {
    fs.writeFileSync(file(path.join(f.root, '../../..')), damaged);
    const queued = await f.enqueue();
    assert.deepEqual([queued.started || queued.continued, queued.code, queued.machines[0].ok], [true, 1, false], JSON.stringify(queued));
    assert.match(queued.machines[0].reason, /проверк[аи] выпуска/);
    assert.deepEqual(readJson(file(f.remoteHome)), f.record);
  }
  assert.deepEqual(f.calls(), []);
});

test('MONO-1123: an unreachable machine or a broken list is named and does not stop the others', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'offline' }, { ssh: 'second', path: f.nodeBin }]);
  const queued = await f.enqueue();
  assert.equal(queued.started, true, 'this machine is updated anyway');
  assert.equal(queued.code, 1);
  assert.deepEqual(queued.machines.map(row => row.ok), [false, true]);
  assert.match(queued.machines[0].reason, /host is down/);
  f.answer({ code: 0, state: 'active', summary: 'Mono обновлён до 1.2.0. Папка Mono теперь ~/.mono, старый путь тоже работает', selected: f.selected });
  const status = await f.status(queued.requestId);
  assert.equal(status.installedEverywhere, false);
  assert.match(status.summary, /offline: не обновлена: connect: host is down; second: Mono обновлён до 1\.2\.0\. Папка Mono теперь ~\/\.mono, старый путь тоже работает/);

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
  atomicJson(path.join(f.root, 'landing/release-verification', `${f.tree}.json`), f.record);
  const queued = await f.enqueue({ breaking: true, wave: true });
  assert.equal(queued.code, 0, JSON.stringify(queued));
  const [{ args: [command, ...rest] }] = f.calls();
  assert.equal(command, 'enqueue');
  const request = normalizeUpdateRequest(parsePackCliArgs(rest), { home: f.remoteHome });
  assert.deepEqual(
    [request.tag, request.commit, request.issue, request.antigravity, request.breaking, request.wave],
    [TAG, f.commit, 'MONO-1', true, true, true]);
  assert.deepEqual(readJson(path.join(request.root, 'landing/release-verification', `${f.tree}.json`)), f.record);
});

test('MONO-1314: status without --request-id reports latest failed request and second Mac failure after prior success, with installedEverywhere false', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'second', path: f.nodeBin }]);
  // First release succeeds on both machines.
  const first = await f.enqueue();
  assert.equal(first.code, 0, JSON.stringify(first));
  const firstRun = await runBackgroundUpdate({ root: f.root, requestId: first.requestId, home: path.join(f.root, '../../..'), env: { HOME: path.join(f.root, '../../..') } }, {
    installPack: async () => ({ code: 0, outcome: 'installed', tag: TAG, version: '1.2.0', sha: f.commit, places: [] }),
  });
  assert.equal(firstRun.state, 'active');
  f.select();
  f.answer({ code: 0, state: 'active', summary: 'Mono обновлён до 1.2.0', selected: f.selected });
  const okStatus = await f.status();
  assert.equal(okStatus.installedEverywhere, true);

  // Next request (different issue so new requestId/sequence) fails locally and rolls back on second Mac.
  const second = await f.enqueue({ issue: 'MONO-2' });
  assert.equal(second.code, 0, JSON.stringify(second));
  assert.notEqual(second.requestId, first.requestId);
  const failedRun = await runBackgroundUpdate({ root: f.root, requestId: second.requestId, home: path.join(f.root, '../../..'), env: { HOME: path.join(f.root, '../../..') } }, {
    installPack: async () => ({ code: 1, outcome: 'stopped', reason: 'Workbench: watcher config does not match product demo', places: [] }),
  });
  assert.equal(failedRun.state, 'failed');
  f.answer({
    code: 0,
    state: 'rolled-back',
    reason: 'не сошёлся sha256 места /Users/test/.claude',
    summary: 'Обновление Mono до 1.2.0 откатилось: не сошёлся sha256 места /Users/test/.claude',
    selected: f.selected,
  });

  // Calling status WITHOUT requestId must name the latest request, both failure reasons, and installedEverywhere: false.
  const afterFail = await f.status();
  assert.equal(afterFail.requestId, second.requestId);
  assert.equal(afterFail.state, 'failed');
  assert.equal(afterFail.installedEverywhere, false);
  assert.match(afterFail.summary, /watcher config does not match/);
  assert.match(afterFail.summary, /second:.*откатилось.*не сошёлся sha256/);
  assert.equal(afterFail.machines[0].state, 'rolled-back');

  // Re-enqueueing the same release after failure starts a new request rather than claiming alreadyActive.
  const retry = await f.enqueue({ issue: 'MONO-2' });
  assert.equal(retry.started, true);
  assert.equal(retry.alreadyActive, false);
  assert.notEqual(retry.requestId, second.requestId);
  assert.equal(readJson(updateStatusPath(f.root, retry.requestId)).state, 'queued');
});

test('MONO-1518: remote host skips unbacked /usr/bin/git shim on macOS and reports MISSING_GIT_MESSAGE when no working git exists', async t => {
  const realGit = resolveDarwinDeveloperGit(process.env) || (() => {
    for (const d of String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      const c = path.join(d, 'git');
      try { fs.accessSync(c, fs.constants.X_OK); if (fs.statSync(c).isFile() && (process.platform !== 'darwin' || fs.realpathSync(c) !== '/usr/bin/git')) return c; } catch {}
    }
    return null;
  })();
  assert.ok(realGit, 'expected a real git binary on host');

  const f = fixture(t);
  const tmp = path.dirname(f.nodeBin);
  const extraGitBin = path.join(tmp, 'extra-git-bin');
  const emptyBin = path.join(tmp, 'empty-bin');
  fs.mkdirSync(extraGitBin, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const extraGit = writeGitWrapper(path.join(extraGitBin, 'git'), realGit);
  assert.equal(fs.lstatSync(extraGit).isSymbolicLink(), false, 'extra-git-bin/git must be an exec wrapper, not a symlink');

  const isDarwin = process.platform === 'darwin';
  const altPath = isDarwin ? `/usr/bin:${extraGitBin}:/bin` : `${extraGitBin}:/bin`;
  const noGitPath = isDarwin ? '/usr/bin:/bin' : emptyBin;

  // Replace fake ssh so the remote host runs with DEVELOPER_DIR=/nonexistent without host /etc/profile noise.
  const sshBin = path.join(tmp, 'bin', 'ssh');
  fs.writeFileSync(sshBin, `#!/bin/sh
export HOME=${JSON.stringify(f.remoteHome)} SHELL=/bin/sh DEVELOPER_DIR=/nonexistent
case "$*" in
  *has-alt-git*) export PATH=${JSON.stringify(altPath)} ;;
  *) export PATH=${JSON.stringify(noGitPath)} ;;
esac
exec /bin/sh -s
`, { mode: 0o755 });

  // 1. Remote host has working git (after unbacked /usr/bin/git on macOS) -> skips shim and succeeds.
  f.list([{ ssh: 'has-alt-git', path: f.nodeBin }]);
  const ok = await f.enqueue();
  assert.equal(ok.code, 0, JSON.stringify(ok));
  assert.equal(ok.machines[0].ok, true, JSON.stringify(ok.machines[0]));

  // 2. Remote host has no working git -> fails cleanly with MISSING_GIT_MESSAGE, no xcrun error.
  f.list([{ ssh: 'no-git-mac', path: f.nodeBin }]);
  const fail = await f.enqueue({ issue: 'MONO-2' });
  assert.equal(fail.code, 1);
  assert.equal(fail.machines[0].ok, false);
  assert.equal(fail.machines[0].reason, MISSING_GIT_MESSAGE);
  assert.doesNotMatch(fail.machines[0].reason, /xcrun:/i);
});

import './test-fixtures/orphan-guard.mjs';
import './test-fixtures/decision-home.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fixtureGitEnv } from './fixtures/workbench.mjs';
import { machineStatuses, machinesFile, updateMachines } from './pack-machines.mjs';
import { MISSING_GIT_MESSAGE, resolveDarwinDeveloperGit } from './os-tools.mjs';
import { parsePackUpdateArgs } from './pack-update.mjs';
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
  const commit = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}'), selected = { tag: TAG, commit };
  const request = { root, repo, tag: TAG, commit, issue: 'MONO-1', antigravity: true };
  const at = '2026-01-01T00:00:00Z';
  return {
    home, remoteHome, root, commit, tree, nodeBin, selected, env,
    record: { tree, commit, ...verification, result: 'green', failed: [], startedAt: at, finishedAt: at, history: [] },
    list: value => atomicJson(machinesFile(home), value),
    answer: value => fs.writeFileSync(answer, JSON.stringify(value)),
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []),
    send: (extra = {}) => updateMachines({ ...request, ...extra }, { home, env }),
    statuses: sent => machineStatuses(sent, { home, env }),
  };
}

test('MONO-1123: without a machine list updateMachines returns empty array', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.send(), []);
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

  const sent = await f.send();
  assert.deepEqual(sent.map(({ machine, ok, requestId }) => [machine, ok, requestId]), [['second', true, 'upd-7-remote']]);
  assert.deepEqual(readJson(recordPath(remoteState)), record);
  assert.equal(fs.statSync(recordPath(remoteState)).mode & 0o777, 0o600);
  const copies = path.dirname(other), copy = path.join(copies, sent[0].copy);
  assert.ok(path.basename(copy).startsWith(`${f.commit}-`));
  assert.deepEqual(f.calls(), [{
    args: ['enqueue', '--repo', copy, '--tag', TAG, '--commit', f.commit, '--issue', 'MONO-1', '--antigravity',
      '--root', remoteState, '--config', "/srv/it's/config.json"],
    localOnly: '1', ownCopy: copy,
  }]);
  assert.ok(fs.existsSync(other), 'other copies are left alone');

  // The thin pack-update.mjs shim accepts every argument sent by legacy pack-machines.mjs.
  const [{ args: [command, ...rest] }] = f.calls();
  assert.equal(command, 'enqueue');
  const parsed = parsePackUpdateArgs(rest);
  assert.deepEqual(
    [parsed.tag, parsed.commit, parsed.issue, parsed.antigravity, parsed.root, parsed.config],
    [TAG, f.commit, 'MONO-1', true, remoteState, "/srv/it's/config.json"],
  );

  f.answer({ code: 0, state: 'active', summary: 'Mono обновлён до 1.2.0', selected: f.selected });
  const statuses = await f.statuses(sent);
  assert.equal(statuses[0].state, 'active');
  assert.deepEqual(statuses[0].selected, f.selected);
  assert.deepEqual(f.calls().at(-1).args, ['status', '--root', remoteState, '--request-id', 'upd-7-remote']);

  // MONO-1195: after the copy is removed, status falls back to current.json packRoot.
  const installed = path.join(f.remoteHome, '.mono-agent-workflow/releases', f.commit);
  atomicJson(path.join(path.dirname(installed), 'current.json'), { packRoot: installed });
  fs.renameSync(copy, installed);
  assert.equal((await f.statuses(sent))[0].state, 'active');
});

test('MONO-1123: unreachable machine or damaged verification record fails closed without breaking others', async t => {
  const f = fixture(t);
  f.list([{ ssh: 'offline' }, { ssh: 'second', path: f.nodeBin }]);
  const sent = await f.send();
  assert.deepEqual(sent.map(r => r.ok), [false, true]);
  assert.match(sent[0].reason, /host is down/);

  const file = path.join(f.root, 'landing/release-verification', `${f.tree}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(f.record).slice(0, 80));
  const damaged = await f.send();
  assert.equal(damaged[0].ok, false);
  assert.match(damaged[0].reason, /проверк[аи] выпуска/);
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
  assert.equal(fs.lstatSync(extraGit).isSymbolicLink(), false);

  const isDarwin = process.platform === 'darwin';
  const altPath = isDarwin ? `/usr/bin:${extraGitBin}:/bin` : `${extraGitBin}:/bin`;
  const noGitPath = isDarwin ? '/usr/bin:/bin' : emptyBin;

  const sshBin = path.join(tmp, 'bin', 'ssh');
  fs.writeFileSync(sshBin, `#!/bin/sh
export HOME=${JSON.stringify(f.remoteHome)} SHELL=/bin/sh DEVELOPER_DIR=/nonexistent
case "$*" in
  *has-alt-git*) export PATH=${JSON.stringify(altPath)} ;;
  *) export PATH=${JSON.stringify(noGitPath)} ;;
esac
exec /bin/sh -s
`, { mode: 0o755 });

  f.list([{ ssh: 'has-alt-git', path: f.nodeBin }]);
  const ok = await f.send();
  assert.equal(ok[0].ok, true, JSON.stringify(ok));

  f.list([{ ssh: 'no-git-mac', path: f.nodeBin }]);
  const fail = await f.send({ issue: 'MONO-2' });
  assert.equal(fail[0].ok, false);
  assert.equal(fail[0].reason, MISSING_GIT_MESSAGE);
  assert.doesNotMatch(fail[0].reason, /xcrun:/i);
});

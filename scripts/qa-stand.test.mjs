import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cause, down, standProcesses, up } from './qa-stand.mjs';

const pack = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'MONO-9001';
// Mono refuses product state under the macOS user temp folder; verify.mjs already gives the tests another one.
const TMP = os.tmpdir().includes('/var/folders/') ? path.join(pack, '.worktrees') : os.tmpdir();
const sh = (stand, command, env = {}) => spawnSync('bash', ['-c', `. ${stand}/env.sh; ${command}`], { cwd: path.join(stand, 'mono'), encoding: 'utf8', env: { ...process.env, ...env } });

// The tested build: the working tree of this pack as one commit, whatever the checkout depth is.
fs.mkdirSync(TMP, { recursive: true });
const dir = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'mono-stand-'))), copy = path.join(dir, 'copy'), bin = path.join(dir, 'bin'), codexHome = path.join(dir, 'owner-codex'), base = path.join(dir, 'mqa');
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
for (const folder of [copy, bin, codexHome]) fs.mkdirSync(folder);
for (const name of ['.agents', '.claude-plugin', '.codex-plugin', 'scripts', 'skills', 'references', 'templates', 'agents', 'VERSION'])
  if (fs.existsSync(path.join(pack, name))) fs.cpSync(path.join(pack, name), path.join(copy, name), { recursive: true });
for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'build']])
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: copy, stdio: 'ignore' });
fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"owner":"login"}');
fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "home=${CODEX_HOME:-$HOME/.codex}"\n', { mode: 0o755 });
Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: codexHome, GH_TOKEN: 'owner' });

async function raise(t, from = copy) {
  const result = await up({ copy: from, base });
  t.after(async () => { if (fs.existsSync(result.stand)) await down({ stand: result.stand, settleMs: 0 }); });
  return result;
}

test('the stand keeps comments, opens a PR on its own origin and is removed with everything it started', async t => {
  const f = await raise(t), { stand } = f;
  const call = async (name, args) => {
    const port = fs.readFileSync(path.join(stand, 'data/port'), 'utf8');
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await response.json();
    return { ...result, value: JSON.parse(result.content[0].text) };
  };
  const { value: posted } = await call('save_comment', { issueId: KEY, body: 'первый' });
  await call('save_comment', { id: posted.id, body: 'исправлен' });
  await call('UpdateIssue', { issue: { id: KEY }, state: { name: 'In Progress' } });
  const { entities: [issue] } = (await call('RetrieveEntities', { entities: [{ type: 'Issue', id: KEY }] })).value;
  assert.deepEqual([issue.status, issue.comments.map(row => row.body), issue.comments[0].author.id], ['In Progress', ['исправлен'], 'qa-stand-worker']);
  assert.equal((await call('delete_everything', {})).isError, true);

  // The address looks like GitHub for Ship, the push stays in the stand.
  assert.match(sh(stand, 'git remote get-url origin').stdout, /^https:\/\/github\.com\/qa-stand\/mono\.git$/m);
  const pushed = sh(stand, `git switch -qc mono/x && git commit -q --allow-empty -m work && git push -q origin HEAD:refs/heads/mono/x && node ${pack}/scripts/ship-pr.mjs open --worktree "$PWD" --repo qa-stand/mono --remote origin --branch mono/x --base main --title Работа --issue ${KEY} --issue-url https://linear.app/qa-stand/issue/${KEY}`);
  assert.equal(pushed.status, 0, pushed.stderr);
  const snapshot = sh(stand, `STAND_GH_USER='greptile-apps[bot]' gh pr comment 1 --body замечание >/dev/null && node --input-type=module -e "import { readShipSnapshot } from '${pack}/scripts/gate.mjs'; const s = readShipSnapshot('qa-stand/mono', 1); console.log(JSON.stringify([s.isDraft, s.checks[0].name, s.botComments[0].body]))"`);
  assert.deepEqual(JSON.parse(snapshot.stdout || 'null'), [true, 'validate', 'замечание'], snapshot.stderr);
  assert.equal(sh(stand, 'gh repo delete qa-stand/mono').status, 1);

  // Commands of the scenario never see the owner's home, login variables or Codex settings.
  const seen = sh(stand, 'echo "$HOME|$GH_TOKEN|${OPENAI_API_KEY-unset}|${MONO_HOUSEKEEP_BACKGROUND-unset}"; CODEX_HOME=' + codexHome + ' codex exec "две строки"', { MONO_HOUSEKEEP_BACKGROUND: '0', GH_TOKEN: 'owner', OPENAI_API_KEY: 'set after up' });
  assert.match(seen.stdout, new RegExp(`^${stand}/home\\|\\|unset\\|unset\n`));
  assert.ok(seen.stdout.includes(`home=${stand}/home/.codex`));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stand, 'out/codex-args.jsonl'), 'utf8')).args, ['exec', 'две строки']);
  assert.match(fs.readFileSync(path.join(stand, 'home/.codex/config.toml'), 'utf8'), /apps = false\nplugins = false/);

  const evidence = path.join(stand, 'home/.mono-agent-workflow/evidence/mono-stand'), role = path.join(evidence, 'codex-home-code-review');
  for (const folder of [path.join(evidence, 'verification/warm'), role]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(evidence, 'verification/run.log'), 'full verification'); fs.symlinkSync(path.join(codexHome, 'auth.json'), path.join(role, 'auth.json'));
  const stray = spawn('sleep', ['300'], { cwd: path.join(stand, 'mono'), detached: true, stdio: 'ignore' });
  const keep = path.join(dir, 'evidence'), result = await down({ stand, keep, settleMs: 0 });
  if (spawnSync('lsof', ['-v']).status !== null) assert.ok(result.leftovers.some(row => row.pid === stray.pid), 'a leftover process is reported');
  else stray.kill();
  assert.deepEqual([result.removed, result.alive, fs.existsSync(stand), standProcesses(stand)], [true, 0, false, []]);
  assert.equal(fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'), '{"owner":"login"}', 'the owner login survives');
  for (const name of ['CHECK.md', 'linear-state.json', 'gh-calls.jsonl', 'out/codex-args.jsonl', 'leftovers.json', 'evidence/verification/run.log']) assert.ok(fs.existsSync(path.join(keep, 'stand', name)), name);
  assert.deepEqual(fs.readdirSync(keep, { recursive: true }).filter(name => /auth\.json|codex-home|warm/.test(name)), [], 'no login in the evidence');
});

test('the build starts its own worker from the ready task and the attempt is retired by down', async t => {
  // Raised from a stand's own product copy, as in the full check of the stand's worker.
  const f = await raise(t, path.join((await raise(t)).stand, 'mono'));
  const started = spawnSync('bash', [f.start], { encoding: 'utf8' });
  // The fake codex never starts a thread: dispatch got as far as launching it with the stand's snapshot and config.
  const launched = path.join(f.stand, 'out/codex-args.jsonl');
  assert.ok(fs.existsSync(launched), started.stdout + started.stderr);
  const { cwd, args } = JSON.parse(fs.readFileSync(launched, 'utf8').split('\n')[0]);
  assert.equal(cwd, path.join(f.stand, 'mono/.worktrees', KEY));
  const { model } = JSON.parse(fs.readFileSync(path.join(pack, 'scripts/settings-defaults.json'), 'utf8')).models.roles['worker-default'].gpt;
  assert.ok(args.includes(`model="${model}"`), args.join(' '));
  const result = await down({ stand: f.stand });
  assert.deepEqual([result.leftovers, result.removed, result.alive], [[], true, 0]);
});

test('compare tells a broken build from its sandbox and from the stand', () => {
  const green = { exit: 0, passed: 1 }, red = { exit: 1, passed: 0 }, missing = { exit: 0, passed: 0 };
  assert.deepEqual([[red, red, red], [missing, missing, missing], [green, red, red], [green, green, red], [green, green, green]]
    .map(([plain, sandbox, stand]) => cause({ plain, sandbox, stand }).split(':')[0]), ['сборка', 'сборка', 'песочница', 'стенд', 'не повторилось']);
});

test('down removes only a folder made by up', async () => {
  await assert.rejects(down({ stand: copy }), /not a QA stand/);
  assert.ok(fs.existsSync(path.join(copy, 'VERSION')));
  await assert.rejects(up({ copy: dir, base: base }));
  assert.ok(!fs.existsSync(base) || !fs.readdirSync(base).length, 'a failed up leaves nothing');
});

test('progress settle names the missing flag in one line', () => {
  const result = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/qa.mjs'), 'progress', 'settle', '--root', '/x', '--issue', 'MONO-1', '--head', 'a'.repeat(40)],
    { encoding: 'utf8', env: { ...process.env, MONO_HOST: 'cli' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^\S*\s*progress settle: missing --config \(--config <product>\/\.agents\/mono-workflow\.config\.json\)\n$/);
});

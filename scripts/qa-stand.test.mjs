import './test-fixtures/orphan-guard.mjs';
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
const dir = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'mono-stand-'))), copy = path.join(dir, 'copy'), bin = path.join(dir, 'bin'), codexHome = path.join(dir, 'owner-codex'), base = path.join(dir, 'mqa'), ownerKeys = path.join(dir, 'owner/Library/Keychains');
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
for (const folder of [copy, bin, codexHome, ownerKeys]) fs.mkdirSync(folder, { recursive: true });
for (const name of ['.agents', '.claude-plugin', '.codex-plugin', 'scripts', 'skills', 'references', 'templates', 'agents', 'VERSION'])
  if (fs.existsSync(path.join(pack, name))) fs.cpSync(path.join(pack, name), path.join(copy, name), { recursive: true });
for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-qm', 'build']])
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: copy, stdio: 'ignore' });
fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"owner":"login"}');
fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\necho "home=${CODEX_HOME:-$HOME/.codex}"\n', { mode: 0o755 });
fs.writeFileSync(path.join(ownerKeys, 'login.keychain-db'), 'owner login');
fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh
[ "$1" = auth ] && { grep -q owner "$HOME/Library/Keychains/login.keychain-db" && echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit; }
echo "home=$HOME connectors=$ENABLE_CLAUDEAI_MCP_SERVERS config=\${CLAUDE_CONFIG_DIR-unset}"
`, { mode: 0o755 });
Object.assign(process.env, { HOME: path.join(dir, 'owner'), PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: codexHome, GH_TOKEN: 'owner' });

async function raise(t, from = copy, worker) {
  const result = await up({ copy: from, base, worker });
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
  // Deploy reads the PR's own files even when main has moved on, and compares their number with changed_files.
  const files = sh(stand, `echo строка > 'новый файл.md' && git rm -q VERSION && git add -A && git commit -qm files && git push -q origin HEAD:refs/heads/mono/x &&
    git switch -q main && git commit -q --allow-empty -m later && echo x > later.md && git add later.md && git commit -qm later && git push -q origin main && git switch -q mono/x &&
    gh api --paginate --slurp repos/qa-stand/mono/pulls/1/files && gh api repos/qa-stand/mono/pulls/1 --jq .changed_files`);
  assert.equal(files.status, 0, files.stderr);
  const [rows, count] = files.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([rows.flat().map(row => [row.filename, row.status]), count], [[['VERSION', 'removed'], ['новый файл.md', 'added']], 2]);
  assert.match(rows.flat()[1].patch, /^@@ .*\n\+строка$/);

  // Commands of the scenario never see the owner's home, login variables or Codex settings.
  const seen = sh(stand, 'echo "$HOME|$GH_TOKEN|${OPENAI_API_KEY-unset}|${MONO_HOUSEKEEP_BACKGROUND-unset}"; CODEX_HOME=' + codexHome + ' codex exec "две строки"', { MONO_HOUSEKEEP_BACKGROUND: '0', GH_TOKEN: 'owner', OPENAI_API_KEY: 'set after up' });
  assert.match(seen.stdout, new RegExp(`^${stand}/home\\|\\|unset\\|unset\n`));
  assert.ok(seen.stdout.includes(`home=${stand}/home/.codex`));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stand, 'out/codex-args.jsonl'), 'utf8')).args, ['exec', 'две строки']);
  assert.match(fs.readFileSync(path.join(stand, 'home/.codex/config.toml'), 'utf8'), /apps = false\nplugins = false/);

  const evidence = path.join(stand, 'home/.mono/evidence/mono-stand'), role = path.join(evidence, 'codex-home-code-review');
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
  const child = spawn('bash', [f.start], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] }), started = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => { started[name] += chunk; });
  await new Promise(resolve => child.on('close', resolve));
  // A closing terminal hangs up the whole group of the script; the watcher outlives it.
  const watchers = () => standProcesses(f.stand).filter(row => row.command.includes('watch-workers.mjs')).length;
  assert.equal(watchers(), 1);
  try { process.kill(-child.pid, 'SIGHUP'); } catch (error) { assert.equal(error.code, 'ESRCH'); }
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(watchers(), 1, 'the watcher survives the end of the terminal');
  // The fake codex never starts a thread: dispatch got as far as launching it with the stand's snapshot and config.
  const launched = path.join(f.stand, 'out/codex-args.jsonl');
  assert.ok(fs.existsSync(launched), started.stdout + started.stderr);
  const { cwd, args } = JSON.parse(fs.readFileSync(launched, 'utf8').split('\n')[0]);
  assert.equal(cwd, path.join(f.stand, 'mono/.worktrees', KEY));
  const { model, effort } = JSON.parse(fs.readFileSync(path.join(pack, 'scripts/settings-defaults.json'), 'utf8')).models.roles['worker-default'].gpt;
  if (model === 'gpt-latest') {
    assert.equal(args.some(arg => arg.startsWith('model=')), false, args.join(' '));
    assert.ok(args.includes(`model_reasoning_effort="${effort}"`), args.join(' '));
  } else {
    assert.ok(args.includes(`model="${model}"`), args.join(' '));
  }
  const result = await down({ stand: f.stand });
  assert.deepEqual([result.leftovers, result.removed, result.alive], [[], true, 0]);
});

test('a Claude worker starts with the login of the owner and only the Linear stub', async t => {
  await assert.rejects(up({ copy, base, worker: 'kimi' }), /--worker/);
  const f = await raise(t, copy, 'claude'), { stand } = f, read = file => JSON.parse(fs.readFileSync(path.join(stand, file), 'utf8'));
  assert.equal(f.login, true);
  assert.deepEqual(read('home/.claude/settings.json'), { disableClaudeAiConnectors: true, syncClaudeAiPlugins: false, syncClaudeAiSkills: false });
  assert.deepEqual(read('home/.claude.json').mcpServers, { linear: { type: 'http', url: `http://127.0.0.1:${read('data/port')}/mcp` } });
  assert.match(sh(stand, 'claude --print x', { CLAUDE_CONFIG_DIR: '/owner', ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }).stdout, new RegExp(`^home=${stand}/home connectors=false config=unset$`, 'm'));
  const started = spawnSync('bash', [f.start], { encoding: 'utf8' });
  const { args } = fs.readFileSync(path.join(stand, 'out/claude-args.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(row => row.args.includes('--session-id')) ?? assert.fail(started.stdout + started.stderr);
  // A build that already has a Claude worker keeps its own model.
  assert.equal(args[args.indexOf('--model') + 1], read('mono/.agents/mono.config.json').models.roles['worker-default'].model);
  assert.match(fs.readFileSync(f.check, 'utf8'), /Рабочий Linear.*mcp__claude_ai_/);
  const result = await down({ stand });
  assert.deepEqual([result.removed, result.alive, fs.readFileSync(path.join(ownerKeys, 'login.keychain-db'), 'utf8')], [true, 0, 'owner login']);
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

test('up stopped by a signal removes its folder and the Linear stub', { timeout: 300_000 }, async t => {
  // Once from outside while the product is being cloned, once from its own first pause: the stub is started, up waits for its port.
  for (const name of ['SIGTERM', 'SIGINT']) {
    const own = path.join(dir, `mqa-${name}`);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `const { up } = await import(${JSON.stringify(new URL('./qa-stand.mjs', import.meta.url).href)});
      ${name === 'SIGINT' ? "const timer = setInterval(() => { clearInterval(timer); process.kill(process.pid, 'SIGINT'); }, 1);" : ''}
      await up({ copy: ${JSON.stringify(copy)}, base: ${JSON.stringify(own)} }).then(() => console.log('raised'), error => { console.error(error.message); process.exitCode = 1; });`], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); for (const { pid } of standProcesses(own)) try { process.kill(pid, 'SIGKILL'); } catch {} });
    let output = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
    while (name === 'SIGTERM' && child.exitCode === null && !(fs.existsSync(own) && fs.readdirSync(own).some(stand => fs.existsSync(path.join(own, stand, 'mono'))))) await new Promise(resolve => setTimeout(resolve, 5));
    if (name === 'SIGTERM') child.kill(name);
    assert.deepEqual(await closed, { code: 1, signal: null }, output);
    assert.match(output, new RegExp(name));
    assert.deepEqual([fs.existsSync(own), standProcesses(own)], [false, []]);
  }
});

test('progress settle names the missing flag in one line', () => {
  const result = spawnSync(process.execPath, [path.join(pack, 'scripts/orchestrator/qa.mjs'), 'progress', 'settle', '--root', '/x', '--issue', 'MONO-1', '--head', 'a'.repeat(40)],
    { encoding: 'utf8', env: { ...process.env, MONO_HOST: 'cli' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^\S*\s*progress settle: missing --config \(--config <product>\/\.agents\/mono\.config\.json\)\n$/);
});

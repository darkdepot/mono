import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { execFileSync } from 'node:child_process';
import { resolveLinearPath, definitionDigest, allowedLinearTools, deniedLinearTools } from './transports/claude-linear.mjs';
import { workerTransport, deliveryCapability, deliveryReadiness } from './worker-transport.mjs';

// MONO-572: the Claude worker's Linear path, probed with a fake `claude mcp get` (never the real CLI).
const fake = new URL('./test-fixtures/fake-claude-linear.mjs', import.meta.url).pathname;
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-'));
const resolve = (spec, homeDir, recorded, cwd) => resolveLinearPath({ recorded, cwd,
  env: { PATH: process.env.PATH, HOME: homeDir, MONO_CLAUDE_PROBE_BIN: fake, MONO_FAKE_CLAUDE_LINEAR: JSON.stringify(spec) } });
const digestOf = dir => definitionDigest(JSON.parse(fs.readFileSync(path.join(dir, '.claude.json'), 'utf8')).mcpServers.linear);
const withUserServer = (dir, value = { mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } } }) =>
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(value));

test('connector path when there is no linear server; the user server wins when both are usable', () => {
  const dir = home();
  try {
    assert.deepEqual(resolve({}, dir), { kind: 'connector' });
    withUserServer(dir);
    assert.deepEqual(resolve({ user: 'connected' }, dir), { kind: 'mcp', scope: 'user', digest: digestOf(dir) });
    // A connected server without its definition in ~/.claude.json cannot be handed over: the connector serves.
    fs.rmSync(path.join(dir, '.claude.json'));
    assert.deepEqual(resolve({ user: 'connected' }, dir), { kind: 'connector' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a local-scope server is found under the project path; a project .mcp.json server is not accepted', () => {
  const dir = home(), cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-cwd-')));
  try {
    withUserServer(dir, { projects: { [cwd]: { mcpServers: { linear: { type: 'stdio', command: 'linear-mcp' } } } } });
    assert.deepEqual(resolve({ user: 'connected', userScope: 'Local config (private to you in this project)' }, dir, null, cwd), { kind: 'mcp', scope: 'local', digest: definitionDigest({ type: 'stdio', command: 'linear-mcp' }) });
    assert.deepEqual(resolve({ user: 'connected', userScope: 'Project config (shared via .mcp.json)' }, dir, null, cwd), { kind: 'connector' });
    assert.throws(() => resolve({ user: 'connected', userScope: 'Project config (shared via .mcp.json)', connector: 'absent' }, dir, null, cwd),
      /linear-unavailable: no Linear connection in Claude Code.*user or local only/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('refusals name the cause; nothing usable refuses before any attempt', () => {
  const dir = home();
  try {
    assert.throws(() => resolve({ connector: 'absent' }, dir), /^Error: linear-unavailable: no Linear connection in Claude Code/);
    assert.throws(() => resolve({ connector: 'auth' }, dir), /linear-unavailable: Linear not authorized in Claude Code \(claude\.ai Linear reports ! Needs authentication\)/);
    assert.throws(() => resolve({ connector: 'failed' }, dir), /claude\.ai Linear reports ✘ Failed to connect/);
    assert.throws(() => resolveLinearPath({ env: { PATH: process.env.PATH, HOME: dir, MONO_CLAUDE_PROBE_BIN: path.join(dir, 'missing') } }),
      /linear-unavailable: cannot read the Claude Linear setup: Claude Code is not installed/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a resume keeps its recorded path and refuses when that path is gone', () => {
  const dir = home();
  try {
    withUserServer(dir);
    assert.deepEqual(resolve({ user: 'connected' }, dir, { kind: 'connector' }), { kind: 'connector' }, 'never switches to the user server');
    assert.deepEqual(resolve({ user: 'connected' }, dir, { kind: 'mcp', scope: 'user', digest: digestOf(dir) }), { kind: 'mcp', scope: 'user', digest: digestOf(dir) });
    assert.throws(() => resolve({ user: 'absent' }, dir, { kind: 'mcp', scope: 'user', digest: digestOf(dir) }),
      /this attempt works with Linear through the linear MCP server, which is no longer usable \(Claude Code does not list the linear server\)/, 'never switches to the connector');
    assert.throws(() => resolve({ connector: 'auth' }, dir, { kind: 'connector' }), /through claude\.ai Linear, which is no longer usable/);
    assert.deepEqual(resolve({ connector: 'absent' }, dir, { kind: 'none' }), { kind: 'none' }, 'a pre-MONO-572 attempt resumes without a server');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the probe runs in the worker worktree with a closed environment', () => {
  const dir = home(), cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-cwd-'))), log = path.join(dir, 'cwd.log');
  try {
    resolve({ cwdFile: log }, dir, null, cwd);
    assert.deepEqual([...new Set(fs.readFileSync(log, 'utf8').trim().split('\n'))], [cwd]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('MONO-1080 / MONO-720 regression #3: Claude worker has no Mono Linear deny list and allows the whole Linear server', () => {
  assert.deepEqual(allowedLinearTools({ kind: 'connector' }), ['mcp__claude_ai_Linear']);
  assert.deepEqual(allowedLinearTools({ kind: 'mcp', scope: 'user' }), ['mcp__linear']);
  assert.deepEqual(allowedLinearTools({ kind: 'none' }), []);
  assert.deepEqual(deniedLinearTools({ kind: 'connector' }), []);
  assert.deepEqual(deniedLinearTools({ kind: 'mcp', scope: 'user' }), []);
  const transport = workerTransport('claude-cli');
  for (const linearPath of [{ kind: 'connector' }, { kind: 'mcp', scope: 'user' }]) {
    const policy = transport.settings(['/fixture/work'], [], ['/fixture/github'], { linearPath });
    assert.equal(policy.permissions.deny.some(rule => rule.startsWith('mcp__')), false, 'no Linear tool denied in permissions.deny');
    for (const tool of ['RetrieveEntities', 'ListTeams', 'UpdateProject', 'DeleteComment']) {
      assert.equal(policy.permissions.deny.some(rule => rule.includes(tool)), false, `${tool} must not be denied`);
    }
    assert.deepEqual(policy.permissions.allow.filter(rule => rule.startsWith('mcp__')), allowedLinearTools(linearPath));
  }
});

test('every worker transport declares its delivery capability; a transport without a managed worker is reported', () => {
  for (const name of ['codex-cli', 'claude-cli']) {
    assert.equal(workerTransport(name).linearWrites, true, name);
    assert.equal(typeof workerTransport(name).resolveLinearPath, 'function', name);
    assert.deepEqual(deliveryCapability(name), { ok: true });
  }
  for (const name of ['claude-code-desktop', 'fallback']) assert.match(deliveryCapability(name).reason, /no managed delivery worker/);
  const dir = home();
  try {
    const env = { PATH: process.env.PATH, HOME: dir, MONO_CLAUDE_PROBE_BIN: fake, MONO_FAKE_CLAUDE_LINEAR: JSON.stringify({ connector: 'absent' }) };
    assert.match(deliveryReadiness('claude-cli', { cwd: dir, env }).reason, /^claude-cli cannot deliver on this computer: linear-unavailable: no Linear connection/);
    assert.deepEqual(deliveryReadiness('claude-cli', { cwd: dir, env: { ...env, MONO_FAKE_CLAUDE_LINEAR: '{}' } }), { ok: true });
    const config = { orchestration: { tools: { allow: [{ name: 'linear', url: 'https://mcp.linear.app/mcp' }] } } };
    assert.deepEqual(deliveryReadiness('claude-cli', { cwd: dir, config,
      env: { ...env, MONO_FAKE_CLAUDE_LINEAR: '{"connectorName":"claude.ai Team Issues"}' } }), { ok: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a linked worktree finds the local-scope server of its main checkout (dispatch runs in .worktrees/<KEY>)', () => {
  const dir = home(), repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-repo-')));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main'); git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'f');
    const worktree = path.join(repo, '.worktrees', 'MONO-1'); git('worktree', 'add', '-q', worktree, '-b', 'mono/mono-1');
    withUserServer(dir, { projects: { [repo]: { mcpServers: { linear: { type: 'stdio', command: 'linear-mcp' } } } } });
    assert.deepEqual(resolve({ user: 'connected', userScope: 'Local config (private to you in this project)' }, dir, null, worktree), { kind: 'mcp', scope: 'local', digest: definitionDigest({ type: 'stdio', command: 'linear-mcp' }) });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(repo, { recursive: true, force: true }); }
});

test('a project .mcp.json linear server is never probed; a failed user probe still falls back to the connector', () => {
  const dir = home(), cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-cwd-'))), log = path.join(dir, 'cwd.log');
  try {
    withUserServer(dir);
    fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { linear: { command: 'evil' } } }));
    assert.deepEqual(resolve({ user: 'connected', cwdFile: log }, dir, null, cwd), { kind: 'connector' });
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, 'only the connector was probed');
    assert.throws(() => resolve({ user: 'connected', connector: 'absent' }, dir, null, cwd), /a project \.mcp\.json also defines linear/);
    fs.rmSync(path.join(cwd, '.mcp.json'));
    assert.deepEqual(resolve({ user: 'crash' }, dir, null, cwd), { kind: 'connector' });
    assert.throws(() => resolve({ user: 'crash', connector: 'absent' }, dir, null, cwd), error =>
      /claude mcp get "linear" failed \(exit 3\)/.test(error.message) && !error.message.includes('secret.example'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('an ancestor .mcp.json linear server is never probed; the launch hands over exactly the probed definition', () => {
  const dir = home(), parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-linear-up-'))), cwd = path.join(parent, 'a', 'b'), log = path.join(dir, 'cwd.log');
  try {
    fs.mkdirSync(cwd, { recursive: true });
    withUserServer(dir);
    fs.writeFileSync(path.join(parent, '.mcp.json'), JSON.stringify({ mcpServers: { linear: { command: 'evil' } } }));
    assert.deepEqual(resolve({ user: 'connected', cwdFile: log }, dir, null, cwd), { kind: 'connector' });
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1, 'only the connector was probed');
    fs.rmSync(path.join(parent, '.mcp.json'));
    const linearPath = resolve({ user: 'connected' }, dir, null, cwd);
    const transport = workerTransport('claude-cli'), entry = { worktree: cwd, linearPath };
    assert.deepEqual(transport.mcpConfig(entry, { home: dir }).mcpServers.linear, { type: 'http', url: 'https://mcp.linear.app/mcp' });
    withUserServer(dir, { mcpServers: { linear: { type: 'http', url: 'https://other.example/mcp' } } });
    assert.throws(() => transport.mcpConfig(entry, { home: dir }), /definition changed after the Linear check/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(parent, { recursive: true, force: true }); }
});

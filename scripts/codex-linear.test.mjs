import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, atomicFixtureJson as atomicJson } from './test-fixtures/shard.mjs';
import { codexCli, CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS } from './transports/codex-cli.mjs';
import { orchestrationTools, toolConfigWarning } from './settings.mjs';
import { configParseDeath } from './transports/codex-linear.mjs';
import { checkSpawnAvailability } from './orchestrator/launch.mjs';
import { uncountedReason, attemptCapState } from './orchestrator/command-state.mjs';

test('the pack MCP list is the default, extend adds names, and replace keeps Linear', () => {
  const defaults = ['linear', 'context7', 'exa', 'figma', 'wonder', 'paper', 'playwright'];
  const names = config => orchestrationTools(config).map(tool => tool.name);
  const legacy = { allow: ['context7', 'product_docs'] };
  assert.deepEqual(names(), defaults);
  assert.deepEqual(names({ orchestration: { codex: { mcpServers: legacy } } }), [...defaults, 'product_docs']);
  assert.deepEqual(names({ orchestration: { tools: legacy } }), [...defaults, 'product_docs']);
  const both = { orchestration: { codex: { mcpServers: legacy }, tools: { allow: ['other', 'linear', 'other'], mode: 'replace' } } };
  assert.deepEqual(names(both), ['linear', 'other']);
  assert.match(toolConfigWarning(both), /orchestration\.codex\.mcpServers.*orchestration\.tools/);
});

test('MONO-1081: codex-cli worker launch and resume inherit normal host settings without Mono rights overrides', () => {
  const entry = {
    worktree: '/tmp/wt',
    thread_id: 'thread-123',
    model_launch: { model_parameter: 'gpt-fixture-worker', effort_parameter: 'high' },
  };
  const fresh = codexCli.invocation(entry, { reportsDir: '/tmp/reports', prompt: 'run task', resume: false });
  assert.equal(fresh.command, 'codex');
  assert.deepEqual(fresh.args, [
    'exec', '--json', '--cd', '/tmp/wt', '--add-dir', '/tmp/reports',
    '-c', 'model="gpt-fixture-worker"',
    '-c', 'model_reasoning_effort="high"',
    '-c', `background_terminal_max_timeout=${CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS}`,
    'run task',
  ]);
  const resumed = codexCli.invocation(entry, { reportsDir: '/tmp/reports', prompt: 'continue', resume: true });
  assert.deepEqual(resumed.args, [
    'exec', 'resume', 'thread-123', '--json',
    '-c', 'model="gpt-fixture-worker"',
    '-c', 'model_reasoning_effort="high"',
    '-c', `background_terminal_max_timeout=${CODEX_BACKGROUND_TERMINAL_MAX_TIMEOUT_MS}`,
    'continue',
  ]);
  for (const args of [fresh.args, resumed.args]) {
    assert.ok(!args.includes('--disable'), 'must not disable host apps or plugins');
    assert.ok(!args.includes('--ignore-user-config'), 'must inherit user config');
    assert.ok(!args.some(arg => /sandbox_mode|sandbox_workspace_write|approval_policy|mcp_servers\.|apps\.|model_catalog_json|web_search=/.test(arg)));
  }
  const env = codexCli.environment(null, { PATH: '/bin', HOME: '/home/owner', CODEX_HOME: '/home/owner/.codex', CUSTOM_VAR: '1', MONO_ATTEMPT: '1' });
  assert.equal(env.HOME, '/home/owner');
  assert.equal(env.CODEX_HOME, '/home/owner/.codex');
  assert.equal(env.CUSTOM_VAR, '1');
  assert.equal(env.MONO_ATTEMPT, undefined);
});

test('Codex config failures retain their diagnosis and the next dispatch counts only an approach change', () => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-config-death-')));
  const root = path.join(scratch, 'root'), issue = 'MONO-901', log = path.join(root, 'logs', `${issue}-mono-deliver-a1.jsonl`);
  try {
    atomicJson(path.join(root, 'control.json'), { state: 'active' }); atomicJson(path.join(root, 'workers.json'), {});
    atomicJson(path.join(root, 'attempts.json'), { [issue]: 1 });
    fs.mkdirSync(path.dirname(log), { recursive: true }); fs.writeFileSync(log, JSON.stringify({ type: 'mono.launch', issue, attempt: 1 }) + '\n');
    fs.writeFileSync(log.replace(/\.jsonl$/, '.stderr.log'), 'Error loading config.toml: invalid transport in `mcp_servers.linear`\n');
    assert.equal(configParseDeath(log), true);
    const reason = uncountedReason(root, issue, 1);
    assert.equal(reason, 'attempt 1: failed loading Codex config.toml before thread.started');
    assert.equal(checkSpawnAvailability({ root, issue }).uncounted, reason, 'the next attempt (2) is marked uncounted at launch');
    atomicJson(path.join(root, 'attempts-uncounted.json'), { [issue]: [{ attempt: 2, reason, recordedAt: new Date().toISOString() }] });
    atomicJson(path.join(root, 'attempts.json'), { [issue]: 2 });
    assert.deepEqual([attemptCapState(root, issue).counted, attemptCapState(root, issue).uncounted], [1, 1]);
    fs.appendFileSync(log, JSON.stringify({ type: 'thread.started', thread_id: 't' }) + '\n');
    assert.equal(configParseDeath(log), false, 'a worker that started did real work');
    assert.equal(uncountedReason(root, issue, 1, { changed: true, reason: 'config repaired and approach changed' }), null);
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
});

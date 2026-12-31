import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import './fixtures/terminal-ancestry.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { prepareAgentLaunch, runHelper } from './agent-launch.mjs';
import { buildPublicMcpConfig, claudeCli, quarantineEnvironment, validateQuarantineInit } from './transports/claude-cli.mjs';
import { redactError, redactSecrets } from './runtime.mjs';
import { CONFIG_FILE } from './settings.mjs';

const terminal = new URL('./fixtures/terminal-ancestry.mjs', import.meta.url).href;
const launcher = path.join(import.meta.dirname, 'agent-launch.mjs');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-web-quarantine-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  return { dir, write };
}

test('MONO-1455: public MCP config covers keyless, EXA_API_KEY, and NIA_API_KEY variants', () => {
  const base = buildPublicMcpConfig({});
  assert.deepEqual(base.mcpServers, {
    exa: { type: 'http', url: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa' },
    deepwiki: { type: 'http', url: 'https://mcp.deepwiki.com/mcp' },
    grep: { type: 'http', url: 'https://mcp.grep.app' },
    context7: { type: 'http', url: 'https://mcp.context7.com/mcp' },
  });
  const withExa = buildPublicMcpConfig({ EXA_API_KEY: 'exa-fake-key-1234' });
  assert.deepEqual(Object.keys(withExa.mcpServers), ['exa', 'deepwiki', 'grep', 'context7']);
  assert.deepEqual(withExa.mcpServers.exa, {
    type: 'http',
    url: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_tools',
    headers: { 'x-api-key': 'exa-fake-key-1234' },
  });
  const withBoth = buildPublicMcpConfig({ EXA_API_KEY: 'exa-fake-1', NIA_API_KEY: 'nia-fake-2' });
  assert.deepEqual(Object.keys(withBoth.mcpServers), ['exa', 'deepwiki', 'grep', 'context7', 'nia']);
  assert.deepEqual(withBoth.mcpServers.nia, {
    type: 'http', url: 'https://apigcp.trynia.ai/mcp', headers: { Authorization: 'Bearer nia-fake-2' },
  });
});

test('MONO-1455: quarantine environment keeps minimal auth vars for both profiles and strips secrets', () => {
  const source = {
    PATH: '/usr/bin:/bin', HOME: '/Users/example', USER: 'example', LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: '/Users/example/.claude-alt',
    GITHUB_TOKEN: 'ghp_secret1234567890123456', GH_TOKEN: 'ghp_secret9876543210987654',
    GH_CONFIG_DIR: '/Users/example/.config/gh', LINEAR_API_KEY: 'lin_api_secret1234567890',
    ANTHROPIC_API_KEY: 'sk-ant-secret1234567890', OPENAI_API_KEY: 'sk-openai-secret123456',
    EXA_API_KEY: 'exa-fake-key-9999', NIA_API_KEY: 'nia-fake-key-8888',
    MONO_ATTEMPT: '1', MONO_BOUND_PACK_ROOT: '/private/pack', CUSTOM_TOKEN: 'custom-secret',
  };
  assert.deepEqual(quarantineEnvironment(source, { tmpDir: '/tmp/q-tmp' }), {
    PATH: '/usr/bin:/bin', HOME: '/Users/example', USER: 'example', LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: '/Users/example/.claude-alt', TMPDIR: '/tmp/q-tmp', TMP: '/tmp/q-tmp', TEMP: '/tmp/q-tmp',
  });
  const def = quarantineEnvironment({ PATH: '/usr/bin', HOME: '/Users/example', GH_TOKEN: 'secret' }, { tmpDir: '/tmp/q-2' });
  assert.deepEqual([Object.hasOwn(def, 'CLAUDE_CONFIG_DIR'), Object.hasOwn(def, 'GH_TOKEN')], [false, false]);

  const inv = claudeCli.invocation(
    { thread_id: '11111111-1111-4111-8111-111111111111', packRoot: '/private/pack', model_launch: { model_parameter: 'sonnet', effort_parameter: 'medium' } },
    { prompt: 'public question', quarantine: { mcpConfigPath: '/tmp/q/public-mcp.json' } },
  );
  assert.deepEqual(
    [inv.args.includes('--plugin-dir'), inv.args.includes('--add-dir'), inv.args.includes('--strict-mcp-config'),
      inv.args.includes('--disable-slash-commands'), inv.args.includes('--no-session-persistence'),
      inv.args[inv.args.indexOf('--tools') + 1], inv.args[inv.args.indexOf('--mcp-config') + 1], inv.args[inv.args.indexOf('--setting-sources') + 1]],
    [false, false, true, true, true, 'WebSearch,WebFetch', '/tmp/q/public-mcp.json', ''],
  );
});

test('MONO-1455: system.init whitelist rejects extra tools or servers and allows unavailable public MCPs', () => {
  const baseServers = new Set(['exa', 'deepwiki', 'grep', 'context7']);
  const okInit = {
    type: 'system', subtype: 'init',
    tools: ['WebFetch', 'WebSearch', 'mcp__exa__web_search_exa', 'mcp__deepwiki__ask_wiki_question', 'mcp__grep__searchGitHub', 'mcp__context7__query-docs'],
    mcp_servers: ['exa', 'deepwiki', 'grep', 'context7'].map(name => ({ name, status: 'connected' })),
  };
  assert.deepEqual(validateQuarantineInit(okInit, baseServers).unavailableMcp, []);

  const partial = validateQuarantineInit({
    ...okInit, tools: ['WebFetch', 'WebSearch', 'mcp__grep__searchGitHub'],
    mcp_servers: [{ name: 'exa', status: 'failed' }, { name: 'deepwiki', status: 'needs-auth' }, { name: 'grep', status: 'connected' }],
  }, baseServers);
  assert.equal(partial.ok, true);
  assert.deepEqual(partial.unavailableMcp, [{ name: 'exa', status: 'failed' }, { name: 'deepwiki', status: 'needs-auth' }, { name: 'context7', status: 'missing' }]);

  for (const badTool of ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent', 'ToolSearch', 'mcp__linear__RetrieveEntities', 'mcp__nia__search']) {
    const res = validateQuarantineInit({ ...okInit, tools: [...okInit.tools, badTool] }, baseServers);
    assert.ok(!res.ok && res.reason.includes(badTool), badTool);
  }
  for (const badServer of [{ name: 'linear', status: 'connected' }, { name: 'github', status: 'failed' }, { name: 'nia', status: 'connected' }]) {
    const res = validateQuarantineInit({ ...okInit, mcp_servers: [...okInit.mcp_servers, badServer] }, baseServers);
    assert.ok(!res.ok && res.reason.includes(badServer.name), badServer.name);
  }
  assert.equal(validateQuarantineInit({ ...okInit, tools: [...okInit.tools, 'mcp__nia__search'], mcp_servers: [...okInit.mcp_servers, { name: 'nia', status: 'connected' }] },
    new Set([...baseServers, 'nia'])).ok, true);
  assert.equal(validateQuarantineInit({ type: 'system', subtype: 'init' }, baseServers).ok, false);
});

test('MONO-1455: web-scout routes to quarantined claude-cli on every host and never falls back', async t => {
  const f = workspace(t);
  const gptCfg = f.write(CONFIG_FILE, { models: { roles: { scout: { engine: 'codex', model: 'gpt-latest', effort: 'low' } } } });
  for (const host of ['claude-code', 'codex', 'antigravity']) {
    for (const extra of [{}, { file: gptCfg }, { delegated: true, name: 'mono:web-scout' }]) {
      const prep = await prepareAgentLaunch({ role: 'scout', kind: 'web', host, ...extra });
      assert.deepEqual([prep.engine, prep.mode, prep.quarantine], ['claude', 'claude-cli', true], `${host} ${JSON.stringify(extra)}`);
    }
  }
  assert.equal((await prepareAgentLaunch({ role: 'scout', kind: 'code', host: 'claude-code', name: 'mono:code-scout' })).mode, 'claude-agent');
  assert.equal((await prepareAgentLaunch({ role: 'scout', kind: 'linear', host: 'codex', file: gptCfg })).mode, 'codex-agent');
});

test('MONO-1455: end-to-end quarantine launch, redaction, partial MCP, whitelist kill, missing CLI, logout, timeout, and SIGTERM cleanup', async t => {
  const f = workspace(t);
  const observed = path.join(f.dir, 'observed.json'), grandPidFile = path.join(f.dir, 'grand.pid'), readyFile = path.join(f.dir, 'ready');
  const modeFile = f.write('mode', 'ok'), binDir = path.join(f.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), { spawn } = require('node:child_process');
const args = process.argv.slice(2), input = fs.readFileSync(0, 'utf8'), mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null, mcpPath = value('--mcp-config');
const mcpJson = mcpPath ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null;
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
  args, input, cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()),
  mcpPath, mcpMode: mcpPath ? (fs.statSync(mcpPath).mode & 0o777) : null, mcpJson,
  envKeys: Object.keys(process.env).sort(), configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
}));
if (mode === 'logout') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
const session = value('--session-id'), model = mode === 'wrong-model' ? 'wrong-model' : 'claude-sonnet-fixture';
const names = Object.keys(mcpJson?.mcpServers ?? {});
const mcp_servers = names.map(name => ({ name, status: mode === 'partial-mcp' && name === 'exa' ? 'failed' : 'connected' }));
const tools = ['WebFetch', 'WebSearch', ...names.filter(n => !(mode === 'partial-mcp' && n === 'exa')).map(n => 'mcp__' + n + '__tool')];
if (mode === 'bad-tool') tools.push('Bash');
if (mode === 'bad-server') mcp_servers.push({ name: 'linear', status: 'connected' });
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools, mcp_servers }));
if (mode === 'bad-tool' || mode === 'bad-server' || mode === 'hang') {
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(${JSON.stringify(grandPidFile)}, String(g.pid)); g.unref(); fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');
  setInterval(() => {}, 1000); return;
}
const leak = [mcpJson?.mcpServers?.exa?.headers?.['x-api-key'], mcpJson?.mcpServers?.nia?.headers?.Authorization?.replace(/^Bearer /, '')]
  .filter(Boolean).flatMap(s => [s, Buffer.from(s).toString('base64'), encodeURIComponent(s)]).join(' ');
console.error('mcp debug ' + leak);
console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'public fact ' + leak }));
`, { mode: 0o700 });

  const exaKey = 'exa_fake_key_ABC+123/=', niaKey = 'nia_fake_key_XYZ+456/=';
  const prompt = f.write('prompt.md', 'Найди дату выхода RFC 9110.');
  const baseEnv = {
    ...process.env, PATH: binDir + path.delimiter + process.env.PATH,
    CLAUDE_CONFIG_DIR: path.join(f.dir, 'profile-2'),
    GITHUB_TOKEN: 'ghp_privateTokenDoNotLeak12345', GH_TOKEN: 'ghp_privateTokenDoNotLeak67890',
    EXA_API_KEY: exaKey, NIA_API_KEY: niaKey,
  };
  let seq = 0;
  const runCli = (host = 'codex', env = baseEnv) => {
    const log = path.join(f.dir, `run-${++seq}.jsonl`);
    return { log, ...spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', host, '--prompt', prompt, '--log', log],
      { env, encoding: 'utf8', timeout: 30_000 }) };
  };
  const assertTempGone = seen => {
    assert.equal(fs.existsSync(seen.mcpPath), false);
    assert.equal(fs.existsSync(path.dirname(seen.mcpPath)), false);
  };

  // 1. Happy path with both keys, redaction, empty cwd, 0o600 temp file, and cleanup.
  const okRun = runCli('codex');
  assert.equal(okRun.status, 0, okRun.stderr);
  const parsed = JSON.parse(okRun.stdout);
  assert.deepEqual([parsed.quarantine, parsed.unavailableMcp, parsed.model], [true, [], 'claude-sonnet-fixture']);
  const seen = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.deepEqual([seen.cwdEntries, seen.mcpMode, path.dirname(seen.mcpPath), seen.configDir], [[], 0o600, path.dirname(seen.cwd), baseEnv.CLAUDE_CONFIG_DIR]);
  assertTempGone(seen);
  for (const dropped of ['GITHUB_TOKEN', 'GH_TOKEN', 'EXA_API_KEY', 'NIA_API_KEY', 'MONO_BOUND_PACK_ROOT']) assert.equal(seen.envKeys.includes(dropped), false, dropped);
  const logText = fs.readFileSync(okRun.log, 'utf8');
  for (const secret of [exaKey, niaKey]) {
    assert.equal(seen.args.join(' ').includes(secret), false);
    for (const form of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      assert.equal(logText.includes(form), false);
      assert.equal(parsed.result.includes(form), false);
    }
  }
  assert.equal(redactSecrets(`x-api-key=${exaKey}`, { EXA_API_KEY: exaKey }), 'x-api-key=[REDACTED]');
  const prevExa = process.env.EXA_API_KEY, prevNia = process.env.NIA_API_KEY;
  process.env.EXA_API_KEY = exaKey; process.env.NIA_API_KEY = niaKey;
  try { assert.equal(redactError(`err ${exaKey} ${niaKey}`), 'err [REDACTED] [REDACTED]'); }
  finally {
    if (prevExa === undefined) delete process.env.EXA_API_KEY; else process.env.EXA_API_KEY = prevExa;
    if (prevNia === undefined) delete process.env.NIA_API_KEY; else process.env.NIA_API_KEY = prevNia;
  }

  // 2. Partial public MCP unavailability succeeds and reports unavailableMcp.
  f.write('mode', 'partial-mcp');
  const partial = runCli('antigravity');
  assert.equal(partial.status, 0, partial.stderr);
  assert.deepEqual(JSON.parse(partial.stdout).unavailableMcp, [{ name: 'exa', status: 'failed' }]);

  // 3. Whitelist violations abort immediately and clean up temp dir + child group.
  for (const [mode, expected] of [['bad-tool', /инструменты вне белого списка: Bash/], ['bad-server', /MCP-серверы вне белого списка: linear/]]) {
    f.write('mode', mode); fs.rmSync(grandPidFile, { force: true });
    const bad = runCli('claude-code');
    assert.deepEqual([bad.status, bad.stdout], [1, '']);
    assert.match(bad.stderr, expected);
    assertTempGone(JSON.parse(fs.readFileSync(observed, 'utf8')));
    if (fs.existsSync(grandPidFile)) assert.throws(() => process.kill(Number(fs.readFileSync(grandPidFile, 'utf8').trim()), 0), { code: 'ESRCH' });
  }

  // 4. Wrong model, missing CLI, and logged-out CLI fail explicitly without fallback.
  f.write('mode', 'wrong-model');
  assert.match(runCli('claude-code').stderr, /ответила другая модель: wrong-model/);
  const noClaude = runCli('codex', { ...baseEnv, PATH: path.dirname(process.execPath) });
  assert.equal(noClaude.status, 1);
  assert.match(noClaude.stderr, /карантин web-scout недоступен: не найден Claude CLI \(ENOENT\); откат в обычную сессию запрещён/);
  f.write('mode', 'logout');
  const loggedOut = runCli('codex');
  assert.equal(loggedOut.status, 1);
  assert.match(loggedOut.stderr, /карантин web-scout недоступен: нет входа в Claude Code; откат в обычную сессию запрещён/);
  assertTempGone(JSON.parse(fs.readFileSync(observed, 'utf8')));

  // 5. Timeout and external SIGTERM kill process group and clean up temp dir.
  f.write('mode', 'hang'); fs.rmSync(readyFile, { force: true }); fs.rmSync(grandPidFile, { force: true });
  await assert.rejects(runHelper({ role: 'scout', kind: 'web', host: 'codex', prompt, log: path.join(f.dir, 'timeout.jsonl') }, { timeoutMs: 350, sourceEnv: baseEnv }),
    /карантин web-scout остановлен по таймауту/);
  assertTempGone(JSON.parse(fs.readFileSync(observed, 'utf8')));
  if (fs.existsSync(grandPidFile)) assert.throws(() => process.kill(Number(fs.readFileSync(grandPidFile, 'utf8').trim()), 0), { code: 'ESRCH' });

  fs.rmSync(readyFile, { force: true }); fs.rmSync(grandPidFile, { force: true });
  const proc = spawn(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'codex', '--prompt', prompt, '--log', path.join(f.dir, 'sigterm.jsonl')],
    { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', d => { stderr += d; });
  while (!fs.existsSync(readyFile)) await new Promise(r => setTimeout(r, 20));
  const sigSeen = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.equal(fs.existsSync(sigSeen.mcpPath), true);
  const gpid = Number(fs.readFileSync(grandPidFile, 'utf8').trim());
  const exited = new Promise(resolve => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  assert.equal(await exited, 1);
  assert.match(stderr, /остановлен сигналом SIGTERM/);
  assertTempGone(sigSeen);
  assert.throws(() => process.kill(gpid, 0), { code: 'ESRCH' });
});

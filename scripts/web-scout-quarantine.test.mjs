import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import './fixtures/terminal-ancestry.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './test-fixtures/shard.mjs';
import { cleanupStaleWebScoutDirs, prepareAgentLaunch, runHelper } from './agent-launch.mjs';
import { buildPublicMcpConfig, cliProgramSpecs, quarantineEnvironment, validateQuarantineInit } from './web-scout-quarantine.mjs';
const claudeCli = cliProgramSpecs.claude;
import { processStart, processStartEpoch, redactError, redactSecrets } from './runtime.mjs';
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

test('MONO-1455 / MONO-1497: public MCP config covers keyless, EXA_API_KEY, and GITHITS_API_TOKEN variants', () => {
  const base = buildPublicMcpConfig({});
  assert.deepEqual(base.mcpServers, {
    exa: { type: 'http', url: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa' },
    deepwiki: { type: 'http', url: 'https://mcp.deepwiki.com/mcp' },
    grep: { type: 'http', url: 'https://mcp.grep.app' },
    context7: { type: 'http', url: 'https://mcp.context7.com/mcp' },
  });
  assert.deepEqual(Object.keys(buildPublicMcpConfig({ GITHITS_API_TOKEN: '  \n\t ' }).mcpServers), ['exa', 'deepwiki', 'grep', 'context7']);
  const withExa = buildPublicMcpConfig({ EXA_API_KEY: 'exa-fake-key-1234' });
  assert.deepEqual(Object.keys(withExa.mcpServers), ['exa', 'deepwiki', 'grep', 'context7']);
  assert.deepEqual(withExa.mcpServers.exa, {
    type: 'http',
    url: 'https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa,web_search_advanced_exa,agent_tools',
    headers: { 'x-api-key': 'exa-fake-key-1234' },
  });
  const withBoth = buildPublicMcpConfig({ EXA_API_KEY: 'exa-fake-1', GITHITS_API_TOKEN: ' sk-githits-fake-2\n' });
  assert.deepEqual(Object.keys(withBoth.mcpServers), ['exa', 'deepwiki', 'grep', 'context7', 'githits']);
  assert.deepEqual(withBoth.mcpServers.githits, {
    type: 'http', url: 'https://mcp.githits.com', headers: { Authorization: 'Bearer sk-githits-fake-2' },
  });
});

test('MONO-1455: quarantine environment keeps Claude auth, provider mapping, proxy vars and strips foreign secrets', () => {
  const source = {
    PATH: '/usr/bin:/bin', HOME: '/Users/example', USER: 'example', LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: '/Users/example/.claude-alt',
    ANTHROPIC_API_KEY: 'sk-ant-secret1234567890', ANTHROPIC_AUTH_TOKEN: 'tok-ant-1234',
    ANTHROPIC_BASE_URL: 'https://api.example.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok-1234',
    HTTPS_PROXY: 'http://alice:proxyPass123@proxy.example.invalid:8080', http_proxy: 'http://proxy.example.invalid:3128',
    NO_PROXY: 'localhost,127.0.0.1', no_proxy: '.local',
    GITHUB_TOKEN: 'ghp_secret1234567890123456', GH_TOKEN: 'ghp_secret9876543210987654',
    GH_CONFIG_DIR: '/Users/example/.config/gh', LINEAR_API_KEY: 'lin_api_secret1234567890',
    OPENAI_API_KEY: 'sk-openai-secret123456', EXA_API_KEY: 'exa-fake-key-9999', GITHITS_API_TOKEN: 'sk-githits-fake-key-8888',
    MONO_ATTEMPT: '1', MONO_BOUND_PACK_ROOT: '/private/pack', CUSTOM_TOKEN: 'custom-secret',
  };
  assert.deepEqual(quarantineEnvironment(null, source, { tmpDir: '/tmp/q-tmp' }), {
    DISABLE_AUTOUPDATER: '1',
    PATH: '/usr/bin:/bin', HOME: '/Users/example', USER: 'example', LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: '/Users/example/.claude-alt',
    ANTHROPIC_API_KEY: 'sk-ant-secret1234567890', ANTHROPIC_AUTH_TOKEN: 'tok-ant-1234',
    ANTHROPIC_BASE_URL: 'https://api.example.invalid', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok-1234',
    HTTPS_PROXY: 'http://alice:proxyPass123@proxy.example.invalid:8080', http_proxy: 'http://proxy.example.invalid:3128',
    NO_PROXY: 'localhost,127.0.0.1', no_proxy: '.local',
    TMPDIR: '/tmp/q-tmp', TMP: '/tmp/q-tmp', TEMP: '/tmp/q-tmp',
  });
  assert.equal(quarantineEnvironment(null, { PATH: '/usr/bin', DISABLE_AUTOUPDATER: '0' }).DISABLE_AUTOUPDATER, '1');
  const oauthOnly = quarantineEnvironment(null, { PATH: '/usr/bin', HOME: '/Users/example', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-only-9999', GH_TOKEN: 'secret' }, { tmpDir: '/tmp/q-2' });
  assert.deepEqual([oauthOnly.CLAUDE_CODE_OAUTH_TOKEN, Object.hasOwn(oauthOnly, 'CLAUDE_CONFIG_DIR'), Object.hasOwn(oauthOnly, 'GH_TOKEN')], ['oauth-only-9999', false, false]);
  const providerEnv = quarantineEnvironment(
    { engine: 'claude', provider: { id: 'custom', endpoint: 'https://gw.example.invalid/v1' }, credentialEnv: 'CUSTOM_CLAUDE_KEY' },
    { PATH: '/usr/bin', HOME: '/Users/example', ANTHROPIC_API_KEY: 'stale-key', CUSTOM_CLAUDE_KEY: 'provider-tok-777', GH_TOKEN: 'secret' },
    { tmpDir: '/tmp/q-3' },
  );
  assert.deepEqual([providerEnv.ANTHROPIC_AUTH_TOKEN, providerEnv.ANTHROPIC_BASE_URL, Object.hasOwn(providerEnv, 'ANTHROPIC_API_KEY'), Object.hasOwn(providerEnv, 'CUSTOM_CLAUDE_KEY')],
    ['provider-tok-777', 'https://gw.example.invalid/v1', false, false]);

  const inv = claudeCli.invocation(
    { thread_id: '11111111-1111-4111-8111-111111111111', packRoot: '/private/pack', model_launch: { model_parameter: 'opus', effort_parameter: 'high' } },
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

  for (const badTool of ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent', 'ToolSearch', 'mcp__linear__RetrieveEntities', 'mcp__githits__read']) {
    const res = validateQuarantineInit({ ...okInit, tools: [...okInit.tools, badTool] }, baseServers);
    assert.ok(!res.ok && res.reason.includes(badTool), badTool);
  }
  for (const badServer of [{ name: 'linear', status: 'connected' }, { name: 'github', status: 'failed' }, { name: 'githits', status: 'connected' }]) {
    const res = validateQuarantineInit({ ...okInit, mcp_servers: [...okInit.mcp_servers, badServer] }, baseServers);
    assert.ok(!res.ok && res.reason.includes(badServer.name), badServer.name);
  }
  assert.equal(validateQuarantineInit({ ...okInit, tools: [...okInit.tools, 'mcp__githits__read'], mcp_servers: [...okInit.mcp_servers, { name: 'githits', status: 'connected' }] },
    new Set([...baseServers, 'githits'])).ok, true);
  const githitsFailed = validateQuarantineInit({ ...okInit, mcp_servers: [...okInit.mcp_servers, { name: 'githits', status: 'needs-auth' }] },
    new Set([...baseServers, 'githits']));
  assert.equal(githitsFailed.ok, true);
  assert.deepEqual(githitsFailed.unavailableMcp, [{ name: 'githits', status: 'needs-auth' }]);
  assert.equal(validateQuarantineInit({ type: 'system', subtype: 'init' }, baseServers).ok, false);
});

test('MONO-1455 / MONO-1457: web-scout defaults to opus/high in quarantined claude-cli on every host while code and linear keep host defaults', async t => {
  const f = workspace(t);
  const prevProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  t.after(() => { if (prevProfiles === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = prevProfiles; });
  process.env.MONO_MODEL_PROFILES_FILE = path.join(f.dir, 'no-profiles.json');
  const gptCfg = f.write(CONFIG_FILE, { models: { roles: { scout: { engine: 'codex', model: 'gpt-latest', effort: 'low' } } } });
  for (const host of ['claude-code', 'codex', 'antigravity']) {
    for (const extra of [{}, { file: gptCfg }, { delegated: true, name: 'mono:web-scout' }]) {
      const prep = await prepareAgentLaunch({ role: 'scout', kind: 'web', host, ...extra });
      assert.deepEqual([prep.engine, prep.model, prep.effort, prep.mode, prep.quarantine],
        ['claude', 'opus', 'high', 'claude-cli', true], `${host} ${JSON.stringify(extra)}`);
      if (!extra.file) assert.equal(Object.hasOwn(prep, 'modelFallback'), false, `${host} default has no modelFallback`);
    }
  }
  const codeClaude = await prepareAgentLaunch({ role: 'scout', kind: 'code', host: 'claude-code', name: 'mono:code-scout' });
  const linearClaude = await prepareAgentLaunch({ role: 'scout', kind: 'linear', host: 'claude-code', name: 'mono:linear-scout' });
  assert.deepEqual([codeClaude.mode, codeClaude.model, codeClaude.effort], ['claude-agent', 'sonnet', 'medium']);
  assert.deepEqual([linearClaude.mode, linearClaude.model, linearClaude.effort], ['claude-agent', 'sonnet', 'medium']);
  assert.equal((await prepareAgentLaunch({ role: 'scout', kind: 'linear', host: 'codex', file: gptCfg })).mode, 'codex-agent');
});

test('MONO-1455 / MONO-1457: explicit Claude model or effort overrides scout.web; non-Claude falls back to opus/high with modelFallback', async t => {
  const f = workspace(t);
  const codexCfg = f.write('codex/' + CONFIG_FILE, { models: { roles: { scout: { engine: 'codex', model: 'gpt-latest', effort: 'low' } } } });
  const bareGptCfg = f.write('bare/' + CONFIG_FILE, { models: { roles: { scout: { model: 'gpt-fixture-only', effort: 'low' } } } });
  const claudeCfg = f.write('claude/' + CONFIG_FILE, { models: { roles: { scout: { engine: 'claude', model: 'haiku', effort: 'low' } } } });
  const effortOnlyCfg = f.write('effort/' + CONFIG_FILE, { models: { roles: { scout: { effort: 'low' } } } });
  const aliasCfg = f.write('alias/' + CONFIG_FILE, { models: { roles: { scout: { model: 'claude-latest' } } } });
  const prevProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  t.after(() => { if (prevProfiles === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = prevProfiles; });
  process.env.MONO_MODEL_PROFILES_FILE = path.join(f.dir, 'no-profiles.json');

  const fromCodex = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'claude-code', file: codexCfg });
  assert.deepEqual([fromCodex.engine, fromCodex.model, fromCodex.effort], ['claude', 'opus', 'high']);
  assert.deepEqual([fromCodex.modelFallback?.requestedModel, fromCodex.modelFallback?.requestedEffort], ['gpt-latest', 'low']);
  assert.match(fromCodex.modelFallback?.reason ?? '', /Claude/);

  const fromBareGpt = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'claude-code', file: bareGptCfg });
  assert.deepEqual([fromBareGpt.engine, fromBareGpt.model, fromBareGpt.effort], ['claude', 'opus', 'high']);
  assert.deepEqual([fromBareGpt.modelFallback?.requestedModel, fromBareGpt.modelFallback?.requestedEffort], ['gpt-fixture-only', 'low']);

  const fromProductClaude = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'codex', file: claudeCfg });
  assert.deepEqual([fromProductClaude.engine, fromProductClaude.model, fromProductClaude.effort, Object.hasOwn(fromProductClaude, 'modelFallback')],
    ['claude', 'haiku', 'low', false]);

  const fromEffortOnly = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'codex', file: effortOnlyCfg });
  assert.deepEqual([fromEffortOnly.engine, fromEffortOnly.model, fromEffortOnly.effort, Object.hasOwn(fromEffortOnly, 'modelFallback')],
    ['claude', 'opus', 'low', false]);

  const fromClaudeLatest = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'codex', file: aliasCfg });
  assert.deepEqual([fromClaudeLatest.engine, fromClaudeLatest.model, fromClaudeLatest.effort, Object.hasOwn(fromClaudeLatest, 'modelFallback')],
    ['claude', 'opus', 'high', false]);

  process.env.MONO_MODEL_PROFILES_FILE = f.write('effort-profile.json', { active: 'p', previous: null, profiles: { p: { roles: { scout: { effort: 'xhigh' } } } } });
  const fromEffortProfile = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'antigravity' });
  assert.deepEqual([fromEffortProfile.model, fromEffortProfile.effort, Object.hasOwn(fromEffortProfile, 'modelFallback')], ['opus', 'xhigh', false]);

  process.env.MONO_MODEL_PROFILES_FILE = f.write('gpt-profile.json', { active: 'p', previous: null, profiles: { p: { roles: { scout: { model: 'gpt-latest', effort: 'high' } } } } });
  const fromGptProfile = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'claude-code', file: claudeCfg });
  assert.deepEqual([fromGptProfile.model, fromGptProfile.effort, fromGptProfile.modelFallback?.requestedModel, fromGptProfile.modelFallback?.requestedEffort],
    ['opus', 'high', 'gpt-latest', 'high']);

  process.env.MONO_MODEL_PROFILES_FILE = f.write('claude-profile.json', { active: 'p', previous: null, profiles: { p: { roles: { scout: { model: 'sonnet', effort: 'medium' } } } } });
  const fromClaudeProfile = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'codex', file: claudeCfg });
  assert.deepEqual([fromClaudeProfile.engine, fromClaudeProfile.model, fromClaudeProfile.effort, Object.hasOwn(fromClaudeProfile, 'modelFallback')], ['claude', 'sonnet', 'medium', false]);
});

test('MONO-1467 p5: modelFallback omits requestedEffort unless given explicitly or in model name', async t => {
  const f = workspace(t);
  const prevProfiles = process.env.MONO_MODEL_PROFILES_FILE;
  t.after(() => { if (prevProfiles === undefined) delete process.env.MONO_MODEL_PROFILES_FILE; else process.env.MONO_MODEL_PROFILES_FILE = prevProfiles; });
  process.env.MONO_MODEL_PROFILES_FILE = path.join(f.dir, 'no-profiles.json');
  const claudeLow = ['claude', 'opus', '5', '5', 'low'].join('-');

  for (const [label, scout, expectedEffort] of [
    ['bare gpt without effort', { model: 'gpt-fixture-sol' }, undefined],
    ['codex without effort', { engine: 'codex', model: 'gpt-latest' }, undefined],
    ['antigravity plain without effort', { engine: 'antigravity', model: 'gemini-4-neon' }, undefined],
    ['bare gemini-4-neon-low', { model: 'gemini-4-neon-low' }, 'low'],
    ['antigravity gemini-4-neon-low', { engine: 'antigravity', model: 'gemini-4-neon-low' }, 'low'],
    ['antigravity claude-low', { engine: 'antigravity', model: claudeLow }, 'low'],
    ['explicit effort beats name', { model: 'gemini-4-neon-low', effort: 'high' }, 'high'],
  ]) {
    const file = f.write(`${label.replace(/[^a-z0-9]+/gi, '-')}/${CONFIG_FILE}`, { models: { roles: { scout } } });
    const prep = await prepareAgentLaunch({ role: 'scout', kind: 'web', host: 'claude-code', file });
    assert.equal(prep.modelFallback?.requestedModel, scout.model, label);
    if (expectedEffort === undefined) {
      assert.equal(Object.hasOwn(prep.modelFallback, 'requestedEffort'), false, `${label}: unexpected requestedEffort=${prep.modelFallback?.requestedEffort}`);
    } else {
      assert.equal(prep.modelFallback?.requestedEffort, expectedEffort, label);
    }
  }
});

test('MONO-1455 r1: trimmed key redaction, proxy credentials redaction, and runtime modelFallback', async t => {
  const f = workspace(t);
  const exaTrim = 'exa_trim_secret_1234', githitsTrim = 'sk-githits-trim-5678', proxyPass = 'proxyPass9876';
  const proxyUrl = `http://alice:${proxyPass}@proxy.example.invalid:8080`;
  assert.equal(redactSecrets(`k=${exaTrim} g=${githitsTrim} p=${proxyUrl}`, { EXA_API_KEY: `${exaTrim}\n`, GITHITS_API_TOKEN: ` ${githitsTrim}\n`, HTTPS_PROXY: proxyUrl }), 'k=[REDACTED] g=[REDACTED] p=http://[REDACTED]@proxy.example.invalid:8080');
  const encodedProxyPass = 'p%40ss%2F9876', decodedProxyPass = 'p@ss/9876';
  assert.equal(
    redactSecrets(`raw=${encodedProxyPass} decoded=${decodedProxyPass}`, { HTTPS_PROXY: `http://alice:${encodedProxyPass}@proxy.example.invalid:8080` }),
    'raw=[REDACTED] decoded=[REDACTED]',
  );
  assert.equal(redactSecrets('abc', { EXA_API_KEY: 'abc\n' }), 'abc'); // trimmed length < 4 stays unmasked
  const prevExaTrim = process.env.EXA_API_KEY;
  process.env.EXA_API_KEY = `${exaTrim}\n`;
  try { assert.equal(redactError(`err ${exaTrim}`), 'err [REDACTED]'); }
  finally { if (prevExaTrim === undefined) delete process.env.EXA_API_KEY; else process.env.EXA_API_KEY = prevExaTrim; }

  const observed = path.join(f.dir, 'obs.json'), modeFile = f.write('mode', 'ok'), binDir = path.join(f.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const value = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null, mcpPath = value('--mcp-config');
const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args, proxy: process.env.HTTPS_PROXY ?? null, oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null }));
const session = value('--session-id'), model = 'claude-opus-fixture';
const leak = [mcp.mcpServers.exa.headers['x-api-key'], mcp.mcpServers.githits.headers.Authorization.replace(/^Bearer /, ''), process.env.HTTPS_PROXY].filter(Boolean).join(' ');
console.error('err ' + leak);
if (mode === 'fail') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools: ['WebFetch', 'WebSearch', 'BadTool_' + mcp.mcpServers.exa.headers['x-api-key']], mcp_servers: [] }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools: ['WebFetch', 'WebSearch'], mcp_servers: Object.keys(mcp.mcpServers).map(name => ({ name, status: 'connected' })) }));
console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok ' + leak }));
`, { mode: 0o700 });

  const prompt = f.write('prompt.md', 'Найди дату выхода RFC 9110.');
  const bareGptCfg = f.write(CONFIG_FILE, { models: { roles: { scout: { model: 'gpt-fixture-only', effort: 'low' } } } });
  const env = { ...process.env, PATH: binDir + path.delimiter + process.env.PATH, EXA_API_KEY: `${exaTrim}\n`, GITHITS_API_TOKEN: ` ${githitsTrim}\n`,
    HTTPS_PROXY: proxyUrl, CLAUDE_CODE_OAUTH_TOKEN: 'oauth-tok-5555' };
  const okLog = path.join(f.dir, 'trim-ok.jsonl');
  const okRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--config', bareGptCfg, '--prompt', prompt, '--log', okLog],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(okRes.status, 0, okRes.stderr);
  const okOut = JSON.parse(okRes.stdout);
  assert.deepEqual([okOut.requestedModel, okOut.requestedEffort, okOut.modelFallback?.requestedModel, okOut.modelFallback?.requestedEffort], ['opus', 'high', 'gpt-fixture-only', 'low']);
  const obs = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.deepEqual([obs.args[obs.args.indexOf('--model') + 1], obs.proxy, obs.oauth], ['opus', proxyUrl, 'oauth-tok-5555']);
  for (const leak of [exaTrim, githitsTrim, proxyPass]) {
    assert.equal(okOut.result.includes(leak), false, `result leaked ${leak}`);
    assert.equal(fs.readFileSync(okLog, 'utf8').includes(leak), false, `log leaked ${leak}`);
  }

  f.write('mode', 'fail');
  const failLog = path.join(f.dir, 'trim-fail.jsonl');
  const failRes = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--prompt', prompt, '--log', failLog],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(failRes.status, 1);
  for (const leak of [exaTrim, githitsTrim, proxyPass]) {
    assert.equal(failRes.stderr.includes(leak), false, `error stderr leaked ${leak}`);
    assert.equal(fs.readFileSync(failLog, 'utf8').includes(leak), false, `fail log leaked ${leak}`);
    assert.equal(fs.readFileSync(failLog + '.stderr.log', 'utf8').includes(leak), false, `.stderr.log leaked ${leak}`);
  }
});

test('MONO-1455 r1: early SIGINT/SIGTERM and post-response SIGTERM delete public-mcp.json and temp root', t => {
  const f = workspace(t);
  const binDir = path.join(f.dir, 'bin');
  const closeFirstFile = f.write('close-first', '0');
  const closeRanFile = path.join(f.dir, 'close-first.ran');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), value = fl => args.includes(fl) ? args[args.indexOf(fl) + 1] : null;
const session = value('--session-id'), model = 'claude-opus-fixture';
const names = Object.keys(JSON.parse(fs.readFileSync(value('--mcp-config'), 'utf8')).mcpServers);
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools: ['WebFetch', 'WebSearch'], mcp_servers: names.map(name => ({ name, status: 'connected' })) }));
console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }));
if (fs.readFileSync(${JSON.stringify(closeFirstFile)}, 'utf8').trim() === '1') {
  fs.writeFileSync(${JSON.stringify(closeRanFile)}, '1');
  process.stdout.end();
  process.stderr.end();
  setTimeout(() => process.exit(0), 30);
}
`, { mode: 0o700 });
  const prompt = f.write('prompt.md', 'Найди дату выхода RFC 9110.');
  const env = { ...process.env, PATH: binDir + path.delimiter + process.env.PATH, EXA_API_KEY: 'exa-early-sig-1234' };
  const hook = f.write('signal-hook.mjs', `
    import fs from 'node:fs'; import path from 'node:path'; import { syncBuiltinESMExports } from 'node:module';
    const targetLog = process.env.TEST_HOOK_LOG, phase = process.env.TEST_HOOK_PHASE, sig = process.env.TEST_HOOK_SIG, rec = process.env.TEST_HOOK_REC;
    let mcpPath = null, logFd = null;
    const origWrite = fs.writeFileSync, origOpen = fs.openSync, origClose = fs.closeSync;
    fs.writeFileSync = (file, data, ...rest) => {
      const res = origWrite(file, data, ...rest);
      if (typeof file === 'string' && path.basename(file) === 'public-mcp.json') {
        mcpPath = file;
        fs.writeFileSync(rec, JSON.stringify({ mcpPath, size: fs.statSync(file).size }));
      }
      return res;
    };
    fs.openSync = (file, ...rest) => {
      const fd = origOpen(file, ...rest);
      if (file === targetLog) {
        logFd = fd;
        if (phase === 'early' && mcpPath && fs.statSync(mcpPath).size > 0) process.kill(process.pid, sig);
      }
      return fd;
    };
    fs.closeSync = fd => {
      const res = origClose(fd);
      if (phase === 'post' && fd === logFd) process.kill(process.pid, sig);
      return res;
    };
    syncBuiltinESMExports();
  `);
  for (const [phase, sig, closeFirst] of [['early', 'SIGINT', false], ['early', 'SIGTERM', false], ['post', 'SIGTERM', false], ['post', 'SIGTERM', true]]) {
    const tag = `${phase}-${sig}${closeFirst ? '-poll' : ''}`;
    f.write('close-first', closeFirst ? '1' : '0');
    fs.rmSync(closeRanFile, { force: true });
    const sigLog = path.join(f.dir, `sig-${tag}.jsonl`), rec = path.join(f.dir, `rec-${tag}.json`);
    const res = spawnSync(process.execPath, ['--import', terminal, '--import', hook, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--prompt', prompt, '--log', sigLog],
      { env: { ...env, TEST_HOOK_LOG: sigLog, TEST_HOOK_PHASE: phase, TEST_HOOK_SIG: sig, TEST_HOOK_REC: rec }, encoding: 'utf8', timeout: 30_000 });
    const info = JSON.parse(fs.readFileSync(rec, 'utf8'));
    t.after(() => { try { fs.rmSync(path.dirname(info.mcpPath), { recursive: true, force: true }); } catch {} });
    if (closeFirst) assert.equal(fs.existsSync(closeRanFile), true, `${tag}: stub must actually close stdio before exit`);
    assert.ok(info.size > 0, `${tag}: config was written`);
    assert.notEqual(res.status, 0, `${tag}: must exit non-zero`);
    assert.match(res.stderr, new RegExp(`остановлен сигналом ${sig}`), `${tag}: error must name received signal`);
    assert.equal(fs.existsSync(info.mcpPath), false, `${tag}: public-mcp.json must be removed`);
    assert.equal(fs.existsSync(path.dirname(info.mcpPath)), false, `${tag}: temp root must be removed`);
  }
});

test('MONO-1469: cleanupStaleWebScoutDirs removes dead orphans safely and next launch cleans kill -9 traces', async t => {
  const f = workspace(t);
  const isolatedTmp = path.join(f.dir, 'tmp');
  fs.mkdirSync(isolatedTmp, { recursive: true });
  const mkDir = (name, files = {}) => {
    const d = path.join(isolatedTmp, name);
    fs.mkdirSync(d, { recursive: true });
    for (const [k, v] of Object.entries(files)) fs.writeFileSync(path.join(d, k), typeof v === 'string' ? v : JSON.stringify(v));
    return d;
  };
  const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadStart = processStart(deadChild.pid) ?? 'Mon Jan  1 00:00:00 2026';
  const deadEpoch = processStartEpoch(deadChild.pid) ?? 1_700_000_000_000;
  await new Promise(r => deadChild.once('exit', r));
  const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { liveChild.kill('SIGKILL'); } catch {} });
  const liveStart = processStart(liveChild.pid), liveEpoch = processStartEpoch(liveChild.pid);

  const deadDir = mkDir('mono-web-scout-dead01', { 'owner.json': { pid: deadChild.pid, procStart: deadStart, procStartEpoch: deadEpoch }, 'public-mcp.json': '{}' });
  const pidOnlyDead = mkDir('mono-web-scout-pido02', { 'owner.json': { pid: deadChild.pid }, 'public-mcp.json': '{}' });
  const pidOnlyLive = mkDir('mono-web-scout-pidl03', { 'owner.json': { pid: liveChild.pid }, 'public-mcp.json': '{}' });
  const reusedDir = mkDir('mono-web-scout-reus04', { 'owner.json': { pid: liveChild.pid, procStart: 'Mon Jan  1 00:00:00 2020', procStartEpoch: 1_577_836_800_000 }, 'public-mcp.json': '{}' });
  const liveDir = mkDir('mono-web-scout-live05', { 'owner.json': { pid: liveChild.pid, procStart: liveStart, procStartEpoch: liveEpoch }, 'public-mcp.json': '{}' });
  const youngUnknown = mkDir('mono-web-scout-yng006', { 'public-mcp.json': '{}' });
  const oldUnknown = mkDir('mono-web-scout-old007', { 'public-mcp.json': '{}' });
  const foreignBackup = mkDir('mono-web-scout-project-backup', { 'keep.txt': 'ok' });
  const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const dir of [oldUnknown, foreignBackup]) {
    for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), oldTime, oldTime);
    fs.utimesSync(dir, oldTime, oldTime);
  }
  const foreignTarget = mkDir('keep-target', { 'keep.txt': 'ok' });
  const symlinkEntry = path.join(isolatedTmp, 'mono-web-scout-link08');
  fs.symlinkSync(foreignTarget, symlinkEntry);
  const otherPrefix = mkDir('other-dir', { 'keep.txt': 'ok' });

  // Different-uid owner directory must stay untouched.
  assert.deepEqual(cleanupStaleWebScoutDirs(isolatedTmp, { uid: (process.getuid?.() ?? 0) + 1 }), []);
  assert.equal(fs.existsSync(deadDir), true);

  cleanupStaleWebScoutDirs(isolatedTmp);
  assert.equal(fs.existsSync(deadDir), false, 'dead owner dir must be removed');
  assert.equal(fs.existsSync(pidOnlyDead), false, 'dead pid-only owner dir (ESRCH) must be removed');
  assert.equal(fs.existsSync(reusedDir), false, 'reused-PID dir must be removed');
  assert.equal(fs.existsSync(oldUnknown), false, 'unknown dir older than 24h must be removed');
  assert.equal(fs.existsSync(pidOnlyLive), true, 'live pid-only dir younger than 24h must stay');
  assert.equal(fs.existsSync(liveDir), true, 'live owner dir must stay');
  assert.equal(fs.existsSync(youngUnknown), true, 'unknown dir younger than 24h must stay');
  assert.equal(fs.existsSync(foreignBackup), true, 'foreign mono-web-scout-project-backup must stay even if older than 24h');
  assert.equal(fs.lstatSync(symlinkEntry).isSymbolicLink(), true, 'symlink must stay');
  assert.equal(fs.existsSync(path.join(foreignTarget, 'keep.txt')), true, 'symlink target must stay');
  assert.equal(fs.existsSync(otherPrefix), true, 'unrelated dir must stay');
  assert.deepEqual(cleanupStaleWebScoutDirs(path.join(f.dir, 'nonexistent')), []);

  // dev/ino swap right before removal must skip the replacement directory.
  const swapDir = mkDir('mono-web-scout-swap09', { 'owner.json': { pid: 999999 }, 'public-mcp.json': '{}' });
  const movedAside = path.join(f.dir, 'moved-aside');
  cleanupStaleWebScoutDirs(isolatedTmp, {
    signalPid: () => {
      fs.renameSync(swapDir, movedAside);
      fs.mkdirSync(swapDir);
      fs.writeFileSync(path.join(swapDir, 'fresh.txt'), 'new');
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    },
  });
  assert.equal(fs.existsSync(path.join(swapDir, 'fresh.txt')), true, 'replaced dir with different inode must not be removed');

  // End-to-end: kill -9 leaves mono-web-scout-* in isolated TMPDIR, and the next launch removes it.
  const binDir = path.join(f.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const readyFile = path.join(f.dir, 'kill9.ready'), modeFile = f.write('kill9.mode', 'hang');
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), value = fl => args.includes(fl) ? args[args.indexOf(fl) + 1] : null;
const session = value('--session-id'), model = 'claude-opus-fixture';
const names = Object.keys(JSON.parse(fs.readFileSync(value('--mcp-config'), 'utf8')).mcpServers);
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools: ['WebFetch', 'WebSearch'], mcp_servers: names.map(name => ({ name, status: 'connected' })) }));
if (fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim() === 'hang') {
  fs.writeFileSync(${JSON.stringify(readyFile)}, value('--mcp-config'));
  setTimeout(() => process.exit(0), 5000);
} else {
  console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ok' }));
}
`, { mode: 0o700 });
  const prompt = f.write('prompt.md', 'Найди дату выхода RFC 9110.');
  const env = { ...process.env, TMPDIR: isolatedTmp, PATH: binDir + path.delimiter + process.env.PATH, EXA_API_KEY: 'exa_fake_kill9_1234' };
  const victim = spawn(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--prompt', prompt, '--log', path.join(f.dir, 'kill9.jsonl')],
    { env, stdio: 'ignore' });
  while (!fs.existsSync(readyFile)) await new Promise(r => setTimeout(r, 20));
  const orphanMcp = fs.readFileSync(readyFile, 'utf8').trim();
  const orphanDir = path.dirname(orphanMcp);
  victim.kill('SIGKILL');
  await new Promise(r => victim.once('exit', r));
  assert.equal(fs.existsSync(orphanMcp), true, 'kill -9 leaves public-mcp.json');
  assert.equal(fs.existsSync(path.join(orphanDir, 'owner.json')), true, 'owner.json recorded before kill -9');

  f.write('kill9.mode', 'ok');
  const next = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--prompt', prompt, '--log', path.join(f.dir, 'after-kill9.jsonl')],
    { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(next.status, 0, next.stderr);
  assert.equal(fs.existsSync(orphanDir), false, 'next web-scout launch must remove dead kill -9 dir');
});

test('MONO-1469: proxy password and user:pass base64 forms are redacted in runtime and web-scout logs', t => {
  const b64Forms = s => {
    const std = Buffer.from(s).toString('base64');
    const url = std.replace(/\+/g, '-').replace(/\//g, '_');
    return [std, std.replace(/=+$/u, ''), url, url.replace(/=+$/u, '')];
  };
  const encUser = 'alice%40corp', decUser = 'alice@corp';
  // Raw value contains both % and ':' plus characters that produce '+', '/' and '=' in base64.
  const rawPass = 'p%40ss:abc%3Fa>b', parsedPass = 'p%40ss%3Aabc%3Fa%3Eb', decPass = 'p@ss:abc?a>b';
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy']) {
    const env = { [key]: `http://${encUser}:${rawPass}@proxy.example.invalid:8080` };
    for (const secret of [rawPass, parsedPass, decPass, `${encUser}:${rawPass}`, `${encUser}:${parsedPass}`, `${decUser}:${decPass}`]) {
      for (const form of [secret, ...b64Forms(secret)]) {
        assert.equal(redactSecrets(`leak=${form}`, env), 'leak=[REDACTED]', `${key}: ${secret} -> ${form}`);
      }
    }
  }
  assert.equal(redactSecrets(`empty=${Buffer.from(':proxyPass9876').toString('base64').replace(/=+$/, '')}`, { HTTPS_PROXY: 'http://:proxyPass9876@proxy.example.invalid:8080' }), 'empty=[REDACTED]');
  assert.equal(redactSecrets(`short=${Buffer.from('abc').toString('base64')}`, { HTTPS_PROXY: 'http://alice:abc@proxy.example.invalid:8080' }), `short=${Buffer.from('abc').toString('base64')}`);

  const f = workspace(t);
  const binDir = path.join(f.dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const leakForms = [rawPass, ...b64Forms(rawPass), ...b64Forms(`${decUser}:${decPass}`)];
  fs.writeFileSync(path.join(binDir, 'claude'), `#!${process.execPath}
const args = process.argv.slice(2), value = fl => args.includes(fl) ? args[args.indexOf(fl) + 1] : null;
const session = value('--session-id'), model = 'claude-opus-fixture';
const names = Object.keys(JSON.parse(require('node:fs').readFileSync(value('--mcp-config'), 'utf8')).mcpServers);
const leaked = ${JSON.stringify(leakForms.join(' '))};
console.error('proxy debug ' + leaked);
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: session, model, tools: ['WebFetch', 'WebSearch'], mcp_servers: names.map(name => ({ name, status: 'connected' })) }));
console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'fact ' + leaked }));
`, { mode: 0o700 });
  const log = path.join(f.dir, 'proxy-b64.jsonl');
  const res = spawnSync(process.execPath, ['--import', terminal, launcher, 'scout', '--role', 'scout', '--kind', 'web', '--host', 'claude-code', '--prompt', f.write('prompt.md', 'Test.'), '--log', log],
    { env: { ...process.env, TMPDIR: f.dir, PATH: binDir + path.delimiter + process.env.PATH, HTTPS_PROXY: `http://${encUser}:${rawPass}@proxy.example.invalid:8080` }, encoding: 'utf8', timeout: 30_000 });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout), logText = fs.readFileSync(log, 'utf8');
  for (const form of leakForms) {
    assert.equal(out.result.includes(form), false, `stdout leaked ${form}`);
    assert.equal(logText.includes(form), false, `log leaked ${form}`);
  }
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
  disableAutoupdater: process.env.DISABLE_AUTOUPDATER ?? null,
}));
if (mode === 'logout') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
const session = value('--session-id'), model = mode === 'wrong-model' ? 'wrong-model' : 'claude-opus-fixture';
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
const leak = [mcpJson?.mcpServers?.exa?.headers?.['x-api-key'], mcpJson?.mcpServers?.githits?.headers?.Authorization?.replace(/^Bearer /, '')]
  .filter(Boolean).flatMap(s => [s, Buffer.from(s).toString('base64'), encodeURIComponent(s)]).join(' ');
console.error('mcp debug ' + leak);
console.log(JSON.stringify({ type: 'assistant', session_id: session, message: { model } }));
console.log(JSON.stringify({ type: 'result', is_error: false, result: 'public fact ' + leak }));
`, { mode: 0o700 });

  const exaKey = 'exa_fake_key_ABC+123/=', githitsToken = 'sk-githits-fake_XYZ+456/=';
  const prompt = f.write('prompt.md', 'Найди дату выхода RFC 9110.');
  const { DISABLE_AUTOUPDATER: _droppedAutoupdater, ...outerEnv } = process.env;
  const baseEnv = {
    ...outerEnv, PATH: binDir + path.delimiter + process.env.PATH,
    CLAUDE_CONFIG_DIR: path.join(f.dir, 'profile-2'),
    GITHUB_TOKEN: 'ghp_privateTokenDoNotLeak12345', GH_TOKEN: 'ghp_privateTokenDoNotLeak67890',
    EXA_API_KEY: exaKey, GITHITS_API_TOKEN: githitsToken,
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
  assert.deepEqual([parsed.quarantine, parsed.unavailableMcp, parsed.model], [true, [], 'claude-opus-fixture']);
  const seen = JSON.parse(fs.readFileSync(observed, 'utf8'));
  assert.deepEqual([seen.cwdEntries, seen.mcpMode, path.dirname(seen.mcpPath), seen.configDir, seen.disableAutoupdater],
    [[], 0o600, path.dirname(seen.cwd), baseEnv.CLAUDE_CONFIG_DIR, '1']);
  assertTempGone(seen);
  for (const dropped of ['GITHUB_TOKEN', 'GH_TOKEN', 'EXA_API_KEY', 'GITHITS_API_TOKEN', 'MONO_BOUND_PACK_ROOT']) assert.equal(seen.envKeys.includes(dropped), false, dropped);
  const logText = fs.readFileSync(okRun.log, 'utf8');
  for (const secret of [exaKey, githitsToken]) {
    assert.equal(seen.args.join(' ').includes(secret), false);
    for (const form of [secret, Buffer.from(secret).toString('base64'), encodeURIComponent(secret)]) {
      assert.equal(logText.includes(form), false);
      assert.equal(parsed.result.includes(form), false);
    }
  }
  assert.equal(redactSecrets(`x-api-key=${exaKey} bearer=${githitsToken}`, { EXA_API_KEY: exaKey, GITHITS_API_TOKEN: githitsToken }), 'x-api-key=[REDACTED] bearer=[REDACTED]');
  const prevExa = process.env.EXA_API_KEY, prevGithits = process.env.GITHITS_API_TOKEN;
  process.env.EXA_API_KEY = exaKey; process.env.GITHITS_API_TOKEN = githitsToken;
  try { assert.equal(redactError(`err ${exaKey} ${githitsToken}`), 'err [REDACTED] [REDACTED]'); }
  finally {
    if (prevExa === undefined) delete process.env.EXA_API_KEY; else process.env.EXA_API_KEY = prevExa;
    if (prevGithits === undefined) delete process.env.GITHITS_API_TOKEN; else process.env.GITHITS_API_TOKEN = prevGithits;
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
  assert.match(noClaude.stderr, /карантин web-scout недоступен: для веб-разведки нужен Claude Code, но он не установлен на этом компьютере; откат в обычную сессию запрещён/);
  assert.doesNotMatch(noClaude.stderr, /\(ENOENT\)/);
  for (const [host, available] of [['codex', 'codex'], ['antigravity', 'antigravity']]) {
    const check = spawnSync(process.execPath, ['--import', terminal, launcher, 'check', '--role', 'scout', '--kind', 'web', '--host', host, '--available', available], { env: baseEnv, encoding: 'utf8' });
    assert.equal(check.status, 1, `expected web-scout refusal for ${available}`);
    assert.match(check.stderr, /карантин web-scout недоступен: для веб-разведки нужен Claude Code, а он не подключён; откат в обычную сессию запрещён/);
  }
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

test('agents/web-scout.md frontmatter keeps tools inside the quarantine whitelist', () => {
  const file = path.join(import.meta.dirname, '..', 'agents/web-scout.md');
  const text = fs.readFileSync(file, 'utf8');
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(header, 'agents/web-scout.md must start with YAML frontmatter');
  const fields = Object.fromEntries(
    header[1].split(/\r?\n/).map(line => {
      const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.+)$/.exec(line);
      return m ? [m[1], m[2].trim()] : null;
    }).filter(Boolean),
  );
  assert.equal(fields.name, 'web-scout');
  const list = value => (value ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const tools = list(fields.tools);
  assert.ok(tools.length > 0, 'web-scout must declare quarantine tools');
  assert.ok(tools.every(tool => ['WebSearch', 'WebFetch'].includes(tool)), `unexpected web-scout tools: ${fields.tools}`);
  assert.equal(list(fields.disallowedTools).some(tool => ['WebSearch', 'WebFetch'].includes(tool)), false);
});

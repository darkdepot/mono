import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import { checkSettingsModels, probeLoginStatus } from './login-preflight.mjs';

const probeBin = new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname;

test('MONO-1081: a settings route with an unknown model of the right family passes', async () => {
  const worker = { engine: 'claude', model: 'claude-fixture-missing', effort: 'xhigh',
    provider: { id: 'anthropic', endpoint: null }, credentialEnv: null };
  assert.deepEqual(await checkSettingsModels([['worker-complex', worker]]), { errors: [], warnings: [] });
});

test('read-only probeLoginStatus parses Claude, Codex, and stderr noise without imposing flags', async () => {
  for (const engine of ['claude', 'codex']) {
    const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ [engine]: 'api-key' }) };
    assert.equal(await probeLoginStatus(engine, probeEnv), 'api-key');
  }
  assert.equal(await probeLoginStatus('claude', { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, ANTHROPIC_API_KEY: 'k' }), true);
  const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ claude: false, noise: true }) };
  assert.equal(await probeLoginStatus('claude', probeEnv), false);
  assert.equal(await probeLoginStatus('claude', { ...probeEnv, MONO_FAKE_LOGIN: JSON.stringify({ noise: true }) }), true);
});

import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import { checkSettingsModels } from './login-preflight.mjs';

test('MONO-1081: a settings route with an unknown model of the right family passes', async () => {
  const worker = { engine: 'claude', model: 'claude-fixture-missing', effort: 'xhigh',
    provider: { id: 'anthropic', endpoint: null }, credentialEnv: null };
  assert.deepEqual(await checkSettingsModels([['worker-complex', worker]]), { errors: [], warnings: [] });
});

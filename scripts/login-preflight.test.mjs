import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import { loginTargets, checkLogin, checkModels, checkSettingsModels, requireLogins, loginWatch, probeLogin, loginRecord, recordedTargets, loginAdvice } from './login-preflight.mjs';

const routes = { roles: { 'worker-default': { engine: 'codex' }, 'code-review': { engine: 'codex' }, 'code-review-checker': { engine: 'claude' } } };
const env = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/second', CODEX_HOME: '/profiles/codex' };
const probeBin = new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname;

test('targets: each engine in the profile its roles run with, deduplicated', () => {
  const codexWorker = loginTargets(routes, 'worker-default', env).map(({ engine, profile, uses }) => ({ engine, profile, uses }));
  assert.deepEqual(codexWorker, [{ engine: 'codex', profile: '/profiles/codex', uses: ['code-review'] },
    { engine: 'claude', profile: '/profiles/second', uses: ['code-review-checker', 'remark-check'] }]);
  const claudeWorker = loginTargets({ roles: { ...routes.roles, 'worker-claude': { engine: 'claude' } } }, 'worker-claude', env)
    .map(({ engine, profile, uses }) => ({ engine, profile, uses }));
  assert.deepEqual(claudeWorker.at(-1), { engine: 'claude', profile: '/home/owner/.claude', uses: ['remark-check', 'worker-claude'] });
  assert.deepEqual(loginTargets({ roles: { autoreview: { engine: 'kimi' } } }, 'worker-default', env), [], 'legacy pins name no checked role');
});

test('MONO-1081: pre-launch login checks, watcher polling, and model allowlists do not block', async () => {
  const worker = { engine: 'claude', model: 'claude-fixture-missing', effort: 'xhigh',
    provider: { id: 'anthropic', endpoint: null }, credentialEnv: null };
  const pins = { workerTransport: 'claude-cli', roles: { ...routes.roles, 'worker-complex': worker } };
  const probeEnv = { ...env, PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ claude: false, codex: false }) };
  const records = await requireLogins(pins, 'worker-complex', { env: probeEnv });
  assert.ok(Array.isArray(records));
  assert.deepEqual(checkModels(pins), { refusal: null });
  assert.deepEqual(await checkSettingsModels([['worker-complex', worker]]), { errors: [], warnings: [] });
  const reports = [];
  await loginWatch({ report: event => reports.push(event) })(loginTargets(pins, 'worker-complex', probeEnv));
  assert.deepEqual(reports, []);
});

test('read-only probeLogin parses Claude, Codex, and stderr noise without imposing flags', async () => {
  for (const engine of ['claude', 'codex']) {
    const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ [engine]: 'api-key' }) };
    assert.equal(await probeLogin(engine, probeEnv), 'api-key');
  }
  assert.equal(await probeLogin('claude', { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, ANTHROPIC_API_KEY: 'k' }), true);
  const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ claude: false, noise: true }) };
  assert.equal(await probeLogin('claude', probeEnv), false);
  assert.equal(await probeLogin('claude', { ...probeEnv, MONO_FAKE_LOGIN: JSON.stringify({ noise: true }) }), true);
  assert.equal(await checkLogin(loginTargets(routes, 'worker-default', env)[1], { probe: async () => true }), 'ok');
  assert.equal(await checkLogin(loginTargets(routes, 'worker-default', env)[1], { probe: async () => false }), 'expired');
  assert.equal(await checkLogin(loginTargets(routes, 'worker-default', env)[1], { probe: async () => null }), 'unknown');
});

test('one target per login store; the recovery command names the profile exactly as resolved', () => {
  const explicit = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/home/owner/.claude' };
  const claude = loginTargets({ roles: { ...routes.roles, 'worker-claude': { engine: 'claude' } } }, 'worker-claude', explicit).filter(t => t.engine === 'claude');
  assert.equal(claude.length, 2); assert.notEqual(claude[0].key, claude[1].key);
  assert.match(loginAdvice(claude[1]), /войди в Claude в профиле \/home\/owner\/\.claude: env -u CLAUDE_CONFIG_DIR claude \/login \(нужен для remark-check, worker-claude\)/);
  assert.match(loginAdvice(claude[0]), /в профиле \/home\/owner\/\.claude: CLAUDE_CONFIG_DIR=\/home\/owner\/\.claude claude \/login/);
  const slash = loginTargets(routes, 'worker-default', { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/second/' })[1];
  assert.match(loginAdvice(slash), /в профиле \/profiles\/second\/: CLAUDE_CONFIG_DIR=\/profiles\/second\/ claude \/login/, 'no trailing-slash change, no ~');
  assert.match(loginAdvice(loginTargets(routes, 'worker-default', { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/my profiles/x' })[1]), /CLAUDE_CONFIG_DIR='\/my profiles\/x' claude/);
});

test('recordedTargets reconstructs the recorded profile variables', () => {
  const records = loginTargets(routes, 'worker-default', env).map(loginRecord);
  assert.deepEqual(records.map(record => record.configDir), ['/profiles/codex', '/profiles/second']);
  const watcherEnv = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/other', PATH: '/bin' };
  const targets = recordedTargets(records, watcherEnv);
  assert.deepEqual(targets.map(t => [t.engine, t.env.CLAUDE_CONFIG_DIR, t.env.CODEX_HOME, t.uses.join()]),
    [['codex', undefined, '/profiles/codex', 'code-review'], ['claude', '/profiles/second', undefined, 'code-review-checker,remark-check']]);
  const plain = recordedTargets([{ engine: 'claude', profile: '~/.claude', configDir: null, uses: ['worker-claude'] }], watcherEnv);
  assert.equal(plain[0].env.CLAUDE_CONFIG_DIR, undefined, 'a recorded default profile stays the default');
  assert.deepEqual(recordedTargets(undefined, watcherEnv), [], 'an attempt from before MONO-516 recorded nothing');
});

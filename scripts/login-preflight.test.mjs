import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import { loginTargets, checkLogin, checkModels, requireLogins, loginWatch, probeLogin, loginRecord, recordedTargets, loginAdvice } from './login-preflight.mjs';

// No test runs a real CLI or reads the real keychain: the refresh and the probe are injected or a fixture binary.
const routes = { roles: { 'worker-default': { engine: 'codex' }, 'code-review': { engine: 'codex' }, 'code-review-checker': { engine: 'claude' } } };
const env = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/second', CODEX_HOME: '/profiles/codex' };
const probeBin = new URL('./test-fixtures/fake-login-probe.mjs', import.meta.url).pathname;

test('targets: each engine in the profile its roles run with, deduplicated', () => {
  const codexWorker = loginTargets(routes, 'worker-default', env).map(({ engine, profile, uses }) => ({ engine, profile, uses }));
  assert.deepEqual(codexWorker, [{ engine: 'codex', profile: '/profiles/codex', uses: ['code-review'] },
    { engine: 'claude', profile: '/profiles/second', uses: ['code-review-checker', 'remark-check'] }]);
  // A Claude worker keeps neither profile variable: its remark check and itself use the default profile.
  const claudeWorker = loginTargets({ roles: { ...routes.roles, 'worker-claude': { engine: 'claude' } } }, 'worker-claude', env)
    .map(({ engine, profile, uses }) => ({ engine, profile, uses }));
  assert.deepEqual(claudeWorker.at(-1), { engine: 'claude', profile: '/home/owner/.claude', uses: ['remark-check', 'worker-claude'] });
  assert.deepEqual(loginTargets({ roles: { autoreview: { engine: 'kimi' } } }, 'worker-default', env), [], 'legacy pins name no checked role');
});

test('MONO-584: a complex Claude worker and its remark check use the default profile', async () => {
  const worker = { engine: 'claude', model: 'claude-fixture-missing', effort: 'xhigh',
    provider: { id: 'anthropic', endpoint: null }, credentialEnv: null };
  const pins = { workerTransport: 'claude-cli', roles: { ...routes.roles, 'worker-complex': worker } };
  const targets = loginTargets(pins, 'worker-complex', env);
  assert.deepEqual(targets.at(-1).uses, ['remark-check', 'worker-complex']);
  assert.equal(targets.at(-1).profile, '/home/owner/.claude');
  assert.equal(targets.at(-1).env.CODEX_HOME, undefined);
  await assert.rejects(requireLogins(pins, 'worker-complex', { env: { ...env, MONO_LOGIN_PROBE_BIN: probeBin },
    ensure: async () => ({ status: 'unknown' }), probe: async (engine, profile) => engine !== 'claude' || !!profile.CLAUDE_CONFIG_DIR }),
  /worker-complex \(claude-fixture-missing\).*войди в Claude/);
  assert.match(checkModels(pins).refusal, /claude-fixture-missing \(worker-complex\).*неизвестна/);
});

test('a logged-out Claude gets the existing refresh once, forced; restored passes, still out is expired', async () => {
  const target = loginTargets(routes, 'worker-default', env)[1];
  for (const [states, expected, refreshes] of [[[true], 'ok', 1], [[false, true], 'ok', 2], [[false, false], 'expired', 2]]) {
    const calls = [], probes = [...states];
    const state = await checkLogin(target, { ensure: async options => { calls.push(options); return { status: 'unknown' }; }, probe: async (engine, probeEnv) => {
      assert.equal(probeEnv.CLAUDE_CONFIG_DIR, '/profiles/second'); return probes.shift(); } });
    assert.equal(state, expected); assert.equal(calls.length, refreshes);
    assert.ok(calls.every(options => options.env.CLAUDE_CONFIG_DIR === '/profiles/second'), 'the refresh runs in the same profile');
    if (refreshes === 2) assert.equal(calls[1].force, true);
  }
  // A refresh that already failed is not repeated; an expiry in the past is expired even while the CLI answers.
  const failed = []; assert.equal(await checkLogin(target, { ensure: async o => { failed.push(o); return { status: 'failed', expiresAt: 1 }; }, probe: async () => true, now: () => 2 }), 'expired');
  assert.equal(failed.length, 1);
  assert.equal(await checkLogin(target, { ensure: async () => ({ status: 'failed', refreshRan: true, reason: 'unreadable' }), probe: async () => true }), 'expiring');
  assert.equal(await checkLogin(target, { ensure: async () => ({ status: 'unknown' }), probe: async () => null }), 'unknown', 'unknown never refuses');
  // A refresh that ran and left the expiry unchanged stays expiring, never fresh; and it is never run twice in one check.
  for (const [probe, expected] of [[true, 'expiring'], [false, 'expired']]) {
    const runs = [];
    assert.equal(await checkLogin(target, { ensure: async o => { runs.push(o); return { status: 'fresh', refreshRan: true, expiresAt: Date.now() + 60000, reason: 'not renewed early' }; },
      probe: async () => probe }), expected);
    assert.equal(runs.length, 1);
  }
});

test('API-key logins do not pass; the subscription is required', async () => {
  for (const engine of ['claude', 'codex']) {
    const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ [engine]: 'api-key' }) };
    assert.equal(await probeLogin(engine, probeEnv), 'api-key');
  }
  await assert.rejects(requireLogins(routes, 'worker-default', { env: { ...env, PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ claude: 'api-key' }) },
    ensure: async () => ({ status: 'unknown' }) }), /login-expired: нужен вход по подписке, не по API-ключу: войди в Claude в профиле \/profiles\/second: CLAUDE_CONFIG_DIR=\/profiles\/second claude \/login/);
  // A provider key in the launcher's environment never reaches the probe.
  assert.equal(await probeLogin('claude', { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, ANTHROPIC_API_KEY: 'k' }), true);
});

test('stderr diagnostics never decide the Claude status: logged out stays logged out', async () => {
  const probeEnv = { PATH: process.env.PATH, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ claude: false, noise: true }) };
  assert.equal(await probeLogin('claude', probeEnv), false);
  assert.equal(await probeLogin('claude', { ...probeEnv, MONO_FAKE_LOGIN: JSON.stringify({ noise: true }) }), true);
});

test('one target per login store; the recovery command names the profile exactly as resolved', () => {
  // The default profile (variable unset) and an explicit ~/.claude are two keychain entries.
  const explicit = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/home/owner/.claude' };
  const claude = loginTargets({ roles: { ...routes.roles, 'worker-claude': { engine: 'claude' } } }, 'worker-claude', explicit).filter(t => t.engine === 'claude');
  assert.equal(claude.length, 2); assert.notEqual(claude[0].key, claude[1].key);
  assert.match(loginAdvice(claude[1]), /войди в Claude в профиле \/home\/owner\/\.claude: env -u CLAUDE_CONFIG_DIR claude \/login \(нужен для remark-check, worker-claude\)/);
  assert.match(loginAdvice(claude[0]), /в профиле \/home\/owner\/\.claude: CLAUDE_CONFIG_DIR=\/home\/owner\/\.claude claude \/login/);
  const slash = loginTargets(routes, 'worker-default', { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/second/' })[1];
  assert.match(loginAdvice(slash), /в профиле \/profiles\/second\/: CLAUDE_CONFIG_DIR=\/profiles\/second\/ claude \/login/, 'no trailing-slash change, no ~');
  assert.match(loginAdvice(loginTargets(routes, 'worker-default', { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/my profiles/x' })[1]), /CLAUDE_CONFIG_DIR='\/my profiles\/x' claude/);
});

test('the fixture probe reads both CLIs; launch refuses with engine and profile, and is off under tests without a probe', async () => {
  const probeEnv = { ...process.env, MONO_LOGIN_PROBE_BIN: probeBin, MONO_FAKE_LOGIN: JSON.stringify({ codex: false }) };
  assert.equal(await probeLogin('claude', probeEnv), true); assert.equal(await probeLogin('codex', probeEnv), false);
  await assert.rejects(requireLogins(routes, 'worker-default', { env: { ...probeEnv, CLAUDE_CONFIG_DIR: '/profiles/second', CODEX_HOME: '/profiles/codex' }, ensure: async () => ({ status: 'unknown' }) }),
    /^Error: login-expired: войди в Codex в профиле \/profiles\/codex: CODEX_HOME=\/profiles\/codex codex login \(нужен для code-review\); the attempt is not registered$/);
  await requireLogins(routes, 'worker-default', { env: { ...probeEnv, MONO_FAKE_LOGIN: '{}' }, ensure: async () => ({ status: 'unknown' }) });
  await requireLogins(routes, 'worker-default', { env: { ...process.env }, probe: async () => { throw new Error('must not probe under tests'); } });
});

test('the watcher reports once per engine/profile and state change', async () => {
  const targets = loginTargets(routes, 'worker-default', { ...env, MONO_LOGIN_PROBE_BIN: probeBin });
  const sequence = { claude: ['ok', 'expiring', 'expiring', 'expired', 'expired', 'unknown', 'ok', 'expired'], codex: ['ok', 'ok', 'expired', 'expired', 'expired', 'expired', 'expired', 'ok'] };
  const reports = [];
  const watch = loginWatch({ check: async target => sequence[target.engine].shift(), report: (event, target) => reports.push(`${event} ${target.engine} ${target.profile}`) });
  for (let hour = 0; hour < 8; hour++) await watch(targets);
  assert.deepEqual(reports, ['login-expiring claude /profiles/second', 'login-expired codex /profiles/codex', 'login-expired claude /profiles/second', 'login-expired claude /profiles/second']);
  const quiet = []; await loginWatch({ check: async () => 'expired', report: event => quiet.push(event) })(loginTargets(routes, 'worker-default', { ...process.env }));
  assert.deepEqual(quiet, [], 'off under tests without a probe');
});

test('the watcher checks the profiles the attempt recorded, not its own profile variables', () => {
  const records = loginTargets(routes, 'worker-default', env).map(loginRecord);
  assert.deepEqual(records.map(record => record.configDir), ['/profiles/codex', '/profiles/second']);
  // The watcher runs from another session: default profiles and an unrelated CLAUDE_CONFIG_DIR.
  const watcherEnv = { HOME: '/home/owner', CLAUDE_CONFIG_DIR: '/profiles/other', PATH: '/bin' };
  const targets = recordedTargets(records, watcherEnv);
  assert.deepEqual(targets.map(t => [t.engine, t.env.CLAUDE_CONFIG_DIR, t.env.CODEX_HOME, t.uses.join()]),
    [['codex', undefined, '/profiles/codex', 'code-review'], ['claude', '/profiles/second', undefined, 'code-review-checker,remark-check']]);
  const plain = recordedTargets([{ engine: 'claude', profile: '~/.claude', configDir: null, uses: ['worker-claude'] }], watcherEnv);
  assert.equal(plain[0].env.CLAUDE_CONFIG_DIR, undefined, 'a recorded default profile stays the default');
  assert.deepEqual(recordedTargets(undefined, watcherEnv), [], 'an attempt from before MONO-516 recorded nothing');
});

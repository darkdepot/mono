import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureClaudeLogin, expiryFromCredential, claudeLoginFailure, loginKeepalive, loginCheckDisabled, readClaudeLoginExpiry,
  keychainService, runClaudeRefresh, refreshEnvironment, REFRESH_ARGS, LOGIN_MARGIN_MS } from './claude-login.mjs';

// No test touches the real keychain or the real CLI: the reader and the refresh run are injected.
const NOW = 1_800_000_000_000;
const clock = () => NOW;
function fakeLogin(expiries) {
  const calls = { reads: 0, refreshes: 0 };
  return { calls, readExpiry: async () => { const value = expiries[Math.min(calls.reads++, expiries.length - 1)]; return typeof value === 'number' ? { expiresAt: value } : value; },
    runRefresh: async () => { calls.refreshes++; return { code: 0, timedOut: false }; } };
}

test('a fresh login is left alone: no refresh run', async () => {
  const login = fakeLogin([NOW + 60 * 60 * 1000]);
  const result = await ensureClaudeLogin({ ...login, now: clock, env: {} });
  assert.equal(result.status, 'fresh'); assert.equal(login.calls.refreshes, 0); assert.equal(login.calls.reads, 1);
  assert.equal(result.refreshRan, undefined, 'MONO-516: refreshRan only when a refresh ran');
});

test('an expired or soon-expiring login is refreshed on the host and read again', async () => {
  for (const before of [NOW - 1000, NOW + LOGIN_MARGIN_MS - 1000]) {
    const login = fakeLogin([before, NOW + 8 * 60 * 60 * 1000]);
    const result = await ensureClaudeLogin({ ...login, now: clock, env: {} });
    assert.equal(result.status, 'refreshed'); assert.equal(login.calls.refreshes, 1); assert.equal(login.calls.reads, 2); assert.equal(result.refreshRan, true);
  }
});

test('a refresh that leaves the login expired fails with a reason; one still valid stays fresh', async () => {
  const stale = fakeLogin([NOW - 1000, NOW - 1000]);
  stale.runRefresh = async () => { stale.calls.refreshes++; return { code: 1, timedOut: false }; };
  const failed = await ensureClaudeLogin({ ...stale, now: clock, env: {} });
  assert.equal(failed.status, 'failed'); assert.match(failed.reason, /refresh run exit 1; login still expired/);
  const timed = fakeLogin([NOW - 1000, NOW - 1000]);
  timed.runRefresh = async () => ({ code: null, timedOut: true });
  assert.match((await ensureClaudeLogin({ ...timed, now: clock, env: {} })).reason, /timed out/);
  const early = fakeLogin([NOW + 5 * 60 * 1000, NOW + 5 * 60 * 1000]);
  const kept = await ensureClaudeLogin({ ...early, now: clock, env: {} });
  assert.equal(kept.status, 'fresh'); assert.match(kept.reason, /not renewed early/);
  const gone = fakeLogin([NOW - 1000, { unknown: 'no Claude login entry' }]);
  assert.match((await ensureClaudeLogin({ ...gone, now: clock, env: {} })).reason, /no Claude login entry/);
});

test('unknown when the expiry cannot be read: nothing is started', async () => {
  const login = fakeLogin([{ unknown: 'no macOS keychain' }]);
  const result = await ensureClaudeLogin({ ...login, now: clock, env: {} });
  assert.deepEqual([result.status, result.reason, login.calls.refreshes], ['unknown', 'no macOS keychain', 0]);
  const broken = await ensureClaudeLogin({ readExpiry: async () => { throw new Error('boom'); }, runRefresh: async () => ({}), now: clock, env: {} });
  assert.equal(broken.status, 'failed', 'the check never throws');
  // MONO-516: a forced refresh still runs when the expiry is unreadable (another OS, no entry), never in the worker sandbox.
  const blind = fakeLogin([{ unknown: 'no macOS keychain' }]);
  const forced = await ensureClaudeLogin({ ...blind, force: true, now: clock, env: {} });
  assert.deepEqual([forced.status, blind.calls.refreshes], ['unknown', 1]); assert.match(forced.reason, /no macOS keychain; forced refresh run exit 0/);
  const appears = fakeLogin([{ unknown: 'no Claude login entry' }, NOW + 60 * 60 * 1000]);
  assert.equal((await ensureClaudeLogin({ ...appears, force: true, now: clock, env: {} })).status, 'refreshed');
  const boxed = fakeLogin([{ unknown: 'no macOS keychain' }]);
  assert.equal((await ensureClaudeLogin({ ...boxed, force: true, now: clock, env: { CODEX_SANDBOX: 'seatbelt' } })).status, 'unknown');
  assert.equal(boxed.calls.refreshes, 0);
});

test('inside the worker sandbox the login is only read, never refreshed', async () => {
  const login = fakeLogin([NOW - 1000]);
  const result = await ensureClaudeLogin({ ...login, now: clock, env: { CODEX_SANDBOX: 'seatbelt' } });
  assert.equal(result.status, 'failed'); assert.match(result.reason, /only on the host/); assert.equal(login.calls.refreshes, 0);
  const soon = fakeLogin([NOW + 60 * 1000]);
  assert.equal((await ensureClaudeLogin({ ...soon, now: clock, env: { CODEX_SANDBOX: 'seatbelt' } })).status, 'fresh');
});

test('force refreshes a login whose expiry still looks valid', async () => {
  const login = fakeLogin([NOW + 60 * 60 * 1000, NOW + 8 * 60 * 60 * 1000]);
  const result = await ensureClaudeLogin({ ...login, force: true, now: clock, env: {} });
  assert.equal(result.status, 'refreshed'); assert.equal(login.calls.refreshes, 1);
});

test('only the expiry leaves the credential parser', () => {
  const secret = 'sk-ant-fixture-not-a-token';
  assert.equal(expiryFromCredential(JSON.stringify({ claudeAiOauth: { accessToken: secret, refreshToken: secret, expiresAt: NOW } })), NOW);
  for (const raw of [`{"claudeAiOauth":{"accessToken":"${secret}"`, JSON.stringify({ claudeAiOauth: { accessToken: secret } }), '', 'null'])
    assert.equal(expiryFromCredential(raw), null);
});

test('defaults stay off under tests and the off switch; the refresh run carries USER and no provider key', async () => {
  assert.equal(loginCheckDisabled({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(loginCheckDisabled({ MONO_CLAUDE_LOGIN_CHECK: 'off' }), true);
  assert.equal(loginCheckDisabled({}), false);
  assert.deepEqual(await readClaudeLoginExpiry({ env: process.env, platform: 'darwin' }), { unknown: 'check disabled' });
  assert.deepEqual(await runClaudeRefresh({ env: process.env }), { skipped: true });
  assert.deepEqual(await readClaudeLoginExpiry({ env: {}, platform: 'linux' }), { unknown: 'no macOS keychain' });
  // MONO-516: a second profile is read from its own keychain entry and refreshed in that profile.
  assert.equal(keychainService({}), 'Claude Code-credentials');
  assert.equal(keychainService({ CLAUDE_CONFIG_DIR: '/x' }), 'Claude Code-credentials-' + 'b3d1db318671a024a7e4b433389f8820d6ca466e2cf700afc29f37ed64f2fa0d'.slice(0, 8));
  assert.equal(refreshEnvironment({ USER: 'owner', CLAUDE_CONFIG_DIR: '/profiles/second' }).CLAUDE_CONFIG_DIR, '/profiles/second');
  // The directory is NFC-normalized before hashing, as Claude Code does: a decomposed é names the same entry.
  assert.equal(keychainService({ CLAUDE_CONFIG_DIR: '/profiles/café' }), keychainService({ CLAUDE_CONFIG_DIR: '/profiles/café' }));
  assert.notEqual(keychainService({ CLAUDE_CONFIG_DIR: '/profiles/x/' }), keychainService({ CLAUDE_CONFIG_DIR: '/profiles/x' }), 'no other normalization');
  const env = refreshEnvironment({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' });
  assert.ok(env.USER && env.LOGNAME, 'USER is always set'); assert.equal(env.ANTHROPIC_API_KEY, undefined); assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.deepEqual(refreshEnvironment({ USER: 'owner' }), { USER: 'owner', LOGNAME: 'owner' });
  assert.equal(REFRESH_ARGS[0], '-p');
});

test('login failure signs come from CLI errors, never from the model answer', () => {
  const event = value => JSON.stringify(value);
  assert.equal(claudeLoginFailure({ stderr: 'OAuth access token has expired' }), true);
  assert.equal(claudeLoginFailure({ stdout: 'Not logged in · Please run /login' }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, result: 'Failed to authenticate. API Error: 401 {"type":"authentication_error"}' }) }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Invalid API key' }] } }) }), true);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'assistant', message: { content: [{ type: 'text', text: 'The handler returns 401 when the token has expired' }] } }) }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: false, result: 'HTTP 401 handling reviewed' }) }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, result: 'Overloaded' }), stderr: '' }), false);
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Not logged in · Please run /login'] }) }), true, 'CLI error arrays count');
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, errors: [{ type: 'authentication_error', message: 'expired' }] }) }), true);
  assert.equal(claudeLoginFailure({ stderr: "ENOENT: no such file or directory, open '/tmp/401/schema.json'" }), false, 'a bare 401 in a path is not a login failure');
  assert.equal(claudeLoginFailure({ stdout: event({ type: 'result', is_error: true, errors: ['request 401 of 900 timed out'] }) }), false);
  assert.equal(claudeLoginFailure({ stderr: 'API Error: 401 Unauthorized' }), true);
});

test('the watcher keeps the login fresh every five minutes only while a worker is registered', async () => {
  let time = NOW, checks = 0; const reports = [];
  const keepalive = loginKeepalive({ ensure: async () => { checks++; return { status: 'refreshed' }; }, now: () => time, report: result => reports.push(result.status) });
  assert.equal(keepalive.tick(false), null, 'no worker, no check'); assert.equal(checks, 0);
  await keepalive.tick(true); assert.equal(checks, 1);
  time += 60 * 1000; assert.equal(keepalive.tick(true), null, 'not again within five minutes');
  time += 4 * 60 * 1000; await keepalive.tick(true); assert.equal(checks, 2);
  time += 10 * 60 * 1000; assert.equal(keepalive.tick(false), null); assert.equal(checks, 2);
  assert.deepEqual(reports, ['refreshed', 'refreshed']);
  let release; const slow = loginKeepalive({ ensure: () => new Promise(resolve => { release = resolve; }), now: () => time, intervalMs: 0 });
  const first = slow.tick(true); assert.equal(slow.tick(true), null, 'one check at a time');
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release({ status: 'fresh' }); await first;
  const crashing = loginKeepalive({ ensure: async () => { throw new Error('boom'); }, now: () => time, report: () => { throw new Error('report boom'); } });
  assert.equal((await crashing.tick(true)).status, 'failed', 'a failing check never throws into the watcher');
});

test('a stopped watcher or interrupted review stops the refresh run with it', async t => {
  const { default: fs } = await import('node:fs'), { default: os } = await import('node:os'), { default: path } = await import('node:path');
  const { spawn } = await import('node:child_process'), { pathToFileURL, fileURLToPath } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-login-signal-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'claude.pid'), module = path.join(path.dirname(fileURLToPath(import.meta.url)), 'claude-login.mjs');
  // A fake CLI only: the refresh runner is pointed at this directory, never at the real claude.
  fs.writeFileSync(path.join(dir, 'claude'), `#!${process.execPath}\nconst fs=require('node:fs'),f=${JSON.stringify(pidFile)},t=f+'.tmp';fs.writeFileSync(t,String(process.pid));fs.renameSync(t,f);setInterval(()=>{},1000);\n`, { mode: 0o700 });
  const driver = path.join(dir, 'driver.mjs');
  fs.writeFileSync(driver, `import { runClaudeRefresh } from ${JSON.stringify(pathToFileURL(module).href)};
await runClaudeRefresh({ env: { PATH: ${JSON.stringify(dir)}, HOME: ${JSON.stringify(dir)}, USER: 'fixture' }, timeoutMs: 600000 });
console.log('refresh returned');\n`);
  const readPositivePid = () => {
    try {
      const value = Number(fs.readFileSync(pidFile, 'utf8').trim());
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    } catch { return null; }
  };
  for (const signal of ['SIGTERM', 'SIGINT']) {
    fs.rmSync(pidFile, { force: true });
    const child = spawn(process.execPath, [driver], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; });
    const exited = new Promise(resolve => child.once('exit', (code, received) => resolve(received)));
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    let cli = readPositivePid();
    for (const until = Date.now() + 30_000; cli === null && Date.now() < until;) {
      await new Promise(resolve => setTimeout(resolve, 20));
      cli = readPositivePid();
    }
    assert.ok(cli !== null && Number.isSafeInteger(cli) && cli > 0, 'the refresh run started with a valid PID');
    t.after(() => { try { process.kill(cli, 'SIGKILL'); } catch {} });
    child.kill(signal);
    assert.equal(await exited, signal, 'the signal still ends the parent as by default');
    assert.equal(out, '', 'the parent did not carry on after the signal');
    for (const until = Date.now() + 30_000; Date.now() < until;) { try { process.kill(cli, 0); } catch { break; } await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.throws(() => process.kill(cli, 0), { code: 'ESRCH' }, `${signal} stopped the refresh process group`);
  }
});

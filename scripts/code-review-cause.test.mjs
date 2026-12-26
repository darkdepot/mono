import './test-fixtures/host-slots-isolation.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runReviewRound, runInvocation, roleFailureCause, INFRA_PAUSE_SEC } from './code-review.mjs';
import { installReviewClis } from './test-fixtures/review-clis.mjs';
import { streamFailureCause, infraCause, workerDeath, workerDeathCause } from './runtime.mjs';

// MONO-483: every failed role attempt names its cause, and the round names the host load and a sleep.
// Role processes are small node scripts; clocks and host load are injected.
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const transcripts = JSON.parse(fs.readFileSync(path.join(packRoot, 'evals/code-review/recorded-responses.json'), 'utf8'));
const review = () => ({ ...transcripts.clean, findings: [], reviewedFiles: ['input.mjs'] });
function fixture(t) {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-cause-review-')); t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(worktree, 'input.mjs'), 'export function value(n) { return 0; }\n'); git('add', '.'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(worktree, 'input.mjs'), 'export function value(n) { return n; }\n'); git('add', '.'); git('commit', '-qm', 'head'); const head = git('rev-parse', 'HEAD');
  return { worktree, head, base, contract: 'Return only nonnegative numbers.', packRoot };
}
const node = (code, cwd = os.tmpdir()) => ({ command: process.execPath, args: ['-e', code], cwd, env: { PATH: process.env.PATH } });
const failure = (invocation, timeoutMs = 10_000) => runInvocation(invocation, '', timeoutMs).then(() => assert.fail('the role should fail'), error => error);

test('role process failures: stall notifies without aborting, timeout errors still classify, output limit and DNS errors classify cleanly', async () => {
  const notices = [];
  const silentThenDone = await runInvocation(node('setTimeout(() => { process.stdout.write("ok"); process.exit(0); }, 120)'), '', 40, {
    stallSec: 1800,
    onStall: info => notices.push(info),
  });
  assert.equal(silentThenDone.stdout, 'ok');
  assert.ok(notices.length >= 1, 'MONO-1087: silence emits stall notice without killing the live role');
  assert.equal(roleFailureCause({ processFailure: true, timedOut: true, exceeded: true }), 'timeout');

  const flooded = await failure(node('const chunk = "x".repeat(1 << 20); for (let i = 0; i < 18; i++) process.stdout.write(chunk); setTimeout(() => {}, 60000)'));
  assert.match(flooded.message, /^role failed \(output limit\); no response admitted$/);
  assert.deepEqual([flooded.timedOut, flooded.outputLimit], [false, true]);
  assert.equal(roleFailureCause(flooded), 'other', 'an output limit is not the environment');
  assert.equal(roleFailureCause(flooded, { slept: true }), 'other', 'an output limit stays with the work across a host sleep');

  for (const sign of ['error: Could not resolve host: api.openai.com', 'getaddrinfo ENOTFOUND chatgpt.com',
    'stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)', 'read ECONNRESET']) {
    const offline = await failure(node(`console.error(${JSON.stringify(sign)}); process.exit(1)`));
    assert.equal(roleFailureCause(offline), 'network', sign);
  }
  const plain = await failure(node('console.error("model refused the request"); process.exit(1)'));
  assert.equal(roleFailureCause(plain), 'other', 'a plain exit is not the network');
  assert.equal(roleFailureCause({ codexLoginMissing: true }), 'login', 'a logged-out Codex is a login cause');
});

test('a round names each failed attempt\'s cause, the host load and a sleep; only an all-environment round is environmental', async t => {
  const f = fixture(t);
  // Wall and monotonic clocks: a jump of the wall clock alone is the host sleeping.
  const clock = (sleepAt = null) => { let wall = 0, mono = 0, calls = 0; return { wall: () => { calls++; if (sleepAt !== null && calls === sleepAt) wall += 120_000; return wall += 10; }, mono: () => mono += 10 }; };
  const loads = () => { let n = 0; return () => ({ load1: [3, 98.5][Math.min(n++, 1)], cpus: 12 }); };
  const processError = extra => Object.assign(new Error('role failed (1); no response admitted'), { processFailure: true, exceeded: false, ...extra });
  const round = (runRole, options = {}) => runReviewRound(f, { runRole, ensureLogin: async () => ({ status: 'fresh' }), clock: clock(), load: loads(), ...options });
  const causes = record => record.failures.filter(item => item.role).map(item => item.cause);

  const timeouts = await round(async () => { throw processError({ timedOut: true, exceeded: true, message: 'role failed (timeout); no response admitted' }); });
  assert.deepEqual([timeouts.outcome, timeouts.cause, causes(timeouts)], ['not-reviewed', 'environment', ['timeout', 'timeout']]);
  assert.deepEqual(timeouts.host, { start: { load1: 3, cpus: 12 }, end: { load1: 98.5, cpus: 12 }, slept: false });

  // The wall clock jumps by two minutes during the first attempt: that failure is the host sleeping, and the round knows it slept.
  // The second attempt then runs out of time on the woken, loaded host.
  let attempts = 0;
  const slept = await round(async () => { throw ++attempts === 1 ? processError() : processError({ timedOut: true, exceeded: true }); }, { clock: clock(3) });
  assert.deepEqual([slept.cause, causes(slept), slept.host.slept], ['environment', ['host-slept', 'timeout'], true]);
  const awake = await round(async () => { throw processError(); });
  assert.deepEqual([awake.cause, causes(awake), awake.host.slept], ['review', ['other', 'other'], false], 'the same exit without a sleep stays with the work');

  const network = await round(async () => { throw processError({ network: true }); });
  assert.deepEqual([network.cause, causes(network)], ['environment', ['network', 'network']]);

  // A login still failing after its one refresh.
  const login = await round(async () => { throw Object.assign(new Error('вход Claude истёк или не найден: role failed (1)'), { loginFailure: true }); });
  assert.deepEqual([login.cause, causes(login)], ['environment', ['login', 'login']]);

  // A malformed answer is the work's own: answered, then not parseable.
  const malformed = await round(async () => ({ response: { completed: 'nope' }, elapsedMs: 1, usage: null }));
  assert.deepEqual([malformed.cause, causes(malformed)], ['review', ['other', 'other']]);

  let calls = 0;
  const mixed = await round(async () => { calls++; throw calls === 1 ? processError({ timedOut: true, exceeded: true }) : new Error('Codex structured output missing'); });
  assert.deepEqual([mixed.cause, causes(mixed)], ['review', ['timeout', 'other']], 'one cause in the work keeps the round with the work');

  // A round that stops on its own checks (not on a role) is never environmental.
  const blank = await runReviewRound({ ...f, contract: '' }, { runRole: async () => assert.fail('no role'), clock: clock(), load: loads() });
  assert.deepEqual([blank.outcome, blank.cause], ['not-reviewed', 'review']);

  const clean = await round(async () => ({ response: review(), elapsedMs: 1, usage: null }));
  assert.deepEqual([clean.outcome, clean.host.end.load1, Object.hasOwn(clean, 'cause')], ['clean', 98.5, false], 'a completed round carries the host facts too');
});

// MONO-504: an overloaded model or a rate limit is the environment: no round is spent and the second attempt waits first.
test('an overloaded model or a rate limit is an environmental cause, read only from error events', async t => {
  const capacity = 'Selected model is at capacity. Please try a different model.';
  const events = list => list.map(event => JSON.stringify(event)).join('\n');
  const failed = await failure(node(`console.log(${JSON.stringify(events([{ type: 'error', message: capacity }, { type: 'turn.failed', error: { message: capacity } }]))}); process.exit(1)`));
  assert.equal(roleFailureCause(failed), 'capacity', 'a failed turn on an overloaded model');
  const limited = await failure(node('console.error("unexpected status 429 Too Many Requests"); process.exit(1)'));
  assert.equal(roleFailureCause(limited), 'rate-limit', 'a 429 on the CLI error stream');
  const innocent = await failure(node('console.error("line 429: overloaded constructor; 529 files"); process.exit(1)'));
  assert.equal(roleFailureCause(innocent), 'other', 'a bare number or word on stderr is not a status');
  // The model's own text about capacity is not an error event.
  const spoken = await failure(node(`console.log(${JSON.stringify(events([{ type: 'item.completed', item: { type: 'agent_message', text: 'the server is at capacity (529)' } }]))}); process.exit(1)`));
  assert.equal(roleFailureCause(spoken), 'other', 'the answer text never names an environmental cause');
  assert.equal(streamFailureCause(events([{ type: 'result', is_error: true, api_error_status: 529, result: 'API Error' }])), 'capacity', 'a Claude result on 529');
  assert.equal(streamFailureCause(events([{ type: 'error', message: capacity }, { type: 'turn.completed' }])), null, 'a recovered turn did not end on the error');
  // A number in prose is not a status; a tool's own limit is not the model's; a resumed worker or a broken tail ends the failure.
  assert.equal(streamFailureCause(events([{ type: 'error', message: 'unexpected status 400 Bad Request: requested 529 tokens' }])), null, 'a bare 529 in prose');
  assert.equal(infraCause('rate limit exceeded for file search'), null, 'a tool-level rate limit');
  assert.equal(infraCause('unexpected status 529 Overloaded'), 'capacity', 'an HTTP 529 status');
  assert.equal(streamFailureCause(events([{ type: 'result', is_error: true, api_error_status: null, result: capacity }])), null, 'a Claude result counts by its status, never its text');
  const toolLimit = await failure(node('console.error("Tool file_search failed: HTTP 429 Too Many Requests"); process.exit(1)'));
  assert.equal(roleFailureCause(toolLimit), 'other', 'a tool failure on stderr is not the model\'s rate limit');
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-death-')), 'worker.jsonl');
  t.after(() => fs.rmSync(path.dirname(log), { recursive: true, force: true }));
  for (const [tail, why] of [[{ type: 'mono.worker-instance' }, 'a later worker instance'], ['{"type":"item.comp', 'a malformed tail']]) {
    fs.writeFileSync(log, events([{ type: 'turn.failed', error: { message: capacity } }]) + '\n' + (typeof tail === 'string' ? tail : JSON.stringify(tail)) + '\n');
    assert.equal(workerDeathCause(log), 'other', why);
  }
  fs.writeFileSync(log, events([{ type: 'mono.worker-instance' }, { type: 'turn.failed', error: { message: capacity } }]) + '\n');
  assert.equal(workerDeathCause(log), 'capacity', 'a failure after the latest worker instance');
  assert.equal(roleFailureCause({ infra: 'capacity' }, { answered: true }), 'other', 'an answered role stays with the work');

  const f = fixture(t), pauses = [];
  const clock = () => { let wall = 0, mono = 0; return { wall: () => wall += 10, mono: () => mono += 10 }; };
  const processError = extra => Object.assign(new Error('role failed (1); no response admitted'), { processFailure: true, exceeded: false, ...extra });
  const busy = await runReviewRound(f, { runRole: async () => { throw processError({ infra: 'capacity' }); }, ensureLogin: async () => ({ status: 'fresh' }),
    clock: clock(), load: () => ({ load1: 1, cpus: 12 }), pause: async ms => { pauses.push(ms); } });
  assert.deepEqual([busy.outcome, busy.cause, busy.failures.filter(item => item.role).map(item => item.cause)], ['not-reviewed', 'environment', ['capacity', 'capacity']]);
  assert.deepEqual(pauses, [INFRA_PAUSE_SEC * 1000], 'the second attempt waits once before it runs');
});

test('a Codex role that exits cleanly on a failed turn of an overloaded model is the environment, no round spent', async t => {
  const f = fixture(t), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-cause-bin-')), oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; fs.rmSync(bin, { recursive: true, force: true }); });
  installReviewClis(bin, { packRoot, failRole: 'capacity' });
  process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  const record = await runReviewRound(f, { ensureLogin: async () => ({ status: 'fresh' }), secondMs: 1 });
  assert.deepEqual([record.outcome, record.cause, record.failures.filter(item => item.role).map(item => item.cause)], ['not-reviewed', 'environment', ['capacity', 'capacity']]);
});

// MONO-1245: the end of a real Claude journal at a spent weekly limit, without its personal fields.
const LIMIT_TEXT = "You've hit your weekly limit · resets Dec 22 at 5pm (Asia/Makassar)";
const rateEvent = (status, extra = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status, resetsAt: 1797930000, rateLimitType: 'seven_day', overageStatus: 'rejected', ...extra } });
const said = { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: LIMIT_TEXT }] } };
const refused = { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: LIMIT_TEXT };
const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' };

test('MONO-1245: a spent subscription limit is its own cause with the reset time', t => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-limit-')), 'worker.jsonl');
  t.after(() => fs.rmSync(path.dirname(log), { recursive: true, force: true }));
  const at = Date.parse('2026-12-20T06:30:21Z'), reset = 1797930000 * 1000;
  const death = events => { fs.writeFileSync(log, events.map(event => JSON.stringify(event)).join('\n') + '\n'); return workerDeath(log, undefined, {}, at); };
  const turnFailed = message => [{ type: 'error', message }, { type: 'turn.failed', error: { message } }];
  const agyFailed = error => [{ event: 'result', result: { status: 'ERROR', error } }];
  // Codex prints the reset in the machine's local time, cut to the minute, and names the date only when it is not today.
  const day = new Date(at), local = (date, hours, minutes) => new Date(2026, 11, date, hours, minutes).getTime();
  const quota = 'Individual quota reached. Contact your administrator to enable overages. Resets in 57h5m16s.';
  for (const [name, events, cause, resetsAt] of [
    ['Claude', [rateEvent('rejected'), said, refused, idle], 'usage-limit', reset],
    ['Claude without a result line', [rateEvent('rejected'), said, idle], 'usage-limit', reset],
    ['Claude by its text alone', [said, refused, idle], 'usage-limit', null],
    ['Codex', turnFailed("You've hit your usage limit. Upgrade to Pro or try again later."), 'usage-limit', null],
    ['Codex, a workspace out of credits', turnFailed('Your workspace is out of credits'), 'usage-limit', null],
    ['Codex, a workspace spend cap', turnFailed('You hit your spend cap'), 'usage-limit', null],
    ['Codex, a reset today', turnFailed("You've hit your usage limit. Try again at 11:42 PM."), 'usage-limit', local(day.getDate(), 23, 43)],
    ['Codex, a reset just after midnight', turnFailed("You've hit your usage limit. Upgrade to Pro or try again at 12:05 AM."), 'usage-limit', local(day.getDate(), 0, 6)],
    ['Codex, a reset on another day', turnFailed("You've hit your usage limit. Upgrade to Pro or try again at Dec 27th, 2026 3:42 PM."), 'usage-limit', local(27, 15, 43)],
    ['Codex, a reset at noon', turnFailed("You've hit your usage limit. Try again at Dec 21st, 2026 12:00 PM."), 'usage-limit', local(21, 12, 1)],
    ['Antigravity', agyFailed(quota), 'usage-limit', at + ((57 * 60 + 5) * 60 + 16) * 1000],
    ['Antigravity with a provider status', agyFailed(`RESOURCE_EXHAUSTED (code 429): ${quota}`), 'usage-limit', at + 205_516_000],
    ['a short Claude 429', [rateEvent('allowed'), { ...refused, result: 'API Error: 429 rate_limit_error' }, idle], 'rate-limit', null],
    ['a limit that was lifted before a short 429', [rateEvent('rejected'), rateEvent('allowed'), { ...refused, result: 'API Error' }], 'rate-limit', null],
    ['a limit of an earlier run', [rateEvent('rejected'), { type: 'mono.worker-instance' }, { ...refused, result: 'API Error' }], 'rate-limit', null],
    ['an overloaded Claude', [rateEvent('allowed'), { ...refused, api_error_status: 529, result: 'API Error' }, idle], 'capacity', null],
    ['an overloaded Codex', turnFailed('Selected model is at capacity. Please try a different model.'), 'capacity', null],
    ['a short Codex 429', turnFailed('unexpected status 429 Too Many Requests'), 'rate-limit', null],
    ['a successful run', [rateEvent('allowed'), { type: 'result', is_error: false, result: 'done' }, idle], 'other', null],
    ['a successful run that quotes the limit', [rateEvent('allowed_warning'), said, { type: 'result', is_error: false, result: LIMIT_TEXT }, idle], 'other', null],
    ['an answer that quotes the limit', [rateEvent('allowed'), { ...said, message: { ...said.message, model: 'fixture-model' } }, idle], 'other', null],
    ['a Codex answer that quotes the limit', [{ type: 'item.completed', item: { type: 'agent_message', text: "You've hit your usage limit" } }], 'other', null],
  ]) {
    assert.deepEqual(death(events), { cause, resetsAt }, name);
    assert.equal(workerDeathCause(log), cause, name);
  }
});

test('MONO-1257: a reset without a date belongs to the day the log ended, not to the day it is read', t => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-limit-')), 'worker.jsonl');
  t.after(() => fs.rmSync(path.dirname(log), { recursive: true, force: true }));
  const failed = new Date(2026, 11, 20, 20, 0), read = new Date(2026, 11, 21, 8, 0);
  const death = message => {
    fs.writeFileSync(log, JSON.stringify({ type: 'turn.failed', error: { message } }) + '\n');
    fs.utimesSync(log, failed, failed);
    return workerDeath(log, undefined, {}, read.getTime()).resetsAt;
  };
  assert.equal(death("You've hit your usage limit. Try again at 11:50 PM."), new Date(2026, 11, 20, 23, 51).getTime());
  assert.equal(death('Individual quota reached. Resets in 2h.'), new Date(2026, 11, 20, 22, 0).getTime());
});

test('MONO-1245: a review role at a spent limit returns at once with the cause and the reset, no round spent', async t => {
  const f = fixture(t), pauses = [];
  const limited = await failure(node(`console.log(${JSON.stringify([rateEvent('rejected'), said, refused, idle].map(event => JSON.stringify(event)).join('\n'))}); process.exit(1)`));
  assert.deepEqual([roleFailureCause(limited), limited.resetsAt], ['usage-limit', 1797930000 * 1000]);
  let calls = 0;
  const record = await runReviewRound(f, { runRole: async () => { calls++; throw limited; }, ensureLogin: async () => ({ status: 'fresh' }), pause: async ms => { pauses.push(ms); } });
  const failures = record.failures.filter(item => item.role);
  assert.deepEqual([record.outcome, record.cause, record.round, failures.map(item => item.cause), pauses, calls], ['not-reviewed', 'environment', null, ['usage-limit'], [], 1]);
  assert.match(record.failures.at(-1).reason, /usage-limit, resets 2026-12-22T09:00:00\.000Z/);
});

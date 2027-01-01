import './test-fixtures/host-slots-isolation.mjs';
import test from './test-fixtures/shard.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runReviewRound, resolveReviewRoles, roleInvocation } from './code-review.mjs';
import { reviewSessionStore } from './review-rounds.mjs';
import { digest, infraCause, modelFamily, stderrInfraCause } from './runtime.mjs';
import { packDefaults, roleRoute } from './settings.mjs';
import { modelMismatch } from './login-preflight.mjs';
import { resolveAgyModel } from './transports/agy-cli.mjs';

// MONO-1222: the reviewer runs on Antigravity inside the ordinary round. `agy` here is always a stub.
const packRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { antigravity: { model: GEMINI } } = packDefaults(packRoot).models.roles['code-review'];
const CLAUDE_PIN = 'claude-opus-fixture';
const ID = 'ba61e729-3c96-4b40-a4c4-d6442f9ddb61', contract = 'Return only nonnegative numbers.';
const config = { models: { roles: { 'code-review': { engine: 'antigravity', effort: 'low' } } } };
const finding = { class: 'bug', file: 'a.mjs', anchor: 'export const a', line: 1, title: 'Wrong constant', trigger: 'import a -> 2',
  evidence: 'export const a = 2;', weight: 'P1', danger: true, origin: 'task' };
const answer = findings => ({ completed: true, reviewedFiles: ['a.mjs'], findings });
const usage = (input, output, cached) => ({ input_tokens: input, output_tokens: output, thinking_tokens: 0, cache_read_tokens: cached, total_tokens: input + output });
const success = (structured_output, spent = usage(100, 10, 50)) => ({ result: { conversation_id: ID, status: 'SUCCESS',
  response: 'Here is the review.\n{"completed":false}\n', num_turns: 1, ...(structured_output && { structured_output }), usage: spent } });

// Each call of the stub plays the next reply: { result, stderr, code }. A reply without `result` prints no events.
function fixture(t, replies) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mono-review-agy-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, 'repo'), bin = path.join(root, 'bin'), log = path.join(root, 'calls.jsonl');
  fs.mkdirSync(worktree); fs.mkdirSync(bin);
  const git = (...args) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim();
  const commit = value => { fs.writeFileSync(path.join(worktree, 'a.mjs'), `export const a = ${value};\n`); git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', `a${value}`); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  const base = commit(1);
  fs.writeFileSync(path.join(bin, 'agy'), `#!${process.execPath}
const fs = require('node:fs'), log = ${JSON.stringify(log)}, args = process.argv.slice(2);
let input = ''; process.stdin.on('data', data => input += data).on('end', () => {
  const index = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').length : 0;
  const reply = ${JSON.stringify(replies)}[index];
  fs.appendFileSync(log, JSON.stringify({ args, input, gitDir: process.env.GIT_DIR }) + '\\n');
  if (reply.result) {
    console.log(JSON.stringify({ event: 'init', conversation_id: '${ID}', init: { model: '${GEMINI}-low', tools: ['view_file'] } }));
    console.log(JSON.stringify({ event: 'result', result: reply.result }));
  }
  if (reply.stderr) console.error(reply.stderr);
  process.exitCode = reply.code ?? 0;
});
`, { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const store = reviewSessionStore(path.join(root, 'evidence'), { pinsFile: '/tmp/pins.json', base, contractDigest: digest(contract) });
  return { worktree, base, commit, store, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)),
    round: (head, stageRecord) => runReviewRound({ worktree, head, base, contract, risk: 'risky', packRoot, config, ...(stageRecord && { stageRecord }) },
      { sessionStore: store, secondMs: 1 }) };
}

test('MONO-1222: a round runs on Antigravity and the next one continues the same conversation', async t => {
  const f = fixture(t, [success(answer([finding])), success(answer([]), usage(130, 25, 90))]);
  const first = await f.round(f.commit(2));
  assert.equal(first.outcome, 'not-converged', JSON.stringify(first.failures));
  assert.deepEqual([f.store.get('code-review').engine, f.store.get('code-review').sessionId], ['antigravity', ID]);
  const [cost] = first.costs;
  assert.deepEqual([cost.family, cost.model, cost.boundary.servedModel], ['google', GEMINI, `${GEMINI}-low`], 'the served model comes from init');
  assert.deepEqual([cost.usage.input_tokens, cost.usage.cached_input_tokens, cost.usage.output_tokens], [150, 50, 10]);

  const second = await f.round(f.commit(3), first);
  assert.equal(second.outcome, 'clean', JSON.stringify(second.failures));
  assert.equal(second.round.number, 2);
  const [resumed] = second.costs;
  assert.deepEqual([second.costs.length, resumed.resumed, resumed.resumeFallback], [1, true, undefined]);
  assert.deepEqual([resumed.usage.input_tokens, resumed.usage.cached_input_tokens, resumed.usage.output_tokens], [70, 40, 15], 'only this turn, not the whole conversation');

  const [one, two] = f.calls(), value = (call, flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(one.args.includes('--model'), false, 'gemini-latest omits --model');
  assert.deepEqual([value(one, '--effort'), value(one, '--output-format')], ['low', 'stream-json']);
  assert.match(value(one, '--json-schema'), /reviewer\.schema\.json$/);
  assert.equal(one.args.includes('--conversation'), false);
  assert.equal(value(two, '--conversation'), ID);
  assert.ok(one.gitDir, 'history is read from the disposable clone');
  const message = JSON.parse(one.input);
  assert.equal(message.event, 'user');
  assert.match(message.message.content, /export const a = 2;/);
  assert.ok(two.input.length < one.input.length, 'the resumed prompt carries only the delta');
});

test('MONO-1222: a resumed answer that misses a file keeps its spend and served model beside the fresh one', async t => {
  const f = fixture(t, [success(answer([finding])), success({ ...answer([]), reviewedFiles: [] }, usage(130, 25, 90)), success(answer([]))]);
  const first = await f.round(f.commit(2)), second = await f.round(f.commit(3), first);
  assert.equal(second.outcome, 'clean', JSON.stringify(second.failures));
  const [lost, fresh] = second.costs;
  assert.deepEqual([second.costs.length, lost.resumeFallback, fresh.resumed], [2, true, undefined]);
  assert.deepEqual([lost.usage?.input_tokens, lost.usage?.cached_input_tokens, lost.usage?.output_tokens], [70, 40, 15]);
  assert.equal(lost.boundary?.servedModel, `${GEMINI}-low`);
});

test('MONO-1222: Antigravity failures give the ordinary causes', async t => {
  const failed = error => ({ result: { conversation_id: ID, status: 'ERROR', response: '', error, usage: usage(0, 0, 0) } });
  for (const [name, reply, cause, reason] of [
    ['login', { stderr: "Error: authentication required. Run 'agy login' to log in, then retry.", code: 1 }, 'login', /^вход Antigravity истёк или не найден/],
    ['quota', { ...failed('individual quota reached'), code: 3 }, 'usage-limit', /role failed \(3\)/],
    ['quota on a clean exit', failed('RESOURCE_EXHAUSTED (code 429): individual quota reached'), 'usage-limit', /quota reached/],
    ['capacity', failed('Our servers are experiencing high traffic right now, please try again in a minute.'), 'capacity', /high traffic/],
    ['no structured output', success(null), 'other', /structured output missing/],
    ['another shape', success({ completed: true, verdict: 'authentication required' }), 'other', /response fields differ from schema/],
  ]) await t.test(name, async t => {
    const f = fixture(t, [reply, reply]), record = await f.round(f.commit(2));
    assert.equal(record.outcome, 'not-reviewed');
    const attempts = record.failures.filter(failure => failure.role);
    assert.deepEqual(attempts.map(failure => failure.cause), cause === 'usage-limit' ? [cause] : [cause, cause]);
    assert.match(attempts[0].reason, reason);
    assert.equal(record.cause, cause === 'other' ? 'review' : 'environment');
  });
  assert.equal(stderrInfraCause('AGY_ERROR: {"status":"RESOURCE_EXHAUSTED"}'), 'rate-limit');
  assert.equal(infraCause('disk quota reached'), null);
});

test('MONO-1245: a resumed review at a spent limit is not started again', async t => {
  const quota = { result: { conversation_id: ID, status: 'ERROR', response: '', error: 'Individual quota reached. Resets in 1h.', usage: usage(0, 0, 0) } };
  const f = fixture(t, [success(answer([finding])), quota, success(answer([]))]);
  const first = await f.round(f.commit(2)), before = Date.now(), second = await f.round(f.commit(3), first);
  const attempts = second.failures.filter(failure => failure.role && failure.head === second.failures.at(-1).head);
  assert.deepEqual([second.outcome, second.cause, attempts.map(failure => failure.cause)], ['not-reviewed', 'environment', ['usage-limit']]);
  assert.ok(attempts[0].resetsAt >= before + 3_600_000 && attempts[0].resetsAt <= Date.now() + 3_600_000);
});

test('MONO-1222: Claude on Antigravity without a named effort runs on high', () => {
  const worker = override => roleRoute('worker-complex', { models: { roles: { 'worker-complex': { engine: 'antigravity', ...override } } } }, { packRoot });
  const { model, effort } = worker({ model: CLAUDE_PIN });
  assert.equal(resolveAgyModel(model, effort).cliModel, CLAUDE_PIN);
  assert.equal(worker({ model: CLAUDE_PIN, effort: 'max' }).effort, 'max', 'a named effort stays');
  assert.equal(worker({ model: GEMINI }).effort, 'xhigh', 'Gemini keeps the role effort');
});

test('MONO-1222: Claude inside Antigravity is the Claude family, Gemini is its own', async t => {
  const roles = (reviewer, checker) => resolveReviewRoles({ models: { roles: { 'code-review': reviewer, ...(checker && { 'code-review-checker': checker }) } } }, packRoot);
  const own = roles({ model: CLAUDE_PIN }), inside = roles({ engine: 'antigravity', model: CLAUDE_PIN }), neon = roles({ model: GEMINI });
  assert.deepEqual([own, inside, neon].map(pair => [pair['code-review'].engine, modelFamily(pair['code-review'], packRoot)]),
    [['claude', 'claude'], ['antigravity', 'claude'], ['antigravity', 'antigravity']]);
  assert.equal(modelMismatch('code-review', inside['code-review']), null, 'a personal profile may name it too');
  assert.throws(() => roles({ engine: 'claude', model: GEMINI }), /gemini-latest names the antigravity family; engine claude is another family/);
  assert.throws(() => roles({ engine: 'claude', model: 'gemini-fixture-pin' }), /does not run on engine claude; set engine to antigravity/);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-agy-args-')); t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const { args, boundary } = roleInvocation('code-review', inside['code-review'], { scratch, worktree: scratch, schemaFile: 'schema.json' });
  assert.equal(args[args.indexOf('--model') + 1], CLAUDE_PIN);
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(boundary.family, 'anthropic');
  const f = fixture(t, []), head = f.commit(2);
  const pair = async (reviewer, checker) => (await runReviewRound({ worktree: f.worktree, head, base: f.base,
    contract, risk: 'risky', packRoot, roles: roles(reviewer, checker) }, { runRole: async () => ({ response: answer([]) }) })).reviewPair;
  const claude = { engine: 'claude', model: CLAUDE_PIN };
  assert.equal(await pair({ engine: 'antigravity', model: CLAUDE_PIN }, claude), 'одна семья');
  assert.equal(await pair({ engine: 'antigravity', model: GEMINI }, { engine: 'antigravity', model: CLAUDE_PIN }), null);
});

test('MONO-1449: roleInvocation omits --model for gpt-latest and gemini-latest and keeps manual pins', t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-review-latest-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const invoke = (route, resumeSessionId = null) => roleInvocation('code-review', route, { scratch, worktree: scratch, schemaFile: 'schema.json', resumeSessionId }).args;
  const native = id => ({ id, endpoint: null });

  for (const resumeId of [null, 'sess-1']) {
    const codexLatest = invoke({ engine: 'codex', model: 'gpt-latest', effort: 'high', provider: native('openai'), credentialEnv: null }, resumeId);
    assert.equal(codexLatest.some(arg => arg === '--model' || arg.startsWith('model=')), false);
    assert.ok(codexLatest.includes('model_reasoning_effort="high"'));
    const codexPin = invoke({ engine: 'codex', model: 'gpt-fixture-pin', effort: 'low', provider: native('openai'), credentialEnv: null }, resumeId);
    assert.equal(codexPin[codexPin.indexOf('--model') + 1], 'gpt-fixture-pin');
    assert.ok(codexPin.includes('model_reasoning_effort="low"'));

    const agyLatest = invoke({ engine: 'antigravity', model: 'gemini-latest', effort: 'xhigh', provider: native('google'), credentialEnv: null }, resumeId);
    assert.equal(agyLatest.includes('--model'), false);
    assert.equal(agyLatest[agyLatest.indexOf('--effort') + 1], 'xhigh');
    const agyLatestFused = invoke({ engine: 'antigravity', model: 'gemini-latest-low', effort: 'low', provider: native('google'), credentialEnv: null }, resumeId);
    assert.equal(agyLatestFused.includes('--model'), false);
    assert.equal(agyLatestFused[agyLatestFused.indexOf('--effort') + 1], 'low');
    for (const [pin, eff] of [['gemini-fixture-carbon', 'low'], ['gemini-fixture-neon-low', 'low'], [CLAUDE_PIN, 'high']]) {
      const agyPin = invoke({ engine: 'antigravity', model: pin, effort: eff, provider: native('google'), credentialEnv: null }, resumeId);
      assert.equal(agyPin[agyPin.indexOf('--model') + 1], pin);
      assert.equal(agyPin[agyPin.indexOf('--effort') + 1], eff);
    }
  }
  const latestPinned = {
    'code-review': { engine: 'antigravity', model: 'gemini-latest', effort: 'high', provider: native('google'), credentialEnv: null },
    'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: native('openai'), credentialEnv: null },
  };
  assert.doesNotThrow(() => resolveReviewRoles({}, packRoot, latestPinned));
  assert.equal(modelFamily(latestPinned['code-review'], packRoot), 'antigravity');
  assert.equal(modelFamily(latestPinned['code-review-checker'], packRoot), 'gpt');
});

test('MONO-1467: Antigravity review honors embedded effort in model name without separate effort and lets explicit effort win', t => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-review-fused-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const invoke = route => roleInvocation('code-review', route, { scratch, worktree: scratch, schemaFile: 'schema.json' }).args;
  const val = (args, flag) => args[args.indexOf(flag) + 1];
  const claudeLow = `${CLAUDE_PIN}-low`;

  for (const [override, expectedEffort] of [
    [{ model: 'gemini-4-neon-low' }, 'low'],
    [{ engine: 'antigravity', model: claudeLow }, 'low'],
    [{ model: 'gemini-4-neon-low', effort: 'high' }, 'high'],
    [{ engine: 'antigravity', model: claudeLow, effort: 'high' }, 'high'],
  ]) {
    const resolved = resolveReviewRoles({ models: { roles: { 'code-review': override } } }, packRoot)['code-review'];
    assert.equal(resolved.effort, expectedEffort, JSON.stringify(override));
    const args = invoke(resolved);
    assert.equal(val(args, '--model'), override.model);
    assert.equal(val(args, '--effort'), expectedEffort);
  }
});

test('MONO-1467 r1/r2: runReviewRound accepts only fingerprint-verified legacy short Claude reviewer pins and rejects unverified or manual tampered routes', async t => {
  const f = fixture(t, []), head = f.commit(2);
  const native = id => ({ id, endpoint: null });
  const pinRoute = (route, configDigest) => ({ ...route, fingerprint: digest({ route, configDigest }) });
  for (const [revRole, shortModel] of [['code-review', 'opus'], ['code-review-checker', 'fable']]) {
    const cfg = { models: { roles: { [revRole]: { engine: 'antigravity', model: shortModel } } } };
    const cfgDigest = digest(cfg);
    assert.throws(
      () => resolveReviewRoles(cfg, packRoot),
      new RegExp(`${revRole} \\(${shortModel}\\): модель другой семьи, выбран Antigravity`),
    );
    const bareRoles = {
      'code-review': revRole === 'code-review'
        ? { engine: 'antigravity', model: shortModel, effort: 'high', provider: native('google'), credentialEnv: null }
        : { engine: 'claude', model: 'opus', effort: 'high', provider: native('anthropic'), credentialEnv: null },
      'code-review-checker': revRole === 'code-review-checker'
        ? { engine: 'antigravity', model: shortModel, effort: 'high', provider: native('google'), credentialEnv: null }
        : { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: native('openai'), credentialEnv: null },
    };
    const pinnedRoles = Object.fromEntries(Object.entries(bareRoles).map(([r, route]) => [r, pinRoute(route, cfgDigest)]));

    // Genuine legacy pins with matching config + configDigest pass runReviewRound.
    const verified = await runReviewRound(
      { worktree: f.worktree, head, base: f.base, contract, risk: 'risky', packRoot, config: cfg, configDigest: cfgDigest, roles: pinnedRoles },
      { runRole: async () => ({ response: answer([]) }) },
    );
    assert.equal(verified.outcome, 'clean', `${revRole}=${shortModel}: ${JSON.stringify(verified.failures)}`);

    // Unfingerprinted objects or tampered models with an old fingerprint are rejected (not-reviewed).
    const unpinned = await runReviewRound(
      { worktree: f.worktree, head, base: f.base, contract, risk: 'risky', packRoot, config: cfg, configDigest: cfgDigest, roles: bareRoles },
      { runRole: async () => ({ response: answer([]) }) },
    );
    assert.equal(unpinned.outcome, 'not-reviewed', `${revRole}=${shortModel}: bare roles without fingerprints must fail`);

    const tampered = {
      ...pinnedRoles,
      [revRole]: { ...pinnedRoles[revRole], model: shortModel === 'opus' ? 'sonnet' : 'opus' },
    };
    const tamperedRound = await runReviewRound(
      { worktree: f.worktree, head, base: f.base, contract, risk: 'risky', packRoot, config: cfg, configDigest: cfgDigest, roles: tampered },
      { runRole: async () => ({ response: answer([]) }) },
    );
    assert.equal(tamperedRound.outcome, 'not-reviewed', `${revRole}=${shortModel}: tampered model with old fingerprint must fail`);
  }

  // Manual CLI `code-review.mjs --request` rejects both unprinted and old-fingerprinted tampered/short-Claude routes.
  const cfg = { models: { roles: { 'code-review': { engine: 'antigravity', model: 'opus' } } } };
  const cfgDigest = digest(cfg);
  const bareManual = {
    'code-review': { engine: 'antigravity', model: 'opus', effort: 'high', provider: native('google'), credentialEnv: null },
    'code-review-checker': { engine: 'codex', model: 'gpt-latest', effort: 'high', provider: native('openai'), credentialEnv: null },
  };
  const oldFingerprintedTampered = {
    'code-review': { ...pinRoute(bareManual['code-review'], cfgDigest), model: 'sonnet' },
    'code-review-checker': pinRoute(bareManual['code-review-checker'], cfgDigest),
  };
  const manualCases = [
    ['manual without fingerprints', { worktree: f.worktree, head, base: f.base, contract, risk: 'risky', config: cfg, roles: bareManual }],
    ['manual tampered model with old fingerprint', { worktree: f.worktree, head, base: f.base, contract, risk: 'risky', config: cfg, configDigest: cfgDigest, roles: oldFingerprintedTampered }],
    ['manual old fingerprint without trusted configDigest', {
      worktree: f.worktree, head, base: f.base, contract, risk: 'risky', config: cfg,
      roles: Object.fromEntries(Object.entries(bareManual).map(([r, route]) => [r, pinRoute(route, cfgDigest)])),
    }],
  ];
  for (const [label, payload] of manualCases) {
    const reqFile = path.join(path.dirname(f.worktree), `${label.replace(/\s+/g, '-')}.json`);
    fs.writeFileSync(reqFile, JSON.stringify(payload));
    const res = spawnSync(process.execPath, [path.join(packRoot, 'scripts/code-review.mjs'), '--request', reqFile, '--json'], { encoding: 'utf8' });
    assert.equal(res.status, 2, `${label}: expected exit 2, got ${res.status} (${res.stderr})`);
    assert.equal(JSON.parse(res.stdout).outcome, 'not-reviewed', label);
  }
});

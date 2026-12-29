import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { capyRequest, findCaptain, formatOutgoingText, listCaptains, parseRetryAfter, redactSecret, sendMessage } from './capy-chat.mjs';

const script = path.join(import.meta.dirname, 'capy-chat.mjs');
const TEST_KEY = 'capy_test_secret_9a8b7c6d';

const json = (res, status, data, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
};

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-chat-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startStub(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    await handler(req, res, Buffer.concat(chunks).toString('utf8'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}/api/v1`;
}

function runCli(args, { home, base, input = '', extraEnv = {} } = {}) {
  const env = { ...process.env, HOME: home, CAPY_API_BASE: base, ...extraEnv };
  if (!('CAPY_API_KEY' in extraEnv)) delete env.CAPY_API_KEY;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    child.stdin.end(input);
  });
}

test('key save, permissions 0700/0600, CAPY_API_KEY precedence, remove, and missing-key hint', async t => {
  const home = makeTempHome(t), seenAuth = [];
  const base = await startStub(t, (req, res) => {
    seenAuth.push(req.headers.authorization);
    if ([`Bearer ${TEST_KEY}`, 'Bearer capy_env_override_123'].includes(req.headers.authorization)) {
      return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', description: 'Оркестратор Паруса', status: 'idle', archived: false }], cursor: null });
    }
    json(res, 401, { _tag: 'UnauthorizedError', message: `bad header ${req.headers.authorization}` });
  });

  for (const [args, code, check] of [
    [['list'], 1, r => assert.ok(/Нет ключа Capy: передай ключ на стандартный ввод, например: pbpaste \| node "/u.test(r.stderr) && r.stderr.includes(`"${script}" key`))],
    [['key', TEST_KEY], 2, r => assert.ok(!r.stdout.includes(TEST_KEY) && !r.stderr.includes(TEST_KEY) && r.stderr.includes(`"${script}" key`))],
  ]) { const r = await runCli(args, { home, base }); assert.equal(r.status, code); check(r); }

  const badSave = await runCli(['key'], { home, base, input: 'capy_bad_secret_000\n' });
  assert.equal(badSave.status, 1);
  assert.match(badSave.stderr, /401/);
  assert.ok(!badSave.stderr.includes('capy_bad_secret_000') && !fs.existsSync(path.join(home, '.mono', 'capy', 'key')));

  const saved = await runCli(['key'], { home, base, input: `${TEST_KEY}\n` });
  assert.equal(saved.status, 0, saved.stderr);
  assert.ok(/сохранён.*1/u.test(saved.stdout) && !saved.stdout.includes(TEST_KEY) && !saved.stderr.includes(TEST_KEY));

  const dir = path.join(home, '.mono', 'capy'), file = path.join(dir, 'key');
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['key']);

  const envWin = await runCli(['list'], { home, base, extraEnv: { CAPY_API_KEY: 'capy_env_override_123' } });
  assert.equal(envWin.status, 0, envWin.stderr);
  assert.equal(seenAuth.at(-1), 'Bearer capy_env_override_123');
  assert.equal((await runCli(['key', '--remove'], { home, base })).status, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await runCli(['key', '--remove'], { home, base })).status, 0);
});

test('list paginates cursors without writing state and rejects cursor loops', async t => {
  const home = makeTempHome(t);
  const base = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), cursor = url.searchParams.get('cursor');
    if (url.pathname === '/api/v1/captains' && !cursor) {
      return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', description: `Чат\nПаруса ${TEST_KEY}`, status: 'working', archived: false }], cursor: 'page-2' });
    }
    if (url.pathname === '/api/v1/captains' && cursor === 'page-2') {
      return json(res, 200, { items: [{ id: 'jam_02old', name: 'Архив', description: 'Старый', status: 'idle', archived: true }], cursor: null });
    }
    res.writeHead(404).end();
  });

  const listed = await runCli(['list'], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Парус \| jam_01parus \| working \| Чат Паруса \[скрыто\]/u);
  assert.ok(!listed.stdout.includes(TEST_KEY));
  assert.match(listed.stdout, /Архив \| jam_02old \| archived \| Старый/u);
  assert.equal(fs.existsSync(path.join(home, '.mono')), false);

  const loopBase = await startStub(t, (_, res) => json(res, 200, { items: [], cursor: 'same-cursor' }));
  await assert.rejects(() => listCaptains({ key: TEST_KEY, base: loopBase }), /повторяющийся курсор/u);
});

test('send resolves name case-insensitively, adds prefix, uses queue, and supports file and stdin', async t => {
  const home = makeTempHome(t), sent = [];
  const base = await startStub(t, (req, res, rawBody) => {
    if (req.method === 'GET' && req.url.startsWith('/api/v1/captains')) {
      return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', description: 'Продукт Парус', status: 'idle', archived: false }], cursor: null });
    }
    if (req.method === 'POST' && req.url === '/api/v1/threads/jam_01parus/message') {
      sent.push(JSON.parse(rawBody));
      return json(res, 200, { id: `01JMSG00${sent.length}_${TEST_KEY}`, deduped: false });
    }
    res.writeHead(404).end();
  });

  const msgFile = path.join(home, 'msg.txt');
  fs.writeFileSync(msgFile, 'Проверь статус сборки.');
  const resFile = await runCli(['send', '--from', 'Маяк', '--to', 'парус', '--text-file', msgFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(resFile.status, 0, resFile.stderr);
  assert.match(resFile.stdout, /messageId: 01JMSG001_\[скрыто\]\ncaptainId: jam_01parus\ncaptain: Парус/u);
  assert.ok(!resFile.stdout.includes(TEST_KEY));
  assert.equal(sent[0].delivery, 'queue');
  assert.ok(sent[0].clientKey.length > 0 && sent[0].clientKey.length <= 64);
  assert.equal(sent[0].text, 'Сообщение от оркестратора Маяк. Это просьба, не решение владельца.\n\nПроверь статус сборки.');

  const resStdin = await runCli(['send', '--from', 'Маяк', '--to', 'jam_01parus', '--text-file', '-'], { home, base, input: 'Второе сообщение.\n', extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(resStdin.status, 0, resStdin.stderr);
  assert.deepEqual([sent.length, sent[1].delivery, formatOutgoingText('Маяк', sent[0].text)], [2, 'queue', sent[0].text]);
});

test('send refuses ambiguous name, missing Captain, and archived Captain without POST', async t => {
  const home = makeTempHome(t);
  let posts = 0;
  const captains = [
    { id: 'jam_01a', name: 'Парус', description: 'Основной', status: 'idle', archived: false },
    { id: 'jam_01b', name: 'парус', description: 'Запасной', status: 'working', archived: false },
    { id: 'jam_02arch', name: 'Штиль', description: 'Старый', status: 'archived', archived: true },
  ];
  const base = await startStub(t, (req, res) => { if (req.method === 'POST') posts++; json(res, 200, { items: captains, cursor: null }); });
  const msgFile = path.join(home, 'msg.txt');
  fs.writeFileSync(msgFile, 'Привет.');

  for (const [to, pattern] of [
    ['Парус', /несколько Captain.*jam_01a.*jam_01b/su],
    ['Компас', /не найден.*--to <id>/su],
    ['Штиль', /в архиве.*ничего не отправлено/u],
    ['jam_02arch', /в архиве/u],
  ]) {
    const res = await runCli(['send', '--from', 'Маяк', '--to', to, '--text-file', msgFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
    assert.equal(res.status, 1);
    assert.match(res.stderr, pattern);
  }
  const badFile = path.join(home, 'missing.txt');
  const noFile = await runCli(['send', '--from', 'Маяк', '--to', 'Парус', '--text-file', badFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(noFile.status, 1);
  assert.match(noFile.stderr, /Не удалось прочитать файл сообщения .*missing\.txt, ничего не отправлено\./u);
  assert.equal(posts, 0);
  assert.throws(() => findCaptain(captains, ''), /--to/u);
});

test('send retries after network drop, 5xx, and 429 retry-after with identical clientKey and deduplicates', async t => {
  const seenKeys = [], inbox = new Map();
  let postAttempt = 0;
  const base = await startStub(t, (req, res, rawBody) => {
    if (req.method === 'GET') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    postAttempt++;
    const body = JSON.parse(rawBody);
    seenKeys.push(body.clientKey);
    if (postAttempt === 1) { inbox.set(body.clientKey, { id: '01JDEDUP1', text: body.text }); return req.socket.destroy(); }
    if (postAttempt === 2) return json(res, 429, { _tag: 'RateLimitError', message: 'slow down' }, { 'retry-after': '0' });
    if (postAttempt === 3) return json(res, 502, { _tag: 'UpstreamError' });
    const existing = inbox.get(body.clientKey);
    json(res, 200, { id: existing.id, deduped: Boolean(existing) });
  });

  const sleeps = [];
  const result = await sendMessage({ from: 'Маяк', to: 'Парус', text: 'Одна копия.', key: TEST_KEY, base, sleep: async ms => { sleeps.push(ms); } });
  assert.deepEqual(result, { id: '01JDEDUP1', deduped: true, captainId: 'jam_01parus', captainName: 'Парус' });
  assert.deepEqual([postAttempt, new Set(seenKeys).size, inbox.size, sleeps[1]], [4, 1, 1, 0]);
});

test('non-retryable 404, finite retry limits, and secret redaction', async t => {
  let hits = 0;
  const base = await startStub(t, (req, res) => {
    hits++;
    if (req.url.endsWith('/404')) return json(res, 404, { _tag: 'NotFoundError', message: `missing ${TEST_KEY} ${encodeURIComponent(TEST_KEY)}` });
    if (req.url.endsWith('/429-long')) return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '3600' });
    if (req.url.endsWith('/429-plain')) return json(res, 429, { _tag: 'RateLimitError' });
    json(res, 503, { _tag: 'UnavailableError', message: `Bearer ${TEST_KEY}` });
  });

  await assert.rejects(() => capyRequest('/404', { key: TEST_KEY, base, sleep: async () => {} }), err => /404.*NotFoundError/u.test(err.message) && !err.message.includes(TEST_KEY) && err.message.includes('[скрыто]'));
  assert.equal(hits, 1);
  hits = 0;
  await assert.rejects(() => capyRequest('/429-long', { key: TEST_KEY, base, maxRetryAfterMs: 5000, sleep: async () => { throw new Error('no sleep'); } }), /подождать 3600 с/u);
  assert.equal(hits, 1);
  hits = 0;
  await assert.rejects(() => capyRequest('/503', { key: TEST_KEY, base, maxAttempts: 3, sleep: async () => {} }), err => /503.*после 3 попыток/u.test(err.message) && !err.message.includes(TEST_KEY));
  assert.equal(hits, 3);
  await assert.rejects(() => capyRequest('/429-plain', { method: 'POST', body: {}, key: TEST_KEY, base, maxAttempts: 2, sleep: async () => {} }), /429.*сообщение не отправлено, повтори позже/u);
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter('Wed, 30 Dec 2026 00:00:05 GMT', Date.parse('Wed, 30 Dec 2026 00:00:00 GMT')), 5000);
  assert.equal(redactSecret(`token=${TEST_KEY} ["Bearer other_tok"]`, TEST_KEY), 'token=[скрыто] ["Bearer [скрыто]"]');
});

test('uncertain POST suggests --client-key for deduped retry, definite errors and list failures do not, redirects do not follow', async t => {
  const home = makeTempHome(t), inbox = new Map();
  let mode = 'drop-all', postCount = 0, targetHits = 0, redirHits = 0;
  const targetBase = await startStub(t, (_, res) => { targetHits++; res.writeHead(200).end('{}'); });
  const base = await startStub(t, (req, res, rawBody) => {
    if (mode === 'redir') { redirHits++; return res.writeHead(307, { location: `${targetBase}/stolen` }).end(); }
    if (req.method === 'GET') return mode === 'down-list'
      ? json(res, 503, { _tag: 'Down' })
      : json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    postCount++;
    const body = JSON.parse(rawBody), existing = inbox.get(body.clientKey);
    if (mode === 'drop-all' || mode === 'drop-429') {
      if (!existing) inbox.set(body.clientKey, { id: `01J${inbox.size + 1}` });
      return mode === 'drop-all' || postCount === 1 ? req.socket.destroy() : json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '0' });
    }
    if (mode === 'ok') return json(res, 200, { id: existing.id, deduped: Boolean(existing) });
    if (mode === 'bad-json') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{broken'); }
    if (mode === 'no-id') return json(res, 200, { deduped: false });
    if (mode === '429') return json(res, 429, { _tag: 'RateLimitError' });
    json(res, 409, { _tag: 'ConflictError' });
  });

  const msgFile = path.join(home, 'msg.txt');
  fs.writeFileSync(msgFile, 'Не дублируй.');
  const lost = await runCli(['send', '--from', 'Маяк', '--to', 'Парус', '--text-file', msgFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  const keyMatch = /Сообщение могло дойти:.*--client-key (\S+)/u.exec(lost.stderr);
  assert.ok(lost.status === 1 && keyMatch, lost.stderr);
  mode = 'ok';
  const retry = await runCli(['send', '--from', 'Маяк', '--to', 'Парус', '--text-file', msgFile, '--client-key', keyMatch[1]], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(retry.status, 0, retry.stderr);
  assert.ok(/messageId: 01J1\ncaptainId: jam_01parus\ncaptain: Парус\ndeduped: true/u.test(retry.stdout) && inbox.size === 1);

  for (const [m, expectHint, pattern] of [['drop-429', true, null], ['bad-json', true, null], ['no-id', true, null], ['429', false, /сообщение не отправлено/u], ['409', false, null], ['down-list', false, null]]) {
    mode = m; postCount = 0; inbox.clear();
    let err;
    try { await sendMessage({ from: 'Маяк', to: 'Парус', text: 'x', key: TEST_KEY, base, maxAttempts: 2, sleep: async () => {} }); } catch (e) { err = e; }
    assert.ok(err && err.message.includes('--client-key') === expectHint, `${m}: ${err?.message}`);
    if (pattern) assert.match(err.message, pattern);
    if (m === 'drop-429') {
      assert.doesNotMatch(err.message, /не отправлено/u);
      mode = 'ok';
      const retried = await sendMessage({ from: 'Маяк', to: 'Парус', text: 'x', clientKey: /--client-key (\S+)/u.exec(err.message)[1], key: TEST_KEY, base, sleep: async () => {} });
      assert.deepEqual([retried.deduped, inbox.size], [true, 1]);
    }
  }
  mode = 'redir';
  await assert.rejects(() => capyRequest('/captains', { key: TEST_KEY, base, sleep: async () => {} }), /Ошибка Capy \(307\)/u);
  assert.deepEqual([redirHits, targetHits], [1, 0]);
});

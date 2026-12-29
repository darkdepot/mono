import './test-fixtures/orphan-guard.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  askQuestion, capyRequest, checkInbox, EXIT_CODES, findCaptain, formatInbox, formatOutcome, formatOutgoingText,
  formatQuestionText, inboxStatePath, listCaptains, matchAnswerMessage, matchQuestionMessage, parseRetryAfter,
  parseTimeoutMs, redactSecret, replyClientKey, replyToQuestion, runMain, sendMessage, waitForAnswer,
} from './capy-chat.mjs';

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

function runCli(args, { home, base, input = '', inputDelayMs = 0, extraEnv = {} } = {}) {
  const env = { ...process.env, HOME: home, CAPY_API_BASE: base, ...extraEnv };
  if (!('CAPY_API_KEY' in extraEnv)) delete env.CAPY_API_KEY;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    let timer = null;
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.stdin.on('error', () => {});
    child.on('error', error => { if (timer) clearTimeout(timer); reject(error); });
    child.on('close', status => {
      if (timer) clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    if (inputDelayMs > 0) timer = setTimeout(() => child.stdin.end(input), inputDelayMs);
    else child.stdin.end(input);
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

function makeClock(start = Date.parse('2026-12-30T00:00:00Z')) {
  let current = start;
  const sleeps = [];
  return { now: () => current, sleep: async ms => { sleeps.push(ms); current += ms; }, sleeps, elapsed: () => current - start };
}

test('formatQuestionText, matchAnswerMessage, and parseTimeoutMs enforce label and timeout rules', () => {
  const q1 = formatQuestionText('Маяк', 'Нужен статус.', 'a1b2c3');
  assert.match(q1, /^Вопрос от оркестратора Маяк\. Это просьба, не решение владельца\.\n\nНужен статус\..*Ответ для Маяк · a1b2c3$/su);
  assert.equal(formatQuestionText('Маяк', q1, 'a1b2c3'), q1);
  assert.equal(matchAnswerMessage({ id: '1', source: 'assistant', text: '  ответ для маяк · A1B2C3  \r\n\r\nДа, готово.\nСтрока 2.' }, { from: 'Маяк', code: 'a1b2c3' })?.text, 'Да, готово.\nСтрока 2.');
  assert.equal(matchAnswerMessage({ id: '2', source: 'assistant', text: 'Ответ для Маяк · a1b2c3\nОк' }, { from: '', code: 'a1b2c3' })?.text, 'Ок');
  for (const bad of [
    { source: 'user', text: 'Ответ для Маяк · a1b2c3\nнет' }, { source: 'tool', text: 'Ответ для Маяк · a1b2c3\nнет' },
    { source: 'assistant', text: 'Ответ владельцу' }, { source: 'assistant', text: 'Ответ для Маяк · ffffff\nчужой код' },
    { source: 'assistant', text: 'Ответ для Парус · a1b2c3\nчужой продукт' }, { source: 'assistant', text: 'Ответ для Маяк · a1b2c3 лишнее\nнет' },
    { source: 'assistant', text: 'Строка 1\nОтвет для Маяк · a1b2c3' },
  ]) assert.equal(matchAnswerMessage(bad, { from: 'Маяк', code: 'a1b2c3' }), null);
  assert.deepEqual([parseTimeoutMs(undefined), parseTimeoutMs('110'), parseTimeoutMs('30s'), parseTimeoutMs('500ms'), parseTimeoutMs('2h')], [6_600_000, 6_600_000, 30_000, 500, 7_200_000]);
  for (const bad of ['0', '-5m', 'abc']) assert.throws(() => parseTimeoutMs(bad), err => err.exitCode === 2);
});

test('ask prints wait command early, handles early idle, waiting, multi-page answer, tool cursor, same-cursor empty page, and filters noise', async t => {
  const seenAfter = [], sentEvents = [];
  let poll = 0, posts = 0, sentText = '';
  const base = await startStub(t, (req, res, rawBody) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (req.method === 'POST') { posts++; sentText = JSON.parse(rawBody).text; return json(res, 200, { id: '01JQ1', deduped: false }); }
    if (url.pathname === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: ['idle', 'working', 'waiting', 'working'][poll++] || 'working', archived: false });
    const after = url.searchParams.get('after');
    seenAfter.push(after);
    if (poll === 1) return json(res, 200, { items: [{ id: 'toolu_01', source: 'tool', text: 'check' }], cursor: null });
    if (poll === 2) return json(res, 200, { items: [], cursor: '01JQ1' });
    if (poll === 3 && after === '01JQ1') {
      return json(res, 200, { items: [{ id: '01JA1', source: 'assistant', text: 'Владельцу.' }, { id: '01JA2', source: 'assistant', text: 'Ответ для Маяк · 999999\nЧужой.' }], cursor: 'p2' });
    }
    if (poll === 3 && after === 'p2') return json(res, 200, { items: [{ id: 'toolu_02', source: 'tool', text: 'tool' }], cursor: null });
    const code = /Ответ для Маяк · (\S+)$/u.exec(sentText)[1];
    if (after === '01JA2') return json(res, 200, { items: [{ id: '01JU1', source: 'user', text: `Ответ для Маяк · ${code}\nЭхо` }], cursor: 'p3' });
    return json(res, 200, { items: [{ id: '01JA3', source: 'assistant', text: `  ОТВЕТ ДЛЯ МАЯК · ${code.toUpperCase()}  \nСборка зелёная.` }], cursor: null });
  });

  const clock = makeClock();
  const res = await askQuestion({ from: 'Маяк', to: 'Парус', text: 'Как сборка?', key: TEST_KEY, base, now: clock.now, sleep: clock.sleep, onSent: info => { assert.equal(poll, 0); sentEvents.push(info); } });
  assert.deepEqual([res.outcome, res.exitCode, res.answer.id, res.answer.text, posts, sentEvents.length], ['replied', 0, '01JA3', 'Сборка зелёная.', 1, 1]);
  assert.ok(sentEvents[0].waitCommand.includes(`--to jam_01parus --after 01JQ1 --code ${sentEvents[0].code}`));
  assert.deepEqual(seenAfter, ['01JQ1', '01JQ1', '01JQ1', 'p2', '01JA2', 'p3']);
});

test('400 fallback scans >50 pages, saves cursor across outages, and enforces question boundary for replied and unlabelled', async t => {
  const seenAfter = [];
  let mode = 'long', failedOnce = false;
  const base = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: mode === 'long' ? 'working' : 'idle', archived: false });
    const after = url.searchParams.get('after');
    seenAfter.push(after);
    if (after === '01JBAD') return json(res, 400, { _tag: 'BadRequestError', message: 'unknown cursor' });
    if (mode === 'long') {
      const page = after ? Number(after.slice(1)) : 1;
      if (page === 51 && !failedOnce) { failedOnce = true; return json(res, 503, { _tag: 'Temporary' }); }
      if (page === 1) return json(res, 200, { items: [{ id: '01JPRE', source: 'assistant', text: 'Ответ для Маяк · c0ffee\nДо границы!' }, { id: '01JU0', source: 'user', text: 'Просто код c0ffee без метки' }], cursor: 'p2' });
      if (page === 50) return json(res, 200, { items: [{ id: '01JQREAL', source: 'user', text: 'Вопрос...\nОтвет для Маяк · c0ffee' }], cursor: 'p51' });
      if (page === 52) return json(res, 200, { items: [{ id: '01JANS52', source: 'assistant', text: 'Ответ для Маяк · c0ffee\nНа 52-й странице.' }], cursor: null });
      return json(res, 200, { items: [{ id: `01JM${page}`, source: 'user', text: `msg ${page}` }], cursor: `p${page + 1}` });
    }
    if (!after) return json(res, 200, { items: [{ id: '01JOLD', source: 'assistant', text: 'Старый до вопроса.' }, { id: '01JQ2', source: 'user', text: 'Вопрос\nОтвет для Маяк · c0ffee' }, { id: '01JNEW', source: 'assistant', text: 'После вопроса без метки.' }], cursor: null });
    return json(res, 200, { items: [], cursor: null });
  });

  const c1 = makeClock();
  const res = await waitForAnswer({ to: 'jam_01parus', after: '01JBAD', code: 'c0ffee', from: 'Маяк', key: TEST_KEY, base, now: c1.now, sleep: c1.sleep });
  assert.deepEqual([res.outcome, res.answer.id, res.answer.text], ['replied', '01JANS52', 'На 52-й странице.']);
  assert.equal(seenAfter.filter(x => x === null).length, 1);
  assert.equal(seenAfter.filter(x => x === 'p51').length, 2);

  mode = 'unlabelled-after-400';
  const c2 = makeClock();
  const unl = await waitForAnswer({ to: 'jam_01parus', after: '01JBAD', code: 'c0ffee', from: 'Маяк', key: TEST_KEY, base, now: c2.now, sleep: c2.sleep });
  assert.deepEqual([unl.outcome, unl.assistantMessages.map(m => m.id)], ['unlabelled', ['01JNEW']]);
});

test('persistent 400 on question id never reuses rejected cursor (with and without trailing tool) and fails only on 400 without after', async t => {
  for (const [withPrev, withTool] of [[true, false], [false, true], [true, true]]) {
    const seenAfter = [];
    let poll = 0;
    const base = await startStub(t, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/api/v1/threads/jam_01parus') { poll++; return json(res, 200, { id: 'jam_01parus', status: 'working', archived: false }); }
      const after = url.searchParams.get('after');
      seenAfter.push(after);
      if (after === '01JQ_BAD') return json(res, 400, { _tag: 'BadRequestError', message: 'bad after' });
      const items = [
        ...(withPrev && !after ? [{ id: '01JPREV', source: 'assistant', text: 'Старый ответ.' }] : []),
        { id: '01JQ_BAD', source: 'user', text: 'Вопрос\nОтвет для Маяк · c0ffee' },
        ...(withTool ? [{ id: 'toolu_01', source: 'tool', text: 'working' }] : []),
        ...(poll >= 2 ? [{ id: '01JANS', source: 'assistant', text: 'Ответ для Маяк · c0ffee\nПолучено.' }] : []),
      ];
      return json(res, 200, { items, cursor: null });
    });
    const c = makeClock();
    const res = await waitForAnswer({ to: 'jam_01parus', after: '01JQ_BAD', code: 'c0ffee', from: 'Маяк', key: TEST_KEY, base, now: c.now, sleep: c.sleep });
    assert.deepEqual([res.outcome, res.answer.text, seenAfter], ['replied', 'Получено.', ['01JQ_BAD', null, withPrev ? '01JPREV' : null]]);
  }
  const badBase = await startStub(t, (req, res) => req.url === '/api/v1/threads/jam_01parus'
    ? json(res, 200, { id: 'jam_01parus', status: 'working', archived: false })
    : json(res, 400, { _tag: 'BadRequestError', message: 'always 400' }));
  await assert.rejects(() => waitForAnswer({ to: 'jam_01parus', after: '01JQ_BAD', code: 'c0ffee', from: 'Маяк', key: TEST_KEY, base: badBase, ...makeClock() }), err => err.status === 400);

  for (const prefixCount of [2, 5]) {
    const history = [...Array.from({ length: prefixCount }, (_, i) => ({ id: `01JM${i + 1}`, source: 'user', text: `old ${i + 1}` })),
      { id: '01JQ_BAD', source: 'user', text: 'Вопрос\nОтвет для Маяк · c0ffee' }, { id: '01JANS', source: 'assistant', text: 'Ответ для Маяк · c0ffee\nЗа один опрос.' }];
    const base = await startStub(t, (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1'), after = url.searchParams.get('after');
      if (url.pathname === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: 'working', archived: false });
      if (after === '01JQ_BAD') return json(res, 400, { _tag: 'BadRequestError', message: 'bad after' });
      const start = after ? history.findIndex(m => m.id === after) + 1 : 0, slice = history.slice(start, start + 3);
      return json(res, 200, { items: slice, cursor: start + 3 < history.length ? slice.at(-1).id : null });
    });
    const c = makeClock(), res = await waitForAnswer({ to: 'jam_01parus', after: '01JQ_BAD', code: 'c0ffee', from: 'Маяк', key: TEST_KEY, base, now: c.now, sleep: c.sleep });
    assert.deepEqual([res.outcome, res.answer.text, c.sleeps.length], ['replied', 'За один опрос.', 0]);
  }
});

test('transient poll failures recover, huge Retry-After respects deadline, timeout resumes via wait, and 401/403/404 abort with wait command', async t => {
  let step = 0, mode = 'recover', posts = 0;
  const base = await startStub(t, (req, res) => {
    if (req.method === 'POST') { posts++; return json(res, 200, { id: '01JQ9', deduped: false }); }
    if (req.url.startsWith('/api/v1/captains')) return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'working', archived: false }], cursor: null });
    if (mode === 'recover') {
      step++;
      if (step === 1) return req.socket.destroy();
      if (step === 2) return json(res, 502, { _tag: 'BadGateway' });
      if (step === 3) return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '25' });
      if (req.url === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: 'working', archived: false });
      return json(res, 200, { items: [{ id: '01JA9', source: 'assistant', text: 'Ответ для Маяк · 112233\nВыжил.' }], cursor: null });
    }
    if (mode === 'huge-429') return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '86400' });
    if (mode === 'busy') return req.url === '/api/v1/threads/jam_01parus' ? json(res, 200, { id: 'jam_01parus', status: 'waiting', archived: false }) : json(res, 200, { items: [], cursor: null });
    if (mode === 'now-ready') return req.url === '/api/v1/threads/jam_01parus' ? json(res, 200, { id: 'jam_01parus', status: 'idle', archived: false }) : json(res, 200, { items: [{ id: '01JA10', source: 'assistant', text: 'Ответ для Маяк · ab12cd\nПосле wait.' }], cursor: null });
    return json(res, Number(mode), { _tag: 'Denied', message: `secret ${TEST_KEY}` });
  });

  const c1 = makeClock();
  assert.equal((await waitForAnswer({ to: 'jam_01parus', after: '01JQ1', code: '112233', from: 'Маяк', key: TEST_KEY, base, now: c1.now, sleep: c1.sleep })).outcome, 'replied');
  assert.deepEqual(c1.sleeps, [12_000, 12_000, 25_000]);

  mode = 'huge-429';
  const c2 = makeClock();
  const timed429 = await waitForAnswer({ to: 'jam_01parus', after: '01JQ1', code: '112233', from: 'Маяк', waitTimeoutMs: 60_000, key: TEST_KEY, base, now: c2.now, sleep: c2.sleep });
  assert.deepEqual([timed429.outcome, timed429.exitCode, c2.elapsed()], ['timeout', EXIT_CODES.timeout, 60_000]);

  mode = 'busy';
  const c3 = makeClock();
  const timedAsk = await askQuestion({ from: 'Маяк', to: 'Парус', text: 'Долгий?', code: 'ab12cd', waitTimeoutMs: 25_000, key: TEST_KEY, base, now: c3.now, sleep: c3.sleep });
  assert.deepEqual([timedAsk.outcome, timedAsk.status, timedAsk.exitCode, c3.elapsed(), posts], ['timeout', 'waiting', EXIT_CODES.timeout, 25_000, 1]);
  mode = 'now-ready';
  const resumed = await waitForAnswer({ to: timedAsk.captainId, after: timedAsk.sent.id, code: 'ab12cd', from: 'Маяк', key: TEST_KEY, base, now: c3.now, sleep: c3.sleep });
  assert.deepEqual([resumed.outcome, resumed.answer.text, posts], ['replied', 'После wait.', 1]);

  for (const status of [401, 403, 404]) {
    mode = String(status);
    const c = makeClock();
    await assert.rejects(() => waitForAnswer({ to: 'jam_01parus', after: '01JQ1', code: 'ab12cd', from: 'Маяк', key: TEST_KEY, base, now: c.now, sleep: c.sleep }),
      err => err.status === status && err.message.includes('wait --to jam_01parus --after 01JQ1 --code ab12cd') && !err.message.includes(TEST_KEY));
    assert.equal(c.sleeps.length, 0);
  }
});

test('incomplete read defers terminal outcomes, early failed recovers, 1-min idle/failed confirm, and archived returns immediately', async t => {
  let scenario = 'incomplete-archived', poll = 0;
  const base = await startStub(t, (req, res) => {
    if (req.url === '/api/v1/threads/jam_01parus') {
      poll++;
      const status = {
        'incomplete-archived': 'idle', 'early-failed': poll === 1 ? 'failed' : 'working',
        'unlabelled-msg': poll === 2 ? 'working' : 'idle', 'unlabelled-silent': 'idle',
        failed: 'failed', 'archived-flag': 'idle', 'archived-status': 'archived',
      }[scenario];
      return json(res, 200, { id: 'jam_01parus', status, archived: scenario === 'archived-flag' || (scenario === 'incomplete-archived' && poll === 1) });
    }
    if (scenario === 'incomplete-archived') {
      return poll === 1 ? json(res, 200, { items: [], cursor: '01JQ1' }) : json(res, 200, { items: [{ id: '01JAOK', source: 'assistant', text: 'Ответ для Маяк · aa11bb\nДочитано.' }], cursor: null });
    }
    if (scenario === 'early-failed' && poll === 2) return json(res, 200, { items: [{ id: '01JAF', source: 'assistant', text: 'Ответ для Маяк · aa11bb\nПосле старого failed.' }], cursor: null });
    if (scenario === 'unlabelled-msg' && poll === 2) return json(res, 200, { items: [{ id: '01JFREE', source: 'assistant', text: 'Ответил без метки.' }], cursor: null });
    return json(res, 200, { items: [], cursor: null });
  });

  for (const [name, expectedText] of [['incomplete-archived', 'Дочитано.'], ['early-failed', 'После старого failed.']]) {
    scenario = name; poll = 0;
    const c = makeClock(), ok = await waitForAnswer({ to: 'jam_01parus', after: '01JQ1', code: 'aa11bb', from: 'Маяк', key: TEST_KEY, base, now: c.now, sleep: c.sleep });
    assert.deepEqual([ok.outcome, ok.answer.text], ['replied', expectedText]);
  }
  for (const [name, check] of [
    ['unlabelled-msg', (r, c) => assert.ok(r.outcome === 'unlabelled' && r.exitCode === EXIT_CODES.unlabelled && r.assistantMessages.length === 1 && c.elapsed() >= 72_000 && /может быть ответ владельцу.*Ответил без метки\./su.test(formatOutcome(r)))],
    ['unlabelled-silent', (r, c) => assert.ok(r.outcome === 'unlabelled' && c.elapsed() === 60_000 && /Новых сообщений от Captain после вопроса не было/u.test(formatOutcome(r)))],
    ['failed', (r, c) => assert.ok(r.reason === 'failed' && r.exitCode === EXIT_CODES.failed && c.elapsed() === 60_000 && /завершился ошибкой \(failed\)/u.test(formatOutcome(r)))],
    ['archived-flag', (r, c) => assert.ok(r.reason === 'archived' && r.exitCode === EXIT_CODES.archived && c.elapsed() === 0 && /в архиве/u.test(formatOutcome(r)))],
    ['archived-status', (r, c) => assert.ok(r.reason === 'archived' && r.exitCode === EXIT_CODES.archived && c.elapsed() === 0 && /в архиве/u.test(formatOutcome(r)))],
  ]) {
    scenario = name; poll = 0;
    const c = makeClock();
    check(await waitForAnswer({ to: 'jam_01parus', after: '01JQ1', code: 'aa11bb', from: 'Маяк', key: TEST_KEY, base, now: c.now, sleep: c.sleep }), c);
  }
});

test('uncertain ask POST quotes --client-key via shellArg, suggests --code, and retry sends identical question text without duplicate', async t => {
  const sentBodies = [], inbox = new Map();
  let drop = true;
  const base = await startStub(t, (req, res, rawBody) => {
    if (req.url.startsWith('/api/v1/captains')) return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (req.method === 'POST') {
      const body = JSON.parse(rawBody);
      sentBodies.push(body);
      if (!inbox.has(body.clientKey)) inbox.set(body.clientKey, { id: `01J${inbox.size + 1}`, text: body.text });
      return drop ? req.socket.destroy() : json(res, 200, { id: inbox.get(body.clientKey).id, deduped: true });
    }
    if (req.url === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: 'idle', archived: false });
    const code = /Ответ для Маяк · (\S+)$/u.exec(sentBodies[0].text)[1];
    return json(res, 200, { items: [{ id: '01JA', source: 'assistant', text: `Ответ для Маяк · ${code}\nОдин вопрос.` }], cursor: null });
  });

  const clock = makeClock();
  await assert.rejects(() => sendMessage({ from: 'Маяк', to: 'Парус', text: 'x', clientKey: 'key with space', key: TEST_KEY, base, maxAttempts: 1, sleep: async () => {} }), /--client-key 'key with space'/u);
  sentBodies.length = 0; inbox.clear();
  let err;
  try { await askQuestion({ from: 'Маяк', to: 'Парус', text: 'Проверь релиз.', key: TEST_KEY, base, maxAttempts: 2, now: clock.now, sleep: clock.sleep }); } catch (e) { err = e; }
  const m = /--client-key (\S+) --code (\S+)/u.exec(err?.message || '');
  assert.ok(m, err?.message);
  drop = false;
  const retried = await askQuestion({ from: 'Маяк', to: 'Парус', text: 'Проверь релиз.', clientKey: m[1], code: m[2], key: TEST_KEY, base, now: clock.now, sleep: clock.sleep });
  assert.deepEqual([retried.outcome, retried.sent.deduped, inbox.size, retried.answer.text, sentBodies.at(-1).text, sentBodies.at(-1).clientKey], ['replied', true, 1, 'Один вопрос.', sentBodies[0].text, sentBodies[0].clientKey]);
});

test('CLI ask and wait cover exit codes 0..6, flush large piped output cleanly, redact secrets, and write nothing to disk', async t => {
  const home = makeTempHome(t);
  const longBody = `${'А'.repeat(180_000)}END_MARKER`;
  let mode = 'replied', lastCode = 'abc123';
  const base = await startStub(t, (req, res, rawBody) => {
    if (req.url.startsWith('/api/v1/captains')) return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'working', archived: false }], cursor: null });
    if (req.method === 'POST') { lastCode = /Ответ для Маяк · (\S+)$/u.exec(JSON.parse(rawBody).text)[1]; return json(res, 200, { id: '01JCLI1', deduped: false }); }
    if (mode === '403') return json(res, 403, { _tag: 'ForbiddenError', message: `leak ${TEST_KEY}` });
    if (req.url === '/api/v1/threads/jam_01parus') return json(res, 200, { id: 'jam_01parus', status: { replied: 'idle', long: 'idle', timeout: 'working', unlabelled: 'idle', failed: 'failed', archived: 'idle' }[mode], archived: mode === 'archived' });
    const text = mode === 'long' ? `Ответ для Маяк · ${lastCode}\n${longBody}` : `Ответ для Маяк · ${lastCode}\nОк ${TEST_KEY}`;
    return json(res, 200, { items: mode === 'replied' || mode === 'long' ? [{ id: '01JA_CLI', source: 'assistant', text }] : [], cursor: null });
  });

  const qFile = path.join(home, 'q.txt');
  fs.writeFileSync(qFile, 'Готово?');
  const askOk = await runCli(['ask', '--from', 'Маяк', '--to', 'Парус', '--text-file', qFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(askOk.status, 0, askOk.stderr);
  assert.match(askOk.stdout, /sent: messageId=01JCLI1.*wait: node .*wait --to jam_01parus --after 01JCLI1 --code .*outcome: replied.*Ок \[скрыто\]/su);
  assert.ok(!askOk.stdout.includes(TEST_KEY) && !askOk.stderr.includes(TEST_KEY));
  assert.equal((await runCli(['wait', '--to', 'jam_01parus'], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } })).status, EXIT_CODES.usage);

  mode = 'long';
  const piped = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'wait', '--to', 'jam_01parus', '--after', '01JCLI1', '--code', lastCode, '--from', 'Маяк'], {
      env: { ...process.env, HOME: home, CAPY_API_BASE: base, CAPY_API_KEY: TEST_KEY }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    child.stdout.pause();
    setTimeout(() => { child.stdout.on('data', d => out.push(d)); child.stdout.resume(); }, 80);
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout: Buffer.concat(out).toString('utf8') }));
  });
  assert.ok(piped.status === 0 && piped.stdout.endsWith('END_MARKER\n') && piped.stdout.includes(longBody));

  for (const [m, extra, expectedCode] of [['403', [], EXIT_CODES.error], ['timeout', ['--timeout', '20ms'], EXIT_CODES.timeout], ['archived', [], EXIT_CODES.archived]]) {
    mode = m;
    const r = await runCli(['wait', '--to', 'jam_01parus', '--after', '01JCLI1', '--code', 'abc123', '--from', 'Маяк', ...extra], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
    assert.equal(r.status, expectedCode, `${m}: ${r.stdout} ${r.stderr}`);
    assert.ok(!r.stdout.includes(TEST_KEY) && !r.stderr.includes(TEST_KEY));
  }

  for (const [m, expectedCode, pattern] of [['unlabelled', EXIT_CODES.unlabelled, /outcome: unlabelled/u], ['failed', EXIT_CODES.failed, /reason: failed/u]]) {
    mode = m;
    const clock = makeClock(), out = [], err = [];
    const code = await runMain(['wait', '--to', 'jam_01parus', '--after', '01JCLI1', '--code', 'abc123', '--from', 'Маяк'],
      { env: { ...process.env, HOME: home, CAPY_API_BASE: base, CAPY_API_KEY: TEST_KEY }, now: clock.now, sleep: clock.sleep, stdout: s => out.push(s), stderr: s => err.push(s) });
    assert.deepEqual([code, err.length], [expectedCode, 0]);
    assert.match(out.join('\n'), pattern);
  }
  assert.equal(fs.existsSync(path.join(home, '.mono')), false);
});

test('label relaxation accepts formatting around labels, preserves special trailing chars in codes and question text', () => {
  for (const line of [
    '**Ответ для Маяк · a1b2c3**', '**Ответ для Маяк · a1b2c3:**', '### Ответ для Маяк · a1b2c3.',
    '_Ответ для Маяк · a1b2c3_', '`Ответ для Маяк · a1b2c3:`', '  ответ для маяк · A1B2C3 . ',
  ]) {
    assert.equal(matchAnswerMessage({ id: '1', source: 'assistant', text: `${line}\nГотово.` }, { from: 'Маяк', code: 'a1b2c3' })?.text, 'Готово.');
    assert.equal(matchAnswerMessage({ id: '1', source: 'assistant', text: `${line}\nГотово.` }, { from: '', code: 'a1b2c3' })?.text, 'Готово.');
  }
  for (const code of ['rel_', 'rel#', 'rel.', 'rel:']) {
    const msg = { id: '1', source: 'assistant', text: `  Ответ для Маяк · ${code}  \nОк.` };
    assert.equal(matchAnswerMessage(msg, { from: 'Маяк', code })?.text, 'Ок.');
    assert.equal(matchAnswerMessage(msg, { from: '', code })?.text, 'Ок.');
  }
  assert.equal(matchAnswerMessage({ id: '1', source: 'assistant', text: '**Ответ для Маяк · a1b2c3 лишнее**\nНет' }, { from: 'Маяк', code: 'a1b2c3' }), null);

  for (const [text, expected] of [
    ['Для Маяк: какая версия на проде?', 'какая версия на проде?'],
    ['Для Маяк: Стек C#', 'Стек C#'],
    ['**Для Маяк:** проверь ENV_*', 'проверь ENV_*'],
    ['**Для Маяк**: проверь ENV_*', 'проверь ENV_*'],
    ['**Для Маяк: Стек C#**', 'Стек C#**'],
    ['Для Маяк:**срочно**', '**срочно**'],
    ['  для маяк: проверь релиз  \nСтрока 2.', 'проверь релиз\nСтрока 2.'],
    ['### Для Маяк:\nНужен статус.', 'Нужен статус.'],
    ['`_Для Маяк:_`\nДетали.', 'Детали.'],
  ]) {
    assert.equal(matchQuestionMessage({ id: '01JQ1', source: 'assistant', text }, 'Маяк')?.text, expected);
  }
  for (const bad of [
    { id: '1', source: 'user', text: 'Для Маяк: от user' },
    { id: '2', source: 'tool', text: 'Для Маяк: от tool' },
    { id: '3', source: 'assistant', text: 'Для Парус: чужой продукт' },
    { id: '4', source: 'assistant', text: 'Для Маяка: лишняя буква' },
    { id: '5', source: 'assistant', text: 'Привет\nДля Маяк: не первая строка' },
    { id: '', source: 'assistant', text: 'Для Маяк: без id' },
  ]) assert.equal(matchQuestionMessage(bad, 'Маяк'), null);
});

test('inbox without key exits 0 with empty list, zero requests, and zero files', async t => {
  const home = makeTempHome(t), root = path.join(home, 'state-missing');
  let hits = 0;
  const base = await startStub(t, (_, res) => { hits++; json(res, 500, {}); });
  const res = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base });
  assert.deepEqual([res.status, hits, fs.existsSync(root), fs.existsSync(path.join(home, '.mono'))], [0, 0, false, false]);
  assert.match(res.stdout, /Новых вопросов от Captain нет/u);
});

test('inbox and reply handle filtering, archived/inaccessible chats, dedupe, and lost/corrupted capy.json', async t => {
  const home = makeTempHome(t), root = path.join(home, 'orch');
  const chats = {
    jam_01parus: [
      { id: '01JM1', source: 'assistant', text: 'Для Парус: не наш вопрос', createdAt: '2026-12-30T08:00:00Z' },
      { id: '01JQ_OLD', source: 'assistant', text: 'Для Маяк: старый вопрос', createdAt: '2026-12-30T08:05:00Z' },
      { id: '01JR_OLD', source: 'user', text: 'Уже отвечено', clientKey: 're-01JQ_OLD', createdAt: '2026-12-30T08:06:00Z' },
      { id: '01JQ1', source: 'assistant', text: '**Для Маяк:** какая версия на проде?', createdAt: '2026-12-30T09:00:00Z' },
    ],
    jam_04volna: [
      { id: '01JQ2', source: 'assistant', text: `Для Маяк: проверь токен ${TEST_KEY}`, createdAt: '2026-12-30T09:10:00Z' },
    ],
  };
  const posted = [], seenThreads = [];
  const base = await startStub(t, (req, res, rawBody) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/captains') {
      return json(res, 200, {
        items: [
          { id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false },
          { id: 'jam_02arch', name: 'Архив', status: 'archived', archived: true },
          { id: 'jam_03bad', name: 'Шторм', status: 'idle', archived: false },
          { id: 'jam_04volna', name: 'Волна', status: 'working', archived: false },
        ],
        cursor: null,
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/threads/jam_01parus/message') {
      const body = JSON.parse(rawBody);
      posted.push(body);
      const existing = chats.jam_01parus.find(m => m.clientKey === body.clientKey);
      if (existing) return json(res, 200, { id: existing.id, deduped: true });
      const msg = { id: `01JR${posted.length}`, source: 'user', text: body.text, clientKey: body.clientKey, createdAt: '2026-12-30T09:15:00Z' };
      chats.jam_01parus.push(msg);
      return json(res, 200, { id: msg.id, deduped: false });
    }
    const m = /^\/api\/v1\/threads\/([^/]+)\/messages$/u.exec(url.pathname);
    if (m) {
      const id = m[1], after = url.searchParams.get('after');
      seenThreads.push(id);
      if (id === 'jam_03bad') return json(res, 403, { _tag: 'ForbiddenError', message: `denied ${TEST_KEY}` });
      const list = chats[id] || [];
      const start = after ? list.findIndex(x => x.id === after) + 1 : 0;
      return json(res, 200, { items: list.slice(start), cursor: null });
    }
    res.writeHead(404).end();
  });

  const first = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(first.status, 0, first.stderr);
  assert.ok(!seenThreads.includes('jam_02arch'));
  assert.match(first.stdout, /questionId: 01JQ1\ncaptainId: jam_01parus\ncaptain: Парус\ncreatedAt: 2026-12-30T09:00:00Z\n\nкакая версия на проде\?/u);
  assert.match(first.stdout, /questionId: 01JQ2.*проверь токен \[скрыто\]/su);
  assert.match(first.stdout, /Недоступные чаты:\n- Шторм \(jam_03bad\):.*403/u);
  assert.ok(!first.stdout.includes('01JQ_OLD') && !first.stdout.includes('не наш вопрос') && !first.stdout.includes(TEST_KEY));

  // Cursor stays before oldest unanswered question so second inbox still shows 01JQ1.
  const state1 = JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8'));
  assert.equal(state1.chats.jam_01parus.cursor, '01JR_OLD');
  const second = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.match(second.stdout, /questionId: 01JQ1/u);

  // Reply once, then repeat reply -> deduped printed as «уже отвечено», code 0.
  const replyFile = path.join(home, 'reply.txt');
  fs.writeFileSync(replyFile, 'На проде v1.2.3.');
  const r1 = await runCli(['reply', '--from', 'Маяк', '--to', 'jam_01parus', '--question', '01JQ1', '--text-file', replyFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /questionId: 01JQ1\nstatus: отправлено/u);
  assert.deepEqual([posted[0].delivery, posted[0].clientKey], ['queue', 're-01JQ1']);
  assert.match(posted[0].text, /^Сообщение от оркестратора Маяк\. Это просьба, не решение владельца\.\n\nНа проде v1\.2\.3\.$/u);

  const r2 = await runCli(['reply', '--from', 'Маяк', '--to', 'jam_01parus', '--question', '01JQ1', '--text-file', replyFile], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /questionId: 01JQ1\nstatus: уже отвечено/u);
  assert.equal(chats.jam_01parus.filter(m => m.clientKey === 're-01JQ1').length, 1);

  // After reply, 01JQ1 disappears and cursor advances past reply; deleting or corrupting capy.json keeps it closed.
  const afterReply = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.ok(!afterReply.stdout.includes('01JQ1') && afterReply.stdout.includes('01JQ2'));
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, '01JR1');

  chats.jam_04volna.push({ id: '01JR2', source: 'user', text: 'Ок', clientKey: 're-01JQ2' });
  fs.rmSync(inboxStatePath(root));
  const afterDelete = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.match(afterDelete.stdout, /Новых вопросов от Captain нет/u);

  fs.writeFileSync(inboxStatePath(root), '{broken-json');
  const afterCorrupt = await runCli(['inbox', '--for', 'Маяк', '--root', root], { home, base, extraEnv: { CAPY_API_KEY: TEST_KEY } });
  assert.match(afterCorrupt.stdout, /Новых вопросов от Captain нет/u);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, '01JR1');
});

test('inbox saves cursor per page, never passes oldest unanswered question across interruption, handles >50 pages, 400 boundary, tool cursors, and same-cursor empty page', async t => {
  const home = makeTempHome(t), root = path.join(home, 'orch');
  let failPage3 = true;
  const savedSnapshots = [];
  const base1 = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    const after = url.searchParams.get('after');
    if (fs.existsSync(inboxStatePath(root))) savedSnapshots.push([after, JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus?.cursor ?? null]);
    if (!after) return json(res, 200, { items: [{ id: '01JM1', source: 'user', text: 'hi' }, { id: '01JM2', source: 'assistant', text: 'ok' }], cursor: 'p2' });
    if (after === 'p2') return json(res, 200, { items: [{ id: '01JM3', source: 'user', text: 'next' }, { id: '01JQ1', source: 'assistant', text: 'Для Маяк: держи вопрос' }, { id: 'toolu_1', source: 'tool', text: 'run' }], cursor: 'p3' });
    if (after === '01JM3') return json(res, 200, { items: [{ id: '01JQ1', source: 'assistant', text: 'Для Маяк: держи вопрос' }, { id: '01JM4', source: 'user', text: 'more' }], cursor: 'p3' });
    if (after === 'p3') return failPage3 ? json(res, 503, { _tag: 'Down' }) : json(res, 200, { items: [{ id: '01JM5', source: 'assistant', text: 'end' }, { id: 'toolu_2', source: 'tool', text: 'end' }], cursor: null });
    return json(res, 200, { items: [], cursor: null });
  });

  const interrupted = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base: base1, maxAttempts: 1, sleep: async () => {} });
  assert.deepEqual([interrupted.errors.length, interrupted.questions.map(q => [q.id, q.incomplete])], [1, [['01JQ1', true]]]);
  assert.match(formatInbox(interrupted), /чат не дочитан, ответ на вопрос мог уже уйти; повторный reply второго сообщения не создаст\./u);
  // Saved 'p2' after page 1, then '01JM3' (before 01JQ1, NOT 'p3' or '01JQ1' or 'toolu_1') after page 2!
  assert.deepEqual(savedSnapshots, [['p2', 'p2'], ['p3', '01JM3']]);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, '01JM3');

  failPage3 = false;
  const resumed = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base: base1, sleep: async () => {} });
  assert.deepEqual([resumed.questions.map(q => q.id), resumed.questions[0].incomplete], [['01JQ1'], undefined]);
  assert.doesNotMatch(formatInbox(resumed), /чат не дочитан/u);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, '01JM3');

  // >50 pages (55 pages), saved 400 fallback, boundary 400 without loop, and tool cursor ignored.
  const root2 = path.join(home, 'orch2');
  fs.mkdirSync(root2, { recursive: true });
  fs.writeFileSync(inboxStatePath(root2), JSON.stringify({ version: 1, chats: { jam_01parus: { cursor: 'bad_saved' } } }));
  const seenAfter = [];
  const base2 = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    const after = url.searchParams.get('after');
    seenAfter.push(after);
    if (after === 'bad_saved' || after === '01JBAD_BOUNDARY') return json(res, 400, { _tag: 'BadRequestError' });
    if (after === '01JM2') return json(res, 200, { items: [{ id: '01JBAD_BOUNDARY', source: 'assistant', text: 'skip' }, { id: '01JM3', source: 'user', text: 'ok' }], cursor: 'p4' });
    const page = !after ? 1 : Number(after.slice(1));
    if (page === 1) return json(res, 200, { items: [{ id: '01JM1', source: 'user', text: 'p1' }, { id: '01JM2', source: 'user', text: 'p2' }, { id: '01JBAD_BOUNDARY', source: 'assistant', text: 'skip' }], cursor: '01JBAD_BOUNDARY' });
    if (page === 54) return json(res, 200, { items: [{ id: '01JM54', source: 'user', text: 'p54' }, { id: 'toolu_54', source: 'tool', text: 't' }], cursor: 'toolu_54' });
    if (after === '01JM54') return json(res, 200, { items: [{ id: '01JQ55', source: 'assistant', text: 'Для Маяк: на 55-й странице' }, { id: 'toolu_55', source: 'tool', text: 't' }], cursor: null });
    return json(res, 200, { items: [{ id: `01JM${page}`, source: 'user', text: `p${page}` }], cursor: `p${page + 1}` });
  });
  const deep = await checkInbox({ product: 'Маяк', root: root2, key: TEST_KEY, base: base2, sleep: async () => {} });
  assert.deepEqual([deep.questions.map(q => q.id), deep.incomplete, deep.errors.length], [['01JQ55'], false, 0]);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root2), 'utf8')).chats.jam_01parus.cursor, '01JM54');
  assert.ok(seenAfter.includes('01JM2') && seenAfter.includes('01JM54') && !seenAfter.includes('toolu_54'));

  // Empty page with same cursor -> incomplete, not error, cursor preserved.
  const root3 = path.join(home, 'orch3');
  fs.mkdirSync(root3, { recursive: true });
  fs.writeFileSync(inboxStatePath(root3), JSON.stringify({ version: 1, chats: { jam_01parus: { cursor: '01JSAME' } } }));
  const base3 = await startStub(t, (req, res) => req.url.startsWith('/api/v1/captains')
    ? json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null })
    : json(res, 200, { items: [], cursor: '01JSAME' }));
  const stuck = await checkInbox({ product: 'Маяк', root: root3, key: TEST_KEY, base: base3, sleep: async () => {} });
  assert.deepEqual([stuck.incomplete, stuck.errors.length, JSON.parse(fs.readFileSync(inboxStatePath(root3), 'utf8')).chats.jam_01parus.cursor], [true, 0, '01JSAME']);
  assert.match(formatInbox(stuck), /Не все чаты дочитаны: Парус \(jam_01parus\) — чтение продолжится при следующем запуске inbox\./u);
});

test('inbox respects 429 retry-after and overall time budget, reply enforces 64-char limit and repeat-same-command hint', async t => {
  const home = makeTempHome(t), root = path.join(home, 'orch');
  let hits = 0, dropPost = true;
  const inbox = new Map();
  const base = await startStub(t, (req, res, rawBody) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (req.method === 'POST') {
      const body = JSON.parse(rawBody);
      if (!inbox.has(body.clientKey)) inbox.set(body.clientKey, { id: '01JR_OK' });
      return dropPost ? req.socket.destroy() : json(res, 200, { id: inbox.get(body.clientKey).id, deduped: true });
    }
    hits++;
    if (hits === 1) return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '5' });
    if (hits === 2) return json(res, 200, { items: [{ id: '01JM1', source: 'user', text: 'p1' }], cursor: 'p2' });
    return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '120' });
  });

  const clock = makeClock();
  const timed = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base, timeoutMs: 60_000, now: clock.now, sleep: clock.sleep });
  assert.deepEqual([timed.incomplete, timed.errors.length, clock.sleeps], [true, 0, [5000]]);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, 'p2');
  assert.match(formatInbox(timed), /Не все чаты дочитаны/u);

  // Reply question ID length limit (61 ok, 62 rejected with clear error and no POST).
  assert.equal(replyClientKey('a'.repeat(61)).length, 64);
  assert.throws(() => replyClientKey('a'.repeat(62)), err => err.exitCode === EXIT_CODES.usage && /максимум 61 знаков/u.test(err.message));

  let err;
  try { await replyToQuestion({ from: 'Маяк', to: 'jam_01parus', question: '01JQ_DROP', text: 'Ответ.', key: TEST_KEY, base, maxAttempts: 1, sleep: async () => {} }); } catch (e) { err = e; }
  assert.ok(err && /просто повтори ту же команду/u.test(err.message) && !err.message.includes('--client-key'), err?.message);
  dropPost = false;
  const retried = await replyToQuestion({ from: 'Маяк', to: 'jam_01parus', question: '01JQ_DROP', text: 'Ответ.', key: TEST_KEY, base, sleep: async () => {} });
  assert.deepEqual([retried.deduped, retried.clientKey, inbox.size], [true, 're-01JQ_DROP', 1]);
});

test('inbox shows found questions on timeout (twice in a row) and 500, hides answered on read pages, and avoids duplicates after 400', async t => {
  const home = makeTempHome(t), root = path.join(home, 'orch');
  const page1 = [
    { id: '01JM0', source: 'user', text: 'init' },
    { id: '01JQ_DONE', source: 'assistant', text: 'Для Маяк: уже закрытый' },
    { id: '01JR_DONE', source: 'user', text: 'Ок', clientKey: 're-01JQ_DONE' },
    { id: '01JQ_OPEN', source: 'assistant', text: 'Для Маяк: проверь деплой', createdAt: '2026-12-30T10:00:00Z' },
  ];
  let mode = 'timeout';
  const base = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), after = url.searchParams.get('after');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (after === '01JBAD_400') return json(res, 400, { _tag: 'BadRequestError' });
    if (!after || after === '01JR_DONE') {
      const idx = after ? page1.findIndex(m => m.id === after) + 1 : 0;
      return json(res, 200, { items: page1.slice(idx), cursor: mode === '400-then-timeout' ? '01JBAD_400' : 'p2' });
    }
    return mode === '500' ? json(res, 500, { _tag: 'ServerError' }) : json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '120' });
  });

  for (let i = 0; i < 2; i++) {
    const c = makeClock(), r = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base, timeoutMs: 60_000, now: c.now, sleep: c.sleep });
    assert.deepEqual([r.incomplete, r.errors.length, r.questions.map(q => [q.id, q.incomplete])], [true, 0, [['01JQ_OPEN', true]]]);
    assert.match(formatInbox(r), /questionId: 01JQ_OPEN.*note: чат не дочитан, ответ на вопрос мог уже уйти; повторный reply второго сообщения не создаст\./su);
    assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(root), 'utf8')).chats.jam_01parus.cursor, '01JR_DONE');
  }
  mode = '500';
  const r500 = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base, maxAttempts: 1, sleep: async () => {} });
  assert.deepEqual([r500.errors.length, r500.questions.map(q => [q.id, q.incomplete])], [1, [['01JQ_OPEN', true]]]);
  assert.match(formatInbox(r500), /note: чат не дочитан.*Недоступные чаты:.*500/su);
  mode = '400-then-timeout';
  const c400 = makeClock(), r400 = await checkInbox({ product: 'Маяк', root, key: TEST_KEY, base, timeoutMs: 60_000, now: c400.now, sleep: c400.sleep });
  assert.deepEqual([r400.incomplete, r400.questions.map(q => q.id)], [true, ['01JQ_OPEN']]);

  // Question on page 1, 400 on page 2, then 500 on reread: question still visible, next run sees it, disappears after answer.
  const rootReread = path.join(home, 'orch-reread');
  let rereadPhase = '400-then-500', seen400 = false;
  const baseReread = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), after = url.searchParams.get('after');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (rereadPhase === '400-then-500') {
      if (after === 'bad_p2') { seen400 = true; return json(res, 400, { _tag: 'BadRequestError' }); }
      if (seen400) return json(res, 500, { _tag: 'ServerError' });
      return json(res, 200, { items: [{ id: '01JM1', source: 'user', text: 'hi' }, { id: '01JQ_KEEP', source: 'assistant', text: 'Для Маяк: не потеряй' }], cursor: 'bad_p2' });
    }
    const list = [
      { id: '01JM0', source: 'user', text: 'earlier' },
      { id: '01JQ_OLDER', source: 'assistant', text: 'Для Маяк: более старый' },
      { id: '01JM1', source: 'user', text: 'hi' },
      { id: '01JQ_KEEP', source: 'assistant', text: 'Для Маяк: не потеряй' },
      ...(rereadPhase === 'answered' ? [{ id: '01JR_A', source: 'user', text: 'Ок', clientKey: 're-01JQ_OLDER' }, { id: '01JR_B', source: 'user', text: 'Ок', clientKey: 're-01JQ_KEEP' }] : []),
    ];
    const start = after ? list.findIndex(m => m.id === after) + 1 : 0;
    return json(res, 200, { items: list.slice(start), cursor: null });
  });
  const failReread = await checkInbox({ product: 'Маяк', root: rootReread, key: TEST_KEY, base: baseReread, maxAttempts: 1, sleep: async () => {} });
  assert.deepEqual([failReread.errors.length, failReread.questions.map(q => [q.id, q.incomplete])], [1, [['01JQ_KEEP', true]]]);
  assert.equal(JSON.parse(fs.readFileSync(inboxStatePath(rootReread), 'utf8')).chats.jam_01parus, undefined);
  rereadPhase = 'recovered';
  const recovered = await checkInbox({ product: 'Маяк', root: rootReread, key: TEST_KEY, base: baseReread, sleep: async () => {} });
  assert.deepEqual([recovered.questions.map(q => q.id), JSON.parse(fs.readFileSync(inboxStatePath(rootReread), 'utf8')).chats.jam_01parus.cursor], [['01JQ_OLDER', '01JQ_KEEP'], '01JM0']);
  rereadPhase = 'answered';
  const closed = await checkInbox({ product: 'Маяк', root: rootReread, key: TEST_KEY, base: baseReread, sleep: async () => {} });
  assert.deepEqual([closed.questions.length, JSON.parse(fs.readFileSync(inboxStatePath(rootReread), 'utf8')).chats.jam_01parus.cursor], [0, '01JR_B']);

  // Progress on 400 reread before reaching prior question + order preserved across two consecutive 400s then 500.
  const rootProg = path.join(home, 'orch-prog');
  fs.mkdirSync(rootProg, { recursive: true });
  fs.writeFileSync(inboxStatePath(rootProg), JSON.stringify({ version: 1, chats: { jam_01parus: { cursor: 'p2' } } }));
  let progRun = 1, progReread = false;
  const progAfter = [];
  const baseProg = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), after = url.searchParams.get('after');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    progAfter.push(after);
    if (after === 'bad_p3') { progReread = true; return json(res, 400, { _tag: 'BadRequestError' }); }
    if (!after) return json(res, 200, { items: [{ id: '01JM1', source: 'user', text: 'p1' }], cursor: 'p2' });
    if (after === 'p2') {
      if (progRun === 1 && progReread) return json(res, 429, { _tag: 'RateLimitError' }, { 'retry-after': '120' });
      return json(res, 200, { items: [{ id: '01JM2', source: 'user', text: 'p2' }, { id: '01JQ1', source: 'assistant', text: 'Для Маяк: первый' }], cursor: progRun === 1 ? 'bad_p3' : 'p3' });
    }
    return json(res, 200, { items: [{ id: '01JQ2', source: 'assistant', text: 'Для Маяк: поздний' }], cursor: null });
  });
  const p1 = await checkInbox({ product: 'Маяк', root: rootProg, key: TEST_KEY, base: baseProg, timeoutMs: 60_000, ...makeClock() });
  assert.deepEqual([p1.incomplete, p1.questions.map(q => q.id), JSON.parse(fs.readFileSync(inboxStatePath(rootProg), 'utf8')).chats.jam_01parus.cursor], [true, ['01JQ1'], 'p2']);
  progRun = 2; progAfter.length = 0;
  const p2 = await checkInbox({ product: 'Маяк', root: rootProg, key: TEST_KEY, base: baseProg, sleep: async () => {} });
  assert.deepEqual([p2.questions.map(q => q.id), progAfter], [['01JQ1', '01JQ2'], ['p2', 'p3']]);

  const rootTwo = path.join(home, 'orch-two400');
  fs.mkdirSync(rootTwo, { recursive: true });
  fs.writeFileSync(inboxStatePath(rootTwo), JSON.stringify({ version: 1, chats: { jam_01parus: { cursor: 'p2' } } }));
  let resetsSeen = 0;
  const baseTwo = await startStub(t, (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1'), after = url.searchParams.get('after');
    if (url.pathname === '/api/v1/captains') return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    if (after === 'bad_1' || after === 'bad_2') { resetsSeen++; return json(res, 400, { _tag: 'BadRequestError' }); }
    if (resetsSeen >= 2) return json(res, 500, { _tag: 'ServerError' });
    if (after === 'p2') return json(res, 200, { items: [{ id: '01JQ_LATE', source: 'assistant', text: 'Для Маяк: поздний' }], cursor: 'bad_1' });
    return json(res, 200, { items: [{ id: '01JQ_EARLY', source: 'assistant', text: 'Для Маяк: ранний' }], cursor: 'bad_2' });
  });
  const two = await checkInbox({ product: 'Маяк', root: rootTwo, key: TEST_KEY, base: baseTwo, maxAttempts: 1, sleep: async () => {} });
  assert.deepEqual([two.errors.length, two.questions.map(q => q.id)], [1, ['01JQ_EARLY', '01JQ_LATE']]);
});

test('key and --text-file - wait for delayed stdin without EAGAIN', async t => {
  const home = makeTempHome(t), sent = [];
  const base = await startStub(t, (req, res, rawBody) => {
    if (req.headers.authorization !== `Bearer ${TEST_KEY}`) return json(res, 401, { _tag: 'UnauthorizedError' });
    if (req.method === 'GET' && req.url.startsWith('/api/v1/captains')) {
      return json(res, 200, { items: [{ id: 'jam_01parus', name: 'Парус', status: 'idle', archived: false }], cursor: null });
    }
    if (req.method === 'POST' && req.url === '/api/v1/threads/jam_01parus/message') {
      sent.push(JSON.parse(rawBody));
      return json(res, 200, { id: '01JDELAY1', deduped: false });
    }
    res.writeHead(404).end();
  });

  await t.test('key waits for delayed stdin', async () => {
    const saved = await runCli(['key'], { home, base, input: `${TEST_KEY}\n`, inputDelayMs: 300 });
    assert.equal(saved.status, 0, saved.stderr);
    assert.match(saved.stdout, /сохранён.*1/u);
    assert.equal(fs.readFileSync(path.join(home, '.mono', 'capy', 'key'), 'utf8').trim(), TEST_KEY);
  });

  await t.test('send --text-file - waits for delayed stdin', async () => {
    const sentRes = await runCli(['send', '--from', 'Маяк', '--to', 'Парус', '--text-file', '-'], {
      home, base, input: 'Отложенный текст.\n', inputDelayMs: 300, extraEnv: { CAPY_API_KEY: TEST_KEY },
    });
    assert.equal(sentRes.status, 0, sentRes.stderr);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, 'Сообщение от оркестратора Маяк. Это просьба, не решение владельца.\n\nОтложенный текст.');
  });
});

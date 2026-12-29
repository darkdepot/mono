#!/usr/bin/env node
// MONO-1408: save Capy key, list available Captains, and send a queued message once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from './mono-home.mjs';

export const DEFAULT_API_BASE = 'https://api.capy.ai/api/v1';
const CAPTAINS_PAGE_LIMIT = 100, MAX_PAGES = 50, MAX_CLIENT_KEY = 64;
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_MAX_ATTEMPTS = 4, DEFAULT_BASE_DELAY_MS = 250, DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
const SELF = import.meta.filename;
const KEY_CMD = `передай ключ на стандартный ввод, например: pbpaste | node "${SELF}" key`;
const MISSING_KEY_HINT = `Нет ключа Capy: ${KEY_CMD} (или задай CAPY_API_KEY).`;
const STATUS_ERRORS = {
  400: 'Capy отклонил запрос (400)',
  401: `Ключ Capy отклонён (401): проверь или обнови его — ${KEY_CMD}`,
  403: 'Ключ Capy не имеет доступа (403)',
  404: 'Captain не найден или недоступен этому ключу (404)',
  409: 'Конфликт состояния в Capy (409)',
  429: 'Превышен лимит запросов Capy (429)',
};
const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

export function redactSecret(text, secret) {
  let out = String(text ?? '');
  if (secret) {
    for (const value of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) {
      if (value) out = out.split(value).join('[скрыто]');
    }
  }
  return out.replace(/Bearer\s+[^\s"'`\]})>,;]+/giu, 'Bearer [скрыто]');
}

const cleanSnippet = (text, secret, max = 180) => {
  const flat = redactSecret(text, secret).replace(/\s+/gu, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

export const keyPath = (env = process.env) => path.join(monoHome(env.HOME || os.homedir()), 'capy', 'key');

function validateKeyValue(raw) {
  const key = String(raw ?? '').trim();
  if (!key) throw new Error(`Пустой ключ Capy: ${KEY_CMD}.`);
  if (/[\s\r\n\0]/u.test(key)) throw new Error('Некорректный ключ Capy: ожидается одна строка без пробелов и переносов.');
  return key;
}

export function readKey(env = process.env) {
  const fromEnv = env.CAPY_API_KEY?.trim();
  if (fromEnv) return validateKeyValue(fromEnv);
  let raw;
  try { raw = fs.readFileSync(keyPath(env), 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(MISSING_KEY_HINT);
    throw new Error(`Не удалось прочитать файл ключа Capy: ${error.code || error.message}`);
  }
  const key = raw.trim();
  if (!key) throw new Error(MISSING_KEY_HINT);
  return validateKeyValue(key);
}

export function saveKey(rawKey, env = process.env) {
  const key = validateKeyValue(rawKey);
  const file = keyPath(env), dir = path.dirname(file);
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Папка ключа Capy не должна быть символической ссылкой.');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const temp = path.join(dir, `.key.${crypto.randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  let open = true;
  try {
    fs.writeFileSync(fd, `${key}\n`);
    fs.closeSync(fd);
    open = false;
    fs.renameSync(temp, file);
  } catch (error) {
    if (open) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
  return file;
}

export function removeKey(env = process.env) {
  try { fs.unlinkSync(keyPath(env)); return true; } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

export function parseRetryAfter(header, nowMs = Date.now()) {
  const value = String(header ?? '').trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/u.test(value)) return Math.max(0, Math.ceil(Number(value) * 1000));
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : null;
}

const apiBase = (env = process.env) => (env.CAPY_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/u, '');

function formatApiError(status, rawBody, secret, extra = '') {
  const head = STATUS_ERRORS[status] ?? (status >= 500 && status <= 599 ? `Ошибка сервера Capy (${status})` : `Ошибка Capy (${status})`);
  const prefix = extra ? `${head}: ${extra}` : head;
  let detail = '';
  const trimmed = String(rawBody ?? '').trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      detail = [parsed?._tag, parsed?.message ?? parsed?.error]
        .filter(item => typeof item === 'string' && item.trim())
        .map(item => cleanSnippet(item, secret, 160)).join(': ');
    } catch {
      if (!trimmed.startsWith('<')) detail = cleanSnippet(trimmed, secret, 160);
    }
  }
  return redactSecret(detail ? `${prefix} [${detail}].` : `${prefix}.`, secret);
}

export async function capyRequest(pathname, options = {}) {
  const {
    method = 'GET', body, env = process.env, key = readKey(env), base = apiBase(env),
    timeoutMs = DEFAULT_TIMEOUT_MS, maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS, maxRetryAfterMs = DEFAULT_MAX_RETRY_AFTER_MS,
    fetchImpl = fetch, sleep = sleepMs,
  } = options;
  const secret = validateKeyValue(key);
  const url = `${base.replace(/\/+$/u, '')}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  const headers = { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  let uncertain = false;
  const fail = (message, forceUncertain = false) => Object.assign(new Error(message), uncertain || forceUncertain ? { uncertain: true } : {});
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response, raw;
    try {
      response = await fetchImpl(url, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      raw = await response.text();
    } catch (error) {
      uncertain = true;
      if (attempt < maxAttempts) { await sleep(baseDelayMs * 2 ** (attempt - 1)); continue; }
      throw fail(redactSecret(`Не удалось связаться с Capy после ${maxAttempts} попыток: ${error?.message || error}.`, secret));
    }
    if (response.ok) {
      if (!raw.trim()) return {};
      try { return JSON.parse(raw); } catch { throw fail(redactSecret(`Capy вернул некорректный JSON (${response.status}).`, secret), true); }
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'));
      const tail = !uncertain && method === 'POST' ? 'сообщение не отправлено, повтори позже' : 'повтори позже';
      if (retryAfterMs !== null && retryAfterMs > maxRetryAfterMs) {
        throw fail(formatApiError(429, raw, secret, `Capy просит подождать ${Math.ceil(retryAfterMs / 1000)} с, ${tail}`));
      }
      if (attempt < maxAttempts) { await sleep(retryAfterMs ?? baseDelayMs * 2 ** (attempt - 1)); continue; }
      throw fail(formatApiError(429, raw, secret, tail));
    } else if (response.status >= 500 && response.status <= 599) {
      uncertain = true;
      if (attempt < maxAttempts) { await sleep(baseDelayMs * 2 ** (attempt - 1)); continue; }
      throw fail(formatApiError(response.status, raw, secret, `после ${maxAttempts} попыток`));
    }
    throw fail(formatApiError(response.status, raw, secret));
  }
}

export const isArchivedCaptain = captain => Boolean(captain?.archived) || captain?.status === 'archived';

export async function listCaptains(options = {}) {
  const captains = [], seenCursors = new Set();
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = cursor ? `?limit=${CAPTAINS_PAGE_LIMIT}&cursor=${encodeURIComponent(cursor)}` : `?limit=${CAPTAINS_PAGE_LIMIT}`;
    const data = await capyRequest(`/captains${query}`, options);
    if (!Array.isArray(data?.items)) throw new Error('Неожиданный ответ Capy: в /captains отсутствует массив items.');
    captains.push(...data.items);
    const next = typeof data.cursor === 'string' && data.cursor.trim() ? data.cursor : null;
    if (!next) return captains;
    if (seenCursors.has(next)) throw new Error('Capy вернул повторяющийся курсор списка Captain.');
    seenCursors.add(next);
    cursor = next;
  }
  throw new Error(`Список Captain превысил предел в ${MAX_PAGES} страниц.`);
}

export function formatCaptains(captains) {
  if (!captains.length) return 'Доступных Captain нет.';
  return captains.map(c => {
    const state = isArchivedCaptain(c) ? 'archived' : (c.status || 'unknown');
    const desc = String(c.description ?? '').replace(/\s+/gu, ' ').trim();
    return `${c.name || '(без имени)'} | ${c.id} | ${state}${desc ? ` | ${desc}` : ''}`;
  }).join('\n');
}

export function findCaptain(captains, target) {
  const query = String(target ?? '').trim();
  if (!query) throw new Error('Укажи получателя через --to <имя или id>.');
  const byId = captains.find(c => c?.id === query);
  const matches = byId ? [byId] : captains.filter(c => String(c?.name ?? '').trim().toLowerCase() === query.toLowerCase());
  if (matches.length === 1) {
    const [only] = matches;
    if (isArchivedCaptain(only)) {
      throw new Error(`Captain «${only.name}» (${only.id}) в архиве: сообщение вернуло бы чат из архива, ничего не отправлено. Выбери активного Captain или сначала верни его из архива в Capy.`);
    }
    return only;
  }
  if (matches.length > 1) {
    throw new Error(`Найдено несколько Captain с именем «${query}», ничего не отправлено. Передай точный id через --to <id>:\n${formatCaptains(matches)}`);
  }
  throw new Error(`Captain «${query}» не найден, ничего не отправлено. Передай id из списка через --to <id>:\n${formatCaptains(captains)}`);
}

export function formatOutgoingText(from, text) {
  const product = String(from ?? '').trim(), body = String(text ?? '').trim();
  if (!product) throw new Error('Укажи имя продукта через --from <продукт>.');
  if (!body) throw new Error('Текст сообщения пуст, ничего не отправлено.');
  const prefix = `Сообщение от оркестратора ${product}. Это просьба, не решение владельца.`;
  return body.startsWith(prefix) ? body : `${prefix}\n\n${body}`;
}

export async function sendMessage({ from, to, text, clientKey, ...options }) {
  const outgoing = formatOutgoingText(from, text);
  const dedupeKey = clientKey === undefined ? `mono-${crypto.randomUUID()}` : String(clientKey).trim();
  if (!dedupeKey || dedupeKey.length > MAX_CLIENT_KEY) throw new Error(`clientKey должен быть от 1 до ${MAX_CLIENT_KEY} знаков.`);
  const captain = findCaptain(await listCaptains(options), to);
  let response;
  try {
    response = await capyRequest(`/threads/${encodeURIComponent(captain.id)}/message`, {
      ...options, method: 'POST', body: { text: outgoing, delivery: 'queue', clientKey: dedupeKey },
    });
    if (typeof response?.id !== 'string' || !response.id.trim()) {
      throw Object.assign(new Error('Неожиданный ответ Capy: после отправки сообщения отсутствует id.'), { uncertain: true });
    }
  } catch (error) {
    if (error?.uncertain) {
      throw new Error(`${error.message} Сообщение могло дойти: чтобы не отправить второе, повтори ту же команду с --client-key ${dedupeKey}`);
    }
    throw error;
  }
  return { id: response.id, deduped: Boolean(response.deduped), captainId: captain.id, captainName: captain.name };
}

function readStdinText(emptyHint) {
  if (process.stdin.isTTY) throw new Error(emptyHint);
  return fs.readFileSync(0, 'utf8');
}

function parseSendArgs(argv) {
  const values = { from: null, to: null, textFile: null, clientKey: undefined };
  const map = { '--from': 'from', '--to': 'to', '--text-file': 'textFile', '--client-key': 'clientKey' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq), field = map[flag];
    if (!field) throw Object.assign(new Error(`Неизвестный аргумент: ${flag}`), { exitCode: 2 });
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined) throw Object.assign(new Error(`Для ${flag} нужно значение.`), { exitCode: 2 });
    values[field] = value;
  }
  if (!values.from || !values.to || !values.textFile) {
    throw Object.assign(new Error('Нужны флаги --from <продукт> --to <имя или id> --text-file <файл или ->.'), { exitCode: 2 });
  }
  return values;
}

function usage(exitCode = 2) {
  const out = exitCode === 0 ? console.log : console.error;
  out(`Использование:\n  pbpaste | node "${SELF}" key\n  node "${SELF}" key --remove\n  node "${SELF}" list\n  node "${SELF}" send --from <продукт> --to <имя или id> --text-file <файл или -> [--client-key <ключ>]`);
  process.exit(exitCode);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') usage(command ? 0 : 2);
  let loadedSecret = process.env.CAPY_API_KEY?.trim() || '';
  try {
    if (command === 'key') {
      if (rest.length === 1 && rest[0] === '--remove') {
        console.log(removeKey() ? 'Ключ Capy удалён.' : 'Ключ Capy уже отсутствует.');
        return;
      }
      if (rest.length > 0) {
        console.error(`Ключ передаётся не в аргументах: ${KEY_CMD}. Для удаления: node "${SELF}" key --remove.`);
        process.exit(2);
      }
      const key = validateKeyValue(readStdinText(`Пустой ключ Capy: ${KEY_CMD}.`));
      loadedSecret = key;
      const captains = await listCaptains({ key });
      saveKey(key);
      console.log(`Ключ Capy проверен и сохранён (доступно Captain: ${captains.length}).`);
      return;
    }
    if (command === 'list') {
      if (rest.length > 0) usage(2);
      const key = readKey();
      loadedSecret = key;
      console.log(redactSecret(formatCaptains(await listCaptains({ key })), loadedSecret));
      return;
    }
    if (command === 'send') {
      const { from, to, textFile, clientKey } = parseSendArgs(rest);
      let text;
      if (textFile === '-') text = readStdinText('Передай текст сообщения через стандартный ввод или укажи файл в --text-file.');
      else { try { text = fs.readFileSync(textFile, 'utf8'); } catch { throw new Error(`Не удалось прочитать файл сообщения ${textFile}, ничего не отправлено.`); } }
      const key = readKey();
      loadedSecret = key;
      const result = await sendMessage({ from, to, text, clientKey, key });
      console.log(redactSecret(`messageId: ${result.id}\ncaptainId: ${result.captainId}\ncaptain: ${result.captainName}\ndeduped: ${result.deduped}`, loadedSecret));
      return;
    }
    usage(2);
  } catch (error) {
    console.error(redactSecret(error?.message || String(error), loadedSecret));
    process.exit(error?.exitCode ?? 1);
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  await main(process.argv.slice(2));
}

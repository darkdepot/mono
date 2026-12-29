#!/usr/bin/env node
// MONO-1408, MONO-1409: Capy key, list Captains, send queued messages, and ask/wait for labeled replies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monoHome } from './mono-home.mjs';

export const DEFAULT_API_BASE = 'https://api.capy.ai/api/v1';
const CAPTAINS_PAGE_LIMIT = 100, MESSAGES_PAGE_LIMIT = 200, MAX_PAGES = 50, MAX_CLIENT_KEY = 64, MAX_CODE = 32;
const DEFAULT_TIMEOUT_MS = 10_000, DEFAULT_MAX_ATTEMPTS = 4, DEFAULT_BASE_DELAY_MS = 250, DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 110 * 60_000, DEFAULT_POLL_INTERVAL_MS = 12_000, DEFAULT_IDLE_CONFIRM_MS = 60_000;
export const EXIT_CODES = { replied: 0, error: 1, usage: 2, timeout: 3, unlabelled: 4, failed: 5, archived: 6 };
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
    fetchImpl = fetch, sleep = sleepMs, now = Date.now,
  } = options;
  const secret = validateKeyValue(key);
  const url = `${base.replace(/\/+$/u, '')}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  const headers = { Authorization: `Bearer ${secret}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  let uncertain = false;
  const fail = (message, extra = {}) => Object.assign(new Error(message), uncertain ? { uncertain: true } : {}, extra);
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
      try { return JSON.parse(raw); } catch { throw fail(redactSecret(`Capy вернул некорректный JSON (${response.status}).`, secret), { uncertain: true, status: response.status }); }
    }
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers?.get?.('retry-after'), now());
      const tail = !uncertain && method === 'POST' ? 'сообщение не отправлено, повтори позже' : 'повтори позже';
      if (retryAfterMs !== null && retryAfterMs > maxRetryAfterMs) {
        throw fail(formatApiError(429, raw, secret, `Capy просит подождать ${Math.ceil(retryAfterMs / 1000)} с, ${tail}`), { status: 429, retryAfterMs });
      }
      if (attempt < maxAttempts) { await sleep(retryAfterMs ?? baseDelayMs * 2 ** (attempt - 1)); continue; }
      throw fail(formatApiError(429, raw, secret, tail), { status: 429, retryAfterMs });
    } else if (response.status >= 500 && response.status <= 599) {
      uncertain = true;
      if (attempt < maxAttempts) { await sleep(baseDelayMs * 2 ** (attempt - 1)); continue; }
      throw fail(formatApiError(response.status, raw, secret, `после ${maxAttempts} попыток`), { status: response.status });
    }
    throw fail(formatApiError(response.status, raw, secret), { status: response.status });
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

export const generateQuestionCode = () => crypto.randomBytes(3).toString('hex');

export function validateQuestionCode(raw) {
  const code = String(raw ?? '').trim();
  if (!code || code.length > MAX_CODE || /[\s\r\n\0]/u.test(code)) throw Object.assign(new Error(`Код вопроса (--code) должен быть от 1 до ${MAX_CODE} знаков без пробелов и переносов.`), { exitCode: EXIT_CODES.usage });
  return code;
}

export const answerLabel = (from, code) => `Ответ для ${String(from ?? '').trim()} · ${String(code ?? '').trim()}`;

export function formatQuestionText(from, text, code) {
  const product = String(from ?? '').trim(), body = String(text ?? '').trim(), tag = validateQuestionCode(code);
  if (!product) throw new Error('Укажи имя продукта через --from <продукт>.');
  if (!body) throw new Error('Текст сообщения пуст, ничего не отправлено.');
  const prefix = `Вопрос от оркестратора ${product}. Это просьба, не решение владельца.`;
  const suffix = `Ответь отдельным сообщением в этом чате и начни его с первой строки:\n${answerLabel(product, tag)}`;
  const head = body.startsWith(prefix) ? body : `${prefix}\n\n${body}`;
  return head.endsWith(suffix) ? head : `${head}\n\n${suffix}`;
}

export function matchAnswerMessage(message, { from, code }) {
  if (message?.source !== 'assistant' || typeof message.text !== 'string') return null;
  const raw = message.text, nl = raw.indexOf('\n');
  const firstLine = (nl === -1 ? raw : raw.slice(0, nl)).replace(/\r$/u, '').trim();
  const expectedCode = String(code ?? '').trim().toLowerCase();
  if (!expectedCode) return null;
  if (from) { if (firstLine.toLowerCase() !== `ответ для ${String(from).trim().toLowerCase()} · ${expectedCode}`) return null; }
  else { const m = /^ответ для (.+?) · (\S+)$/iu.exec(firstLine); if (!m || !m[1].trim() || m[2].toLowerCase() !== expectedCode) return null; }
  return { id: message.id, firstLine, text: nl === -1 ? '' : raw.slice(nl + 1).replace(/^(?:\r?\n)+/u, '').trimEnd(), fullText: raw, authorName: message.authorName ?? null, createdAt: message.createdAt ?? null };
}

const shellArg = value => (/^[A-Za-z0-9._:@/-]+$/u.test(String(value)) ? String(value) : `'${String(value).replace(/'/gu, "'\\''")}'`);
export const formatWaitCommand = ({ to, after, code, from }, scriptPath = SELF) =>
  [`node "${scriptPath}" wait`, `--to ${shellArg(to)}`, `--after ${shellArg(after)}`, `--code ${shellArg(code)}`, ...(from ? [`--from ${shellArg(from)}`] : [])].join(' ');

export function parseTimeoutMs(raw, fallbackMs = DEFAULT_WAIT_TIMEOUT_MS) {
  if (raw === undefined) return fallbackMs;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/iu.exec(String(raw).trim());
  const ms = match ? Math.round(Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(match[2] || 'm').toLowerCase()]) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) throw Object.assign(new Error('Некорректный --timeout: укажи положительное число минут или длительность с единицей (например, 110m, 30s, 2h).'), { exitCode: EXIT_CODES.usage });
  return ms;
}

export async function sendMessage({ from, to, text, clientKey, formattedText, retryCode, ...options }) {
  const outgoing = formattedText !== undefined ? formattedText : formatOutgoingText(from, text);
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
      const codeFlag = retryCode ? ` --code ${shellArg(retryCode)}` : '';
      throw Object.assign(
        new Error(`${error.message} Сообщение могло дойти: чтобы не отправить второе, повтори ту же команду с --client-key ${shellArg(dedupeKey)}${codeFlag}`),
        { uncertain: true, clientKey: dedupeKey, ...(retryCode ? { code: retryCode } : {}) },
      );
    }
    throw error;
  }
  return { id: response.id, deduped: Boolean(response.deduped), captainId: captain.id, captainName: captain.name };
}

const isCursorMessage = item => (item?.source === 'user' || item?.source === 'assistant')
  && typeof item.id === 'string' && Boolean(item.id.trim()) && !item.id.startsWith('toolu_');
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const hasFullLabel = (text, { from, code }) => {
  if (typeof text !== 'string') return false;
  const c = escapeRe(String(code ?? '').trim());
  if (!c) return false;
  return new RegExp(`ответ для ${from ? escapeRe(String(from).trim()) : '[^\\r\\n]+?'} · ${c}(?=$|\\s)`, 'iu').test(text);
};

export async function waitForAnswer({
  to, after, code, from, waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, idleConfirmMs = DEFAULT_IDLE_CONFIRM_MS,
  requestTimeoutMs = DEFAULT_TIMEOUT_MS, now = Date.now, sleep = sleepMs, ...options
}) {
  const captainId = String(to ?? '').trim(), initialAfter = String(after ?? '').trim();
  const questionCode = validateQuestionCode(code), product = from ? String(from).trim() : '';
  if (!captainId) throw Object.assign(new Error('Укажи id Captain через --to <id Captain>.'), { exitCode: EXIT_CODES.usage });
  if (!initialAfter) throw Object.assign(new Error('Укажи id сообщения через --after <id>.'), { exitCode: EXIT_CODES.usage });
  const waitCommand = formatWaitCommand({ to: captainId, after: initialAfter, code: questionCode, from: product });
  const deadlineMs = now() + waitTimeoutMs;
  const reqOpts = { ...options, maxAttempts: 1, now };
  const seenAssistantIds = new Set(), assistantMessages = [], rejectedCursors = new Set();
  let cursor = initialAfter, lastMessageId = null, afterBoundary = true;
  let lastStatus = 'unknown', stickyStatus = null, stickySinceMs = null;

  const pollRequest = pathname => {
    const leftMs = deadlineMs - now();
    if (leftMs <= 0) return null;
    return capyRequest(pathname, { ...reqOpts, timeoutMs: Math.max(1, Math.min(requestTimeoutMs, leftMs)) });
  };

  while (deadlineMs - now() > 0) {
    let delayMs = pollIntervalMs;
    try {
      const thread = await pollRequest(`/threads/${encodeURIComponent(captainId)}`);
      if (!thread) break;
      const archived = isArchivedCaptain(thread);
      lastStatus = archived ? 'archived' : (thread?.status || 'unknown');

      let caughtUp = false, resetThisPoll = false;
      const seenPageCursors = new Set(cursor ? [cursor] : []);
      if (cursor === null) { afterBoundary = false; lastMessageId = null; }
      while (deadlineMs - now() > 0) {
        const query = cursor ? `?after=${encodeURIComponent(cursor)}&limit=${MESSAGES_PAGE_LIMIT}` : `?limit=${MESSAGES_PAGE_LIMIT}`;
        let data;
        try {
          data = await pollRequest(`/threads/${encodeURIComponent(captainId)}/messages${query}`);
        } catch (error) {
          if (error?.status === 400 && cursor !== null) {
            rejectedCursors.add(cursor);
            cursor = null; lastMessageId = null; afterBoundary = false; seenPageCursors.clear();
            if (resetThisPoll) break;
            resetThisPoll = true;
            continue;
          }
          throw error;
        }
        if (!data) break;
        if (!Array.isArray(data.items)) throw Object.assign(new Error('Неожиданный ответ Capy: в /messages отсутствует массив items.'), { uncertain: true });
        for (const item of data.items) {
          if (isCursorMessage(item) && !rejectedCursors.has(item.id)) lastMessageId = item.id;
          if (!afterBoundary) {
            if (item?.id === initialAfter || (item?.source === 'user' && hasFullLabel(item.text, { from: product, code: questionCode }))) afterBoundary = true;
            continue;
          }
          const matched = matchAnswerMessage(item, { from: product, code: questionCode });
          if (matched) return { outcome: 'replied', exitCode: EXIT_CODES.replied, captainId, status: lastStatus, code: questionCode, from: product, waitCommand, answer: matched };
          if (item?.source === 'assistant') {
            const key = item.id || `${item.createdAt || ''}:${item.text || ''}`;
            if (!seenAssistantIds.has(key)) { seenAssistantIds.add(key); assistantMessages.push({ id: item.id ?? null, text: String(item.text ?? '').trim(), createdAt: item.createdAt ?? null }); }
          }
        }
        const nextCursor = typeof data.cursor === 'string' && data.cursor.trim() ? data.cursor : null;
        if (!nextCursor) { cursor = lastMessageId ?? (cursor && !rejectedCursors.has(cursor) ? cursor : null); caughtUp = true; break; }
        const pageNext = rejectedCursors.has(nextCursor) ? lastMessageId : nextCursor;
        if (!pageNext || seenPageCursors.has(pageNext)) break;
        seenPageCursors.add(pageNext);
        cursor = pageNext;
      }

      if (deadlineMs - now() <= 0) break;
      const done = (outcome, exitCode, extra = {}) => ({ outcome, exitCode, captainId, status: lastStatus, code: questionCode, from: product, waitCommand, assistantMessages, ...extra });
      if (!caughtUp) { stickyStatus = null; stickySinceMs = null; }
      else if (archived) return done('failed', EXIT_CODES.archived, { reason: 'archived', status: 'archived' });
      else if (thread?.status === 'idle' || thread?.status === 'failed') {
        if (stickyStatus !== thread.status) { stickyStatus = thread.status; stickySinceMs = now(); }
        else if (now() - stickySinceMs >= idleConfirmMs) {
          return stickyStatus === 'idle' ? done('unlabelled', EXIT_CODES.unlabelled, { status: 'idle' }) : done('failed', EXIT_CODES.failed, { reason: 'failed', status: 'failed' });
        }
      } else { stickyStatus = null; stickySinceMs = null; }
    } catch (error) {
      stickyStatus = null; stickySinceMs = null;
      const retryable = error?.status === 429 || (error?.status >= 500 && error?.status <= 599) || !error?.status || error?.uncertain;
      if (!retryable) throw Object.assign(new Error(`${error.message}\nПродолжить ожидание: ${waitCommand}`), { exitCode: EXIT_CODES.error, status: error.status, waitCommand });
      if (error?.status === 429 && error.retryAfterMs !== null && error.retryAfterMs !== undefined) delayMs = Math.max(pollIntervalMs, error.retryAfterMs);
    }
    const leftMs = deadlineMs - now();
    if (leftMs <= 0) break;
    await sleep(Math.min(delayMs, leftMs));
  }
  return { outcome: 'timeout', exitCode: EXIT_CODES.timeout, captainId, status: lastStatus, code: questionCode, from: product, waitCommand, assistantMessages };
}

export async function askQuestion({ from, to, text, clientKey, code, onSent, waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS, ...options }) {
  const product = String(from ?? '').trim();
  const questionCode = code === undefined ? generateQuestionCode() : validateQuestionCode(code);
  const outgoing = formatQuestionText(product, text, questionCode);
  const sent = await sendMessage({ from: product, to, text, formattedText: outgoing, clientKey, retryCode: questionCode, ...options });
  const waitCommand = formatWaitCommand({ to: sent.captainId, after: sent.id, code: questionCode, from: product });
  await onSent?.({ ...sent, code: questionCode, waitCommand });
  const result = await waitForAnswer({ to: sent.captainId, after: sent.id, code: questionCode, from: product, waitTimeoutMs, ...options });
  return { ...result, sent };
}

export function formatOutcome(result) {
  const labelText = result.from ? `«${answerLabel(result.from, result.code)}»` : `с кодом «${result.code}»`;
  if (result.outcome === 'replied') {
    const head = `outcome: replied\nmessageId: ${result.answer.id}\ncaptainId: ${result.captainId}`;
    return result.answer.text ? `${head}\n\n${result.answer.text}` : head;
  }
  const base = (outcome, extra = '') => `outcome: ${outcome}${extra}\ncaptainId: ${result.captainId}\nstatus: ${result.status}\nwait: ${result.waitCommand}`;
  if (result.outcome === 'timeout') {
    return `${base('timeout')}\n\nИстёк предел ожидания ответа Captain (последнее состояние: ${result.status}). Продолжи ожидание командой выше.`;
  }
  if (result.outcome === 'unlabelled') {
    const head = `${base('unlabelled')}\n\nCaptain был в состоянии idle около минуты, но ответа с меткой ${labelText} нет.`;
    if (!result.assistantMessages?.length) return `${head}\nНовых сообщений от Captain после вопроса не было.`;
    return `${head}\nСообщения Captain после вопроса (это может быть ответ владельцу, а не на наш вопрос — решает оркестратор):\n${result.assistantMessages.map(m => `--- [${m.id || '?'}] ---\n${m.text}`).join('\n')}`;
  }
  return result.reason === 'archived'
    ? `${base('failed', '\nreason: archived')}\n\nЧат Captain в архиве, ответа с меткой ${labelText} нет.`
    : `${base('failed', '\nreason: failed')}\n\nПоследний ход Captain завершился ошибкой (failed), ответа с меткой ${labelText} нет.`;
}

function readStdinText(emptyHint) {
  if (process.stdin.isTTY) throw new Error(emptyHint);
  return fs.readFileSync(0, 'utf8');
}

function readMessageFile(textFile) {
  if (textFile === '-') return readStdinText('Передай текст сообщения через стандартный ввод или укажи файл в --text-file.');
  try { return fs.readFileSync(textFile, 'utf8'); } catch {
    throw new Error(`Не удалось прочитать файл сообщения ${textFile}, ничего не отправлено.`);
  }
}

function parseFlags(argv, allowed, required, hint) {
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq), field = allowed[flag];
    if (!field) throw Object.assign(new Error(`Неизвестный аргумент: ${flag}`), { exitCode: EXIT_CODES.usage });
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined) throw Object.assign(new Error(`Для ${flag} нужно значение.`), { exitCode: EXIT_CODES.usage });
    values[field] = value;
  }
  if (required.some(field => !values[field])) throw Object.assign(new Error(hint), { exitCode: EXIT_CODES.usage });
  return values;
}

function usage(exitCode = EXIT_CODES.usage, write = exitCode === 0 ? console.log : console.error) {
  write(`Использование:
  pbpaste | node "${SELF}" key
  node "${SELF}" key --remove
  node "${SELF}" list
  node "${SELF}" send --from <продукт> --to <имя или id> --text-file <файл или -> [--client-key <ключ>]
  node "${SELF}" ask --from <продукт> --to <имя или id> --text-file <файл или -> [--timeout <длительность>] [--client-key <ключ>] [--code <код>]
  node "${SELF}" wait --to <id Captain> --after <id> --code <код> [--from <продукт>] [--timeout <длительность>]`);
  return exitCode;
}

export async function runMain(argv, deps = {}) {
  const { stdout = console.log, stderr = console.error, ...runtime } = deps;
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return usage(command ? 0 : EXIT_CODES.usage, command ? stdout : stderr);
  let loadedSecret = (runtime.env || process.env).CAPY_API_KEY?.trim() || '';
  try {
    if (command === 'key') {
      if (rest.length === 1 && rest[0] === '--remove') { stdout(removeKey(runtime.env) ? 'Ключ Capy удалён.' : 'Ключ Capy уже отсутствует.'); return 0; }
      if (rest.length > 0) { stderr(`Ключ передаётся не в аргументах: ${KEY_CMD}. Для удаления: node "${SELF}" key --remove.`); return EXIT_CODES.usage; }
      const key = validateKeyValue(readStdinText(`Пустой ключ Capy: ${KEY_CMD}.`));
      loadedSecret = key;
      const captains = await listCaptains({ ...runtime, key });
      saveKey(key, runtime.env);
      stdout(`Ключ Capy проверен и сохранён (доступно Captain: ${captains.length}).`);
      return 0;
    }
    if (command === 'list') {
      if (rest.length > 0) return usage(EXIT_CODES.usage, stderr);
      const key = readKey(runtime.env);
      loadedSecret = key;
      stdout(redactSecret(formatCaptains(await listCaptains({ ...runtime, key })), loadedSecret));
      return 0;
    }
    if (command === 'send' || command === 'ask') {
      const allowed = { '--from': 'from', '--to': 'to', '--text-file': 'textFile', '--client-key': 'clientKey', ...(command === 'ask' ? { '--code': 'code', '--timeout': 'timeout' } : {}) };
      const { from, to, textFile, clientKey, code, timeout } = parseFlags(rest, allowed, ['from', 'to', 'textFile'], 'Нужны флаги --from <продукт> --to <имя или id> --text-file <файл или ->.');
      const waitTimeoutMs = command === 'ask' ? parseTimeoutMs(timeout) : 0;
      const text = readMessageFile(textFile);
      const key = readKey(runtime.env);
      loadedSecret = key;
      if (command === 'send') {
        const result = await sendMessage({ ...runtime, from, to, text, clientKey, key });
        stdout(redactSecret(`messageId: ${result.id}\ncaptainId: ${result.captainId}\ncaptain: ${result.captainName}\ndeduped: ${result.deduped}`, loadedSecret));
        return 0;
      }
      const result = await askQuestion({
        ...runtime, from, to, text, clientKey, code, waitTimeoutMs, key,
        onSent: info => stdout(redactSecret(`sent: messageId=${info.id} captainId=${info.captainId} captain=${info.captainName} code=${info.code} deduped=${info.deduped}\nwait: ${info.waitCommand}`, loadedSecret)),
      });
      stdout(redactSecret(formatOutcome(result), loadedSecret));
      return result.exitCode;
    }
    if (command === 'wait') {
      const { to, after, code, from, timeout } = parseFlags(rest, { '--to': 'to', '--after': 'after', '--code': 'code', '--from': 'from', '--timeout': 'timeout' }, ['to', 'after', 'code'], 'Нужны флаги --to <id Captain> --after <id> --code <код>.');
      const waitTimeoutMs = parseTimeoutMs(timeout);
      const key = readKey(runtime.env);
      loadedSecret = key;
      const result = await waitForAnswer({ ...runtime, to, after, code, from, waitTimeoutMs, key });
      stdout(redactSecret(formatOutcome(result), loadedSecret));
      return result.exitCode;
    }
    return usage(EXIT_CODES.usage, stderr);
  } catch (error) {
    stderr(redactSecret(error?.message || String(error), loadedSecret));
    return error?.exitCode ?? EXIT_CODES.error;
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runMain(process.argv.slice(2));
}

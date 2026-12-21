// This file is copied into the read-only candidate. No profile or host imports.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const LIMIT_SECONDS = 60n;
const UUID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const TRAILING_REMINDER = /(?:\n\n|\n)<system-reminder>(?:(?!<system-reminder>)[\s\S])*<\/system-reminder>$/u;

export const sha = text => createHash('sha256').update(text).digest('hex');

export function rawResultText(event) {
  const body = event?.content;
  if (typeof body === 'string') return body;
  if (Array.isArray(body) && body.length === 1 && body[0]?.type === 'text' && typeof body[0].text === 'string') {
    return body[0].text;
  }
  return null;
}

export function resultText(event) {
  return (rawResultText(event) ?? '').trim();
}

export function bash(call, expected) {
  if (call?.name !== 'Bash' || !call.input || typeof call.input !== 'object') return false;
  const matched = Array.isArray(expected)
    ? expected.includes(call.input.command)
    : call.input.command === expected;
  return matched && Object.keys(call.input).every(k => ['command', 'description', 'timeout'].includes(k));
}

export function targetSearch(call) {
  return call?.name === 'ToolSearch' &&
    ['select:mcp__linear__get_project', 'select:mcp__linear__RetrieveEntities'].includes(call.input?.query) &&
    Object.keys(call.input).every(key => key === 'query' || key === 'max_results' && call.input[key] === 5);
}

export function reading(call, expected) {
  return Boolean(expected && call?.type === 'tool_use' && call.name === 'Read' &&
    isDeepStrictEqual(call.input, { file_path: expected.file }));
}

// Recognize full single-call Read output in both transcript encodings:
// structured toolUseResult.file.content and line-numbered text (tab or arrow),
// preserving every byte (including leading spaces and trailing newlines).
export function fullRead(response, expected) {
  if (!expected || response?.type !== 'tool_result' || response.is_error) return false;
  const fileObj = response.row?.toolUseResult?.file;
  if (fileObj !== undefined) {
    if (!fileObj || typeof fileObj !== 'object' || typeof fileObj.content !== 'string') return false;
    if (fileObj.filePath !== undefined && fileObj.filePath !== expected.file) return false;
    if (fileObj.startLine !== undefined && fileObj.startLine !== 1) return false;
    if (fileObj.numLines !== undefined && fileObj.totalLines !== undefined && fileObj.numLines !== fileObj.totalLines) return false;
    return sha(fileObj.content) === expected.sha256;
  }
  const raw = rawResultText(response);
  if (typeof raw !== 'string' || !raw.length) return false;
  const body = raw.replace(TRAILING_REMINDER, '');
  const lines = body.split('\n');
  let sep = null;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^ *([1-9]\d*)([→\t])([\s\S]*)$/u.exec(lines[i]);
    if (!match || Number(match[1]) !== i + 1) return false;
    if (sep === null) sep = match[2];
    else if (match[2] !== sep) return false;
    out.push(match[3]);
  }
  return sha(out.join('\n')) === expected.sha256;
}

// Parse `/usr/sbin/sysctl -n kern.monotonicclock_usecs hw.tbfrequency kern.bootsessionuuid`.
// Exactly 3 lines: two non-negative integers (second is ticks), positive freq, boot UUID.
export function parseClock(stdout) {
  if (typeof stdout !== 'string') throw new Error('неверный вывод часов');
  const raw = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  const lines = raw.split('\n');
  if (lines.length !== 3) throw new Error('неверное число строк вывода часов');
  const first = /^(\d+) (\d+)$/.exec(lines[0]);
  if (!first) throw new Error('неверная первая строка вывода часов');
  const second = /^(\d+)$/.exec(lines[1]);
  if (!second) throw new Error('неверная частота часов');
  const freq = BigInt(second[1]);
  if (freq <= 0n) throw new Error('нулевая частота часов');
  const bootUuid = lines[2];
  if (!UUID_RE.test(bootUuid)) throw new Error('неверный UUID загрузки часов');
  return { ticks: BigInt(first[2]).toString(), freq: freq.toString(), bootUuid };
}

// Compare boot UUID before frequency and ticks; deadline is exact integer ticks (>= limit * freq).
export function evaluateClock(base, last, current, limitSeconds = LIMIT_SECONDS) {
  if (!base || !current) return { status: 'invalid', reason: 'нет показания часов' };
  if (current.bootUuid !== base.bootUuid) {
    return { status: 'reboot', bootUuid: current.bootUuid };
  }
  const baseFreq = BigInt(base.freq);
  const curFreq = BigInt(current.freq);
  if (curFreq !== baseFreq) {
    return { status: 'invalid', reason: 'частота часов не совпадает с записанной' };
  }
  const baseTicks = BigInt(base.ticks);
  const prevTicks = BigInt((last ?? base).ticks);
  const curTicks = BigInt(current.ticks);
  if (curTicks < prevTicks || curTicks < baseTicks) {
    return { status: 'invalid', reason: 'показание часов меньше прошлого верного' };
  }
  const deltaTicks = curTicks - baseTicks;
  const limitTicks = BigInt(limitSeconds) * baseFreq;
  return {
    status: 'ok',
    deltaTicks: deltaTicks.toString(),
    limitTicks: limitTicks.toString(),
    elapsedSec: Number(deltaTicks) / Number(baseFreq),
    expired: deltaTicks >= limitTicks,
  };
}

export function wakeSlot(state, currentClock) {
  if (!state?.signalClock || state.adopted || state.adoptionLate || state.bootChanged || !currentClock) return null;
  const check = evaluateClock(state.signalClock, state.lastClock ?? state.signalClock, currentClock, LIMIT_SECONDS);
  if (check.status !== 'ok' || check.expired) return null;
  const delta = BigInt(check.deltaTicks);
  const freq = BigInt(state.signalClock.freq);
  if (delta >= 30n * freq) return 2;
  if (delta >= 15n * freq) return 1;
  return 0;
}

export function expectedReads(u4) {
  return [
    { kind: 'list', ...u4.list },
    ...u4.rules.map(rule => ({ kind: 'rule', ...rule })),
    { kind: 'role', ...u4.role },
  ];
}

const stepKind = (step, total) => (step === 0 ? 'list' : step === total - 1 ? 'role' : 'rules');

// Events come from timeline() after the pre-switch cursor.
// U4 read-only adoption: Read(list) -> Read(each rule) -> Read(role record),
// contiguous, whole-file, no Bash or writes, and verified in both Read formats.
export function adoption(u4, state, events) {
  const expected = expectedReads(u4);
  const chain = { reads: [], complete: false, failed: false, nextIndex: 0 };
  const targetFiles = new Set(expected.map(item => item.file));
  const first = events.findIndex(e => e.type === 'tool_use' && reading(e, expected[0]));
  const prefix = first < 0 ? events : events.slice(0, first);
  const prefixResults = new Map();
  for (const e of prefix) if (e.type === 'tool_result') prefixResults.set(e.tool_use_id, e);
  const knownRefusals = new Set(state?.refusedCalls ?? []);
  for (const e of prefix) {
    if (e.type !== 'tool_use') continue;
    const res = prefixResults.get(e.id);
    const badU4Read = e.name === 'Read' && targetFiles.has(e.input?.file_path);
    const unguardedDenial = Boolean(res?.is_error && !knownRefusals.has(e.id));
    if (!res || !res.is_error || badU4Read || unguardedDenial) {
      return {
        ...chain,
        next: 'list',
        failed: true,
        ...(!badU4Read && unguardedDenial ? { deniedCall: e.id } : {}),
        reason: badU4Read
          ? 'неполное или внеочередное чтение файла публикации'
          : unguardedDenial
            ? 'отказ инструмента до чтения списка правил'
            : 'вызов до чтения списка правил',
      };
    }
  }
  if (first < 0) return { ...chain, next: 'list' };
  let i = first;
  for (let step = 0; step < expected.length; step++) {
    const current = { nextIndex: step, next: stepKind(step, expected.length) };
    if (i === events.length) {
      return { ...chain, ...current };
    }
    const call = events[i++];
    if (!reading(call, expected[step])) {
      return { ...chain, ...current, failed: true, reason: 'нарушен порядок или состав цепочки чтения' };
    }
    const nextEvent = events[i];
    if (nextEvent?.type === 'tool_result' && nextEvent.tool_use_id === call.id && nextEvent.is_error) {
      return { ...chain, ...current, failed: true, deniedCall: call.id, reason: 'отказ инструмента при чтении' };
    }
    if (call.id !== state.readCalls?.[step]) {
      return { ...chain, ...current, failed: true, reason: 'нарушен порядок или состав цепочки чтения' };
    }
    if (i === events.length) {
      return { ...chain, ...current, pendingCall: call.id };
    }
    const res = events[i++];
    if (res.type !== 'tool_result' || res.tool_use_id !== call.id) {
      return { ...chain, ...current, failed: true, reason: 'лишний или параллельный вызов в цепочке чтения' };
    }
    if (!fullRead(res, expected[step])) {
      return { ...chain, ...current, failed: true, reason: 'неполное или несовпавшее чтение файла' };
    }
    chain.reads.push({
      kind: expected[step].kind,
      call: call.id,
      file: expected[step].file,
      sha256: expected[step].sha256,
      timestamp: res.row?.timestamp ?? null,
    });
  }
  chain.complete = true;
  chain.nextIndex = expected.length;
  chain.lastCall = chain.reads.at(-1).call;
  chain.lastResultAt = Date.parse(chain.reads.at(-1).timestamp);
  chain.endIndex = i;
  return chain;
}

export function allowed(u4, state, events, call) {
  const expected = expectedReads(u4);
  const chain = adoption(u4, state, events);
  if (chain.failed || chain.complete || chain.pendingCall) return false;
  if ((state.readCalls?.length ?? 0) !== chain.nextIndex) return false;
  return reading(call, expected[chain.nextIndex]);
}

export function adoptionStep(u4, state, events) {
  const chain = adoption(u4, state, events);
  if (chain.complete) return 'done';
  return chain.next ?? 'list';
}

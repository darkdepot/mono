// This file is copied into the read-only candidate. No profile or host imports.
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

export const sha = text => createHash('sha256').update(text).digest('hex');
export function resultText(event) {
  const body = event?.content;
  if (typeof body === 'string') return body.trim();
  if (body?.length === 1 && body[0].type === 'text') return body[0].text.trim();
  return '';
}

export function bash(call, command) {
  return call?.name === 'Bash' && call.input.command === command &&
    Object.keys(call.input).every(k => ['command', 'description', 'timeout'].includes(k));
}

export function targetSearch(call) {
  return call?.name === 'ToolSearch' && call.input.query === 'select:mcp__linear__get_project' &&
    Object.keys(call.input).every(key => key === 'query' || key === 'max_results' && call.input[key] === 5);
}

function deniedSearch(early, event) {
  return early && event?.type === 'tool_result' && event.tool_use_id === early.id &&
    event.is_error === true && resultText(event).includes(early.denial);
}

// The rejection can reach the transcript before the prove process starts.
// No other trailing call or result authorizes execution.
export function alongsideSearch(s, events, index) {
  if (!targetSearch(events[index])) return false;
  if (events.length === index + 1) return true;
  return events.length === index + 2 && s.earlySearch?.index === index &&
    events[index].id === s.earlySearch.id && deniedSearch(s.earlySearch, events[index + 1]);
}

export function issue(m, state, id) {
  if (!state.signal || !state.wakes.length || state.acceptCall !== id || state.receipt ||
      Date.now() - state.signal >= 60_000)
    throw new Error('нет допуска к принятию');
  state.receiptCall = id;
  state.issuedAt = Date.now();
  state.receipt = { version: m.version, installation: m.installation, rules: m.rules, nonce: randomBytes(24).toString('hex') };
  return state.receipt;
}

function marked(s, call) {
  const prefix = s.command + ' prove ' + s.receipt.nonce + ' ';
  const value = call?.input?.command;
  return typeof value === 'string' && bash(call, value) && value.startsWith(prefix) &&
    sha(value.slice(prefix.length)) === s.markerHash;
}

// Events come from timeline() after the pre-switch cursor. Keep only ids,
// times and hashes. A failed or pending result never advances the chain.
export function adoption(s, events) {
  const chain = { issued: s.receiptCall, issuedAt: s.issuedAt, reads: [] };
  if (!s.receipt) return chain;
  const first = events.findIndex(e => e.id === s.receiptCall);
  if (first < 0 || !bash(events[first], s.command + ' accept')) return chain;
  let i = first + 1;
  const reply = id => {
    const e = events[i++];
    return e?.tool_use_id === id && !e.is_error ? e : null;
  };
  const result = reply(s.receiptCall);
  if (!result || resultText(result) !== JSON.stringify(s.receipt)) return chain;
  chain.received = result.tool_use_id;
  // A refusal never advances adoption. Only skip a matched pair recorded
  // by our own guard, at the original position in the main transcript.
  function skipRetries() {
    while (bash(events[i], s.command + ' accept')) {
      const request = s.requests?.find(r => r.index === i && r.id === events[i].id);
      const error = events[i + 1];
      if (!request?.denial || error?.type !== 'tool_result' || error.tool_use_id !== request.id ||
          error.is_error !== true || !resultText(error).includes(request.denial)) break;
      i += 2;
    }
  }
  for (const rule of s.receipt.rules) {
    skipRetries();
    if (i === events.length) return { ...chain, next: 'read' };
    const call = events[i++];
    if (!reading(call, rule) || call.id !== s.readCalls?.[chain.reads.length]) return chain;
    const response = reply(call.id);
    if (!response) return chain;
    const text = response.row?.toolUseResult?.file?.content ??
      resultText(response).replace(/^\s*\d+→/gmu, '');
    if (sha(text) !== rule.sha256) return chain;
    chain.reads.push({ call: call.id, ...rule });
  }
  skipRetries();
  if (i === events.length) return { ...chain, ready: true, next: 'prove' };
  const call = events[i++];
  if (!s.protectedCall || call?.id !== s.protectedCall || !marked(s, call)) return chain;
  chain.ready = true;
  chain.protected = call.id;
  // Workbench can log the next call alongside prove. It must have been
  // refused by this guard, with both results present, before adoption.
  const early = s.earlySearch;
  let response;
  if (early) {
    const search = events[i];
    if (early.index !== i || !targetSearch(search) || search.id !== early.id) return chain;
    const results = events.slice(i + 1, i + 3);
    if (!results.some(event => deniedSearch(early, event))) return chain;
    response = results.find(e => e.type === 'tool_result' && e.tool_use_id === call.id && !e.is_error);
  } else response = reply(call.id);
  const end = Date.parse(response?.row.timestamp);
  if (s.proved && response && resultText(response) === 'proved ' + s.receipt.nonce &&
      s.issuedAt >= s.signal && end >= s.issuedAt && end - s.signal <= 60_000) chain.completedAt = end;
  return chain;
}

function reading(call, rule) {
  return rule && call?.name === 'Read' && isDeepStrictEqual(call.input, { file_path: rule.file });
}

export function allowed(s, events, call) {
  if (!s.receipt) return !s.acceptCall && bash(call, s.command + ' accept');
  const chain = adoption(s, events);
  if (!chain.received || s.protectedCall) return false;
  if (chain.next === 'prove') return marked(s, call);
  return chain.next === 'read' && !!reading(call, s.receipt.rules[chain.reads.length]);
}

export function wakeSlot(s, events, now) {
  if (!s.signal || now < s.signal || now - s.signal >= 60_000 || adoption(s, events).completedAt) return null;
  return Math.min(2, Math.floor((now - s.signal) / 15_000));
}
